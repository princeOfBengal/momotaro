/**
 * "Require Elevated Access" on a library. Boots the real server (src/index.js)
 * against a temp data folder, because the protection depends on the order the
 * routers are mounted in.
 *
 * Accounts: owner (primary, admin), carol (admin), bob (general, granted access
 * during the test), dave (general, never granted). Library 1 is open, library 2
 * gets restricted.
 *
 * Requires a working better-sqlite3 binding (run in the server's normal
 * runtime / Docker):
 *
 *   node test/libraryAccess.test.js
 */

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-access-'));
const env = {
  DATA_PATH: tmp,
  DB_PATH: path.join(tmp, 'app.db'),
  THUMBNAIL_DIR: path.join(tmp, 'thumbnails'),
  CBZ_CACHE_DIR: path.join(tmp, 'cbz-cache'),
  DOWNLOADS_DIR: path.join(tmp, 'downloads'),
  SCAN_ON_STARTUP: 'false',
};
Object.assign(process.env, env);

const { getDb } = require('../src/db/database');

const PASSWORD = 'password123';
let server;

async function seed() {
  const db = getDb();
  const png = await sharp({ create: { width: 20, height: 30, channels: 3, background: '#888' } }).png().toBuffer();
  const webp = await sharp(png).webp().toBuffer();
  // Library 1 = open (manga 10), library 2 = secret (manga 20). The secret
  // series shares every tag of the open one, so it is "similar", and scores
  // higher, so it supplies the cover of the shared genre.
  for (const [lib, name, manga, genres, score] of [[1, 'Open', 10, ['Shared'], 8], [2, 'Secret', 20, ['Horror', 'Shared'], 9]]) {
    const dir = path.join(tmp, 'lib', name);
    const chDir = path.join(dir, 'series', 'c1');
    fs.mkdirSync(chDir, { recursive: true });
    const page = path.join(chDir, '001.png');
    fs.writeFileSync(page, png);
    db.prepare('INSERT INTO libraries (id, name, path) VALUES (?, ?, ?)').run(lib, name, dir);
    db.prepare(`INSERT INTO manga (id, library_id, folder_name, path, title, genres, score, cover_image, chapters_added_at)
                VALUES (?, ?, 'series', ?, ?, ?, ?, ?, 1)`)
      .run(manga, lib, path.join(dir, 'series'), `${name} Series`, JSON.stringify(genres), score, `${manga}.webp`);
    db.prepare("INSERT INTO chapters (id, manga_id, folder_name, path, type, number, page_count) VALUES (?, ?, 'c1', ?, 'folder', 1, 1)")
      .run(manga * 10, manga, chDir);
    db.prepare("INSERT INTO pages (id, chapter_id, page_index, filename, path) VALUES (?, ?, 0, '001.png', ?)")
      .run(manga * 100, manga * 10, page);
    db.prepare('INSERT INTO art_gallery (manga_id, chapter_id, page_id) VALUES (?, ?, ?)')
      .run(manga, manga * 10, manga * 100);
    const shard = manga.toString(16).padStart(2, '0');
    fs.mkdirSync(path.join(env.THUMBNAIL_DIR, shard), { recursive: true });
    fs.writeFileSync(path.join(env.THUMBNAIL_DIR, shard, `${manga}.webp`), webp);
  }
  db.close();
}

async function startServer() {
  const port = await new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });
  // A real scan ends too quickly to poll, so report a fixed one of library 2.
  const preload = path.join(tmp, 'scan-status.js');
  fs.writeFileSync(preload, `
    const scanner = require(${JSON.stringify(path.join(__dirname, '../src/scanner/libraryScanner'))});
    const idle = scanner.getScanStatus;
    scanner.getScanStatus = () => ({ ...idle(), currentLibrary: { id: 2, name: 'Secret' }, currentMangaName: 'Secret Series', lastError: "EACCES: mkdir '/x/Secret'" });
  `);
  server = spawn(process.execPath, ['-r', preload, path.join(__dirname, '../src/index.js')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) break;
    try { if ((await fetch(`${base}/api/health`)).ok) return base; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`server did not start:\n${log}`);
}

