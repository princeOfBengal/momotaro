const fs = require('fs');
const path = require('path');
const config = require('../config');
const { CACHE_DIR } = require('../metadata/cache');
const { shardFor, thumbnailPath } = require('../scanner/thumbnailPaths');
const { listOrphanGalleryThumbs } = require('../scanner/galleryThumbs');
const { COVER_PRIORITY_FIELDS, reinforceActiveCover } = require('../scanner/coverResolver');
const { COVER_FILE_RE, METADATA_ID_COLUMNS, linkedMetadataFiles } = require('../scanner/seriesFiles');
const cbzCache = require('../scanner/cbzCache');

// Removes everything under the data folder that the database no longer uses,
// and database rows that point at something that no longer exists.
//
// Only files whose name and location match what the server itself writes are
// ever deleted. Anything else in the data folder (a manual database backup,
// say) is reported in `other_items` and left alone.
//
// Series whose library folder is missing are not touched: pruning those is the
// scanner's job, and a disconnected drive must not cost anyone their progress.

// Covers and metadata records are written to disk just before the row that
// points at them, and search results are cached while the user is still picking
// one, so a file this new may be about to be used.
const MIN_AGE_MS = 10 * 60 * 1000;

const BATCH = 200;
const GENERATED_COVER_RE = /^\d+_ch(\d+)\.webp$/;

const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

function readDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

// Only a definite "not there" counts: a permission or I/O error must not be
// mistaken for a missing file.
function isMissing(file) {
  try { fs.statSync(file); return false; } catch (err) { return err.code === 'ENOENT'; }
}

/** Delete `file` (or just measure it on a dry run) and add it to `bucket`. */
function removeFile(file, bucket, ctx, { minAgeMs = 0 } = {}) {
  try {
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs < minAgeMs) return;
    if (!ctx.dryRun) fs.unlinkSync(file);
    bucket.count++;
    bucket.bytes += stat.size;
  } catch (err) {
    if (err.code === 'ENOENT') return;
    ctx.errors++;
    console.warn(`[Cleanup] Could not remove ${file}: ${err.message}`);
  }
}

function coverShards() {
  return readDir(config.THUMBNAIL_DIR)
    .filter(e => e.isDirectory() && /^[0-9a-f]{2}$/.test(e.name))
    .map(e => e.name);
}

// Rows whose foreign key points at a deleted parent. The server always runs
// with foreign keys on, so these only come from edits made by other tools.
// Applies whatever the schema says should have happened on delete.
async function cleanForeignKeys(db, ctx) {
  let count = 0;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
  for (const table of tables) {
    const keys = db.pragma(`foreign_key_list("${table}")`);
    if (keys.length === 0) continue;
    const broken = db.pragma(`foreign_key_check("${table}")`);
    for (const key of keys) {
      const hits = broken.filter(b => b.fkid === key.id).length;
      if (hits === 0 || !['CASCADE', 'SET NULL'].includes(key.on_delete)) continue;
      count += hits;
      if (ctx.dryRun) continue;
      const where = `"${key.from}" IS NOT NULL
        AND "${key.from}" NOT IN (SELECT "${key.to}" FROM "${key.table}")`;
      db.prepare(key.on_delete === 'CASCADE'
        ? `DELETE FROM "${table}" WHERE ${where}`
        : `UPDATE "${table}" SET "${key.from}" = NULL WHERE ${where}`).run();
    }
    await yieldToEventLoop();
  }
  return count;
}

// AniList list entries cached for a series no manga is linked to any more, or
// for a deleted user (the table has no foreign keys).
function cleanAniListCache(db, ctx) {
  const where = `
    media_id NOT IN (SELECT anilist_id FROM manga WHERE anilist_id IS NOT NULL)
    OR user_id NOT IN (SELECT id FROM users)`;
  if (ctx.dryRun) {
    return db.prepare(`SELECT COUNT(*) FROM anilist_media_list_cache WHERE ${where}`).pluck().get();
  }
  return db.prepare(`DELETE FROM anilist_media_list_cache WHERE ${where}`).run().changes;
}

// Saved-thumbnail entries whose image is gone, or that were generated from a
// chapter that has since been removed.
async function cleanThumbnailHistory(db, ctx) {
  const chapterExists = db.prepare('SELECT 1 FROM chapters WHERE id = ? AND manga_id = ?');
  const del = db.prepare('DELETE FROM thumbnail_history WHERE id = ?');
  // Rows of a deleted manga were already handled by cleanForeignKeys.
  const rows = db.prepare(
    'SELECT id, manga_id, filename FROM thumbnail_history WHERE manga_id IN (SELECT id FROM manga)'
  ).all();
  let count = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const generated = GENERATED_COVER_RE.exec(row.filename);
    const deadChapter = generated && !chapterExists.get(Number(generated[1]), row.manga_id);
    if (deadChapter || isMissing(thumbnailPath(row.filename))) {
      if (!ctx.dryRun) del.run(row.id);
      count++;
    }
    if (i % BATCH === BATCH - 1) await yieldToEventLoop();
  }
  return count;
}

