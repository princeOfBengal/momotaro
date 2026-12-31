const express = require('express');
const fs = require('fs');
const path = require('path');
const fetch = require('../fetch');
const sharp = require('sharp');
const { getDb } = require('../db/database');
const { asyncWrapper } = require('../middleware/asyncWrapper');
const { fetchFromAniList, fetchBatchFromAniList, fetchBatchByAniListIds, searchAniList, fetchByAniListId, getMediaListEntry, saveMediaListEntry, ANILIST_MAX_IDS_PER_REQUEST } = require('../metadata/anilist');
const { searchDoujinshi, fetchFromDoujinshi, fetchByDoujinshiSlug } = require('../metadata/doujinshi');
const { fetchFromMAL, searchMAL, fetchByMALId, fetchBatchByMALIds, fetchBatchFromMAL } = require('../metadata/myanimelist');
const {
  fetchFromMangaUpdates, searchMangaUpdates, fetchByMangaUpdatesId,
  fetchBatchByMangaUpdatesIds, fetchBatchFromMangaUpdates,
} = require('../metadata/mangaupdates');
const {
  fetchFromMangaBaka, searchMangaBaka, fetchByMangaBakaId,
  fetchBatchByMangaBakaIds, fetchBatchFromMangaBaka, MB_MAX_IDS_PER_REQUEST,
} = require('../metadata/mangabaka');
const { getCached: getCachedMetadata } = require('../metadata/cache');
const taskRegistry = require('../admin/taskRegistry');
const genresCache = require('../genresCache');
const { hiddenLibraryIds, visibleLibrarySql } = require('../auth/libraryAccess');
const { getUserAniList } = require('./settings');
const { requireAdmin } = require('../middleware/auth');
const { thumbnailPath, ensureShardDir } = require('../scanner/thumbnailPaths');
const { reinforceActiveCover } = require('../scanner/coverResolver');
const { safeJsonParse, getSetting, computeAggregateScore, chapterOrderSql } = require('../utils');
const cbzCache = require('../scanner/cbzCache');
const config = require('../config');

const router = express.Router();

function getToken(db) {
  return getSetting(db, 'anilist_token');
}

function getDoujinshiToken(db) {
  return getSetting(db, 'doujinshi_token');
}

function getMalClientId(db) {
  return getSetting(db, 'mal_client_id');
}

// AniList user-list cache. Hit on every manga-detail page open via
// GET /manga/:id/anilist-status, so we cache the result per (user, media)
// for a short window to keep page browsing from triggering an AniList ping
// each time. Mutations (PATCH .../anilist-progress) refresh the entry and
// invalidate is implicit because we overwrite with the post-mutation value.
const ANILIST_LIST_CACHE_TTL_SECONDS = 5 * 60;

function getCachedListEntry(db, userId, mediaId) {
  if (!userId || !mediaId) return null;
  const row = db.prepare(
    'SELECT entry_json, fetched_at FROM anilist_media_list_cache WHERE user_id = ? AND media_id = ?'
  ).get(userId, mediaId);
  if (!row) return null;
  const ageSeconds = Math.floor(Date.now() / 1000) - row.fetched_at;
  if (ageSeconds > ANILIST_LIST_CACHE_TTL_SECONDS) return null;
  // entry_json === null is a real cached answer ("not on user's list").
  if (row.entry_json === null) return { hit: true, entry: null };
  try {
    return { hit: true, entry: JSON.parse(row.entry_json) };
  } catch {
    return null;
  }
}

function setCachedListEntry(db, userId, mediaId, entry) {
  if (!userId || !mediaId) return;
  db.prepare(`
    INSERT INTO anilist_media_list_cache (user_id, media_id, entry_json, fetched_at)
    VALUES (?, ?, ?, unixepoch())
    ON CONFLICT(user_id, media_id) DO UPDATE SET
      entry_json = excluded.entry_json,
      fetched_at = excluded.fetched_at
  `).run(userId, mediaId, entry === null ? null : JSON.stringify(entry));
}

// Display priority for the metadata fields shown in the UI.
//
//   local > anilist > myanimelist > mangaupdates > mangabaka > doujinshi > none
//
// A manga can be linked to any combination of AniList / MAL / MangaUpdates /
// MangaBaka / Doujinshi simultaneously — adding one linkage never breaks another. The
// displayed metadata source (`metadata_source`) is whichever **currently
// linked** source has the highest priority among the linkages plus any
// local JSON. `metadata_source` is therefore the visible-fields source,
// not a flag that disables other linkages.
const DISPLAY_PRIORITY = {
  none:         -1,
  doujinshi:     0,
  mangabaka:     1,
  mangaupdates:  2,
  myanimelist:   3,
  anilist:       4,
  local:         5,
};

function priorityOf(source) {
  return DISPLAY_PRIORITY[source] ?? -1;
}

/**
 * True when an incoming source should take over the displayed fields.
 * Equal-priority means "refresh in place" (e.g. re-fetching AniList for an
 * AniList-displayed manga rewrites the same fields). Lower-priority leaves
 * displayed fields untouched and only records the linkage.
 */
function shouldOverwriteDisplay(currentSource, incomingSource) {
  return priorityOf(incomingSource) >= priorityOf(currentSource);
}

/**
 * Apply a metadata fetch result to a manga row in a way that:
 *
 *   1. Always preserves any existing linkage IDs from other sources via
 *      COALESCE — establishing a MAL link never clobbers `anilist_id`,
 *      and vice versa. Doujinshi.info's slug is also preserved.
 *   2. Updates only the incoming source's linkage ID with the fetched
 *      value (so re-fetching AniList still rewrites `anilist_id`, even
 *      though it's normally the same number).
 *   3. Overwrites displayed fields (title, description, status, year,
 *      genres, score, author, metadata_source) only when the incoming
 *      source's priority is ≥ current.
 *
 * The cover image is NOT handled here — `fetchAndStoreCover` writes to the
 * source-specific cover column unconditionally, and only swaps the active
 * `cover_image` when this source is the new display source.
 *
 * Returns true when the displayed fields were changed.
 */
function applyMetadataToDb(db, manga, result, source) {
  const overwriteDisplay = shouldOverwriteDisplay(manga.metadata_source, source);

  // Only the incoming source's ID is taken from `result`; the others fall
  // back to whatever the row already had. This is the central anti-clobber
  // invariant for the linkage logic.
  const anilistId      = source === 'anilist'      ? (result.anilist_id      ?? null) : null;
  const malId          = source === 'myanimelist'  ? (result.mal_id          ?? null) : null;
  const muId           = source === 'mangaupdates' ? (result.mangaupdates_id ?? null) : null;
  const mangabakaId    = source === 'mangabaka'    ? (result.mangabaka_id    ?? null) : null;
  const doujinshiId    = source === 'doujinshi'    ? (result.doujinshi_id    ?? null) : null;

  // Per-source ratings are stored independently of which source is displayed
  // — same decoupling as the per-source cover columns. The incoming source's
  // rating always overwrites its own column; the others (and the generic
  // local_score) carry over from the row. `score` is then the average of all
  // non-null per-source ratings, so it stays correct regardless of display
  // priority. Doujinshi has no rating column, so it only triggers a recompute.
  const nextScores = {
    anilist_score:      source === 'anilist'      ? (result.score ?? null) : (manga.anilist_score ?? null),
    mal_score:          source === 'myanimelist'  ? (result.score ?? null) : (manga.mal_score ?? null),
    mangaupdates_score: source === 'mangaupdates' ? (result.score ?? null) : (manga.mangaupdates_score ?? null),
    mangabaka_score:    source === 'mangabaka'    ? (result.score ?? null) : (manga.mangabaka_score ?? null),
    local_score:        manga.local_score ?? null,
  };
  const aggregateScore = computeAggregateScore(nextScores);

  if (overwriteDisplay) {
    db.prepare(`
      UPDATE manga SET
        title              = ?,
        description        = ?,
        status             = ?,
        year               = ?,
        genres             = ?,
        anilist_score      = ?,
        mal_score          = ?,
        mangaupdates_score = ?,
        mangabaka_score    = ?,
        score              = ?,
        author             = ?,
        anilist_id         = COALESCE(?, anilist_id),
        mal_id             = COALESCE(?, mal_id),
        mangaupdates_id    = COALESCE(?, mangaupdates_id),
        mangabaka_id       = COALESCE(?, mangabaka_id),
        doujinshi_id       = COALESCE(?, doujinshi_id),
        metadata_source    = ?,
        updated_at         = unixepoch()
      WHERE id = ?
    `).run(
      result.title,
      result.description,
      result.status,
      result.year,
      JSON.stringify(result.genres ?? []),
      nextScores.anilist_score, nextScores.mal_score, nextScores.mangaupdates_score,
      nextScores.mangabaka_score,
      aggregateScore,
      result.author ?? null,
      anilistId, malId, muId, mangabakaId, doujinshiId,
      source,
      manga.id
    );
  } else {
    db.prepare(`
      UPDATE manga SET
        anilist_score      = ?,
        mal_score          = ?,
        mangaupdates_score = ?,
        mangabaka_score    = ?,
        score              = ?,
        anilist_id         = COALESCE(?, anilist_id),
        mal_id             = COALESCE(?, mal_id),
        mangaupdates_id    = COALESCE(?, mangaupdates_id),
        mangabaka_id       = COALESCE(?, mangabaka_id),
        doujinshi_id       = COALESCE(?, doujinshi_id),
        updated_at         = unixepoch()
      WHERE id = ?
    `).run(
      nextScores.anilist_score, nextScores.mal_score, nextScores.mangaupdates_score,
      nextScores.mangabaka_score,
      aggregateScore,
      anilistId, malId, muId, mangabakaId, doujinshiId, manga.id
    );
  }

  return overwriteDisplay;
}

/**
 * Recompute and persist a manga's average `score` from its current per-source
 * rating columns. Used on paths that change a rating column without going
 * through `applyMetadataToDb` (e.g. breaking a non-displayed source's linkage).
 */
