/**
 * The download queue must survive whatever a job runs into: a site that never
 * answers, a full disk, a source that was removed, a missing library folder,
 * and a database that can't be written.
 *
 * Run with:  node test/downloadQueue.test.js
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-queue-'));
process.env.DATA_PATH = tmpRoot;
process.env.HTTP_TIMEOUT_MS = '300';
process.env.IMAGE_TIMEOUT_MS = '300';

// A stand-in source; the rest of the registry stays real.
const sources = require('../src/sources');
const realGetSource = sources.getSource;
let imageUrl;
sources.getSource = id => (id === 'mangadex'
  ? { USER_AGENT: 'test', getChapterImages: async chapter => ({ files: [imageUrl(chapter)] }) }
  : realGetSource(id));

const { getDb } = require('../src/db/database');
const queue = require('../src/downloader/queue');
const fetch = require('../src/fetch');
const upnp = require('../src/network/upnp');

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const image = Buffer.alloc(5000, 7);
  const server = http.createServer((req, res) => {
    if (req.url === '/silent') return;                                    // never answers
    if (req.url === '/stalls') { res.writeHead(200); res.write('x'); return; } // stops mid-body
    if (req.url === '/drops') { res.writeHead(200, { 'Content-Length': 20 }); res.write('1.2'); setTimeout(() => res.destroy(), 20); return; }
    if (req.url === '/ip') { res.end('1.2.3.4'); return; }
    res.writeHead(200, { 'Content-Type': 'image/jpeg' });
    res.end(image);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  imageUrl = chapter => `${base}/${chapter}`;

  const db = getDb();
  const lib = path.join(tmpRoot, 'lib');
  fs.mkdirSync(lib);
  db.prepare("INSERT INTO libraries (id, name, path) VALUES (1, 'L', ?), (2, 'Gone', ?)").run(lib, path.join(tmpRoot, 'gone'));
  queue.init();

  let n = 0;
  const add = (chapter, extra = {}) => queue.enqueueJob({
    source: 'mangadex', source_series_id: 's', source_chapter_id: chapter, chapter_number: ++n,
    target_mode: 'new', target_library_id: 1, target_folder_name: 'Series', ...extra,
  });
  const job = id => db.prepare('SELECT status, error FROM download_jobs WHERE id = ?').get(id);
  const settled = async (id) => {
    for (let i = 0; i < 500; i++) {
      if (!['queued', 'running'].includes(job(id).status)) return job(id);
      await sleep(10);
    }
    assert.fail(`job ${id} is stuck: ${JSON.stringify(job(id))}`);
  };
  const cbzCount = () => (fs.existsSync(path.join(lib, 'Series')) ? fs.readdirSync(path.join(lib, 'Series')) : []);

  // ── Sites that never answer, or stop halfway ──
  const [silent, stalls, good] = [add('silent'), add('stalls'), add('good')];
  assert.match((await settled(silent)).error, /timeout/);
  assert.match((await settled(stalls)).error, /timeout/);
  assert.strictEqual((await settled(good)).status, 'done', 'the queue moves on');
  assert.strictEqual(cbzCount().length, 1);
  await assert.rejects(fetch(`${base}/silent`), /timeout/, 'default limit for every other request');

  // ── A source that no longer exists ──
  const removed = await settled(add('x', { source: 'mangafire' }));
  assert.strictEqual(removed.status, 'failed');

  // ── A library folder that isn't there is not created ──
  assert.match((await settled(add('x', { target_library_id: 2 }))).error, /drive connected/);
  assert.ok(!fs.existsSync(path.join(tmpRoot, 'gone')));

  // ── Disk full while writing the archive ──
  const writeFileSync = fs.writeFileSync;
  fs.writeFileSync = (file, data, ...rest) => {
    if (!String(file).includes('.cbz')) return writeFileSync(file, data, ...rest);
    writeFileSync(file, data.subarray(0, 100));
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  const full = await settled(add('good'));
  fs.writeFileSync = writeFileSync;
  assert.strictEqual(full.status, 'failed');
  assert.match(full.error, /ENOSPC/);
  assert.strictEqual(cbzCount().length, 1, 'no broken or temporary file left');

  // ── Database not writable: the server stays up and the job runs later ──
  const { setTimeout: realSetTimeout } = global;
  global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 60_000 ? 100 : ms, ...args);
  const waiting = add('good');
  db.pragma('query_only = ON');
  await sleep(250);
  assert.strictEqual(job(waiting).status, 'queued');
  db.pragma('query_only = OFF');
  assert.strictEqual((await settled(waiting)).status, 'done');

  // Same, when it fails while the job is running.
  const midway = add('good');
  while (job(midway).status === 'queued') await new Promise(setImmediate);
  db.pragma('query_only = ON');
  await sleep(250);
  assert.strictEqual(job(midway).status, 'running');
  db.pragma('query_only = OFF');
  assert.strictEqual((await settled(midway)).status, 'done');
  global.setTimeout = realSetTimeout;

  // ── Public IP lookup: moves on when a service drops the connection ──
  const https = require('https');
  const { get } = https;
  let calls = 0;
  https.get = (url, opts, cb) => http.get(`${base}${++calls === 1 ? '/drops' : '/ip'}`, opts, cb);
  assert.strictEqual(await upnp.probePublicIp(), '1.2.3.4');
  assert.strictEqual(calls, 2);
  https.get = get;

  db.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('downloadQueue.test.js: ALL PASSED');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  try { getDb().close(); fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
