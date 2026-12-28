/**
 * Volume/chapter detection: how names + page counts classify, the SQL and
 * client versions of "is this a volume", scans, the one-time upgrade pass,
 * optimize's renames, and what each kind reports to AniList.
 *
 * Requires a working better-sqlite3 binding:  node test/entryClassifier.test.js
 */

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const express = require('express');
const AdmZip = require('adm-zip');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-classify-'));
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.SCAN_ON_STARTUP = 'false';

const anilist = require('../src/metadata/anilist');
const saves = [];
anilist.saveMediaListEntry = async (token, mediaId, status, progress) => { saves.push({ status, progress }); return {}; };

const { classifyEntries, classifySeries } = require('../src/scanner/entryClassifier');
const { isVolumeSql } = require('../src/utils');
const { getDb } = require('../src/db/database');
const { scanMangaDirectory } = require('../src/scanner/libraryScanner');

// { name: pages } → { name: 'v5' | 'c5' | 'v1c8' | '-' }
function classify(files) {
  const out = {};
  const span = (p, a, b) => (a === null ? '' : `${p}${a}${b === null ? '' : `-${b}`}`);
  for (const [name, v] of classifyEntries(Object.entries(files).map(([name, pages]) => ({ name, pages })))) {
    out[name] = (span('v', v.volume, v.volumeEnd) + span('c', v.chapter, v.chapterEnd)) || '-';
  }
  return out;
}
function check(label, files, expected) { assert.deepStrictEqual(classify(files), expected, label); }

// Explicit names win, whatever the length.
check('explicit', { 'v01.cbz': 20, 'Ch 5.cbz': 300, 'Vol 2 Ch 9.cbz': 200 }, { 'v01.cbz': 'v1', 'Ch 5.cbz': 'c5', 'Vol 2 Ch 9.cbz': 'v2c9' });
// Bare numbers go by length, file by file.
check('bare volumes', { '01.cbz': 180, '02.cbz': 175 }, { '01.cbz': 'v1', '02.cbz': 'v2' });
check('bare chapters', { '01.cbz': 20, '02.cbz': 45 }, { '01.cbz': 'c1', '02.cbz': 'c2' });
check('bare mix', { '01.cbz': 180, '02.cbz': 190, '15.cbz': 20 }, { '01.cbz': 'v1', '02.cbz': 'v2', '15.cbz': 'c15' });
// Ranges are judged per number covered.
check('bare ranges', { '001-008.cbz': 170 }, { '001-008.cbz': 'c1-8' });
check('bare volume range', { '01-02.cbz': 360 }, { '01-02.cbz': 'v1-2' });
// In-between and unknown lengths follow their siblings, else stay chapters.
check('thin volume', { '01.cbz': 180, '02.cbz': 95, '03.cbz': 0 }, { '01.cbz': 'v1', '02.cbz': 'v2', '03.cbz': 'v3' });
check('long chapter', { '01.cbz': 40, '02.cbz': 95, '03.cbz': 0 }, { '01.cbz': 'c1', '02.cbz': 'c2', '03.cbz': 'c3' });
// Webtoons sliced into many images: numbering no volume run could reach.
check('sliced webtoon', { '001.cbz': 130, '300.cbz': 140 }, { '001.cbz': 'c1', '300.cbz': 'c300' });
// A digit in the title isn't a chapter — unless the volume is split up.
check('title digit', { 'Kaiju No. 8 v01.cbz': 200, 'Kaiju No. 8 v02.cbz': 190 }, { 'Kaiju No. 8 v01.cbz': 'v1', 'Kaiju No. 8 v02.cbz': 'v2' });
check('split volume', { 'Vol 1 005.cbz': 130, 'Vol 1 006.cbz': 130 }, { 'Vol 1 005.cbz': 'v1c5', 'Vol 1 006.cbz': 'v1c6' });
check('unnumbered', { 'Artbook.cbz': 200 }, { 'Artbook.cbz': '-' });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
function writeCbz(dest, pages) {
  const zip = new AdmZip();
  for (let i = 0; i < pages; i++) zip.addFile(`${String(i).padStart(4, '0')}.png`, PNG);
  zip.writeZip(dest);
}
async function until(cond, what) {
  for (let i = 0; i < 200; i++) { if (await cond()) return; await new Promise(r => setTimeout(r, 25)); }
  throw new Error('timed out: ' + what);
}