function recomputeAggregateScore(db, mangaId) {
  const row = db.prepare(
    'SELECT anilist_score, mal_score, mangaupdates_score, mangabaka_score, local_score FROM manga WHERE id = ?'
  ).get(mangaId);
  if (!row) return;
  db.prepare('UPDATE manga SET score = ?, updated_at = unixepoch() WHERE id = ?')
    .run(computeAggregateScore(row), mangaId);
}

/**
 * Download a source cover image, resize to thumbnail dimensions, and save
 * it to the thumbnails directory under the source-specific filename.
 *
 * Active-cover assignment is **not** done here — the caller is expected
 * to invoke `reinforceActiveCover()` from coverResolver afterward, which
 * applies the priority order (anilist > mal > mu > mangabaka > doujinshi >
 * original) and respects the per-manga `cover_user_set` flag.
 *
 * source: 'anilist' | 'myanimelist' | 'mangaupdates' | 'mangabaka' | 'doujinshi'
 * Runs best-effort — never throws so metadata apply never fails due to a bad image.
 */
async function fetchAndStoreCover(db, mangaId, coverUrl, source) {
  if (!coverUrl) return;
  try {
    const resp = await fetch(coverUrl);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const buffer = await resp.buffer();

    // Source-specific filename and DB column. Each integrated upstream now
    // has its own slot, so the priority resolver can rank them
    // independently of which one is currently the displayed source.
    const SOURCE_META = {
      anilist:      { suffix: 'anilist', dbField: 'anilist_cover'      },
      myanimelist:  { suffix: 'mal',     dbField: 'mal_cover'          },
      mangaupdates: { suffix: 'mu',      dbField: 'mangaupdates_cover' },
      mangabaka:    { suffix: 'mb',      dbField: 'mangabaka_cover'    },
      doujinshi:    { suffix: 'dj',      dbField: 'doujinshi_cover'    },
    };
    const meta = SOURCE_META[source];
    if (!meta) {
      console.warn(`[Metadata] fetchAndStoreCover called with unknown source "${source}"`);
      return;
    }
    const savedName = `${mangaId}_${meta.suffix}.webp`;
    ensureShardDir(savedName);
    const savedPath = thumbnailPath(savedName);

    await sharp(buffer)
      .resize(300, 430, { fit: 'cover', position: 'top' })
      .webp({ quality: 85 })
      .toFile(savedPath);

    db.prepare(`UPDATE manga SET ${meta.dbField} = ? WHERE id = ?`)
      .run(savedName, mangaId);

    console.log(`[Metadata] Cover saved for manga ${mangaId} (${source})`);
  } catch (err) {
    console.warn(`[Metadata] Could not fetch cover for manga ${mangaId}: ${err.message}`);
  }
}

// Apply metadata and cover for a single manga. Three concerns, kept
// independent on purpose:
//
//   1. **Display fields** (title / description / status / year / genres /
//      score / author / metadata_source) are overwritten only when the
//      incoming source's display priority ≥ the current displayed source.
//      This is `becameDisplay` — same semantics as before.
//
//   2. **Linkage IDs** (anilist_id / mal_id / mangaupdates_id /
//      mangabaka_id / doujinshi_id) are preserved via COALESCE on every write so adding
//      a new linkage never clobbers another.
//
//   3. **Active cover** is decoupled from display source. The fetched
//      image always lands in its source-specific column (anilist_cover,
//      mal_cover, mangaupdates_cover, mangabaka_cover, doujinshi_cover); then
//      `reinforceActiveCover` decides whether the visible
//      `<mangaId>.webp` should be re-pointed at it based on:
//        • the global priority (anilist > mal > mu > mangabaka > doujinshi >
//          original), and
//        • the per-manga `cover_user_set` flag (a manual user pick wins).
//      So a fresh MAL apply on an AniList-covered manga downloads the
//      MAL cover for the Thumbnail Picker but leaves the visible cover
//      on AniList — even if the user later breaks the AniList linkage,
//      the next reinforce will fall through to MAL.
async function applyMetadataToManga(db, manga, result, source) {
  const becameDisplay = applyMetadataToDb(db, manga, result, source);
  await fetchAndStoreCover(db, manga.id, result.cover_url, source);
  reinforceActiveCover(db, manga.id);
  return { becameDisplay };
}

// Re-populate displayed metadata from the next-priority linked source after
// the currently-displayed one was just broken. Used by the reset-metadata
// route below and the scan-end priority enforcement pass.
//
// Walks third-party linkages in display priority (anilist > mal >
// mangaupdates > mangabaka > doujinshi), skipping the broken source and any whose ID
// column is already NULL. For each candidate it tries the on-disk
// per-source metadata cache first (populated whenever any fetch-by-id call
// runs against that source) and only falls back to a live upstream fetch
// when there's no cached record. This is what lets a fallback complete
// without a network round-trip whenever the user has previously linked the
// manga to that source: the normalized record we wrote at apply time is
// still on disk under data/metadata-cache/<source>/<id>.json.
//
// `applyMetadataToManga` overwrites display fields because the freshly-
// reset row has metadata_source='none', which has the lowest priority.
//
// Local metadata is intentionally not handled here: at apply time, local
// (highest priority) outranks every third-party source, so the only way for the
// displayed source to be a third party is for `metadata.json` to not exist.
// If a user later drops a `metadata.json` it will be picked up by the next
// scan; nothing to read at reset time.
//
// Returns the source name that was applied, or null when no fallback was
// possible. Best-effort — never throws so the reset still completes if the
// upstream is unreachable; the caller has already committed the SQL reset
// and the manga lands at metadata_source='none' if every fetch fails.
async function applyFallbackMetadata(db, mangaId, brokenSource) {
  const fresh = db.prepare('SELECT * FROM manga WHERE id = ?').get(mangaId);
  if (!fresh) return null;

  const candidates = [
    {
      source: 'anilist',
      id: fresh.anilist_id,
      cacheKey: () => Number(fresh.anilist_id),
      networkFetch: () => fetchByAniListId(Number(fresh.anilist_id), getToken(db)),
    },
    {
      source: 'myanimelist',
      id: fresh.mal_id,
      cacheKey: () => Number(fresh.mal_id),
      networkFetch: () => {
        const clientId = getMalClientId(db);
        // Without a configured Client ID we can't talk to MAL at all; skip
        // rather than throw, so the loop tries the next candidate.
        if (!clientId) return null;
        return fetchByMALId(Number(fresh.mal_id), clientId);
      },
    },
    {
      source: 'mangaupdates',
      id: fresh.mangaupdates_id,
      cacheKey: () => Number(fresh.mangaupdates_id),
      networkFetch: () => fetchByMangaUpdatesId(Number(fresh.mangaupdates_id)),
    },
    {
      source: 'mangabaka',
      id: fresh.mangabaka_id,
      cacheKey: () => Number(fresh.mangabaka_id),
      networkFetch: () => fetchByMangaBakaId(Number(fresh.mangabaka_id)),
    },
    {
      source: 'doujinshi',
      // doujinshi_id is a slug (TEXT), not an integer — don't Number()-cast it.
      id: fresh.doujinshi_id,
      cacheKey: () => fresh.doujinshi_id,
      networkFetch: () => fetchByDoujinshiSlug(fresh.doujinshi_id, getDoujinshiToken(db)),
    },
  ];

  for (const candidate of candidates) {
    if (candidate.source === brokenSource) continue;
    if (!candidate.id) continue;

    // Cache-first: a successful prior apply for this source wrote the
    // normalized record to disk, so we can flip the display source
    // immediately without a network call.
    let result = getCachedMetadata(candidate.source, candidate.cacheKey());

    if (!result) {
      try {
        result = await candidate.networkFetch();
      } catch (err) {
        console.warn(
          `[FallbackMetadata] Manga ${mangaId}: network fallback to ${candidate.source} failed: ${err.message}`
        );
        continue;
      }
    }

    if (!result) continue;

    await applyMetadataToManga(db, fresh, result, candidate.source);
    const action = brokenSource ? `fell back from ${brokenSource}` : 'enforced priority';
    console.log(`[FallbackMetadata] Manga ${mangaId}: ${action} → ${candidate.source}`);
    return candidate.source;
  }
  return null;
}

// Choose the metadata source a manga *should* be displaying based on its
// current linkages, in display priority order (local > anilist > mal >
// mangaupdates > mangabaka > doujinshi). Returns the source name or null if the manga
// has no linkages at all (in which case no enforcement is needed).
//
// `local` is treated as already-correct: when local metadata.json exists,
// the scanner sets `metadata_source = 'local'` per-manga before this pass
// runs, so any row landing here with metadata_source='local' is in the
// right state regardless of linkages.
function desiredMetadataSource(row) {
  if (row.metadata_source === 'local') return 'local';
  if (row.anilist_id)           return 'anilist';
  if (row.mal_id)               return 'myanimelist';
  if (row.mangaupdates_id)      return 'mangaupdates';
  if (row.mangabaka_id)         return 'mangabaka';
  if (row.doujinshi_id)         return 'doujinshi';
  return null;
}

// Bulk-enforce display priority for every manga in a library. For each row
// where the displayed metadata source isn't the highest-priority remaining
// linkage, re-apply from the on-disk per-source cache (network only as a
// last-resort fallback). Local-metadata manga are skipped — they were
// already set by the scanner. Returns a counter object the caller can log.
//
// This pass is fast in the common steady-state case: one SELECT lists every
// manga in the library, the per-row desired-source check is a few field
// reads, and only manga whose state actually needs to change incur an
// apply. The cache hit path is purely on-disk: applyFallbackMetadata reads
// the cached normalized record, runs the standard apply path (which
// rewrites display fields, copies the source-specific cover into the
// active slot, and re-runs reinforceActiveCover), and returns. No upstream
// pings unless the cache is missing for the chosen source.
async function enforceMetadataPriorityForLibrary(db, libraryId) {
  const rows = db.prepare(`
    SELECT id, metadata_source, anilist_id, mal_id, mangaupdates_id, mangabaka_id, doujinshi_id
    FROM manga
    WHERE library_id = ?
  `).all(libraryId);

  let checked = 0;
  let switched = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of rows) {
    checked++;
    const desired = desiredMetadataSource(row);
    if (!desired || desired === row.metadata_source) {
      skipped++;
      continue;
    }
    try {
      const applied = await applyFallbackMetadata(db, row.id, null);
      if (applied) {
        switched++;
      } else {
        failed++;
      }
    } catch (err) {
      failed++;
      console.warn(`[EnforcePriority] Manga ${row.id} apply failed: ${err.message}`);
    }
  }
  return { checked, switched, skipped, failed };
}

