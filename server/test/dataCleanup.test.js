/**
 * Data folder cleanup (admin/dataCleanup.js): removes what the database no
 * longer uses, keeps everything it does, and never touches foreign files.
 *
 * Run:  node test/dataCleanup.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-cleanup-'));
process.env.DATA_PATH = tmp;
for (const k of ['DB_PATH', 'THUMBNAIL_DIR', 'CBZ_CACHE_DIR', 'DOWNLOADS_DIR']) delete process.env[k];

const { getDb } = require('../src/db/database');
const { thumbnailPath } = require('../src/scanner/thumbnailPaths');
const { cleanupData } = require('../src/admin/dataCleanup');
const { setCached } = require('../src/metadata/cache');

const OLD = new Date(Date.now() - 24 * 60 * 60 * 1000);
const at = (...parts) => path.join(tmp, ...parts);
function write(file, text = 'x', { fresh = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (!fresh) fs.utimesSync(file, OLD, OLD);
}
const cover = (name, text, opts) => write(thumbnailPath(name), text, opts);
const hasCover = name => fs.existsSync(thumbnailPath(name));
function record(source, id) {
  setCached(source, id, { title: String(id) });
  const file = at('metadata-cache', source, `${id}.json`);
  fs.utimesSync(file, OLD, OLD);
  return file;
}
function snapshot(dir = tmp) {
  return fs.readdirSync(dir, { recursive: true }).map(String)
    .filter(n => !n.startsWith('momotaro.db')).sort();
}

(async () => {
  const db = getDb();
  const addManga = (id, cols = {}) => {
    const all = { id, folder_name: `m${id}`, path: `/lib/m${id}`, title: `M${id}`, ...cols };
    const names = Object.keys(all);
    db.prepare(`INSERT INTO manga (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`)
      .run(...Object.values(all));
  };

  // A clean, empty install with no folders at all.
  assert.strictEqual((await cleanupData(db)).total_items, 0);

  // Manga 1: healthy. AniList linked, a manual pick, a generated chapter cover.
  addManga(1, { cover_image: '1.webp', original_cover: '1_original.webp', anilist_cover: '1_anilist.webp',
    anilist_id: 100, doujinshi_id: 'some.slug' });
  db.prepare("INSERT INTO chapters (id, manga_id, folder_name, path, type) VALUES (10, 1, 'c', '/c', 'cbz')").run();
  for (const n of ['1.webp', '1_original.webp', '1_anilist.webp', '1_1713200000000.webp', '1_ch10.webp']) cover(n);
  const addHistory = db.prepare('INSERT INTO thumbnail_history (manga_id, filename) VALUES (?, ?)');
  addHistory.run(1, '1_1713200000000.webp');
  addHistory.run(1, '1_ch10.webp');

  // Leftovers on manga 1.
  cover('1_mal.webp');                                 // link broken: no column names it
  cover('1_ch11.webp'); addHistory.run(1, '1_ch11.webp');   // chapter gone
  addHistory.run(1, '1_1600000000000.webp');           // file gone
  cover('1_mu.webp', 'x', { fresh: true });            // just written, row may follow

  // Manga 2 was deleted.
  cover('2.webp'); cover('2_original.webp');
  // In a shard the server would never look in.
  write(at('thumbnails', '07', '1.webp'));

  // Manga 3: active cover and AniList cover lost, original survives.
  addManga(3, { cover_image: '3.webp', original_cover: '3_original.webp', anilist_cover: '3_anilist.webp', cover_user_set: 1 });
  cover('3_original.webp', 'orig3');
  // Manga 4: every cover lost.
  addManga(4, { cover_image: '4.webp', original_cover: '4_original.webp' });

  // Metadata records: linked, slug with a sanitised filename, unlinked, fresh.
  const linked = record('anilist', 100);
  setCached('doujinshi', 'some.slug', { title: 's' });
  const slug = at('metadata-cache', 'doujinshi', 'some_slug.json');
  fs.utimesSync(slug, OLD, OLD);
  const unlinked = record('anilist', 200);
  const wrongSource = record('myanimelist', 100);
  setCached('mangaupdates', 5, { title: 'being picked right now' });

  // Gallery thumbnail and CBZ cache with no rows; the cache of chapter 10 is live.
  write(at('thumbnails', 'gallery', '09', '9_123.webp'));
  write(at('cbz-cache', '99_123', '0.jpg'));
  write(at('cbz-cache', '10_123', '0.jpg'));

  // AniList list cache: series 100 is linked, 200 is not.
  const addList = db.prepare('INSERT INTO anilist_media_list_cache (user_id, media_id) VALUES (?, ?)');
  addList.run(1, 100); addList.run(1, 200); addList.run(77, 100);

  // Rows orphaned by an outside tool that had foreign keys off.
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT INTO chapters (id, manga_id, folder_name, path, type) VALUES (50, 2, 'c', '/c', 'folder')").run();
  db.prepare("INSERT INTO pages (chapter_id, page_index, filename, path) VALUES (50, 0, 'p', '/p')").run();
  db.prepare('INSERT INTO progress (user_id, manga_id, current_chapter_id, current_page) VALUES (1, 1, 999, 7)').run();
  db.pragma('foreign_keys = ON');

  // Not ours.
  const foreign = [
    at('db-backup', 'momotaro.db'), at('notes.txt'), at('downloads', 'momotaro.apk'),
    at('thumbnails', 'readme.txt'), at('thumbnails', '01', 'custom.png'), at('metadata-cache', 'other', '1.json'),
  ];
  foreign.forEach(f => write(f));

  // Dry run: reports, changes nothing.
  const before = snapshot();
  const rowsBefore = db.prepare('SELECT * FROM manga').all();
  const preview = await cleanupData(db, { dryRun: true });
  assert.deepStrictEqual(snapshot(), before);
  assert.deepStrictEqual(db.prepare('SELECT * FROM manga').all(), rowsBefore);
  assert.strictEqual(db.prepare('SELECT COUNT(*) FROM thumbnail_history').pluck().get(), 4);
  assert.deepStrictEqual(preview.covers, { count: 5, bytes: 5 });
  assert.strictEqual(preview.metadata.count, 2);
  assert.strictEqual(preview.gallery_thumbs.count, 1);
  assert.strictEqual(preview.cbz_cache.count, 1);
  // 2 orphan rows (chapter, progress pointer) + 2 list cache + 2 history
  // + manga 3 (2 covers) + manga 4 (2 covers)
  assert.strictEqual(preview.broken_links, 10);
  assert.deepStrictEqual(preview.other_items, ['db-backup', 'notes.txt']);

  // Real run removes exactly what the preview promised.
  const real = await cleanupData(db);
  assert.deepStrictEqual(real, preview);
  assert.strictEqual(real.errors, 0);

  for (const n of ['1.webp', '1_original.webp', '1_anilist.webp', '1_1713200000000.webp', '1_ch10.webp', '1_mu.webp']) {
    assert.ok(hasCover(n), `${n} should be kept`);
  }
  for (const n of ['1_mal.webp', '1_ch11.webp', '2.webp', '2_original.webp']) {
    assert.ok(!hasCover(n), `${n} should be removed`);
  }
  assert.ok(!fs.existsSync(at('thumbnails', '07', '1.webp')));
  assert.deepStrictEqual(
    db.prepare('SELECT filename FROM thumbnail_history ORDER BY id').pluck().all(),
    ['1_1713200000000.webp', '1_ch10.webp']);

  const m3 = db.prepare('SELECT cover_image, anilist_cover, original_cover, cover_user_set FROM manga WHERE id = 3').get();
  assert.deepStrictEqual(m3, { cover_image: '3.webp', anilist_cover: null, original_cover: '3_original.webp', cover_user_set: 0 });
  assert.strictEqual(fs.readFileSync(thumbnailPath('3.webp'), 'utf8'), 'orig3');
  assert.deepStrictEqual(db.prepare('SELECT cover_image, original_cover FROM manga WHERE id = 4').get(),
    { cover_image: null, original_cover: null });

  assert.ok(fs.existsSync(linked) && fs.existsSync(slug));
  assert.ok(!fs.existsSync(unlinked) && !fs.existsSync(wrongSource));
  assert.ok(fs.existsSync(at('metadata-cache', 'mangaupdates', '5.json')));
  assert.deepStrictEqual(fs.readdirSync(at('cbz-cache')), ['10_123']);
  assert.ok(!fs.existsSync(at('thumbnails', 'gallery', '09', '9_123.webp')));

  assert.deepStrictEqual(db.prepare('SELECT user_id, media_id FROM anilist_media_list_cache').all(), [{ user_id: 1, media_id: 100 }]);
  assert.deepStrictEqual(db.pragma('foreign_key_check'), []);
  assert.deepStrictEqual(db.prepare('SELECT manga_id, current_chapter_id, current_page FROM progress').all(),
    [{ manga_id: 1, current_chapter_id: null, current_page: 7 }], 'reading progress survives');
  foreign.forEach(f => assert.ok(fs.existsSync(f), `${f} should be left alone`));

  // Nothing left for a second run.
  assert.strictEqual((await cleanupData(db)).total_items, 0);

  // Thumbnail folder not mounted: database links are left as they are.
  fs.renameSync(at('thumbnails'), at('thumbnails-away'));
  assert.strictEqual((await cleanupData(db)).total_items, 0);
  assert.strictEqual(db.prepare('SELECT cover_image FROM manga WHERE id = 1').pluck().get(), '1.webp');

  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('dataCleanup: all assertions passed');
})().catch(err => {
  console.error(err);
  try { getDb().close(); } catch { /* already closed */ }
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
});