async function main() {
  const db = getDb();
  const dir = path.join(tmp, 'lib', 'Series');
  fs.mkdirSync(dir, { recursive: true });
  const files = { '01.cbz': 120, '02.cbz': 125, '15.cbz': 5, 'Vol 3 Ch 16.cbz': 5, 'Vol 4 Ch 20-27.cbz': 120 };
  for (const [name, pages] of Object.entries(files)) writeCbz(path.join(dir, name), pages);

  const row = (name) => db.prepare('SELECT * FROM chapters WHERE folder_name = ?').get(name);
  const axes = (name) => { const r = row(name); return [r.volume, r.number]; };
  await scanMangaDirectory(dir, 'Series', null);
  const mangaId = row('01.cbz').manga_id;
  assert.deepEqual([axes('01.cbz'), axes('15.cbz'), axes('Vol 3 Ch 16.cbz')], [[1, null], [null, 15], [3, 16]]);

  // Rescans keep the verdict and the row ids; nothing left to change.
  const id01 = row('01.cbz').id;
  await scanMangaDirectory(dir, 'Series', null);
  assert.deepEqual([row('01.cbz').id, axes('01.cbz')], [id01, [1, null]]);
  assert.equal(classifySeries(db, mangaId), 0);

  // Swapping a detected volume's file for another format isn't a new chapter.
  db.prepare('UPDATE manga SET created_at = created_at - 200000, chapters_added_at = NULL WHERE id = ?').run(mangaId);
  fs.renameSync(path.join(dir, '02.cbz'), path.join(dir, '02.zip'));
  await scanMangaDirectory(dir, 'Series', null);
  const addedAt = () => db.prepare('SELECT chapters_added_at FROM manga WHERE id = ?').pluck().get(mangaId);
  assert.equal(addedAt(), null, 'renamed volume not reported as new');
  assert.deepEqual(axes('02.zip'), [2, null]);

  // SQL and client agree on every row.
  const { isVolumeEntry, countEntries, formatEntryCounts, entryNoun } =
    await import(pathToFileURL(path.join(__dirname, '../../client/src/utils/format.js')).href);
  const rows = db.prepare(`SELECT c.*, ${isVolumeSql('c')} AS is_volume FROM chapters c`).all();
  for (const r of rows) assert.equal(isVolumeEntry(r), r.is_volume === 1, r.folder_name);
  assert.deepEqual(countEntries(rows), { volumes: 3, chapters: 2 });
  assert.equal(formatEntryCounts({ volumes: 3, chapters: 2 }), '3 volumes · 2 chapters');
  assert.equal(formatEntryCounts({ volumes: 1, chapters: 0 }), '1 volume');
  assert.equal(formatEntryCounts({ volumes: 0, chapters: 0 }), '0 chapters');
  assert.equal(formatEntryCounts({ volumes: 0, chapters: 1 }, { volumes: 3, chapters: 2 }), '0 volumes · 1 chapter');
  assert.equal(entryNoun({ volumes: 3, chapters: 2 }), 'volumes & chapters');

  // ── API ────────────────────────────────────────────────────────────────────
  db.prepare('UPDATE manga SET anilist_id = 111 WHERE id = ?').run(mangaId);
  db.prepare("INSERT INTO user_anilist_sessions (user_id, anilist_token, anilist_user_id, updated_at) VALUES (1, 'T', '5', unixepoch())").run();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 1 }; next(); });
  for (const r of ['progress', 'library', 'optimize']) app.use('/api', require(`../src/routes/${r}`));
  const srv = app.listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}/api`;

  const info = (await (await fetch(`${base}/manga/${mangaId}/info`)).json()).data;
  assert.deepEqual([info.file_count, info.volume_count, info.chapter_count], [5, 3, 2]);
  // Chapters 1-14 are presumably in the volumes; 17-19 are a real gap.
  assert.deepEqual(info.missing_chapters.numbers, [17, 18, 19]);

  // AniList: each file reports on its own axis.
  const read = async (name) => {
    const n = saves.length;
    db.prepare('DELETE FROM progress').run();
    await fetch(`${base}/progress/${mangaId}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapterId: row(name).id, markChapterComplete: true }),
    });
    await until(() => saves.length > n, 'AniList sync');
    return saves.at(-1).progress;
  };
  assert.deepEqual(await read('01.cbz'), { volumes: 1 }, 'volume file');
  assert.deepEqual(await read('15.cbz'), { chapters: 15 }, 'chapter file');
  assert.deepEqual(await read('Vol 3 Ch 16.cbz'), { chapters: 16 }, 'a chapter does not finish its volume');
  assert.deepEqual(await read('Vol 4 Ch 20-27.cbz'), { chapters: 27, volumes: 4 }, 'whole volume listing its chapters');

  // Optimize names files the way they were detected, keeps read-state, and
  // won't treat a guessed volume as a copy of a named one.
  writeCbz(path.join(dir, 'Vol 2.cbz'), 3);
  await read('01.cbz');
  await fetch(`${base}/manga/${mangaId}/optimize`, { method: 'POST' });
  let st;
  await until(async () => {
    st = (await (await fetch(`${base}/manga/${mangaId}/optimize/status`)).json()).data;
    return st.status !== 'running';
  }, 'optimize');
  assert.equal(st.status, 'done', JSON.stringify(st));
  assert.deepEqual(st.result.duplicatesRemoved, []);
  assert.deepEqual(fs.readdirSync(dir).sort(),
    ['02.zip', 'Ch 15.cbz', 'Vol 1.cbz', 'Vol 2.cbz', 'Vol 3 Ch 16.cbz', 'Vol 4 Ch 20-27.cbz'].sort());
  assert.deepEqual(JSON.parse(db.prepare('SELECT completed_chapters FROM progress').pluck().get()), [row('Vol 1.cbz').id]);
  srv.close();

  // ── Upgrade: rows from before detection are fixed once, without a scan ─────
  db.prepare("UPDATE chapters SET number = 2, volume = NULL WHERE folder_name = '02.zip'").run();
  db.prepare("DELETE FROM settings WHERE key = 'volume_detection_migrated'").run();
  db.close();
  const code = `const db = require('./src/db/database').getDb();
    const r = db.prepare("SELECT number, volume FROM chapters WHERE folder_name = '02.zip'").get();
    process.stdout.write('ROW' + JSON.stringify(r)); process.exit(0);`;
  const out = require('child_process').execFileSync(process.execPath, ['-e', code], { cwd: path.join(__dirname, '..'), env: process.env }).toString();
  assert.ok(out.includes('ROW{"number":null,"volume":2}'), out);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('entryClassifier.test.js: ALL PASSED');
  process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
