/**
 * Deleting a series removes all of its covers and saved metadata, by every
 * route: the delete button, library deletion, and a scan that finds the folder
 * gone. Records shared with another series, and other series' covers, stay.
 *
 * Run:  node test/seriesDeletion.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-delete-'));
process.env.DATA_PATH = path.join(tmp, 'data');
for (const k of ['DB_PATH', 'THUMBNAIL_DIR', 'CBZ_CACHE_DIR', 'DOWNLOADS_DIR']) delete process.env[k];

const express = require('express');
const { getDb } = require('../src/db/database');
const { thumbnailPath, ensureShardDir } = require('../src/scanner/thumbnailPaths');
const { setCached, getCached } = require('../src/metadata/cache');
const { scanLibrary } = require('../src/scanner/libraryScanner');
const { hashPassword } = require('../src/auth/crypto');
const adminSession = require('../src/auth/adminSession');
const libraryRoutes = require('../src/routes/library');

const SUFFIXES = ['', '_original', '_anilist', '_mal', '_ch7', '_1713200000000'];
const covers = id => SUFFIXES.map(s => `${id}${s}.webp`);
const coversLeft = id => covers(id).filter(n => fs.existsSync(thumbnailPath(n)));

(async () => {
  const db = getDb();
  db.prepare("INSERT INTO settings (key, value) VALUES ('admin_password_hash', ?)").run(hashPassword('scratch-pass'));
  const addLibrary = (id) => {
    const dir = path.join(tmp, `lib${id}`);
    fs.mkdirSync(dir, { recursive: true });
    db.prepare('INSERT INTO libraries (id, name, path) VALUES (?, ?, ?)').run(id, `L${id}`, dir);
    return { id, name: `L${id}`, path: dir };
  };
  const addSeries = (id, library, links = {}) => {
    const dir = path.join(library.path, `m${id}`);
    fs.mkdirSync(dir);
    const row = { id, library_id: library.id, folder_name: `m${id}`, path: dir, title: `M${id}`, cover_image: `${id}.webp`, ...links };
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO manga (${cols}) VALUES (${cols.map(() => '?')})`).run(...Object.values(row));
    for (const n of covers(id)) { ensureShardDir(n); fs.writeFileSync(thumbnailPath(n), 'x'); }
    return dir;
  };

  const lib1 = addLibrary(1);
  const lib2 = addLibrary(2);
  // 257 shares shard 01 with 1, and its id starts with neither "1_" nor "1.".
  const dir1 = addSeries(1, lib1, { anilist_id: 100, mal_id: 11, mangabaka_id: 9, doujinshi_id: 'a.slug' });
  addSeries(257, lib1, { anilist_id: 100, mangaupdates_id: 7 });
  const dir3 = addSeries(3, lib1, { mal_id: 33 });
  addSeries(4, lib2, { anilist_id: 400 });
  addSeries(5, lib2, { mangaupdates_id: 7 });
  for (const [s, id] of [['anilist', 100], ['anilist', 400], ['myanimelist', 11], ['myanimelist', 33], ['mangaupdates', 7], ['mangabaka', 9], ['doujinshi', 'a.slug']]) {
    setCached(s, id, { title: 't' });
  }

  const app = express();
  app.use((req, res, next) => { req.user = { id: 1 }; next(); });
  app.use('/api', libraryRoutes);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const del = async (url) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method: 'DELETE', headers: { 'X-Admin-Token': adminSession.createSession() },
    });
    assert.strictEqual(res.status, 200, await res.text());
  };

  // Delete button.
  await del('/api/manga/1');
  assert.deepStrictEqual(coversLeft(1), []);
  assert.ok(!fs.existsSync(dir1));
  assert.strictEqual(getCached('myanimelist', 11), null);
  assert.strictEqual(getCached('mangabaka', 9), null);
  assert.strictEqual(getCached('doujinshi', 'a.slug'), null);
  assert.ok(getCached('anilist', 100), 'series 257 is still linked to this record');
  assert.strictEqual(coversLeft(257).length, SUFFIXES.length);

  // Library deletion. Files go after the response, so wait for them.
  await del('/api/libraries/2');
  for (let i = 0; i < 100 && (coversLeft(4).length || coversLeft(5).length || getCached('anilist', 400)); i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.deepStrictEqual([...coversLeft(4), ...coversLeft(5)], []);
  assert.strictEqual(getCached('anilist', 400), null);
  assert.ok(getCached('mangaupdates', 7), 'series 257 is still linked to this record');
  assert.ok(fs.existsSync(path.join(lib2.path, 'm4')), 'library deletion keeps manga files');

  // Scan finds the folder gone (257's folder is empty, so it is pruned too).
  fs.rmSync(dir3, { recursive: true });
  await scanLibrary(lib1, { force: true });
  assert.strictEqual(db.prepare('SELECT COUNT(*) FROM manga').pluck().get(), 0);
  assert.deepStrictEqual([...coversLeft(3), ...coversLeft(257)], []);
  assert.strictEqual(getCached('myanimelist', 33), null);
  assert.strictEqual(getCached('anilist', 100), null);
  assert.strictEqual(getCached('mangaupdates', 7), null);

  server.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('seriesDeletion: all assertions passed');
  process.exit(0);
})().catch(err => {
  console.error(err);
  try { getDb().close(); } catch { /* already closed */ }
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
});