// POST /api/manga/:id/refresh-metadata — auto-fetch by title
router.post('/manga/:id/refresh-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const token = getToken(db);
  // Title cleaning is done inside fetchFromAniList via the shared helper, so
  // we just hand the raw title through.
  const result = await fetchFromAniList(manga.title, token);

  if (!result) {
    return res.json({ found: false, message: 'No match found on AniList for this title.' });
  }

  await applyMetadataToManga(db, manga, result, 'anilist');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({
    found: true,
    data: { ...updated, genres: safeJsonParse(updated.genres, []) },
  });
}));

// GET /api/anilist/search?q=...&page=1 — manual search returning up to 10 results
router.get('/anilist/search', asyncWrapper(async (req, res) => {
  const { q, page = '1' } = req.query;
  if (!q || !q.trim()) return res.status(400).json({ error: 'q parameter is required' });

  const db = getDb();
  const token = getToken(db);
  const results = await searchAniList(q.trim(), token, parseInt(page, 10));

  res.json({ data: results });
}));

// POST /api/manga/:id/apply-metadata — apply a specific AniList entry by ID
router.post('/manga/:id/apply-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const { anilist_id } = req.body;
  if (!anilist_id) return res.status(400).json({ error: 'anilist_id is required' });

  const token = getToken(db);
  const result = await fetchByAniListId(Number(anilist_id), token);

  if (!result) return res.status(404).json({ error: 'Entry not found on AniList' });

  await applyMetadataToManga(db, manga, result, 'anilist');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({
    data: { ...updated, genres: safeJsonParse(updated.genres, []) },
  });
}));

// PATCH /api/manga/:id/anilist-progress — update chapters/volumes/status on AniList
router.patch('/manga/:id/anilist-progress', asyncWrapper(async (req, res) => {
  const db = getDb();

  const userId        = req.user?.id || null;
  const session       = getUserAniList(db, userId);
  const token         = session?.anilist_token   || null;
  const anilistUserId = session?.anilist_user_id || null;
  if (!token || !anilistUserId) return res.status(401).json({ error: 'Not logged in to AniList' });

  const manga = db.prepare('SELECT anilist_id FROM manga WHERE id = ?').get(req.params.id);
  if (!manga)            return res.status(404).json({ error: 'Manga not found' });
  if (!manga.anilist_id) return res.status(400).json({ error: 'Manga has no AniList link' });

  const { chapters, volumes, status, score } = req.body;

  // Build only the fields the caller provided
  const progressArg = {};
  if (chapters !== undefined && chapters !== null) progressArg.chapters = Math.max(0, parseInt(chapters, 10));
  if (volumes  !== undefined && volumes  !== null) progressArg.volumes  = Math.max(0, parseInt(volumes,  10));
  if (score    !== undefined && score    !== null) progressArg.score    = Math.min(10, Math.max(0, parseFloat(score)));

  // Fetch current entry to preserve existing status when only progress changes.
  // The user-list cache is fine to consult here — if it's fresh, we trust it.
  let existing;
  const cached = getCachedListEntry(db, userId, manga.anilist_id);
  if (cached) {
    existing = cached.entry;
  } else {
    existing = await getMediaListEntry(token, anilistUserId, manga.anilist_id).catch(() => null);
    setCachedListEntry(db, userId, manga.anilist_id, existing);
  }
  const resolvedStatus = status || existing?.status || 'CURRENT';

  await saveMediaListEntry(token, manga.anilist_id, resolvedStatus, progressArg);

  // Re-fetch fresh entry to return to client; refresh the cache with the new value.
  const updated = await getMediaListEntry(token, anilistUserId, manga.anilist_id).catch(() => null);
  setCachedListEntry(db, userId, manga.anilist_id, updated);
  res.json({ data: { entry: updated } });
}));

// GET /api/doujinshi/search?q=...&page=1 — manual search returning up to 10 results
router.get('/doujinshi/search', asyncWrapper(async (req, res) => {
  const { q, page = '1' } = req.query;
  if (!q || !q.trim()) return res.status(400).json({ error: 'q parameter is required' });

  const db = getDb();
  const token = getDoujinshiToken(db);
  const results = await searchDoujinshi(q.trim(), token, parseInt(page, 10));

  res.json({ data: results });
}));

// POST /api/manga/:id/apply-doujinshi-metadata — apply a specific doujinshi entry by slug
router.post('/manga/:id/apply-doujinshi-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const { slug } = req.body;
  if (!slug) return res.status(400).json({ error: 'slug is required' });

  const token = getDoujinshiToken(db);
  const result = await fetchByDoujinshiSlug(slug, token);

  if (!result) return res.status(404).json({ error: 'Entry not found on Doujinshi.info' });

  await applyMetadataToManga(db, manga, result, 'doujinshi');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({
    data: { ...updated, genres: safeJsonParse(updated.genres, []) },
  });
}));

// POST /api/manga/:id/refresh-doujinshi-metadata — auto-fetch by title from Doujinshi.info
router.post('/manga/:id/refresh-doujinshi-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const token = getDoujinshiToken(db);
  const cleanTitle = manga.title.replace(/\s*\(.*?\)\s*/g, ' ').trim();
  const result = await fetchFromDoujinshi(cleanTitle, token);

  if (!result) {
    return res.json({ found: false, message: 'No match found on Doujinshi.info for this title.' });
  }

  await applyMetadataToManga(db, manga, result, 'doujinshi');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({
    found: true,
    data: { ...updated, genres: safeJsonParse(updated.genres, []) },
  });
}));

// GET /api/mal/search?q=...&page=1 — manual MAL search returning up to 10 results
router.get('/mal/search', asyncWrapper(async (req, res) => {
  const { q, page = '1' } = req.query;
  if (!q || !q.trim()) return res.status(400).json({ error: 'q parameter is required' });

  const db = getDb();
  const clientId = getMalClientId(db);
  if (!clientId) return res.status(400).json({ error: 'MyAnimeList Client ID is not configured in Settings.' });

  const results = await searchMAL(q.trim(), clientId, parseInt(page, 10));
  res.json({ data: results });
}));

// POST /api/manga/:id/apply-mal-metadata — apply a specific MAL entry by ID
router.post('/manga/:id/apply-mal-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const { mal_id } = req.body;
  if (!mal_id) return res.status(400).json({ error: 'mal_id is required' });

  const clientId = getMalClientId(db);
  if (!clientId) return res.status(400).json({ error: 'MyAnimeList Client ID is not configured in Settings.' });

  const result = await fetchByMALId(Number(mal_id), clientId);
  if (!result) return res.status(404).json({ error: 'Entry not found on MyAnimeList' });

  await applyMetadataToManga(db, manga, result, 'myanimelist');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({ data: { ...updated, genres: safeJsonParse(updated.genres, []) } });
}));

// POST /api/manga/:id/refresh-mal-metadata — auto-fetch from MAL by title
router.post('/manga/:id/refresh-mal-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const clientId = getMalClientId(db);
  if (!clientId) return res.status(400).json({ error: 'MyAnimeList Client ID is not configured in Settings.' });

  const cleanTitle = manga.title.replace(/\s*\(.*?\)\s*/g, ' ').trim();
  const result = await fetchFromMAL(cleanTitle, clientId);

  if (!result) {
    return res.json({ found: false, message: 'No match found on MyAnimeList for this title.' });
  }

  await applyMetadataToManga(db, manga, result, 'myanimelist');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({
    found: true,
    data: { ...updated, genres: safeJsonParse(updated.genres, []) },
  });
}));

// GET /api/mangaupdates/search?q=...&page=1 — manual MangaUpdates search
// returning up to 10 results. No auth required; the public read endpoints
// don't take a key.
router.get('/mangaupdates/search', asyncWrapper(async (req, res) => {
  const { q, page = '1' } = req.query;
  if (!q || !q.trim()) return res.status(400).json({ error: 'q parameter is required' });

  const results = await searchMangaUpdates(q.trim(), parseInt(page, 10));
  res.json({ data: results });
}));

// POST /api/manga/:id/apply-mangaupdates-metadata — apply a specific
// MangaUpdates entry by series_id (selected via the manual search modal).
router.post('/manga/:id/apply-mangaupdates-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const { mangaupdates_id } = req.body;
  if (!mangaupdates_id) return res.status(400).json({ error: 'mangaupdates_id is required' });

  const result = await fetchByMangaUpdatesId(Number(mangaupdates_id));
  if (!result) return res.status(404).json({ error: 'Entry not found on MangaUpdates' });

  await applyMetadataToManga(db, manga, result, 'mangaupdates');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({ data: { ...updated, genres: safeJsonParse(updated.genres, []) } });
}));

// POST /api/manga/:id/refresh-mangaupdates-metadata — auto-fetch from
// MangaUpdates by title. Returns { found: false } when there's no match.
router.post('/manga/:id/refresh-mangaupdates-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const result = await fetchFromMangaUpdates(manga.title);

  if (!result) {
    return res.json({ found: false, message: 'No match found on MangaUpdates for this title.' });
  }

  await applyMetadataToManga(db, manga, result, 'mangaupdates');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({
    found: true,
    data: { ...updated, genres: safeJsonParse(updated.genres, []) },
  });
}));

// GET /api/mangabaka/search?q=...&page=1 — manual MangaBaka search returning up
// to 10 results. The series endpoints are public, so there is no key to set.
router.get('/mangabaka/search', asyncWrapper(async (req, res) => {
  const { q, page = '1' } = req.query;
  if (!q || !q.trim()) return res.status(400).json({ error: 'q parameter is required' });

  const results = await searchMangaBaka(q.trim(), parseInt(page, 10));
  res.json({ data: results });
}));