// Cover columns naming a file that is gone. A missing active cover is rebuilt
// from the best cover still on disk; with none left it is cleared, so the UI
// shows its placeholder and the next scan generates a new one.
async function repairCoverLinks(db, ctx) {
  const select = db.prepare(
    `SELECT id, cover_image, ${COVER_PRIORITY_FIELDS.join(', ')} FROM manga WHERE id = ?`
  );
  const ids = db.prepare('SELECT id FROM manga').pluck().all();
  let count = 0;
  for (let i = 0; i < ids.length; i++) {
    const row = select.get(ids[i]);
    if (row) {
      const broken = COVER_PRIORITY_FIELDS.filter(f => row[f] && isMissing(thumbnailPath(row[f])));
      const activeMissing = row.cover_image && isMissing(thumbnailPath(row.cover_image));
      count += broken.length + (activeMissing ? 1 : 0);
      if (!ctx.dryRun) {
        if (broken.length > 0) {
          db.prepare(`UPDATE manga SET ${broken.map(f => `${f} = NULL`).join(', ')} WHERE id = ?`).run(row.id);
        }
        if (activeMissing && !reinforceActiveCover(db, row.id, { force: true }).changed) {
          db.prepare('UPDATE manga SET cover_image = NULL, cover_user_set = 0 WHERE id = ?').run(row.id);
        }
      }
    }
    if (i % BATCH === BATCH - 1) await yieldToEventLoop();
  }
  return count;
}

async function cleanCovers(db, ctx, bucket, shards) {
  const mangaCovers = db.prepare(
    `SELECT cover_image, ${COVER_PRIORITY_FIELDS.join(', ')} FROM manga WHERE id = ?`
  );
  const inHistory = db.prepare('SELECT 1 FROM thumbnail_history WHERE manga_id = ? AND filename = ?');
  const chapterExists = db.prepare('SELECT 1 FROM chapters WHERE id = ? AND manga_id = ?');

  const isUsed = (name, mangaId) => {
    const row = mangaCovers.get(mangaId);
    if (!row) return false;
    if (name === `${mangaId}.webp` || Object.values(row).includes(name)) return true;
    if (!inHistory.get(mangaId, name)) return false;
    const generated = GENERATED_COVER_RE.exec(name);
    return !generated || !!chapterExists.get(Number(generated[1]), mangaId);
  };

  for (const shard of shards) {
    const dir = path.join(config.THUMBNAIL_DIR, shard);
    // Each file is checked and deleted in the same tick, so nothing can start
    // using it in between.
    for (const e of readDir(dir)) {
      const m = e.isFile() && COVER_FILE_RE.exec(e.name);
      if (!m) continue;
      // A file in the wrong shard can never be found by the server.
      if (shardFor(e.name) === shard && isUsed(e.name, Number(m[1]))) continue;
      removeFile(path.join(dir, e.name), bucket, ctx, { minAgeMs: MIN_AGE_MS });
    }
    await yieldToEventLoop();
  }
}

async function cleanMetadata(db, ctx, bucket) {
  for (const source of Object.keys(METADATA_ID_COLUMNS)) {
    const dir = path.join(CACHE_DIR, source);
    const names = readDir(dir).filter(e => e.isFile() && e.name.endsWith('.json')).map(e => e.name);
    for (let i = 0; i < names.length; i += BATCH) {
      // Re-read per batch so a series linked while this runs keeps its record.
      const used = linkedMetadataFiles(db, source);
      for (const name of names.slice(i, i + BATCH)) {
        if (used.has(name.toLowerCase())) continue;
        removeFile(path.join(dir, name), bucket, ctx, { minAgeMs: MIN_AGE_MS });
      }
      await yieldToEventLoop();
    }
  }
}

/** Top-level entries in the data folder that the server did not put there. */
function listOtherItems() {
  const own = new Set([
    ...['', '-wal', '-shm', '-journal'].map(suffix => config.DB_PATH + suffix),
    config.THUMBNAIL_DIR, config.CBZ_CACHE_DIR, config.DOWNLOADS_DIR, CACHE_DIR,
  ].map(p => path.resolve(p)));
  return readDir(config.DATA_PATH)
    .map(e => e.name)
    .filter(name => !own.has(path.resolve(config.DATA_PATH, name)))
    .sort();
}

/**
 * Clean the data folder. With `dryRun`, changes nothing and returns what a
 * real run would remove. `report(current, total, label)` receives progress.
 */
async function cleanupData(db, { dryRun = false, report = () => {} } = {}) {
  const ctx = { dryRun, errors: 0 };
  const result = {
    covers:         { count: 0, bytes: 0 },
    metadata:       { count: 0, bytes: 0 },
    gallery_thumbs: { count: 0, bytes: 0 },
    cbz_cache:      { count: 0, bytes: 0 },
    broken_links:   0,
  };
  const STEPS = 5;

  report(0, STEPS, 'Checking the database');
  result.broken_links += await cleanForeignKeys(db, ctx);
  result.broken_links += cleanAniListCache(db, ctx);

  report(1, STEPS, 'Checking covers');
  const shards = coverShards();
  // No shard folders at all means the thumbnail folder is empty or not mounted,
  // not that every cover was lost, so leave the database pointing at them.
  if (shards.length > 0) {
    result.broken_links += await cleanThumbnailHistory(db, ctx);
    result.broken_links += await repairCoverLinks(db, ctx);
    await cleanCovers(db, ctx, result.covers, shards);
  }

  report(2, STEPS, 'Checking saved metadata');
  await cleanMetadata(db, ctx, result.metadata);

  report(3, STEPS, 'Checking gallery thumbnails');
  for (const file of listOrphanGalleryThumbs(db)) removeFile(file, result.gallery_thumbs, ctx);
  await yieldToEventLoop();

  report(4, STEPS, 'Checking the CBZ cache');
  const cbz = cbzCache.auditOrphans(db, { dryRun });
  result.cbz_cache = { count: cbz.orphans_removed, bytes: cbz.bytes_freed };

  const files = [result.covers, result.metadata, result.gallery_thumbs, result.cbz_cache];
  result.total_items = files.reduce((n, b) => n + b.count, 0) + result.broken_links;
  result.freed_bytes = files.reduce((n, b) => n + b.bytes, 0);
  result.errors = ctx.errors;
  result.other_items = listOtherItems();
  return result;
}

module.exports = { cleanupData, MIN_AGE_MS };
