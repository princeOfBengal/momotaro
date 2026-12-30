/**
 * A library whose drive is disconnected must keep its series and their reading
 * progress, whether the folder is missing, empty, or lost during the scan.
 *
 * Run with:  node test/libraryDisconnected.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-offline-'));
process.env.DATA_PATH = tmpRoot;

const { getDb } = require('../src/db/database');
const { runFullScan, scanLibrary, scanMangaDirectory, getScanStatus } = require('../src/scanner/libraryScanner');

const root = path.join(tmpRoot, 'nas');
const away = path.join(tmpRoot, 'nas-away');
const addChapter = (series, chapter) => {
  fs.mkdirSync(path.join(root, series, chapter), { recursive: true });
  fs.writeFileSync(path.join(root, series, chapter, '1.jpg'), 'x');
};

(async () => {
  for (const s of ['One', 'Two', 'Three']) { addChapter(s, 'Ch 1'); addChapter(s, 'Ch 2'); }

  const db = getDb();
  db.prepare("INSERT INTO libraries (id, name, path) VALUES (1, 'NAS', ?)").run(root);
  const library = () => db.prepare('SELECT * FROM libraries WHERE id = 1').get();
  const scan = () => scanLibrary(library(), { force: true });
  const counts = () => ['manga', 'chapters', 'progress'].map(t => db.prepare(`SELECT COUNT(*) FROM ${t}`).pluck().get());

  await scan();
  for (const { id } of db.prepare('SELECT id FROM manga').all()) {
    db.prepare('INSERT INTO progress (user_id, manga_id) VALUES (1, ?)').run(id);
  }
  const all = [3, 6, 3];
  assert.deepStrictEqual(counts(), all);

  // Folder missing: repeatedly, by every kind of scan.
  fs.renameSync(root, away);
  await scan();
  assert.match(getScanStatus().lastError, /not found/);
  await runFullScan({ force: false });
  await runFullScan({ force: true });
  assert.deepStrictEqual(counts(), all, 'folder missing');
  assert.ok(!fs.existsSync(root), 'the folder is not created');

  // Refreshing one series from its page.
  await scanMangaDirectory(path.join(root, 'One'), 'One', 1, { source: 'manual refresh' });
  assert.deepStrictEqual(counts(), all, 'single series refreshed');

  // An empty mount point, then one with a stray file.
  fs.mkdirSync(root);
  await scan();
  fs.writeFileSync(path.join(root, 'NOT_MOUNTED'), '');
  await runFullScan({ force: false });
  assert.deepStrictEqual(counts(), all, 'mount point empty');
  await scanMangaDirectory(path.join(root, 'One'), 'One', 1, { source: 'manual refresh' });
  assert.deepStrictEqual(counts(), all, 'single series refreshed on an empty mount point');

  // Back again: the next automatic scan isn't skipped as "unchanged".
  fs.rmSync(root, { recursive: true });
  fs.renameSync(away, root);
  addChapter('Two', 'Ch 3');
  await scan();
  assert.deepStrictEqual(counts(), [3, 7, 3], 'reconnected');

  // Chapters listed but unreadable.
  const statSync = fs.statSync;
  fs.statSync = (p, ...args) => {
    if (String(p).includes('Ch ')) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    return statSync(p, ...args);
  };
  await scan();
  fs.statSync = statSync;
  assert.deepStrictEqual(counts(), [3, 7, 3], 'read errors');

  // Drive lost halfway through the scan.
  const readdirSync = fs.readdirSync;
  fs.readdirSync = (p, ...args) => {
    const out = readdirSync(p, ...args);
    if (p === root && fs.existsSync(root)) { fs.readdirSync = readdirSync; fs.renameSync(root, away); }
    return out;
  };
  await scan();
  fs.readdirSync = readdirSync;
  assert.ok(!fs.existsSync(root));
  assert.deepStrictEqual(counts(), [3, 7, 3], 'lost mid-scan');
  fs.renameSync(away, root);

  // Real deletions still count.
  fs.rmSync(path.join(root, 'One'), { recursive: true });
  fs.rmSync(path.join(root, 'Two', 'Ch 3'), { recursive: true });
  await scan();
  assert.deepStrictEqual(counts(), [2, 4, 2], 'deleted series and chapter');

  db.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('libraryDisconnected.test.js: ALL PASSED');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  try { getDb().close(); fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