// POST /api/manga/:id/apply-mangabaka-metadata — apply a specific MangaBaka
// entry by ID (selected via the manual search modal).
router.post('/manga/:id/apply-mangabaka-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const mangabakaId = Number(req.body.mangabaka_id);
  if (!Number.isInteger(mangabakaId) || mangabakaId <= 0) {
    return res.status(400).json({ error: 'mangabaka_id is required' });
  }

  const result = await fetchByMangaBakaId(mangabakaId);
  if (!result) return res.status(404).json({ error: 'Entry not found on MangaBaka' });

  await applyMetadataToManga(db, manga, result, 'mangabaka');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({ data: { ...updated, genres: safeJsonParse(updated.genres, []) } });
}));

// POST /api/manga/:id/refresh-mangabaka-metadata — auto-fetch from MangaBaka by
// title. Returns { found: false } when there's no match.
router.post('/manga/:id/refresh-mangabaka-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const result = await fetchFromMangaBaka(manga.title);
  if (!result) {
    return res.json({ found: false, message: 'No match found on MangaBaka for this title.' });
  }

  await applyMetadataToManga(db, manga, result, 'mangabaka');

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({
    found: true,
    data: { ...updated, genres: safeJsonParse(updated.genres, []) },
  });
}));

// How many titles go to the provider clients at a time during a bulk pull. The
// DB is written after each chunk, so progress survives a restart. Pacing and
// concurrency live in the clients; ten aliases is a third of AniList's budget
// when it is degraded to 30 req/min.
const SEARCH_CHUNK_SIZE = { anilist: 10, myanimelist: 30, mangaupdates: 30, mangabaka: 10, doujinshi: 10 };
const RATING_CHUNK_SIZE = {
  anilist: ANILIST_MAX_IDS_PER_REQUEST, myanimelist: 30, mangaupdates: 30, mangabaka: MB_MAX_IDS_PER_REQUEST,
};

// Doujinshi.info publishes no ratings, so it has no entry here.
const RATING_COLUMNS = {
  anilist:      { idField: 'anilist_id',      scoreField: 'anilist_score' },
  myanimelist:  { idField: 'mal_id',          scoreField: 'mal_score' },
  mangaupdates: { idField: 'mangaupdates_id', scoreField: 'mangaupdates_score' },
  mangabaka:    { idField: 'mangabaka_id',    scoreField: 'mangabaka_score' },
};

const DOUJINSHI_REQUEST_INTERVAL_MS = 500;

const LINK_FIELDS = {
  anilist:      'anilist_id',
  myanimelist:  'mal_id',
  mangaupdates: 'mangaupdates_id',
  mangabaka:    'mangabaka_id',
  doujinshi:    'doujinshi_id',
};

