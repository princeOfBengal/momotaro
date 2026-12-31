const fs = require('fs');
const path = require('path');
const config = require('../config');
const { CACHE_DIR, cacheFileName } = require('../metadata/cache');
const { shardFor } = require('./thumbnailPaths');

// Deleting a series: its rows, and the covers and saved metadata stored for it
// in the data folder. Every path that removes a series goes through here (the
// delete button, library deletion, and scans that find the folder gone).

// Every cover belonging to a series starts with its id: 5.webp, 5_mal.webp,
// 5_original.webp, 5_ch12.webp, 5_1713200000000.webp.
const COVER_FILE_RE = /^(\d+)(?:_[\w-]+)?\.webp$/;

const METADATA_ID_COLUMNS = {
  anilist:      'anilist_id',
  myanimelist:  'mal_id',
  mangaupdates: 'mangaupdates_id',
  mangabaka:    'mangabaka_id',
  doujinshi:    'doujinshi_id',
};

const BATCH = 200;
const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

function unlinkQuietly(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[Delete] Could not remove ${file}: ${err.message}`);
  }
}

/** File names of the metadata records some series is still linked to. */
function linkedMetadataFiles(db, source) {
  const column = METADATA_ID_COLUMNS[source];
  const ids = db.prepare(`SELECT DISTINCT ${column} FROM manga WHERE ${column} IS NOT NULL`).pluck().all();
  return new Set(ids.map(id => cacheFileName(id).toLowerCase()));
}

/**
 * Delete the database rows of the given series; chapters, pages, progress and
 * the rest follow by cascade. Synchronous, so callers can delete the series
 * folder before anything can rescan it. Returns what removeSeriesFiles needs.
 */
function deleteSeriesRows(db, mangaIds) {
  const select = db.prepare(`SELECT id, ${Object.values(METADATA_ID_COLUMNS).join(', ')} FROM manga WHERE id = ?`);
  const del = db.prepare('DELETE FROM manga WHERE id = ?');
  return db.transaction(() => {
    const rows = mangaIds.map(id => select.get(id)).filter(Boolean);
    for (const row of rows) del.run(row.id);
    return rows;
  })();
}

/**
 * Remove the covers and metadata records left by deleteSeriesRows. A record
 * another series is linked to is kept. Never throws: anything that can't be
 * removed is picked up by the data folder cleanup.
 */
async function removeSeriesFiles(db, deletedRows) {
  const ids = new Set(deletedRows.map(r => r.id));
  for (const shard of new Set(deletedRows.map(r => shardFor(r.id)))) {
    const dir = path.join(config.THUMBNAIL_DIR, shard);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { /* no covers in this shard */ }
    for (const name of names) {
      const m = COVER_FILE_RE.exec(name);
      if (m && ids.has(Number(m[1]))) unlinkQuietly(path.join(dir, name));
    }
    await yieldToEventLoop();
  }

  for (const [source, column] of Object.entries(METADATA_ID_COLUMNS)) {
    const names = [...new Set(deletedRows.filter(r => r[column] != null).map(r => cacheFileName(r[column])))];
    for (let i = 0; i < names.length; i += BATCH) {
      const linked = linkedMetadataFiles(db, source);
      for (const name of names.slice(i, i + BATCH)) {
        if (!linked.has(name.toLowerCase())) unlinkQuietly(path.join(CACHE_DIR, source, name));
      }
      await yieldToEventLoop();
    }
  }
}

module.exports = { COVER_FILE_RE, METADATA_ID_COLUMNS, linkedMetadataFiles, deleteSeriesRows, removeSeriesFiles };