async function main() {
  await seed();
  const base = await startServer();

  const call = async (method, url, { user, admin, body } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(user ? { 'X-User-Token': user.user_token } : {}),
        ...(admin ? { 'X-Admin-Token': admin.admin_token } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* image */ }
    return { status: res.status, headers: res.headers, text, data: json?.data, error: json?.error };
  };
  const get = (url, opts) => call('GET', url, opts);
  const register = async username =>
    (await call('POST', '/api/users/register', { body: { username, password: PASSWORD } })).data;

  const owner = await register('owner');
  const bob   = await register('bob');
  const dave  = await register('dave');
  const admin = (await call('POST', '/api/admin/setup', { body: { password: PASSWORD } })).data;
  await call('POST', '/api/admin/users', { admin, body: { username: 'carol', password: PASSWORD, is_admin: true } });
  const carol = (await call('POST', '/api/users/login', { body: { username: 'carol', password: PASSWORD } })).data;
  assert.ok(bob.media_token && admin.media_token, 'media tokens issued');

  // Reading state on the secret series from before it is restricted.
  for (const user of [bob, dave]) {
    const r = await call('PUT', '/api/progress/20', { user, body: { chapterId: 200, page: 0, markChapterComplete: true } });
    assert.equal(r.status, 200, 'progress saved while open');
    const listId = (await get('/api/reading-lists', { user })).data[0].id;
    user.listId = listId;
    assert.equal((await call('POST', `/api/reading-lists/${listId}/manga`, { user, body: { manga_id: 20 } })).status, 200);
  }

  // Every way the secret series could surface to an account.
  const LISTINGS = [
    '/api/libraries', '/api/library', '/api/library?library_id=2', '/api/library?search=Secret',
    '/api/library?search=Horror', '/api/library/letters', '/api/home', '/api/genres', '/api/stats',
    '/api/gallery/all', '/api/history', '/api/history?format=csv', '/api/reading-lists.csv', '/api/manga/10/similar',
  ];
  const ITEMS = [
    '/api/manga/20', '/api/manga/20/', '/api/manga/020', '/api/manga/%32%30', '/api/MANGA/20', '/api/manga/20/chapters',
    '/api/manga/20/similar', '/api/manga/20/info', '/api/manga/20/offline-package', '/api/manga/20/gallery',
    '/api/manga/20x/gallery', '/api/manga/20/reading-lists', '/api/manga/20/thumbnail-options',
    '/api/progress/20', '/api/chapters/200', '/api/chapters/200/pages',
  ];
  const COVER   = '/thumbnails/14/20.webp';
  const GALLERY = '/thumbnails/gallery/d0/2000_0.webp';
  const IMAGES  = ['/api/pages/2000/image', '/api/pages/2000/thumb', COVER, '/thumbnails/14/%32%30.webp', '/thumbnails/x%2F..%2F14/20.webp', GALLERY];

  // The secret page's dimensions are never known, so a report always counts.
  const reportDims = async user => {
    const db = require('better-sqlite3')(env.DB_PATH);
    db.prepare('UPDATE pages SET width = NULL, height = NULL WHERE id = 2000').run();
    db.close();
    return call('POST', '/api/pages/dims', { user, body: { dims: [{ page_id: 2000, width: 20, height: 30 }] } });
  };

  const canSee = async (user, label) => {
    assert.equal((await reportDims(user)).data.updated, 1, `${label}: page dimensions`);
    assert.deepEqual((await get('/api/users/me', { user })).data.hidden_library_ids, [], `${label}: hidden ids`);
    const libs = (await get('/api/libraries', { user })).data.map(l => l.name);
    assert.deepEqual(libs, ['Open', 'Secret'], `${label}: both libraries listed`);
    for (const url of ['/api/library', '/api/home', '/api/gallery/all', '/api/genres', '/api/manga/10/similar']) {
      assert.match((await get(url, { user })).text, /Secret Series|Horror/, `${label}: ${url}`);
    }
    // Home rows name their library so the client can label them.
    const home = (await get('/api/home', { user })).data;
    const ribbons = {
      continue_reading: home.continue_reading, discover_candidates: home.discover_candidates,
      recently_added: home.recently_added, recently_updated: home.recently_updated,
      genres: home.favorite_genres_ribbons.flatMap(g => g.manga),
    };
    for (const [ribbon, rows] of Object.entries(ribbons)) {
      for (const m of rows) assert.equal(m.library_id, m.id / 10, `${label}: ${ribbon} library_id`);
    }
    assert.equal(home.recently_added.length, 2, `${label}: recently added`);
    assert.equal((await get('/api/stats', { user })).data.total_manga, 2, `${label}: stats`);
    assert.deepEqual((await get('/api/library/letters', { user })).data.sort(), ['O', 'S'], `${label}: letters`);
    if (user.listId) {
      assert.equal((await get(`/api/reading-lists/${user.listId}/manga`, { user })).data.length, 1, `${label}: list`);
    }
    for (const url of ['/api/manga/20', '/api/chapters/200/pages']) {
      assert.equal((await get(url, { user })).status, 200, `${label}: ${url}`);
    }
    for (const url of IMAGES) {
      assert.equal((await get(`${url}?u=${user.media_token}`)).status, 200, `${label}: ${url}`);
    }
  };
  const cannotSee = async (user, label) => {
    for (const url of LISTINGS) {
      const r = await get(url, { user });
      assert.equal(r.status, 200, `${label}: ${url} works`);
      assert.doesNotMatch(r.text, /Secret|Horror|\/20\.webp/, `${label}: ${url} leaks`);
    }
    assert.deepEqual((await get('/api/library/letters', { user })).data, ['O'], `${label}: letters`);
    assert.equal((await get('/api/stats', { user })).data.total_manga, 1, `${label}: stats`);
    assert.equal((await get('/api/stats?library_id=2', { user })).status, 404, `${label}: stats by library`);
    assert.equal((await get('/api/reading-lists', { user })).data[0].manga_count, 0, `${label}: list count`);
    assert.deepEqual((await get(`/api/reading-lists/${user.listId}/manga`, { user })).data, [], `${label}: list`);
    for (const url of ITEMS) {
      const r = await get(url, { user });
      assert.equal(r.status, 404, `${label}: ${url} → ${r.status}`);
    }
    // 403, not 404: the offline outbox drops a queued write on 404.
    for (const [method, url, body] of [
      ['PUT', '/api/progress/20', { chapterId: 200, page: 0 }],
      ['PATCH', '/api/progress/20/chapter/200', { completed: true }],
    ]) {
      assert.equal((await call(method, url, { user, body })).status, 403, `${label}: ${method} ${url}`);
    }
    const writes = [
      ['PATCH', '/api/manga/20', { title: 'x' }],
      ['DELETE', '/api/manga/20'],
      ['POST', `/api/reading-lists/${user.listId}/manga`, { manga_id: 20 }],
      ['POST', '/api/manga/20/gallery', { pageId: 2000 }],
      // A page of the secret series as the cover of one they can see.
      ['POST', '/api/manga/10/set-thumbnail', { page_id: 2000 }],
    ];
    for (const [method, url, body] of writes) {
      assert.equal((await call(method, url, { user, body })).status, 404, `${label}: ${method} ${url}`);
    }
    assert.equal((await reportDims(user)).data.updated, 0, `${label}: page dimensions`);
    assert.deepEqual((await get('/api/users/me', { user })).data.hidden_library_ids, [2], `${label}: hidden ids`);
    for (const url of IMAGES) {
      const r = await get(`${url}?u=${user.media_token}`);
      assert.equal(r.status, 404, `${label}: ${url} → ${r.status}`);
      assert.equal(r.headers.get('cache-control'), 'no-store', `${label}: ${url} not cached`);
    }
    // The open library is unaffected.
    assert.equal((await get('/api/manga/10', { user })).status, 200, `${label}: open series`);
    for (const url of ['/api/pages/1000/image', '/api/pages/1000/thumb', '/thumbnails/0a/10.webp']) {
      assert.equal((await get(`${url}?u=${user.media_token}`)).status, 200, `${label}: ${url}`);
    }
  };

  // Off by default: everyone sees everything. Also builds both gallery thumbs
  // and warms every cache with the unrestricted payloads.
  await get('/api/pages/2000/thumb');
  for (const [u, n] of [[owner, 'owner'], [carol, 'carol'], [bob, 'bob'], [dave, 'dave']]) await canSee(u, `open/${n}`);

  // Only the admin can change the setting or the grants.
  const access = id => `/api/admin/libraries/2/access${id ? `/${id}` : ''}`;
  assert.equal((await call('PATCH', '/api/libraries/2', { user: bob, body: { requires_elevated_access: true } })).status, 401);
  assert.equal((await call('PUT', access(bob.user.id), { user: bob, body: { granted: true } })).status, 401);
  assert.equal((await get(access(), { user: owner })).status, 401);
  assert.equal((await get('/api/admin/libraries', { user: owner })).status, 401);

  const patched = await call('PATCH', '/api/libraries/2', { user: owner, admin, body: { requires_elevated_access: true } });
  assert.equal(patched.data.requires_elevated_access, 1);
  assert.equal(patched.data.show_in_all, 1, 'other toggle untouched');

  // Restricted: admins only, with immediate effect despite the warm caches.
  await canSee(owner, 'restricted/owner');
  await canSee(carol, 'restricted/carol');
  await cannotSee(bob, 'restricted/bob');
  await cannotSee(dave, 'restricted/dave');

  // Grant is per account.
  assert.equal((await call('PUT', access(bob.user.id), { admin, body: { granted: true } })).status, 200);
  await canSee(bob, 'granted/bob');
  await cannotSee(dave, 'granted/dave');
  assert.equal((await get('/api/reading-lists', { user: bob })).data[0].manga_count, 1, 'list entry is back');
  assert.ok((await get('/api/progress/20', { user: bob })).data.completed_chapters.includes(200), 'progress is back');
  assert.deepEqual(
    (await get(access(), { admin })).data.map(u => [u.username, u.always, u.granted]),
    [['carol', true, true], ['owner', true, true], ['bob', false, true], ['dave', false, false]],
  );
  assert.equal((await call('PUT', access(carol.user.id), { admin, body: { granted: false } })).status, 400, 'admins cannot be locked out');
  assert.equal((await call('PUT', access(999), { admin, body: { granted: true } })).status, 404);
  assert.equal((await call('PUT', access(dave.user.id), { admin, body: {} })).status, 400);

  // Image requests: no token, a forged token, a login token in the URL, and
  // someone else's signature are all refused.
  const [, bobSig] = bob.media_token.split('.');
  for (const u of ['', '?u=', '?u=1.forged', `?u=${bob.user_token}`, `?u=1.${bobSig}`]) {
    for (const url of IMAGES) assert.equal((await get(url + u)).status, 404, `${url}${u}`);
  }
  // A media token is not a login.
  assert.equal((await get(`/api/manga/20?u=${bob.media_token}`)).status, 401);
  assert.equal((await get(`/api/chapters/200?u=${bob.media_token}`)).status, 401);
  // An expired login reads as one, so queued offline writes are kept.
  assert.equal((await call('PUT', '/api/progress/20', { user: { user_token: 'expired' }, body: { chapterId: 200 } })).status, 401);

  // The admin password manages libraries; it doesn't widen the account's view.
  assert.equal((await get('/api/admin/libraries', { user: dave, admin })).data.length, 2);
  assert.deepEqual((await get('/api/libraries', { user: dave, admin })).data.map(l => l.name), ['Open']);
  assert.equal((await get('/api/manga/20/schedule', { user: dave, admin })).status, 200, 'admin tool on a series');
  // Without a login the admin session browses as the primary account.
  assert.equal((await get('/api/manga/20', { admin })).status, 200);
  assert.equal((await get(`${COVER}?u=${admin.media_token}`)).status, 200);

  // Its media token survives a change of the primary account's password, and
  // sessions from before the token existed can fetch one.
  assert.equal((await get('/api/users/me', { admin })).data.media_token, admin.media_token);
  Object.assign(owner, (await call('PUT', '/api/users/me/password', {
    user: owner, body: { current_password: PASSWORD, new_password: 'password456' },
  })).data);
  assert.equal((await get(`${COVER}?u=${admin.media_token}`)).status, 200);
  assert.equal((await get(`${COVER}?u=admin.${bobSig}`)).status, 404);

  // The browser cache must not serve one account's response to another, or one
  // from before the account's access changed.
  const vary = (await get('/api/library', { user: bob })).headers.get('vary');
  assert.match(vary, /X-User-Token/i);
  assert.match(vary, /X-Library-Access/i);

  // A password change invalidates the old media token.
  const changed = (await call('PUT', '/api/users/me/password', {
    user: bob, body: { current_password: PASSWORD, new_password: 'password456' },
  })).data;
  assert.equal((await get(`${COVER}?u=${bob.media_token}`)).status, 404, 'old media token refused');
  assert.equal((await get(`${COVER}?u=${changed.media_token}`)).status, 200, 'new media token works');
  Object.assign(bob, changed);

  // Backup and restore keep the restriction and the grants.
  const backup = JSON.parse((await get('/api/admin/export-config', { user: owner, admin })).text);
  assert.deepEqual(backup.library_access.map(a => a.username), ['bob']);
  await call('PATCH', '/api/libraries/2', { user: owner, admin, body: { requires_elevated_access: false } });
  await call('PUT', access(bob.user.id), { admin, body: { granted: false } });
  backup.library_access.push({ username: 'stranger', library_path: backup.library_access[0].library_path });
  const imported = (await call('POST', '/api/admin/import-config', { user: owner, admin, body: backup })).data;
  assert.equal(imported.counts.library_access, 1);
  await canSee(bob, 'restored/bob');
  await cannotSee(dave, 'restored/dave');
  // A backup from before the feature leaves the restriction on.
  for (const l of backup.libraries) delete l.requires_elevated_access;
  delete backup.library_access;
  await call('POST', '/api/admin/import-config', { user: owner, admin, body: backup });
  await cannotSee(dave, 'old backup/dave');

  // Revoke, then a disabled account's media token.
  await call('PUT', access(bob.user.id), { admin, body: { granted: false } });
  await cannotSee(bob, 'revoked/bob');
  await call('PUT', access(dave.user.id), { admin, body: { granted: true } });
  assert.equal((await get(`${COVER}?u=${dave.media_token}`)).status, 200);
  await call('PATCH', `/api/admin/users/${dave.user.id}`, { admin, body: { disabled: true } });
  assert.equal((await get(`${COVER}?u=${dave.media_token}`)).status, 404, 'disabled account');

  // Scan progress names the library and series being scanned.
  const scan = async user => (await get('/api/scan/status', { user })).text;
  assert.ok((await scan(owner)).includes('Secret Series'), 'scan status/owner');
  const erin = await register('erin');
  assert.ok(!(await scan(erin)).includes('Secret'), 'scan status/no access');
  await call('PUT', access(erin.user.id), { admin, body: { granted: true } });
  assert.ok((await scan(erin)).includes('Secret Series'), 'scan status/granted');

  // The toggle is applied together with a rename, but not when that is refused.
  const patch = async body => (await call('PATCH', '/api/libraries/2', { admin, body })).status;
  const stored = async () => (await get('/api/admin/libraries', { admin })).data.find(l => l.id === 2);
  assert.equal(await patch({ name: 'Secret 2', requires_elevated_access: false }), 200);
  assert.deepEqual([(await stored()).name, (await stored()).requires_elevated_access], ['Secret 2', 0]);
  const openPath = (await get('/api/admin/libraries', { admin })).data.find(l => l.id === 1).path;
  assert.equal(await patch({ name: 'Secret', path: openPath, requires_elevated_access: true }), 409);
  assert.equal((await stored()).requires_elevated_access, 0);
  assert.equal(await patch({ name: 'Secret', requires_elevated_access: true }), 200);
  assert.deepEqual([(await stored()).name, (await stored()).requires_elevated_access], ['Secret', 1]);
  // A library can be created restricted.
  const made = await call('POST', '/api/libraries', {
    admin, body: { name: 'Third', path: path.join(tmp, 'lib', 'Third'), requires_elevated_access: true },
  });
  assert.equal(made.data.requires_elevated_access, 1);
  assert.equal((await call('DELETE', `/api/libraries/${made.data.id}`, { admin })).status, 200);

  // Turned off again: open to everyone, including requests with no account.
  await call('PATCH', '/api/libraries/2', { user: owner, admin, body: { requires_elevated_access: false } });
  await canSee(bob, 'reopened/bob');
  assert.equal((await get(COVER)).status, 200);

  // Restricted, but with multi-user off everyone is the primary account.
  await call('PATCH', '/api/libraries/2', { user: owner, admin, body: { requires_elevated_access: true } });
  await call('PUT', '/api/admin/security-settings', { admin, body: { multi_user_enabled: false } });
  assert.equal((await get('/api/manga/20')).status, 200);
  assert.equal((await get(COVER)).status, 200);
  // Nobody signed in, so nobody gets the primary account's media token.
  assert.equal((await get('/api/users/me')).data.media_token, null);
}

async function cleanup() {
  if (server && server.exitCode === null) {
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await exited;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

main()
  .then(cleanup)
  .then(() => { console.log('libraryAccess.test.js: ALL PASSED'); process.exit(0); })
  .catch(async err => { console.error(err); await cleanup().catch(() => {}); process.exit(1); });