function chunked(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// Both helpers resolve to one slot per input: a record, null ("no match" /
// "entry no longer exists"), or an Error when that lookup failed.
function searchTitles(db, source, titles) {
  if (source === 'anilist')      return fetchBatchFromAniList(titles, getToken(db));
  if (source === 'myanimelist')  return fetchBatchFromMAL(titles, getMalClientId(db));
  if (source === 'mangaupdates') return fetchBatchFromMangaUpdates(titles);
  if (source === 'mangabaka')    return fetchBatchFromMangaBaka(titles);
  return searchDoujinshiTitles(titles, getDoujinshiToken(db));
}

async function searchDoujinshiTitles(titles, token) {
  const results = [];
  for (const title of titles) {
    results.push(await fetchFromDoujinshi(title, token).catch(err => err));
    await new Promise(resolve => setTimeout(resolve, DOUJINSHI_REQUEST_INTERVAL_MS));
  }
  return results;
}

function fetchLinkedRecords(db, source, ids) {
  if (source === 'anilist')     return fetchBatchByAniListIds(ids, getToken(db));
  if (source === 'myanimelist') return fetchBatchByMALIds(ids, getMalClientId(db));
  if (source === 'mangabaka')   return fetchBatchByMangaBakaIds(ids);
  return fetchBatchByMangaUpdatesIds(ids);
}

/** Run a chunk lookup, turning a whole-request failure into one Error per slot. */
async function lookupChunk(chunk, lookup) {
  try {
    return await lookup();
  } catch (err) {
    return chunk.map(() => err);
  }
}

/**
 * Write a freshly fetched provider rating (null when it has none) and recompute
 * the average. Nothing else on the row changes. Matching on the link as well as
 * the row id drops the rating if the link was broken or changed while the
 * request was in flight. Returns true when the stored value changed.
 */
function updateRating(db, mangaId, { idField, scoreField }, linkId, score) {
  const { changes } = db.prepare(
    `UPDATE manga SET ${scoreField} = ? WHERE id = ? AND ${idField} = ? AND ${scoreField} IS NOT ?`
  ).run(score, mangaId, linkId, score);
  if (changes > 0) recomputeAggregateScore(db, mangaId);
  return changes > 0;
}

/** Refresh the `source` rating of every manga in `linked`. */
async function runBulkMetadataUpdate(db, library, source, linked, report) {
  const tag = `[BulkMetadataUpdate][${source}]`;
  const columns = RATING_COLUMNS[source];
  const { idField } = columns;
  const counters = {
    ratings_checked: 0, // ratings fetched
    ratings_updated: 0, // ...of which the value changed
    errors:          0,
  };

  let done = 0;
  report(done, linked.length);

  for (const chunk of chunked(linked, RATING_CHUNK_SIZE[source])) {
    const records = await lookupChunk(chunk, () =>
      fetchLinkedRecords(db, source, chunk.map(m => Number(m[idField]))));

    chunk.forEach((manga, i) => {
      try {
        const record = records[i];
        if (record instanceof Error) throw record;
        if (!record) throw new Error(`entry ${manga[idField]} no longer exists`);
        counters.ratings_checked++;
        if (updateRating(db, manga.id, columns, manga[idField], record.score)) counters.ratings_updated++;
      } catch (err) {
        counters.errors++;
        console.warn(`${tag} Rating failed for "${manga.title}": ${err.message}`);
      }
    });
    done += chunk.length;
    report(done, linked.length);
  }

  // Ratings pick the genre covers.
  genresCache.invalidate();

  console.log(
    `${tag} Finished for "${library.name}": ` +
    `${counters.ratings_checked} rating(s) checked (${counters.ratings_updated} changed), ` +
    `${counters.errors} error(s).`
  );
  return counters;
}

/** Search `source` by folder name for every manga in `toSearch` and link the matches. */
async function runBulkMetadataPull(db, library, source, toSearch, report) {
  const tag = `[BulkMetadata][${source}]`;
  const counters = {
    applied:  0, // newly linked; now displaying this source
    linked:   0, // newly linked; a higher-priority source still displayed
    no_match: 0,
    errors:   0,
  };

  let done = 0;
  report(done, toSearch.length);

  const markAttempted = db.prepare(
    'UPDATE manga SET last_metadata_fetch_attempt_at = unixepoch() WHERE id = ?'
  );
  for (const chunk of chunked(toSearch, SEARCH_CHUNK_SIZE[source])) {
    const records = await lookupChunk(chunk, () =>
      searchTitles(db, source, chunk.map(m => m.folder_name)));

    for (let i = 0; i < chunk.length; i++) {
      const { id, folder_name: folderName } = chunk[i];
      try {
        const record = records[i];
        if (record instanceof Error) throw record;
        markAttempted.run(id);
        if (!record) {
          counters.no_match++;
          console.log(`${tag} No match: "${folderName}"`);
          continue;
        }
        // The pull can run for minutes, so re-read the row: it may have been
        // deleted, or linked by hand, since the run started.
        const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(id);
        if (!manga || manga[LINK_FIELDS[source]]) continue;

        const { becameDisplay } = await applyMetadataToManga(db, manga, record, source);
        counters[becameDisplay ? 'applied' : 'linked']++;
        console.log(
          `${tag} Matched: "${folderName}" → "${record.title}"` +
          (becameDisplay ? '' : ` [display preserved as ${manga.metadata_source}]`)
        );
      } catch (err) {
        counters.errors++;
        console.warn(`${tag} Failed for "${folderName}": ${err.message}`);
      }
    }
    done += chunk.length;
    report(done, toSearch.length);
  }

  // Newly applied metadata brings new genres, and ratings pick the genre covers.
  genresCache.invalidate();

  console.log(
    `${tag} Finished for "${library.name}": ` +
    `${counters.applied} linked and displayed, ${counters.linked} linked (display preserved), ` +
    `${counters.no_match} no match, ${counters.errors} error(s).`
  );
  return counters;
}

// Pulls and updates share one task slot per library, so they never run side by
// side on the same rows and reset-metadata has a single task to check for.
const BULK_METADATA_TASK = 'bulk-metadata';
const BULK_METADATA_BUSY = 'A bulk metadata pull or update is already running for this library.';

// POST /api/libraries/:id/bulk-metadata — match a library against one provider.
// Body: { source: 'anilist' | 'myanimelist' | 'mangaupdates' | 'mangabaka' |
// 'doujinshi' } (defaults to anilist).
//
// Only manga with no link to `source` are touched: they are searched there by
// folder name. A match is linked alongside any existing links and adds its
// rating to the average; it takes over the displayed fields only when `source`
// has the higher display priority (see applyMetadataToDb).
//
// Responds immediately; the pull runs as a background task.
router.post('/libraries/:id/bulk-metadata', requireAdmin, asyncWrapper(async (req, res) => {
  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(req.params.id);
  if (!library) return res.status(404).json({ error: 'Library not found' });

  const source = Object.hasOwn(SEARCH_CHUNK_SIZE, req.body?.source) ? req.body.source : 'anilist';
  if (source === 'myanimelist' && !getMalClientId(db)) {
    return res.status(400).json({ error: 'MyAnimeList Client ID is not configured in Settings.' });
  }

  const linkField = LINK_FIELDS[source];
  const allManga = db.prepare(
    `SELECT id, folder_name, ${linkField} FROM manga WHERE library_id = ?`
  ).all(library.id);
  const toSearch = allManga.filter(m => !m[linkField]);

  const task = taskRegistry.start(BULK_METADATA_TASK, library.id, (report) =>
    runBulkMetadataPull(db, library, source, toSearch, report));
  if (!task.ok) return res.status(409).json({ error: BULK_METADATA_BUSY });

  console.log(
    `[BulkMetadata][${source}] Starting for "${library.name}": ` +
    `${toSearch.length} of ${allManga.length} to search by folder name.`
  );
  res.json({
    message:   'Bulk metadata pull started',
    total:     allManga.length,
    to_search: toSearch.length,
    source,
  });
}));

// POST /api/libraries/:id/bulk-metadata-update — refresh the ratings of every
// manga already linked to one provider. Body: { source: 'anilist' |
// 'myanimelist' | 'mangaupdates' | 'mangabaka' }.
//
// Fetches by ID, and writes only that provider's rating and the average.
//
// Responds immediately; the update runs as a background task.
router.post('/libraries/:id/bulk-metadata-update', requireAdmin, asyncWrapper(async (req, res) => {
  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(req.params.id);
  if (!library) return res.status(404).json({ error: 'Library not found' });

  const source = req.body?.source;
  if (source === 'doujinshi') {
    return res.status(400).json({ error: 'Doujinshi.info does not provide ratings.' });
  }
  if (!Object.hasOwn(RATING_COLUMNS, source ?? '')) {
    return res.status(400).json({ error: `source must be one of: ${Object.keys(RATING_COLUMNS).join(', ')}` });
  }
  if (source === 'myanimelist' && !getMalClientId(db)) {
    return res.status(400).json({ error: 'MyAnimeList Client ID is not configured in Settings.' });
  }

  const { idField } = RATING_COLUMNS[source];
  const allManga = db.prepare(
    `SELECT id, title, ${idField} FROM manga WHERE library_id = ?`
  ).all(library.id);
  const linked = allManga.filter(m => m[idField]);

  const task = taskRegistry.start(BULK_METADATA_TASK, library.id, (report) =>
    runBulkMetadataUpdate(db, library, source, linked, report));
  if (!task.ok) return res.status(409).json({ error: BULK_METADATA_BUSY });

  console.log(
    `[BulkMetadataUpdate][${source}] Starting for "${library.name}": ` +
    `${linked.length} of ${allManga.length} with a rating to refresh.`
  );
  res.json({
    message:   'Bulk metadata update started',
    total:     allManga.length,
    to_update: linked.length,
    source,
  });
}));

// Build the metadata.json payload from a manga row + optional fetched third-party record.
// When `remote` is provided (local-source manga linked to a third-party), its fields override
// the DB fields so the exported JSON reflects the third-party data rather than the local entry.
function buildExportPayload(manga, remote) {
  const genres = remote?.genres ?? safeJsonParse(manga.genres, []);
  const title           = remote?.title           ?? manga.title;
  const author          = remote?.author          ?? manga.author;
  const description     = remote?.description     ?? manga.description;
  const year            = remote?.year            ?? manga.year;
  // Top-level `score` is always the stored average of every available rating
  // (NOT the single exported source's score), so the importer keeps the same
  // aggregate. The per-source breakdown rides in `ratings` below.
  const score           = manga.score;
  const status          = remote?.status          ?? manga.status;
  const anilist_id      = remote?.anilist_id      ?? manga.anilist_id;
  const mal_id          = remote?.mal_id          ?? manga.mal_id;
  const mangaupdates_id = remote?.mangaupdates_id ?? manga.mangaupdates_id;
  const mangabaka_id    = remote?.mangabaka_id    ?? manga.mangabaka_id;
  const doujinshi_id    = remote?.doujinshi_id    ?? manga.doujinshi_id;
  const metadata_source = remote?.source          ?? manga.metadata_source;

  // Every provider rating the manga has, regardless of which source is being
  // exported — exporting AniList metadata still carries the MAL rating, etc.
  // Read straight off the DB columns, which the apply path keeps authoritative.
  const ratings = {};
  if (manga.anilist_score      != null) ratings.anilist      = manga.anilist_score;
  if (manga.mal_score          != null) ratings.myanimelist  = manga.mal_score;
  if (manga.mangaupdates_score != null) ratings.mangaupdates = manga.mangaupdates_score;
  if (manga.mangabaka_score    != null) ratings.mangabaka    = manga.mangabaka_score;

  return {
    title,
    ...(author      ? { author }      : {}),
    ...(description ? { description } : {}),
    ...(genres && genres.length ? { genres } : {}),
    ...(year   ? { year }   : {}),
    ...(score  ? { score }  : {}),
    ...(Object.keys(ratings).length ? { ratings } : {}),
    ...(status ? { status } : {}),
    ...(anilist_id      ? { anilist_id }      : {}),
    ...(mal_id          ? { mal_id }          : {}),
    ...(mangaupdates_id ? { mangaupdates_id } : {}),
    ...(mangabaka_id    ? { mangabaka_id }    : {}),
    ...(doujinshi_id    ? { doujinshi_id }    : {}),
    metadata_source,
    exported_at: new Date().toISOString(),
  };
}

// Resolve the exportable record for a manga *without ever pinging AniList,
// MAL, MangaUpdates, or MangaBaka*. Order of preference:
//
//   1. The local JSON cache file written every time an upstream fetch
//      succeeded (`data/metadata-cache/<source>/<id>.json`).
//   2. Nothing — the caller will fall through to `buildExportPayload(manga, null)`,
//      which uses whatever fields the DB row already has.
//
// Sources are checked in display priority (anilist > myanimelist >
// mangaupdates > mangabaka) so a manga linked to multiple upstreams exports the
// highest-priority cached record. Doujinshi has no JSON cache; the
// DB-backed fallback covers it.
function loadCachedRemoteForExport(manga) {
  if (manga.anilist_id) {
    const cached = getCachedMetadata('anilist', Number(manga.anilist_id));
    if (cached) return { remote: cached, source: 'anilist' };
  }
  if (manga.mal_id) {
    const cached = getCachedMetadata('myanimelist', Number(manga.mal_id));
    if (cached) return { remote: cached, source: 'myanimelist' };
  }
  if (manga.mangaupdates_id) {
    const cached = getCachedMetadata('mangaupdates', Number(manga.mangaupdates_id));
    if (cached) return { remote: cached, source: 'mangaupdates' };
  }
  if (manga.mangabaka_id) {
    const cached = getCachedMetadata('mangabaka', Number(manga.mangabaka_id));
    if (cached) return { remote: cached, source: 'mangabaka' };
  }
  return null;
}

// POST /api/libraries/:id/export-metadata — write metadata.json to each
// manga folder.
//
// Export NEVER re-pings AniList or MAL. The metadata that was previously
// pulled is what gets exported. Sources, in priority order:
//
//   1. The on-disk JSON cache (`data/metadata-cache/<source>/<id>.json`)
//      written every time the user fetched / refreshed a linkage.
//   2. The manga row itself — used when the manga's `metadata_source`
//      already points at a third-party (so the displayed fields ARE the
//      previously-fetched record), or as a final fallback for rows that
//      pre-date the JSON cache.
//
// Per-manga behaviour:
//   • If a JSON cache file exists for any linkage, write that — even when
//     the manga currently displays local fields. The cache is the canonical
//     "previously pulled" record.
//   • Otherwise, if `metadata_source` is one of the third-party tags or the
//     row carries third-party fields, write the DB-stored fields verbatim.
//   • Otherwise (no link AND `metadata_source` is 'none' or 'local' with
//     no cache), skip — there's nothing third-party to export.
//
// The DB row itself is never touched; only the on-disk sidecar is written.
router.post('/libraries/:id/export-metadata', requireAdmin, asyncWrapper(async (req, res) => {
  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(req.params.id);
  if (!library) return res.status(404).json({ error: 'Library not found' });

  const totalCount = db.prepare('SELECT COUNT(*) AS n FROM manga WHERE library_id = ?').get(library.id).n;
  const allManga   = db.prepare('SELECT * FROM manga WHERE library_id = ?').all(library.id);

  let exported               = 0;
  let exportedLocal          = 0; // local-displayed manga had its sidecar replaced
  let skipped                = 0;
  let writeErrors            = 0;

  for (const manga of allManga) {
    const hasThirdPartyLink = !!(manga.anilist_id || manga.mal_id || manga.mangaupdates_id || manga.mangabaka_id || manga.doujinshi_id);

    // Skip when there is genuinely nothing external to export — neither a
    // linkage nor third-party-sourced fields in the DB.
    if (!hasThirdPartyLink &&
        (manga.metadata_source === 'none' || manga.metadata_source === 'local')) {
      skipped++;
      continue;
    }

    try {
      let payload;
      let usedRemote = false;
      const wasLocalDisplayed = manga.metadata_source === 'local';

      if (hasThirdPartyLink) {
        const cached = loadCachedRemoteForExport(manga);
        if (cached) {
          payload = buildExportPayload(manga, cached.remote);
          usedRemote = true;
        }
      }

      if (!payload) {
        // Fallback: write whatever the DB has. Covers (a) rows whose linkage
        // pre-dates the JSON cache and (b) third-party-sourced rows where
        // the DB already holds the previously-pulled record. We still skip
        // when there is genuinely nothing third-party in the DB.
        if (!hasThirdPartyLink &&
            !['anilist', 'myanimelist', 'mangaupdates', 'mangabaka', 'doujinshi'].includes(manga.metadata_source)) {
          skipped++;
          continue;
        }
        payload = buildExportPayload(manga, null);
      }

      const outPath = path.join(manga.path, 'metadata.json');
      fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
      exported++;
      if (wasLocalDisplayed && usedRemote) exportedLocal++;
    } catch (err) {
      writeErrors++;
      console.warn(`[ExportMetadata] Failed for "${manga.title}": ${err.message}`);
    }
  }

  console.log(
    `[ExportMetadata] "${library.name}": exported ${exported} ` +
    `(${exportedLocal} local-displayed manga had their sidecar replaced with third-party data), ` +
    `skipped ${skipped}, ${writeErrors} write errors. (no upstream pings)`
  );

  res.json({
    data: { total: totalCount, exported, exported_local: exportedLocal, skipped, errors: writeErrors },
  });
}));

// POST /api/manga/:id/export-metadata — write metadata.json for a single
// manga.
//
// Body: { source?: 'anilist' | 'myanimelist' | 'mangaupdates' | 'mangabaka' | 'doujinshi' }
//
// Export NEVER re-pings AniList or MAL. It always reads the previously-pulled
// record — either from the on-disk JSON cache or from the manga row.
//
// • Per-source mode (`source` provided) — emit THAT specific source's
//   previously-pulled record. Lookup order:
//     1. `data/metadata-cache/<source>/<id>.json` (written on every fetch)
//     2. The manga row, if `metadata_source` matches the requested source
//   If neither exists, returns 409 with a hint to refresh that source first.
// • Auto mode (no `source`) — emit whichever upstream record is available
//   in the cache (AniList preferred over MAL), or the DB row if no cache.
//
// In every mode the on-disk `metadata.json` is **always overwritten** —
// `fs.writeFileSync` is unconditional by design. Calling export with the
// file already present replaces it with the freshly-built payload.
router.post('/manga/:id/export-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const { source } = req.body || {};
  const SOURCE_LINK_FIELD = {
    anilist:      'anilist_id',
    myanimelist:  'mal_id',
    mangaupdates: 'mangaupdates_id',
    mangabaka:    'mangabaka_id',
    doujinshi:    'doujinshi_id',
  };

  // ── Per-source export ────────────────────────────────────────────────────
  if (source !== undefined) {
    if (!SOURCE_LINK_FIELD[source]) {
      return res.status(400).json({ error: 'Invalid source' });
    }
    const linkId = manga[SOURCE_LINK_FIELD[source]];
    if (!linkId) {
      return res.status(400).json({
        error: `This manga has no ${source} linkage. Fetch from ${source} first, then export.`,
      });
    }

    // 1. Cache file (every source but doujinshi, which falls through
    //    to the DB).
    let remote = null;
    if (source !== 'doujinshi') {
      const cached = getCachedMetadata(source, Number(linkId));
      if (cached) remote = cached;
    }

    // 2. DB fallback when the manga's displayed source matches the request.
    //    The `manga` row already holds the previously-pulled record in that
    //    case, so we can build the payload directly from it.
    if (!remote && manga.metadata_source === source) {
      const payload = buildExportPayload(manga, null);
      const outPath = path.join(manga.path, 'metadata.json');
      fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
      console.log(
        `[ExportMetadata] Wrote metadata.json for "${manga.title}" ` +
        `(per-source ${source}, from DB; no upstream ping)`
      );
      return res.json({ data: { path: outPath, source } });
    }

    if (!remote) {
      return res.status(409).json({
        error: `No previously-pulled ${source} metadata found for this manga. Refresh the ${source} linkage first; export will not re-ping ${source}.`,
      });
    }

    // Spread `source` into `remote` so buildExportPayload's `remote.source`
    // branch fires — the exported `metadata_source` then reflects the source
    // whose cached record we used, not the manga's currently displayed source.
    const payload = buildExportPayload(manga, { ...remote, source });
    const outPath = path.join(manga.path, 'metadata.json');
    fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');

    console.log(
      `[ExportMetadata] Wrote metadata.json for "${manga.title}" ` +
      `(per-source ${source}, from cache; no upstream ping)`
    );
    return res.json({ data: { path: outPath, source } });
  }

  // ── Auto / priority-ordered export (cache → DB; no upstream) ─────────────
  const hasThirdPartyLink = !!(manga.anilist_id || manga.mal_id || manga.mangaupdates_id || manga.mangabaka_id || manga.doujinshi_id);
  const hasThirdPartyFields = ['anilist', 'myanimelist', 'mangaupdates', 'mangabaka', 'doujinshi'].includes(manga.metadata_source);

  if (!hasThirdPartyLink && !hasThirdPartyFields) {
    return res.status(400).json({ error: 'This manga has no linked metadata to export.' });
  }

  const cached = hasThirdPartyLink ? loadCachedRemoteForExport(manga) : null;
  const remote = cached?.remote || null;

  const payload = buildExportPayload(manga, remote);
  const outPath = path.join(manga.path, 'metadata.json');
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');

  console.log(
    `[ExportMetadata] Wrote metadata.json for "${manga.title}" ` +
    `(source=${manga.metadata_source}${remote ? ` → cache=${cached.source}` : ' → DB only'}; no upstream ping)`
  );
  res.json({ data: { path: outPath } });
}));

