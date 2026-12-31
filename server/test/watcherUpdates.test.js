/**
 * Home's Recently Added and Recently Updated ribbons and a series' chapter list
 * follow the file watcher. Boots the real server (src/index.js) against a temp library, adds
 * chapters to existing series without starting a scan, and checks that the
 * version endpoints open pages poll change (the series one also with the
 * caller's reading progress), and that /api/home (despite its
 * 30 s cache) and /api/manga/:id reflect it.
 *
 *   node test/watcherUpdates.test.js
 */

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-watcherupdates-'));
Object.assign(process.env, {
  DATA_PATH: tmp,
  DB_PATH: path.join(tmp, 'app.db'),
  THUMBNAIL_DIR: path.join(tmp, 'thumbnails'),
  CBZ_CACHE_DIR: path.join(tmp, 'cbz-cache'),
  DOWNLOADS_DIR: path.join(tmp, 'downloads'),
  SCAN_ON_STARTUP: 'false',
});

const { getDb } = require('../src/db/database');
const { scanLibrary } = require('../src/scanner/libraryScanner');

let server;
let log = '';

async function main() {
  const png = await sharp({ create: { width: 20, height: 30, channels: 3, background: '#888' } }).png().toBuffer();
  const addChapter = (lib, series, name) => {
    const zip = new AdmZip();
    zip.addFile('001.png', png);
    const dir = path.join(tmp, lib, series);
    fs.mkdirSync(dir, { recursive: true });
    zip.writeZip(path.join(dir, name));
  };
  addChapter('open', 'Alpha', 'Chapter 1.cbz');
  addChapter('open', 'Beta', 'Chapter 1.cbz');
  addChapter('hidden', 'Gamma', 'Chapter 1.cbz');

  const db = getDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('multi_user_enabled', '0')").run();
  for (const [name, shown] of [['open', 1], ['hidden', 0]]) {
    db.prepare('INSERT INTO libraries (name, path, show_in_all) VALUES (?, ?, ?)').run(name, path.join(tmp, name), shown);
  }
  for (const lib of db.prepare('SELECT * FROM libraries').all()) await scanLibrary(lib, { force: true });
  // Chapters found in a series' first day count as part of the initial add.
  db.exec('UPDATE manga SET created_at = created_at - 10 * 86400');

  const port = await new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });
  server = spawn(process.execPath, [path.join(__dirname, '../src/index.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });

  const waitFor = async (what, fn) => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const result = await fn();
      if (result) return result;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const get = async url => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`);
    assert.equal(res.status, 200, `${url}: ${res.status}`);
    return { data: (await res.json()).data, cacheControl: res.headers.get('cache-control') };
  };
  const version = async () => (await get('/api/home/version')).data.version;
  const updated = async () => {
    const { data } = await get('/api/home');
    return { version: data.version, titles: data.recently_updated.map(m => m.title) };
  };

  await waitFor('the server', () => fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.ok, () => false));
  assert.equal((await get('/api/home/version')).cacheControl, 'no-store');
  // Also fills the server's cache with the ribbon as it is before the update.
  const before = await updated();
  assert.deepEqual(before, { version: await version(), titles: [] });

  await new Promise(r => setTimeout(r, 1000)); // let the watches settle
  // The hidden library goes first, so it has been scanned once Alpha shows up.
  addChapter('hidden', 'Gamma', 'Chapter 2.cbz');
  await waitFor('the hidden series', () => db.prepare("SELECT chapters_added_at FROM manga WHERE title = 'Gamma'").pluck().get());
  assert.equal(await version(), before.version, 'a library hidden from Home does not count');

  const idOf = title => db.prepare('SELECT id FROM manga WHERE title = ?').pluck().get(title);
  const series = async title => {
    const { data } = await get(`/api/manga/${idOf(title)}`);
    return { version: data.chapters_version, chapters: data.chapters.map(c => [c.number, c.page_count]) };
  };
  const seriesVersion = async title => (await get(`/api/manga/${idOf(title)}/version`)).data.chapters_version;
  const alphaBefore = await series('Alpha');
  const betaBefore = await series('Beta');
  assert.deepEqual(alphaBefore, { version: await seriesVersion('Alpha'), chapters: [[1, 1]] });

  addChapter('open', 'Alpha', 'Chapter 2.cbz');
  const afterAlpha = await waitFor('Alpha', async () => {
    const v = await version();
    return v !== before.version && v;
  });
  assert.deepEqual(await updated(), { version: afterAlpha, titles: ['Alpha'] });

  // The scan may still be filling in the new chapter; the version follows it.
  const alphaAfter = await waitFor('the new chapter', async () => {
    const s = await series('Alpha');
    return s.chapters.length === 2 && s.chapters.every(([, pages]) => pages === 1) && s;
  });
  assert.notEqual(alphaAfter.version, alphaBefore.version);
  assert.equal(await seriesVersion('Alpha'), alphaAfter.version);
  assert.equal(await seriesVersion('Beta'), betaBefore.version, 'other series are left alone');

  // Metadata edits don't touch the chapter list.
  db.prepare("UPDATE manga SET description = 'x', updated_at = updated_at + 5 WHERE title = 'Alpha'").run();
  assert.equal(await seriesVersion('Alpha'), alphaAfter.version);
  const missing = await fetch(`http://127.0.0.1:${port}/api/manga/999/version`);
  assert.equal(missing.status, 404);

  // Reading progress has a version of its own: the same in the series, in the
  // poll and in the answer to the change, and unmoved by a change of nothing.
  const alphaId = idOf('Alpha');
  const progressVersion = async () => {
    const { data } = await get(`/api/manga/${alphaId}`);
    const polled = (await get(`/api/manga/${alphaId}/version`)).data;
    assert.equal(polled.progress_version, data.progress?.version ?? null);
    assert.equal(polled.chapters_version, alphaAfter.version);
    return polled.progress_version;
  };
  const send = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/progress/${alphaId}${url}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    });
    assert.equal(res.status, 200, `${method} ${url}: ${res.status}`);
    return (await res.json()).data?.version;
  };
  assert.equal(await progressVersion(), null);
  const [ch1, ch2] = db.prepare('SELECT id FROM chapters WHERE manga_id = ? ORDER BY number').pluck().all(alphaId);
  const seen = new Set();
  for (const [method, url, body] of [
    ['PATCH', `/chapter/${ch1}`, { completed: true }],
    ['PATCH', `/chapter/${ch1}`, { completed: false }],
    ['PUT', '', { chapterId: ch2, page: 1 }],
    ['PUT', '', { chapterId: ch2, page: 2 }],
  ]) {
    const v = await send(method, url, body);
    assert.equal(await progressVersion(), v);
    assert.equal(await send(method, url, body), v, 'the same state keeps its version');
    seen.add(v);
  }
  assert.equal(seen.size, 4);
  // Someone else's progress is not the caller's.
  const mine = await progressVersion();
  const other = db.prepare("INSERT INTO users (username, password_hash) VALUES ('other', 'x')").run().lastInsertRowid;
  db.prepare("INSERT INTO progress (user_id, manga_id, current_chapter_id) VALUES (?, ?, ?)").run(other, alphaId, ch1);
  assert.equal(await progressVersion(), mine);
  await send('DELETE', '');
  assert.equal(await progressVersion(), null);

  // Two series updated within the same second are still told apart.
  db.prepare(`UPDATE manga SET chapters_added_at = (SELECT chapters_added_at FROM manga WHERE title = 'Alpha')
              WHERE title = 'Beta'`).run();
  assert.notEqual(await version(), afterAlpha);
  assert.deepEqual((await updated()).titles.sort(), ['Alpha', 'Beta']);

  // A new series shows up in Recently Added, and again once its cover is made.
  const beforeDelta = await version();
  addChapter('open', 'Delta', 'Chapter 1.cbz');
  const delta = await waitFor('the new series', async () => {
    const { data } = await get('/api/home');
    const row = data.recently_added.find(m => m.title === 'Delta');
    return row?.cover_url && data;
  });
  assert.notEqual(delta.version, beforeDelta);
  assert.equal(await version(), delta.version);
  const v = delta.version;
  db.prepare("UPDATE manga SET cover_updated_at = cover_updated_at + 1 WHERE title = 'Delta'").run();
  assert.notEqual(await version(), v);
  assert.ok(!(await updated()).titles.includes('Delta'), 'a new series is not an updated one');

  // Polling a version isn't activity of the paired device; opening Home is.
  const connectionLog = require('../src/auth/connectionLog');
  const device = db.prepare("INSERT INTO paired_clients (device_name, token_hash) VALUES ('phone', 'x')").run().lastInsertRowid;
  const hits = () => db.prepare("SELECT COUNT(*) FROM connection_attempts WHERE event_type = 'client_request'").pluck().get();
  for (const url of ['/api/home/version', '/api/manga/1/version?x=1']) {
    connectionLog.recordClientRequest(device, { method: 'GET', originalUrl: url, headers: {}, ip: '127.0.0.1' });
  }
  assert.equal(hits(), 0);
  connectionLog.recordClientRequest(device, { method: 'GET', originalUrl: '/api/home', headers: {}, ip: '127.0.0.1' });
  assert.equal(hits(), 1);

  assert.doesNotMatch(log, /Scanning library/, 'no library scan ran');
  db.close();
}

main()
  .then(() => console.log('watcherUpdates.test.js: ALL PASSED'))
  .catch(err => { console.error('watcherUpdates.test.js: FAILED', err, `\n${log}`); process.exitCode = 1; })
  .finally(async () => {
    if (server) {
      const exited = new Promise(r => server.once('exit', r));
      server.kill();
      await exited;
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may still hold a file */ }
  });
