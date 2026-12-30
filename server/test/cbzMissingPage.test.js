/**
 * A page that fails to extract must keep its place: its row stays, the pages
 * after it don't shift, and it is tried again when requested.
 *
 * Run with:  node test/cbzMissingPage.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-missing-'));
process.env.DATA_PATH = tmpRoot;
process.env.CBZ_CACHE_DIR = path.join(tmpRoot, 'cbz-cache');
fs.mkdirSync(process.env.CBZ_CACHE_DIR, { recursive: true });

const AdmZip = require('adm-zip');
const express = require('express');
const sharp = require('sharp');
const { getDb } = require('../src/db/database');
const cbzCache = require('../src/scanner/cbzCache');

const PAGE_COUNT = 12;
const BAD = 9; // page index
const cacheName = i => `${String(i + 1).padStart(4, '0')}.jpg`;

(async () => {
  // Every page has its own width, so a shifted page is noticed.
  const images = await Promise.all(Array.from({ length: PAGE_COUNT }, (_, i) =>
    sharp({ create: { width: 20 + i, height: 60, channels: 3, background: 'red' } }).jpeg().toBuffer()));
  const makeCbz = (name) => {
    const zip = new AdmZip();
    images.forEach((b, i) => zip.addFile(`p${String(i + 1).padStart(2, '0')}.jpg`, b));
    const file = path.join(tmpRoot, name);
    zip.writeZip(file);
    return file;
  };
  const blocked = makeCbz('blocked.cbz');
  const damaged = makeCbz('damaged.cbz');
  const bytes = fs.readFileSync(damaged);
  let at = -1;
  for (let i = 0; i <= BAD; i++) at = bytes.indexOf(Buffer.from('PK\x03\x04', 'latin1'), at + 1);
  bytes.writeUInt32LE(0, at); // wreck that page's local header
  fs.writeFileSync(damaged, bytes);

  const db = getDb();
  db.exec("INSERT INTO manga (id, folder_name, path, title) VALUES (1, 'a', '/a', 'A')");
  for (const [id, file] of [[1, blocked], [2, damaged]]) {
    db.prepare("INSERT INTO chapters (id, manga_id, folder_name, path, type) VALUES (?, 1, ?, ?, 'cbz')")
      .run(id, path.basename(file), file);
  }

  const app = express();
  app.use((req, res, next) => { req.user = { id: 1, is_admin: 1 }; next(); });
  app.use('/api', require('../src/routes/pages'));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const get = p => fetch(`http://127.0.0.1:${server.address().port}/api${p}`);
  const list = async (id) => { const r = await get(`/chapters/${id}/pages?fast=1`); assert.strictEqual(r.status, 200); return (await r.json()).data; };
  const rows = id => db.prepare('SELECT id, page_index, path, width FROM pages WHERE chapter_id = ? ORDER BY page_index').all(id);
  const finish = async () => {
    for (let i = 0; i < 500 && cbzCache.stats().in_progress_extractions; i++) await new Promise(r => setTimeout(r, 10));
  };
  const dirOf = id => path.join(process.env.CBZ_CACHE_DIR, fs.readdirSync(process.env.CBZ_CACHE_DIR).find(d => d.startsWith(`${id}_`)));

  // ── A passing error: the page comes back ──
  const mkdir = fs.promises.mkdir;
  fs.promises.mkdir = async (dir, opts) => { // blocks the page before the extraction starts
    await mkdir(dir, opts);
    if (path.basename(dir).startsWith('1_')) await mkdir(path.join(dir, `${cacheName(BAD)}.tmp`));
  };
  await list(1);
  await finish();
  fs.promises.mkdir = mkdir;
  const dir = dirOf(1);
  assert.ok(fs.existsSync(path.join(dir, '.ready')) && !fs.existsSync(path.join(dir, cacheName(BAD))), 'page failed');

  const before = rows(1);
  await list(1);
  assert.deepStrictEqual(rows(1).map(r => [r.id, r.path]), before.map(r => [r.id, r.path]), 'rows unchanged by a reopen');
  assert.strictEqual(rows(1).length, PAGE_COUNT);

  // Thumbnails and covers ask by index: later pages must not shift.
  assert.strictEqual(path.basename(await cbzCache.getCbzPageFile(1, blocked, BAD + 1)), cacheName(BAD + 1));

  fs.rmdirSync(path.join(dir, `${cacheName(BAD)}.tmp`));
  const image = await get(`/pages/${before[BAD].id}/image?fast=1`);
  assert.strictEqual(image.status, 200);
  assert.ok(Buffer.from(await image.arrayBuffer()).equals(images[BAD]), 'the right page is served');
  assert.ok(fs.existsSync(path.join(dir, cacheName(BAD))), 'and is now cached');

  // ── A damaged page: 404, everything else readable ──
  await list(2);
  await finish();
  await list(2);
  const kept = rows(2);
  assert.strictEqual(kept.length, PAGE_COUNT);
  for (let i = 0; i < PAGE_COUNT; i++) {
    const r = await get(`/pages/${kept[i].id}/image?fast=1`);
    const body = Buffer.from(await r.arrayBuffer());
    if (i === BAD) assert.strictEqual(r.status, 404);
    else assert.ok(r.status === 200 && body.equals(images[i]), `page ${i + 1} in its place`);
  }
  await assert.rejects(cbzCache.getCbzPageFile(2, damaged, BAD));
  await assert.rejects(cbzCache.getCbzPageFile(2, damaged, PAGE_COUNT), /out of range/);

  // ── The same in both modes, wherever the damage is ──
  const wreck = (name, bad) => {
    const file = makeCbz(name);
    const data = fs.readFileSync(file);
    let pos = -1;
    for (let i = 0; i < PAGE_COUNT; i++) {
      pos = data.indexOf(Buffer.from('PK\x03\x04', 'latin1'), pos + 1);
      if (bad.includes(i)) data.writeUInt8(0xff, pos + 3); // keeps "PK\x03", so later headers are still found
    }
    fs.writeFileSync(file, data);
    return file;
  };
  let chapterId = 10;
  for (const mode of ['full', 'fast']) {
    for (const bad of [[0], [BAD], [0, 1, 2, 3, 4, 5, 6, 7], [PAGE_COUNT - 1]]) {
      const id = chapterId++;
      const label = `${mode}, pages ${bad} damaged`;
      const file = wreck(`${id}.cbz`, bad);
      db.prepare("INSERT INTO chapters (id, manga_id, folder_name, path, type) VALUES (?, 1, ?, ?, 'cbz')").run(id, `${id}.cbz`, file);
      const q = mode === 'fast' ? '?fast=1' : '';
      for (const visit of ['first open', 'reopened']) {
        const opened = await get(`/chapters/${id}/pages${q}`);
        assert.strictEqual(opened.status, 200, `${label}, ${visit}: opens`);
        const { data } = await opened.json();
        assert.strictEqual(data.length, PAGE_COUNT, `${label}, ${visit}: every page listed`);
        await Promise.all(data.map(async (p, i) => {
          const r = await get(`/pages/${p.id}/image${q}`);
          const body = Buffer.from(await r.arrayBuffer());
          if (bad.includes(i)) assert.strictEqual(r.status, 404, `${label}, ${visit}: page ${i + 1} reported missing`);
          else assert.ok(r.status === 200 && body.equals(images[i]), `${label}, ${visit}: page ${i + 1} (${r.status})`);
        }));
        await finish();
      }
    }
    // Nothing readable at all is still an error.
    const id = chapterId++;
    const none = wreck(`${id}.cbz`, images.map((_, i) => i));
    await assert.rejects(cbzCache.ensureChapterExtracted(id, none, { mode }), /No page could be extracted/);
    await finish();
    assert.ok(!fs.readdirSync(process.env.CBZ_CACHE_DIR).some(d => d.startsWith(`${id}_`)), 'nothing left behind');
  }

  // ── Rows already shifted by the old behaviour are put right ──
  db.prepare('DELETE FROM pages WHERE chapter_id = 2').run();
  const ins = db.prepare('INSERT INTO pages (chapter_id, page_index, filename, path) VALUES (2, ?, ?, ?)');
  Array.from({ length: PAGE_COUNT }, (_, i) => i).filter(i => i !== BAD)
    .forEach((page, i) => ins.run(i, cacheName(page), cacheName(page)));
  await list(2);
  assert.deepStrictEqual(rows(2).map(r => r.path), Array.from({ length: PAGE_COUNT }, (_, i) => cacheName(i)));
  assert.strictEqual(db.prepare('SELECT page_count FROM chapters WHERE id = 2').pluck().get(), PAGE_COUNT);

  server.close();
  db.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('cbzMissingPage.test.js: ALL PASSED');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  try { getDb().close(); fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