// POST /api/manga/:id/reset-metadata — break external linkage and clear sourced metadata fields
// Body: { source?: 'anilist' | 'myanimelist' | 'mangaupdates' | 'mangabaka' | 'doujinshi' }
//   omitted → full reset: clears all IDs, metadata fields, sets metadata_source to 'none'
//   given  → break only that source's linkage:
//            - always NULLs the corresponding *_id (and source cover column, if any)
//            - when metadata_source matches source AND another linked source
//              exists: re-fetches the next-priority remaining source
//              (anilist > mal > mangaupdates > mangabaka > doujinshi) and switches the
//              displayed title/description/cover/etc. to that source.
//            - when metadata_source matches source AND no other linkage
//              exists: clears displayed fields and sets metadata_source to
//              'none'.
//            - when metadata_source is 'local' or another third-party that
//              isn't the one being broken: preserves displayed fields so the
//              active source stays in place.
router.post('/manga/:id/reset-metadata', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const { source } = req.body || {};
  const SOURCE_MAP = {
    anilist:      { idField: 'anilist_id',      coverField: 'anilist_cover',      scoreField: 'anilist_score'      },
    myanimelist:  { idField: 'mal_id',          coverField: 'mal_cover',          scoreField: 'mal_score'          },
    mangaupdates: { idField: 'mangaupdates_id', coverField: 'mangaupdates_cover', scoreField: 'mangaupdates_score' },
    mangabaka:    { idField: 'mangabaka_id',    coverField: 'mangabaka_cover',    scoreField: 'mangabaka_score'    },
    doujinshi:    { idField: 'doujinshi_id',    coverField: 'doujinshi_cover',    scoreField: null                 },
  };

  if (source !== undefined) {
    if (!SOURCE_MAP[source]) return res.status(400).json({ error: 'Invalid source' });
    const { idField, coverField, scoreField } = SOURCE_MAP[source];
    const fullReset = manga.metadata_source === source;

    if (fullReset) {
      // Step 1: NULL the broken source's ID/cover/rating and put the row in
      // the 'none' state. This commits unconditionally so the linkage really
      // is broken even if every fallback fetch below fails. Other sources'
      // rating columns are left intact so the fallback's average can still
      // include them.
      db.prepare(`
        UPDATE manga SET
          ${idField}                     = NULL,
          ${coverField} = NULL,
          ${scoreField ? `${scoreField} = NULL,` : ''}
          metadata_source                = 'none',
          description                    = NULL,
          status                         = NULL,
          year                           = NULL,
          genres                         = NULL,
          score                          = NULL,
          author                         = NULL,
          last_metadata_fetch_attempt_at = NULL,
          updated_at                     = unixepoch()
        WHERE id = ?
      `).run(manga.id);

      // Step 2: try the next-priority remaining linkage. The helper reads
      // the post-reset row, so candidate IDs reflect the NULL we just
      // wrote, and any fetch that succeeds overwrites display fields
      // (and recomputes the average score from the surviving rating
      // columns) because metadata_source='none' has the lowest priority.
      await applyFallbackMetadata(db, manga.id, source);

      // Step 1 left `score` NULL but kept the other sources' rating columns.
      // If the fallback applied, it already recomputed `score`; if it didn't
      // (no other linkage, or the lookup failed), recompute here so a surviving
      // rating column can't leave a chip showing while the sort score is NULL.
      recomputeAggregateScore(db, manga.id);
    } else {
      // Breaking a non-displayed source: drop its linkage/cover/rating, then
      // recompute the average from whatever rating columns survive.
      db.prepare(`
        UPDATE manga SET
          ${idField}                     = NULL,
          ${coverField} = NULL,
          ${scoreField ? `${scoreField} = NULL,` : ''}
          updated_at                     = unixepoch()
        WHERE id = ?
      `).run(manga.id);
      recomputeAggregateScore(db, manga.id);
    }
  } else {
    db.prepare(`
      UPDATE manga SET
        anilist_id                     = NULL,
        mal_id                         = NULL,
        mangaupdates_id                = NULL,
        mangabaka_id                   = NULL,
        doujinshi_id                   = NULL,
        anilist_cover                  = NULL,
        mal_cover                      = NULL,
        mangaupdates_cover             = NULL,
        mangabaka_cover                = NULL,
        doujinshi_cover                = NULL,
        metadata_source                = 'none',
        description                    = NULL,
        status                         = NULL,
        year                           = NULL,
        genres                         = NULL,
        score                          = NULL,
        anilist_score                  = NULL,
        mal_score                      = NULL,
        mangaupdates_score             = NULL,
        mangabaka_score                = NULL,
        local_score                    = NULL,
        author                         = NULL,
        last_metadata_fetch_attempt_at = NULL,
        updated_at                     = unixepoch()
      WHERE id = ?
    `).run(manga.id);
  }

  // The broken source may have supplied the visible cover; fall back to the next
  // one now rather than at the next scan. A cover the user picked is kept.
  reinforceActiveCover(db, manga.id);

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(manga.id);
  res.json({ data: { ...updated, genres: safeJsonParse(updated.genres, []) } });
}));

// POST /api/libraries/:id/reset-metadata — wipe ALL third-party metadata for
// every manga in a library and delete any local metadata JSON sidecars saved
// inside their folders. Per-manga effect mirrors the full-reset branch of
// POST /manga/:id/reset-metadata, repeated for every title in the library.
//
// What gets cleared per manga:
//   • DB columns: every *_id linkage, every sourced field (description,
//     status, year, genres, score, author), metadata_source -> 'none',
//     last_metadata_fetch_attempt_at -> NULL.
//   • Title is reverted to the cleaned folder name (same rule the scanner
//     uses on first ingest), since titles can have been overwritten by a
//     third-party fetch.
//   • Cover: third-party cover-filename pointers (anilist/mal/mangaupdates/
//     mangabaka/doujinshi) are NULLed and `cover_user_set` is reset, then the active
//     thumbnail is rebuilt from `original_cover` (the scanner-generated
//     first-page thumbnail). When `original_cover` is missing, we
//     regenerate from the lowest-numbered chapter's first page on the fly.
//   • On-disk: the metadata-cache files keyed by each linkage id
//     (`data/metadata-cache/<source>/<id>.json`).
//   • Local sidecars: any `metadata.json` / `info.json` / `gallery.json` /
//     `comic.json` / `book.json` at the top of the manga folder, plus any
//     `<image>.<ext>.json` image-sidecar files at that level. We only delete
//     files the local-metadata scanner would itself have picked up — we
//     deliberately do NOT walk into chapter subfolders or wipe unknown JSON.
//
// Files on disk other than the JSON sidecars are not touched. Cover-image
// files for other sources stay on disk (orphaned but harmless).
router.post('/libraries/:id/reset-metadata', requireAdmin, asyncWrapper(async (req, res) => {
  const { cleanTitle } = require('../scanner/libraryScanner');
  const { generateThumbnail } = require('../scanner/thumbnailGenerator');
  const { thumbnailPath: thumbPathFor, ensureShardDir: ensureThumbShard } = require('../scanner/thumbnailPaths');

  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(req.params.id);
  if (!library) return res.status(404).json({ error: 'Library not found' });
  if (taskRegistry.get(BULK_METADATA_TASK, library.id)?.status === 'running') {
    // A pull would re-link titles as fast as they are reset.
    return res.status(409).json({ error: 'A bulk metadata pull or update is running for this library. Try again when it finishes.' });
  }

  const allManga = db.prepare(
    `SELECT id, path, folder_name, original_cover,
            anilist_id, mal_id, mangaupdates_id, mangabaka_id, doujinshi_id
       FROM manga WHERE library_id = ?`
  ).all(library.id);

  const IMAGE_SIDECAR_RE = /\.(jpe?g|png|webp|avif|gif)\.json$/i;
  const EXPLICIT_NAMES = new Set([
    'metadata.json', 'info.json', 'gallery.json', 'comic.json', 'book.json',
  ]);

  const cacheDir = path.join(config.DATA_PATH, 'metadata-cache');
  const cacheTargets = [
    { source: 'anilist',      column: 'anilist_id'      },
    { source: 'myanimelist',  column: 'mal_id'          },
    { source: 'mangaupdates', column: 'mangaupdates_id' },
    { source: 'mangabaka',    column: 'mangabaka_id'    },
    { source: 'doujinshi',    column: 'doujinshi_id'    },
  ];

  let titlesReset        = 0;
  let jsonFilesDeleted   = 0;
  let cacheFilesDeleted  = 0;
  let thumbnailsRebuilt  = 0;
  let thumbnailsRegenerated = 0;

  // The DB update also flips title back to cleanTitle(folder_name) and clears
  // the third-party cover pointers + user-set flag so the cover-resolver below
  // is free to fall back to original_cover.
  const updateStmt = db.prepare(`
    UPDATE manga SET
      title                          = ?,
      anilist_id                     = NULL,
      mal_id                         = NULL,
      mangaupdates_id                = NULL,
      mangabaka_id                   = NULL,
      doujinshi_id                   = NULL,
      anilist_cover                  = NULL,
      mal_cover                      = NULL,
      mangaupdates_cover             = NULL,
      mangabaka_cover                = NULL,
      doujinshi_cover                = NULL,
      cover_user_set                 = 0,
      metadata_source                = 'none',
      description                    = NULL,
      status                         = NULL,
      year                           = NULL,
      genres                         = NULL,
      score                          = NULL,
      anilist_score                  = NULL,
      mal_score                      = NULL,
      mangaupdates_score             = NULL,
      mangabaka_score                = NULL,
      local_score                    = NULL,
      author                         = NULL,
      last_metadata_fetch_attempt_at = NULL,
      updated_at                     = unixepoch()
    WHERE id = ?
  `);

  for (const manga of allManga) {
    // Per-manga JSON sidecars at the top of the folder.
    if (manga.path) {
      let entries = [];
      try { entries = fs.readdirSync(manga.path); } catch { /* unreadable */ }
      for (const name of entries) {
        const lower = name.toLowerCase();
        if (EXPLICIT_NAMES.has(lower) || IMAGE_SIDECAR_RE.test(lower)) {
          try {
            fs.unlinkSync(path.join(manga.path, name));
            jsonFilesDeleted++;
          } catch (err) {
            console.warn(`[ResetMetadata] Failed to delete ${name} in "${manga.path}": ${err.message}`);
          }
        }
      }
    }

    // Per-source metadata-cache files.
    for (const { source, column } of cacheTargets) {
      const id = manga[column];
      if (id === null || id === undefined) continue;
      const file = path.join(cacheDir, source, `${id}.json`);
      try {
        fs.unlinkSync(file);
        cacheFilesDeleted++;
      } catch (err) {
        if (err.code !== 'ENOENT') {
          console.warn(`[ResetMetadata] Failed to delete cache ${source}/${id}.json: ${err.message}`);
        }
      }
    }

    const newTitle = cleanTitle(manga.folder_name || '') || manga.folder_name || 'Untitled';
    updateStmt.run(newTitle, manga.id);
    titlesReset++;

    // Rebuild the active thumbnail. Preferred path: copy from the
    // scanner-generated original. Fallback: regenerate from the lowest-
    // numbered chapter's first page when the original is missing.
    const activeName = `${manga.id}.webp`;
    const activePath = thumbPathFor(activeName);
    let restoredFromOriginal = false;

    if (manga.original_cover) {
      const originalPath = thumbPathFor(manga.original_cover);
      try {
        if (fs.existsSync(originalPath)) {
          ensureThumbShard(activeName);
          fs.copyFileSync(originalPath, activePath);
          restoredFromOriginal = true;
          thumbnailsRebuilt++;
        }
      } catch (err) {
        console.warn(`[ResetMetadata] Failed to restore original cover for manga ${manga.id}: ${err.message}`);
      }
    }

    if (!restoredFromOriginal) {
      // Regenerate from disk: take the first page of the lowest-numbered
      // chapter (folder name fallback when no chapter has a parsed number).
      const firstChapter = db.prepare(`
        SELECT c.id, c.path AS chapter_path, c.type
          FROM chapters c
         WHERE c.manga_id = ?
         ORDER BY ${chapterOrderSql('c')}
         LIMIT 1
      `).get(manga.id);

      if (firstChapter) {
        const firstPage = db.prepare(`
          SELECT path FROM pages WHERE chapter_id = ?
           ORDER BY page_index ASC LIMIT 1
        `).get(firstChapter.id);

        if (firstPage) {
          try {
            const out = await generateThumbnail(
              { type: firstChapter.type, chapterPath: firstChapter.chapter_path, entry: firstPage.path },
              manga.id,
            );
            if (out) {
              // Persist as the new "original" so future resets are cheap.
              const originalName = `${manga.id}_original.webp`;
              try {
                ensureThumbShard(originalName);
                fs.copyFileSync(out, thumbPathFor(originalName));
                db.prepare('UPDATE manga SET original_cover = ? WHERE id = ?')
                  .run(originalName, manga.id);
              } catch (err) {
                console.warn(`[ResetMetadata] Failed to persist new original_cover for manga ${manga.id}: ${err.message}`);
              }
              thumbnailsRegenerated++;
            }
          } catch (err) {
            console.warn(`[ResetMetadata] Thumbnail regen failed for manga ${manga.id}: ${err.message}`);
          }
        }
      }
    }

    db.prepare('UPDATE manga SET cover_image = ?, cover_updated_at = ? WHERE id = ?')
      .run(activeName, Date.now(), manga.id);
  }

  console.log(
    `[ResetMetadata] "${library.name}": reset ${titlesReset} titles, ` +
    `deleted ${jsonFilesDeleted} local JSON sidecar(s), ` +
    `${cacheFilesDeleted} metadata-cache file(s); ` +
    `restored ${thumbnailsRebuilt} thumbnails from original, ` +
    `regenerated ${thumbnailsRegenerated} from first page.`
  );

  res.json({
    data: {
      total: allManga.length,
      titles_reset: titlesReset,
      json_files_deleted: jsonFilesDeleted,
      cache_files_deleted: cacheFilesDeleted,
      thumbnails_restored: thumbnailsRebuilt,
      thumbnails_regenerated: thumbnailsRegenerated,
    },
  });
}));

// Filename helpers — generated chapter covers use a deterministic name so
// re-running Generate Covers is idempotent, and we can split them out from
// manually-saved history entries (which use a timestamp suffix) at read time.
function generatedCoverFilename(mangaId, chapterId) {
  return `${mangaId}_ch${chapterId}.webp`;
}
function isGeneratedCoverFilename(mangaId, filename) {
  return new RegExp(`^${mangaId}_ch\\d+\\.webp$`).test(filename);
}

function chapterLabel(ch) {
  if (ch.volume !== null && ch.number !== null) return `Vol.${ch.volume} Ch.${ch.number}`;
  if (ch.volume !== null) return `Vol.${ch.volume}`;
  if (ch.number !== null) return `Ch.${ch.number}`;
  return ch.folder_name;
}

// GET /api/manga/:id/thumbnail-options — list all available thumbnail choices
router.get('/manga/:id/thumbnail-options', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT id, anilist_cover, mal_cover, mangaupdates_cover, mangabaka_cover, doujinshi_cover, original_cover, cover_image, cover_user_set FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  // Pull every history row for the manga. Generated chapter covers (deterministic
  // filenames `<mangaId>_ch<chapterId>.webp`) are folded into chapter_first_pages
  // below — they aren't returned as a separate section. Manual saves (timestamped
  // filenames) feed the Previously Used section, capped at 20 most recent.
  const allHistory = db.prepare(
    'SELECT id, filename, created_at FROM thumbnail_history WHERE manga_id = ? ORDER BY created_at DESC'
  ).all(manga.id);
  const generatedByChapter = new Map(); // chapter_id -> filename
  for (const h of allHistory) {
    const m = new RegExp(`^${manga.id}_ch(\\d+)\\.webp$`).exec(h.filename);
    if (m) generatedByChapter.set(parseInt(m[1], 10), h.filename);
  }
  const history = allHistory
    .filter(h => !isGeneratedCoverFilename(manga.id, h.filename))
    .slice(0, 20);

  // First page of every chapter, ordered chapter-number ascending
  const chapterPages = db.prepare(`
    SELECT c.id AS chapter_id, c.number, c.volume, c.folder_name,
           p.id AS page_id
    FROM chapters c
    LEFT JOIN pages p ON p.chapter_id = c.id AND p.page_index = 0
    WHERE c.manga_id = ?
    ORDER BY ${chapterOrderSql('c')}
  `).all(manga.id);

  res.json({
    data: {
      active_cover:        manga.cover_image,
      anilist_cover:       manga.anilist_cover       || null,
      mal_cover:           manga.mal_cover           || null,
      mangaupdates_cover:  manga.mangaupdates_cover  || null,
      mangabaka_cover:     manga.mangabaka_cover     || null,
      doujinshi_cover:     manga.doujinshi_cover     || null,
      original_cover:      manga.original_cover      || null,
      cover_user_set:      !!manga.cover_user_set,
      history,
      // Each chapter gets one tile. If a generated cover exists for that chapter
      // (produced by POST /generate-chapter-covers), the entry includes its
      // `generated_filename` so the client can render the pre-sized thumbnail
      // and apply it via setThumbnailFromFile. Otherwise the client falls back
      // to streaming the raw page image and generating on apply.
      chapter_first_pages: chapterPages
        .filter(ch => ch.page_id !== null)
        .map(ch => ({
          chapter_id:        ch.chapter_id,
          page_id:           ch.page_id,
          label:             chapterLabel(ch),
          generated_filename: generatedByChapter.get(ch.chapter_id) || null,
        })),
    },
  });
}));

// POST /api/manga/:id/generate-chapter-covers — render a 300×430 WebP thumbnail
// from the first page of every chapter and add each to thumbnail_history.
//
// Filenames are deterministic per (manga, chapter) so repeated runs are
// idempotent: existing files are reused and only missing chapters are
// regenerated. The active cover is left untouched — this only populates the
// pool of available thumbnails the user can pick from in the modal.
router.post('/manga/:id/generate-chapter-covers', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT id FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const chapters = db.prepare(`
    SELECT c.id   AS chapter_id, c.type AS chapter_type, c.path AS chapter_path,
           p.id   AS page_id,    p.path AS page_path,    p.page_index
    FROM chapters c
    LEFT JOIN pages p ON p.chapter_id = c.id AND p.page_index = 0
    WHERE c.manga_id = ?
    ORDER BY ${chapterOrderSql('c')}
  `).all(manga.id);

  let generated = 0;
  let skipped   = 0;
  let errors    = 0;

  for (const ch of chapters) {
    if (!ch.page_id) { skipped++; continue; }

    const filename = generatedCoverFilename(manga.id, ch.chapter_id);
    ensureShardDir(filename);
    const outputPath = thumbnailPath(filename);

    // Idempotency: if the file is already on disk, just make sure the history
    // row exists (handles cases where the row was lost but the file remains)
    // and skip the regen.
    if (fs.existsSync(outputPath)) {
      db.prepare('INSERT OR IGNORE INTO thumbnail_history (manga_id, filename) VALUES (?, ?)')
        .run(manga.id, filename);
      skipped++;
      continue;
    }

    try {
      // Resolve the source image. For CBZ chapters we route through the cache;
      // the cache may auto-clear mid-loop (overflow protection keeps the just-
      // extracted dir, but parallel reads or the schedule can still wipe ours),
      // so verify the file exists and re-extract once if it vanished.
      let input;
      if (ch.chapter_type === 'cbz') {
        if (!fs.existsSync(ch.chapter_path)) { errors++; continue; }
        input = await cbzCache.getCbzPageFile(ch.chapter_id, ch.chapter_path, ch.page_index);
        if (input && !fs.existsSync(input)) {
          input = await cbzCache.getCbzPageFile(ch.chapter_id, ch.chapter_path, ch.page_index);
        }
      } else {
        if (!fs.existsSync(ch.page_path)) { errors++; continue; }
        input = ch.page_path;
      }
      if (!input) { errors++; continue; }

      await sharp(input)
        .resize(300, 430, { fit: 'cover', position: 'top' })
        .webp({ quality: 85 })
        .toFile(outputPath);

      db.prepare('INSERT OR IGNORE INTO thumbnail_history (manga_id, filename) VALUES (?, ?)')
        .run(manga.id, filename);
      generated++;
    } catch (err) {
      errors++;
      console.warn(
        `[Thumbnail] Generate-chapter-covers: manga ${manga.id} chapter ${ch.chapter_id} failed: ${err.message}`
      );
    }
  }

  console.log(
    `[Thumbnail] Generated chapter covers for manga ${manga.id}: ` +
    `${generated} new, ${skipped} reused, ${errors} errors (${chapters.length} chapters)`
  );

  res.json({ data: { generated, skipped, errors, total: chapters.length } });
}));

// POST /api/manga/:id/set-thumbnail — set thumbnail from a page or an existing saved file
//   { page_id: N }            generate from a reader page (saved to history)
//   { saved_filename: "..." } apply an existing thumbnail file (anilist, original, or history)
router.post('/manga/:id/set-thumbnail', asyncWrapper(async (req, res) => {
  const db = getDb();
  const { page_id, saved_filename } = req.body;
  if (!page_id && !saved_filename) {
    return res.status(400).json({ error: 'page_id or saved_filename is required' });
  }

  const manga = db.prepare('SELECT id FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const activeName = `${manga.id}.webp`;
  ensureShardDir(activeName);
  const activePath = thumbnailPath(activeName);

  if (saved_filename) {
    // Validate: basename only, must belong to this manga, webp only
    const safeName = path.basename(saved_filename);
    if (!safeName.startsWith(`${manga.id}_`) || !safeName.endsWith('.webp')) {
      return res.status(400).json({ error: 'Invalid filename' });
    }
    const srcPath = thumbnailPath(safeName);
    if (!fs.existsSync(srcPath)) {
      return res.status(404).json({ error: 'Thumbnail file not found' });
    }
    fs.copyFileSync(srcPath, activePath);
    console.log(`[Thumbnail] Set thumbnail for manga ${manga.id} from saved file ${safeName}`);
  } else {
    // Generate from a page and save as a uniquely-named history file. CBZ
    // pages are resolved through the extraction cache so we're always reading
    // a plain on-disk image rather than reaching back into the archive.
    const page = db.prepare(`
      SELECT p.path AS page_path, p.page_index, c.id AS chapter_id,
             c.type AS chapter_type, c.path AS chapter_path
      FROM pages p
      JOIN chapters c ON c.id = p.chapter_id
      JOIN manga m    ON m.id = c.manga_id
      WHERE p.id = ?${visibleLibrarySql(hiddenLibraryIds(db, req.user?.id))}
    `).get(page_id);
    if (!page) return res.status(404).json({ error: 'Page not found' });

    if (page.chapter_type === 'folder' && !fs.existsSync(page.page_path)) {
      return res.status(404).json({ error: 'Image file not found on disk' });
    }
    if (page.chapter_type === 'cbz' && !fs.existsSync(page.chapter_path)) {
      return res.status(404).json({ error: 'Archive file not found on disk' });
    }

    let input;
    try {
      if (page.chapter_type === 'cbz') {
        input = await cbzCache.getCbzPageFile(page.chapter_id, page.chapter_path, page.page_index);
      } else {
        input = page.page_path;
      }
    } catch (err) {
      return res.status(404).json({ error: 'Image entry not found in archive' });
    }
    if (!input) return res.status(500).json({ error: 'Failed to load page image' });

    const histFilename = `${manga.id}_${Date.now()}.webp`;
    ensureShardDir(histFilename);
    const histPath     = thumbnailPath(histFilename);

    await sharp(input)
      .resize(300, 430, { fit: 'cover', position: 'top' })
      .webp({ quality: 85 })
      .toFile(histPath);

    fs.copyFileSync(histPath, activePath);

    // Record in history (INSERT OR IGNORE to avoid duplicates)
    db.prepare('INSERT OR IGNORE INTO thumbnail_history (manga_id, filename) VALUES (?, ?)')
      .run(manga.id, histFilename);

    console.log(`[Thumbnail] Set thumbnail for manga ${manga.id} from page ${page_id}`);
  }

  // Mark this as a manual user choice. The Reset Thumbnails op (and the
  // post-scan reinforcement that uses the same op) is the only thing that
  // will override it — the metadata-apply path will leave it alone, even
  // if the user later applies AniList on top.
  db.prepare('UPDATE manga SET cover_image = ?, cover_user_set = 1, cover_updated_at = ? WHERE id = ?')
    .run(`${manga.id}.webp`, Date.now(), manga.id);

  res.json({ data: { cover_image: `${manga.id}.webp` } });
}));

// GET /api/manga/:id/anilist-status — fetch the logged-in user's list entry for this manga
router.get('/manga/:id/anilist-status', asyncWrapper(async (req, res) => {
  const db = getDb();

  const userId        = req.user?.id || null;
  const session       = getUserAniList(db, userId);
  const token         = session?.anilist_token   || null;
  const anilistUserId = session?.anilist_user_id || null;

  if (!token || !anilistUserId) {
    return res.json({ data: { logged_in: false } });
  }

  const manga = db.prepare('SELECT anilist_id FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  if (!manga.anilist_id) {
    return res.json({ data: { logged_in: true, linked: false } });
  }

  // Per-user cache keeps repeated page opens from each triggering an
  // AniList ping. Cache miss / stale -> one fetch, then we populate.
  let entry;
  const cached = getCachedListEntry(db, userId, manga.anilist_id);
  if (cached) {
    entry = cached.entry;
  } else {
    entry = await getMediaListEntry(token, anilistUserId, manga.anilist_id).catch(() => null);
    setCachedListEntry(db, userId, manga.anilist_id, entry);
  }

  res.json({
    data: {
      logged_in:   true,
      linked:      true,
      anilist_id:  manga.anilist_id,
      entry,          // null = not on user's list yet
    },
  });
}));

// Express-router as the default shape, with helper functions attached for
// non-route consumers (the scanner calls enforceMetadataPriorityForLibrary
// at end-of-scan, before cover priority is reinforced).
module.exports = router;
module.exports.applyFallbackMetadata = applyFallbackMetadata;
module.exports.enforceMetadataPriorityForLibrary = enforceMetadataPriorityForLibrary;
