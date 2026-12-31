const express = require('express');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { getDb } = require('../db/database');
const { runFullScan, scanLibrary, getScanStatus } = require('../scanner/libraryScanner');
const { thumbnailUrl } = require('../scanner/thumbnailPaths');
const { galleryThumbUrl } = require('../scanner/galleryThumbs');
const { deleteSeriesRows, removeSeriesFiles } = require('../scanner/seriesFiles');
const { addLibraryWatch, removeLibraryWatch } = require('../watcher');
const { asyncWrapper } = require('../middleware/asyncWrapper');
const { requireAdmin } = require('../middleware/auth');
const genresCache = require('../genresCache');
const {
  hiddenLibraryIds, visibleLibrarySql, visibleMangaSql, accessKey,
} = require('../auth/libraryAccess');
const cbzCache = require('../scanner/cbzCache');
const { safeJsonParse, progressPayload, csvEscape, formatUnix, readWeightSql, chapterOrderSql, isVolumeSql, expandChapterRange, computeMissingSequence } = require('../utils');

const router = express.Router();

// ── Library / reading-list listing helpers ──────────────────────────────────
//
// The library grid only renders cover, title, year, score, status. Returning
// the full row (description, genres JSON, author, cover-source columns…) on
// every Library / reading-list fetch was wasted bandwidth and JSON-parse cost.
// Restrict to the columns the grid + keyset cursor actually need.
//
// Every keyset cursor key column must be in this SELECT so encodeCursor() can
// read its value off the last row: `m.title` (title + rating cursors),
// `m.updated_at` (updated cursor), `m.year` (year cursor), `m.score` (rating
// cursor). See KEYSET_SORTS / buildKeysetWhere below.

const LIBRARY_LIST_COLUMNS = [
  'm.id',
  'm.title',
  'm.year',
  'm.score',
  'm.status',
  'm.cover_image',
  'm.cover_updated_at',
  'm.updated_at',
  'm.library_id',
].join(', ');

// Map a thin row to the response shape the client expects. `genres` is
// intentionally omitted — MangaCard never reads it, and search-by-genre is
// resolved server-side via manga_genres / FTS.
function toListingRow(m) {
  return {
    id:          m.id,
    title:       m.title,
    year:        m.year,
    score:       m.score,
    status:      m.status,
    cover_image: m.cover_image,
    updated_at:  m.updated_at,
    library_id:  m.library_id,
    cover_url:   m.cover_image ? thumbnailUrl(m.cover_image, m.cover_updated_at) : null,
  };
}

// Bounded LRU caches for the two listing endpoints. Keyspace is unbounded in
// principle (free-form search queries), so cap at MAX_LISTING_CACHE entries
// and evict oldest-inserted on overflow. TTL matches /api/home (30 s).
const LISTING_CACHE_TTL_MS  = 30 * 1000;
// Bumped from 50: with keyset pagination every entry is now bounded to a
// single page (≤ MAX_LIMIT rows) instead of an entire library, so the cache
// is cheap to grow. The extra headroom keeps hot page-1 / per-library entries
// resident even while another client pages deep. (Deep cursor pages are not
// cached at all — see the `?cursor=` guard in GET /api/library.)
const MAX_LISTING_CACHE     = 200;
const _libraryCache           = new Map(); // key -> { value, ts }
const _readingListMangaCache  = new Map(); // key -> { value, ts }

function getListingCache(cache, key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts >= LISTING_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  // Refresh insertion order so this key is now most-recent.
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}

function setListingCache(cache, key, value) {
  if (cache.size >= MAX_LISTING_CACHE) {
    // Map iterates in insertion order — first key is the oldest.
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, ts: Date.now() });
}

// ── Library CRUD ────────────────────────────────────────────────────────────

// GET /api/libraries — the libraries the caller's account can access, with manga
// counts. Library Management uses GET /api/admin/libraries, which lists them all.
router.get('/libraries', asyncWrapper(async (req, res) => {
  const db = getDb();
  const libraries = db.prepare(`
    SELECT l.*, COUNT(m.id) as manga_count
    FROM libraries l
    LEFT JOIN manga m ON m.library_id = l.id
    WHERE 1=1${visibleLibrarySql(hiddenLibraryIds(db, req.user.id), 'l.id')}
    GROUP BY l.id
    ORDER BY l.name ASC
  `).all();
  res.json({ data: libraries });
}));

// POST /api/libraries — create a new library
router.post('/libraries', requireAdmin, asyncWrapper(async (req, res) => {
  const { name, path: libPath, requires_elevated_access } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  if (!libPath || !libPath.trim()) return res.status(400).json({ error: 'path is required' });

  const db = getDb();

  const existing = db.prepare('SELECT id FROM libraries WHERE path = ?').get(libPath.trim());
  if (existing) return res.status(409).json({ error: 'A library with this path already exists' });

  const result = db.prepare('INSERT INTO libraries (name, path, requires_elevated_access) VALUES (?, ?, ?)')
    .run(name.trim(), libPath.trim(), requires_elevated_access ? 1 : 0);

  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(result.lastInsertRowid);

  // Ensure the directory exists, then scan and watch in background
  fs.mkdirSync(library.path, { recursive: true });
  addLibraryWatch(library);
  scanLibrary(library, { force: true }).catch(err => console.error('[Library] Scan error:', err.message));

  res.status(201).json({ data: { ...library, manga_count: 0 } });
}));

// PATCH /api/libraries/:id — update name and/or path, and/or toggle show_in_all /
// requires_elevated_access
router.patch('/libraries/:id', requireAdmin, asyncWrapper(async (req, res) => {
  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(req.params.id);
  if (!library) return res.status(404).json({ error: 'Library not found' });

  const { name, path: newPath, show_in_all, requires_elevated_access } = req.body;

  const togglesSent = show_in_all !== undefined || requires_elevated_access !== undefined;
  // The toggles can be flipped on their own (no name required)
  const togglesOnly = togglesSent && !name && !newPath;

  if (!togglesOnly && (!name || !name.trim())) return res.status(400).json({ error: 'name is required' });

  const pathChanged = newPath && newPath.trim() && newPath.trim() !== library.path;

  if (pathChanged) {
    const conflict = db.prepare('SELECT id FROM libraries WHERE path = ? AND id != ?')
      .get(newPath.trim(), library.id);
    if (conflict) return res.status(409).json({ error: 'Another library already uses this path' });
  }

  if (togglesSent) {
    if (show_in_all !== undefined) {
      db.prepare('UPDATE libraries SET show_in_all = ? WHERE id = ?')
        .run(show_in_all ? 1 : 0, library.id);
    }
    // Nothing to flush for this one: every cache key includes the caller's
    // hidden libraries.
    if (requires_elevated_access !== undefined) {
      db.prepare('UPDATE libraries SET requires_elevated_access = ? WHERE id = ?')
        .run(requires_elevated_access ? 1 : 0, library.id);
    }
    // /api/home and /api/stats both scope to libraries with show_in_all = 1
    // in All Libraries mode; drop their caches so the toggle is visible
    // immediately instead of after the next TTL expiry. The similar-manga
    // pool is scoped the same way, so drop it too.
    _homeCache.clear();
    _statsCache.clear();
    _similarCache.clear();
  }

  if (togglesOnly) {
    const updated = db.prepare(`
      SELECT l.*, COUNT(m.id) as manga_count
      FROM libraries l LEFT JOIN manga m ON m.library_id = l.id
      WHERE l.id = ? GROUP BY l.id
    `).get(library.id);
    return res.json({ data: updated });
  }

  const finalPath = pathChanged ? newPath.trim() : library.path;
  db.prepare('UPDATE libraries SET name = ?, path = ? WHERE id = ?')
    .run(name.trim(), finalPath, library.id);

  const updated = db.prepare('SELECT * FROM libraries WHERE id = ?').get(library.id);

  if (pathChanged) {
    // Stop watching old path, start watching new path, re-scan
    await removeLibraryWatch(library.id);
    fs.mkdirSync(finalPath, { recursive: true });
    addLibraryWatch(updated);
    scanLibrary(updated, { force: true }).catch(err => console.error('[Library] Scan error after path change:', err.message));
  }

  const withCount = db.prepare(`
    SELECT l.*, COUNT(m.id) as manga_count
    FROM libraries l LEFT JOIN manga m ON m.library_id = l.id
    WHERE l.id = ? GROUP BY l.id
  `).get(library.id);

  res.json({ data: withCount });
}));

// DELETE /api/libraries/:id — remove library and all its manga
router.delete('/libraries/:id', requireAdmin, asyncWrapper(async (req, res) => {
  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(req.params.id);
  if (!library) return res.status(404).json({ error: 'Library not found' });

  // Stop file watcher first
  await removeLibraryWatch(library.id);

  // Cancel every active CBZ extraction belonging to this library before the
  // CASCADE runs. Without this, Phase 2 workers continue writing dim
  // UPDATEs to rows that are about to be deleted and any readers holding
  // page waiters hang for the full timeout. The query joins through manga
  // because chapters → libraries is mediated by manga.library_id.
  let cbzIds = [];
  try {
    cbzIds = db.prepare(`
      SELECT c.id
      FROM chapters c
      JOIN manga m ON m.id = c.manga_id
      WHERE m.library_id = ? AND c.type = 'cbz'
    `).all(library.id).map(r => r.id);
  } catch (_) { /* defensive — schema variation in tests */ }
  if (cbzIds.length > 0) cbzCache.cancelChapters(cbzIds, 'Library removed');

  // ON DELETE SET NULL on manga.library_id — manually delete manga so cascade
  // removes chapters/pages/progress
  const mangaIds = db.prepare('SELECT id FROM manga WHERE library_id = ?').pluck().all(library.id);
  const deleted = deleteSeriesRows(db, mangaIds);
  db.prepare('DELETE FROM libraries WHERE id = ?').run(library.id);

  res.json({ message: 'Library deleted' });

  // After responding: a big library can have tens of thousands of covers.
  await removeSeriesFiles(db, deleted);
}));

// POST /api/libraries/:id/scan — scan a specific library
router.post('/libraries/:id/scan', requireAdmin, asyncWrapper(async (req, res) => {
  const db = getDb();
  const library = db.prepare('SELECT * FROM libraries WHERE id = ?').get(req.params.id);
  if (!library) return res.status(404).json({ error: 'Library not found' });

  const status = getScanStatus();
  if (status.running) {
    return res.status(409).json({ error: 'Scan already in progress', status });
  }

  res.json({ message: 'Scan started' });
  scanLibrary(library, { force: true }).catch(err => console.error('[Scan] Error:', err.message));
}));

// ── Reading Lists ────────────────────────────────────────────────────────────

// GET /api/reading-lists.csv — downloadable CSV of every membership in the
// caller's lists. Distinct path (with the .csv suffix) so it can't be matched
// as `:id` by a later `/reading-lists/:id/...` route. Default + custom lists
// are both included; the user is welcome to filter in their spreadsheet.
router.get('/reading-lists.csv', asyncWrapper(async (req, res) => {
  const db = getDb();
  const userId = req.user.id;
  const rows = db.prepare(`
    SELECT rl.name AS list_name, rl.is_default,
           m.id    AS manga_id, m.title AS manga_title, m.path AS manga_path,
           l.name  AS library_name,
           rlm.added_at
    FROM reading_lists rl
    JOIN reading_list_manga rlm ON rlm.list_id = rl.id
    JOIN manga m                ON m.id = rlm.manga_id
    LEFT JOIN libraries l       ON l.id = m.library_id
    WHERE rl.user_id = ?${visibleLibrarySql(hiddenLibraryIds(db, userId))}
    ORDER BY rl.is_default DESC, rl.name ASC, m.title COLLATE NOCASE ASC
  `).all(userId);

  const lines = [];
  lines.push(['List', 'Built-in', 'Manga', 'Library', 'Folder path', 'Added at (UTC)'].map(csvEscape).join(','));
  for (const r of rows) {
    lines.push([
      r.list_name,
      r.is_default ? 'yes' : '',
      r.manga_title || `#${r.manga_id}`,
      r.library_name || '',
      r.manga_path || '',
      formatUnix(r.added_at),
    ].map(csvEscape).join(','));
  }
  // UTF-8 BOM so Excel renders non-ASCII titles correctly. RFC 4180 line endings.
  const body = '﻿' + lines.join('\r\n') + '\r\n';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="momotaro-reading-lists-${stamp}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(body);
}));

// GET /api/reading-lists — all lists with manga counts
router.get('/reading-lists', asyncWrapper(async (req, res) => {
  const db = getDb();
  const userId = req.user.id;
  const lists = db.prepare(`
    SELECT rl.*, COUNT(rlm.manga_id) as manga_count
    FROM reading_lists rl
    LEFT JOIN reading_list_manga rlm
           ON rlm.list_id = rl.id${visibleMangaSql(hiddenLibraryIds(db, userId), 'rlm.manga_id')}
    WHERE rl.user_id = ?
    GROUP BY rl.id
    ORDER BY rl.is_default DESC, rl.name ASC
  `).all(userId);
  res.json({ data: lists });
}));

// POST /api/reading-lists — create a custom list
router.post('/reading-lists', asyncWrapper(async (req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const db = getDb();
  const userId = req.user.id;
  try {
    const result = db.prepare('INSERT INTO reading_lists (user_id, name, is_default) VALUES (?, ?, 0)').run(userId, name.trim());
    const list = db.prepare('SELECT * FROM reading_lists WHERE id = ?').get(result.lastInsertRowid);
    res.status(201).json({ data: { ...list, manga_count: 0 } });
  } catch (err) {
    if (err.message.includes('UNIQUE')) return res.status(409).json({ error: 'A list with this name already exists' });
    throw err;
  }
}));

// DELETE /api/reading-lists/:id — delete custom list (not default)
router.delete('/reading-lists/:id', asyncWrapper(async (req, res) => {
  const db = getDb();
  const userId = req.user.id;
  const list = db.prepare('SELECT * FROM reading_lists WHERE id = ? AND user_id = ?').get(req.params.id, userId);
  if (!list) return res.status(404).json({ error: 'Reading list not found' });
  if (list.is_default) return res.status(400).json({ error: 'Cannot delete a built-in reading list' });
  db.prepare('DELETE FROM reading_lists WHERE id = ?').run(list.id);
  res.json({ message: 'Deleted' });
}));

// GET /api/reading-lists/:id/manga — manga in a list (supports search & sort)
router.get('/reading-lists/:id/manga', asyncWrapper(async (req, res) => {
  const db = getDb();
  const userId = req.user.id;
  const list = db.prepare('SELECT id FROM reading_lists WHERE id = ? AND user_id = ?').get(req.params.id, userId);
  if (!list) return res.status(404).json({ error: 'Reading list not found' });

  const { search, sort = 'title' } = req.query;

  // Browser HTTP cache backs up the SW StaleWhileRevalidate. 15 s window
  // matches the in-process cache TTL below.
  //
  // Search responses are explicitly NOT cached anywhere on the device:
  // every keystroke produces a unique URL, and accumulating them in the
  // browser HTTP cache (in addition to the SW) put enough pressure on
  // mobile storage to noticeably stall subsequent fetches. The SW also
  // has a NetworkOnly rule for `?search=` that bypasses its runtime
  // cache, but the server-side header makes the contract explicit.
  if (search) {
    res.set('Cache-Control', 'no-store');
  } else {
    res.set('Cache-Control', 'private, max-age=15, stale-while-revalidate=60');
  }

  const hidden = hiddenLibraryIds(db, userId);
  const cacheKey = `list:${list.id}|s:${search || ''}|o:${sort}|${accessKey(hidden)}`;
  const cached = getListingCache(_readingListMangaCache, cacheKey);
  if (cached) return res.json({ data: cached });

  let query = `
    SELECT ${LIBRARY_LIST_COLUMNS} FROM manga m
    INNER JOIN reading_list_manga rlm ON rlm.manga_id = m.id AND rlm.list_id = ?
    WHERE 1=1${visibleLibrarySql(hidden)}
  `;
  const params = [list.id];

  {
    const { clause, params: p } = buildSearchClause(search);
    query += clause;
    params.push(...p);
  }

  const orderMap = {
    title:   'm.title ASC',
    updated: 'm.updated_at DESC',
    year:    'm.year DESC',
    added:   'rlm.added_at DESC',
    // Rating sort: manga missing a score (not matched to AniList or MAL) are
    // pushed to the bottom; ties break on title so the order is stable.
    rating:  'm.score DESC NULLS LAST, m.title ASC',
  };
  query += ` ORDER BY ${orderMap[sort] || 'm.title ASC'}`;

  const manga = db.prepare(query).all(...params).map(toListingRow);
  setListingCache(_readingListMangaCache, cacheKey, manga);
  res.json({ data: manga });
}));

// POST /api/reading-lists/:id/manga — add manga to list
router.post('/reading-lists/:id/manga', asyncWrapper(async (req, res) => {
  const db = getDb();
  const userId = req.user.id;
  const list = db.prepare('SELECT id FROM reading_lists WHERE id = ? AND user_id = ?').get(req.params.id, userId);
  if (!list) return res.status(404).json({ error: 'Reading list not found' });

  const { manga_id } = req.body;
  if (!manga_id) return res.status(400).json({ error: 'manga_id is required' });

  const manga = db.prepare(
    `SELECT id FROM manga m WHERE id = ?${visibleLibrarySql(hiddenLibraryIds(db, userId))}`
  ).get(manga_id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  db.prepare('INSERT OR IGNORE INTO reading_list_manga (list_id, manga_id) VALUES (?, ?)').run(list.id, manga_id);
  res.json({ message: 'Added' });
}));

// DELETE /api/reading-lists/:id/manga/:mangaId — remove manga from list
router.delete('/reading-lists/:id/manga/:mangaId', asyncWrapper(async (req, res) => {
  const db = getDb();
  const userId = req.user.id;
  // The list_id IN (…) sub-select scopes the delete to the caller's own lists,
  // so a user can't remove entries from another account's list.
  db.prepare(`
    DELETE FROM reading_list_manga
    WHERE list_id = ? AND manga_id = ?
      AND list_id IN (SELECT id FROM reading_lists WHERE user_id = ?)
  `).run(req.params.id, req.params.mangaId, userId);
  res.json({ message: 'Removed' });
}));

// GET /api/manga/:id/reading-lists — which list IDs contain this manga
router.get('/manga/:id/reading-lists', asyncWrapper(async (req, res) => {
  const db = getDb();
  const userId = req.user.id;
  const rows = db.prepare(`
    SELECT rlm.list_id
    FROM reading_list_manga rlm
    JOIN reading_lists rl ON rl.id = rlm.list_id
    WHERE rlm.manga_id = ? AND rl.user_id = ?
  `).all(req.params.id, userId);
  res.json({ data: rows.map(r => r.list_id) });
}));

// ── Manga / Library endpoints ────────────────────────────────────────────────

// Opaque cursor helpers — encode every ordering-key value of the last row
// (plus its id) so the next page can resume past it without using OFFSET.
// The payload is a flat array `[...keyValues, id]`. Single-key sorts
// (title / updated) therefore stay `[value, id]`, so cursors minted by the
// pre-composite-cursor server still decode unchanged.
function encodeCursor(values) {
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}
function decodeCursor(token, expectedLength) {
  try {
    const arr = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
    if (!Array.isArray(arr) || arr.length < 2) return null;
    // Reject a cursor whose width doesn't match the requested sort — a
    // title cursor replayed under sort=rating (or vice-versa) must 400
    // rather than silently mis-paginate.
    if (expectedLength != null && arr.length !== expectedLength) return null;
    return arr;
  } catch { return null; }
}

const MAX_LIMIT     = 500;
const DEFAULT_LIMIT = 200;

// Sort modes that support keyset pagination. Each entry is the ordered list
// of key columns that defines the row order, terminated by the `m.id`
// tiebreaker. `dir` is the per-column ORDER direction; `nullable: true`
// marks columns whose values can be NULL and that sort NULLs LAST (year,
// score) — the predicate + ORDER builders below special-case those so the
// keyset never silently drops the trailing NULL block.
//
// Each list reproduces the exact pre-pagination ORDER BY for its sort, so
// first-page output is unchanged:
//   title   → m.title ASC, m.id ASC
//   updated → m.updated_at DESC, m.id DESC
//   year    → m.year DESC NULLS LAST, m.id ASC
//   rating  → m.score DESC NULLS LAST, m.title ASC, m.id ASC
const KEYSET_SORTS = {
  title:   [{ col: 'm.title',      dir: 'ASC',  nullable: false }, { col: 'm.id', dir: 'ASC' }],
  updated: [{ col: 'm.updated_at', dir: 'DESC', nullable: false }, { col: 'm.id', dir: 'DESC' }],
  year:    [{ col: 'm.year',       dir: 'DESC', nullable: true  }, { col: 'm.id', dir: 'ASC' }],
  rating:  [{ col: 'm.score',      dir: 'DESC', nullable: true  },
            { col: 'm.title',      dir: 'ASC',  nullable: false },
            { col: 'm.id',         dir: 'ASC' }],
};

// Build the `ORDER BY` body (without the leading keyword) for a keyset sort.
// Nullable DESC columns get an explicit `NULLS LAST` — SQLite already places
// NULLs last for `DESC`, but stating it keeps the SQL self-documenting and
// matches the legacy clause byte-for-byte.
function buildKeysetOrderBy(keys) {
  return keys
    .map(k => `${k.col} ${k.dir}${k.nullable && k.dir === 'DESC' ? ' NULLS LAST' : ''}`)
    .join(', ');
}

// Build the "row strictly after the cursor row" WHERE predicate for a keyset
// sort, given the decoded cursor values (aligned 1:1 with `keys`). This is the
// standard lexicographic keyset comparison — an OR of "all earlier keys equal
// AND this key strictly past the cursor" terms — extended to honour NULLS LAST
// on nullable columns.
//
// Returns `{ clause, params }`. `clause` is wrapped in parentheses and safe to
// AND into the surrounding query.
function buildKeysetWhere(keys, values) {
  const terms = [];
  const params = [];

  for (let i = 0; i < keys.length; i++) {
    const parts = [];
    // Equality on every key before the pivot.
    for (let j = 0; j < i; j++) {
      const v = values[j];
      if (v === null || v === undefined) {
        parts.push(`${keys[j].col} IS NULL`);
      } else {
        parts.push(`${keys[j].col} = ?`);
        params.push(v);
      }
    }
    // Strict comparison on the pivot key.
    const k = keys[i];
    const v = values[i];
    if (k.nullable) {
      // Nullable columns always sort DESC NULLS LAST here.
      if (v === null || v === undefined) {
        // Cursor sits in the trailing NULL block: no row is "after" purely on
        // this column (all remaining are also NULL here), so this term adds
        // nothing — deeper keys disambiguate via their own terms.
        continue;
      }
      // A non-NULL cursor value: rows with a smaller value, OR any NULL-valued
      // row (NULLs come after every non-NULL in DESC NULLS LAST).
      parts.push(`(${k.col} < ? OR ${k.col} IS NULL)`);
      params.push(v);
    } else {
      const cmp = k.dir === 'DESC' ? '<' : '>';
      parts.push(`${k.col} ${cmp} ?`);
      params.push(v);
    }
    if (parts.length) terms.push(`(${parts.join(' AND ')})`);
  }

  return { clause: `(${terms.join(' OR ')})`, params };
}

// Normalise an A–Z quick-jump `?seek=` value to the letter its block starts at,
// or `null` when the value is '#' / non-alphabetic. A null result means "no
// lower bound" — non-alpha titles already sort first, so the '#' bucket is just
// the top of the listing. Only the first character is considered.
function normalizeSeekLetter(seek) {
  if (!seek) return null;
  const ch = String(seek).trim().charAt(0).toUpperCase();
  return ch >= 'A' && ch <= 'Z' ? ch : null;
}

// GET /api/library
// Optional pagination: pass ?limit=N (default 200 when cursor is present, max 500).
// When `limit` is supplied the response includes `next_cursor` (null when the
// listing is exhausted) and `has_more`. Resume with ?cursor=<opaque>.
// Cursors are supported for all four sorts (title, updated, year, rating).
// year / rating use NULLS-LAST-aware multi-column keyset cursors backed by
// idx_manga_year / idx_manga_score.
router.get('/library', asyncWrapper(async (req, res) => {
  const db = getDb();
  const { search, status, sort = 'title', library_id, cursor, seek } = req.query;

  let limit = null;
  if (req.query.limit !== undefined || cursor) {
    const parsed = req.query.limit !== undefined
      ? parseInt(req.query.limit, 10)
      : DEFAULT_LIMIT;
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return res.status(400).json({ error: 'limit must be a positive integer' });
    }
    limit = Math.min(parsed, MAX_LIMIT);
  }

  // Browser HTTP cache backs up the SW StaleWhileRevalidate for non-PWA
  // tabs (incognito, fresh installs). Aligned with the in-process cache TTL.
  //
  // Search responses are NOT cached on the device — every keystroke is a
  // unique URL, and caching them flooded both the SW's `browse-data` LRU
  // and the browser HTTP cache, which on mobile Chromium showed up as a
  // freeze during search inside a particular library. The SW's NetworkOnly
  // rule for `?search=` already bypasses runtime caching there; this
  // header keeps the browser HTTP cache aligned.
  if (search) {
    res.set('Cache-Control', 'no-store');
  } else {
    res.set('Cache-Control', 'private, max-age=15, stale-while-revalidate=60');
  }

  const hidden = hiddenLibraryIds(db, req.user.id);

  // In-process cache: keyed by every parameter that affects the result. 30 s
  // TTL matches /api/home / /api/stats — scans surface within that window.
  // Deep cursor pages bypass the in-process cache entirely: they are keyset
  // (O(log n) to recompute once the year/score indexes are in place) and
  // caching them lets one client's deep scroll evict the hot first-page /
  // per-library entries that every visitor shares. Page 1 (no cursor) and
  // search bursts still cache normally.
  const cacheable = !cursor;
  const cacheKey = [
    `s:${search || ''}`,
    `st:${status || ''}`,
    `o:${sort}`,
    `lib:${library_id || ''}`,
    `lim:${limit == null ? '' : limit}`,
    `sk:${seek || ''}`,
    accessKey(hidden),
  ].join('|');
  if (cacheable) {
    const cached = getListingCache(_libraryCache, cacheKey);
    if (cached) return res.json(cached);
  }

  let query = `SELECT ${LIBRARY_LIST_COLUMNS} FROM manga m LEFT JOIN libraries l ON l.id = m.library_id WHERE 1=1${visibleLibrarySql(hidden)}`;
  const params = [];

  {
    const { clause, params: p } = buildSearchClause(search);
    query += clause;
    params.push(...p);
  }
  if (status) {
    query += ' AND m.status = ?';
    params.push(status.toUpperCase());
  }
  if (library_id) {
    query += ' AND m.library_id = ?';
    params.push(parseInt(library_id, 10));
  } else {
    query += ' AND (m.library_id IS NULL OR l.show_in_all = 1)';
  }

  const keysetSort = KEYSET_SORTS[sort] || null;

  // Keyset clause — only when a cursor was provided AND the sort supports it
  if (cursor) {
    if (!keysetSort) {
      return res.status(400).json({ error: `Cursor pagination is not supported for sort=${sort}` });
    }
    const decoded = decodeCursor(cursor, keysetSort.length);
    if (!decoded) return res.status(400).json({ error: 'Invalid cursor' });
    // decoded is [...keyValues, id]; align it to the keys list (whose last
    // entry is the m.id tiebreaker).
    const { clause, params: keysetParams } = buildKeysetWhere(keysetSort, decoded);
    query += ` AND ${clause}`;
    params.push(...keysetParams);
  } else if (seek && sort === 'title') {
    // A–Z quick-jump: anchor the first page at the chosen letter. Mutually
    // exclusive with `cursor` — page 2+ resumes from the cursor, which already
    // encodes the title boundary. COLLATE NOCASE matches the rail's
    // case-insensitive letters while ORDER BY stays on the binary
    // idx_manga_title: the smallest binary title that is NOCASE-≥ the letter is
    // exactly that letter's block start, so no earlier-lettered row can lead the
    // page. The filter scans the index from the top until the letter's block
    // (cheap, index-only comparisons); only this anchor page pays that — every
    // subsequent page is a direct keyset seek via the returned cursor.
    const bound = normalizeSeekLetter(seek);
    if (bound) {
      query += ' AND m.title >= ? COLLATE NOCASE';
      params.push(bound);
    }
  }

  if (keysetSort) {
    query += ` ORDER BY ${buildKeysetOrderBy(keysetSort)}`;
  } else {
    // Sorts without keyset support (none today — all four are keyset). Kept as
    // a defensive fallback so an unrecognised ?sort= still returns deterministic
    // rows rather than DB-native order.
    query += ' ORDER BY m.title ASC, m.id ASC';
  }

  if (limit !== null) {
    // Over-fetch by one row to detect has_more without a COUNT(*)
    query += ' LIMIT ?';
    params.push(limit + 1);
  }

  const rows = db.prepare(query).all(...params);

  let hasMore = false;
  let nextCursor = null;
  let manga = rows;
  if (limit !== null && rows.length > limit) {
    hasMore = true;
    manga = rows.slice(0, limit);
    if (keysetSort) {
      const last = manga[manga.length - 1];
      // Emit every ordering-key value of the last row, in key order. The keys
      // list ends with m.id, so this naturally produces [...keyValues, id].
      const values = keysetSort.map(k => last[k.col.replace(/^m\./, '')]);
      nextCursor = encodeCursor(values);
    }
  }

  const payload = {
    data: manga.map(toListingRow),
  };
  if (limit !== null) {
    payload.next_cursor = nextCursor;
    payload.has_more    = hasMore;
  }

  if (cacheable) setListingCache(_libraryCache, cacheKey, payload);
  res.json(payload);
}));

// GET /api/library/letters — which first-letter buckets actually have titles,
// so the A–Z quick-jump rail can disable empty letters (no jumps to nowhere).
// Mirrors the /library scope rules: a single library when ?library_id= is
// given, otherwise the All-Libraries set (show_in_all = 1 plus orphan rows).
// Cheap one-char-per-row scan; cached for the listing TTL like the listings.
router.get('/library/letters', asyncWrapper(async (req, res) => {
  const db = getDb();
  const { library_id } = req.query;

  res.set('Cache-Control', 'private, max-age=15, stale-while-revalidate=60');
  const hidden = hiddenLibraryIds(db, req.user.id);
  const cacheKey = `letters:lib:${library_id || ''}|${accessKey(hidden)}`;
  const cached = getListingCache(_libraryCache, cacheKey);
  if (cached) return res.json(cached);

  // Non-ASCII first characters (CJK, etc.) aren't BETWEEN 'A' AND 'Z', so they
  // fall into the '#' bucket alongside digits/punctuation — same grouping the
  // client rail uses.
  let query = `
    SELECT DISTINCT CASE
      WHEN upper(substr(m.title, 1, 1)) BETWEEN 'A' AND 'Z'
        THEN upper(substr(m.title, 1, 1))
      ELSE '#'
    END AS bucket
    FROM manga m LEFT JOIN libraries l ON l.id = m.library_id
    WHERE 1=1${visibleLibrarySql(hidden)}`;
  const params = [];
  if (library_id) {
    query += ' AND m.library_id = ?';
    params.push(parseInt(library_id, 10));
  } else {
    query += ' AND (m.library_id IS NULL OR l.show_in_all = 1)';
  }

  const payload = { data: db.prepare(query).all(...params).map(r => r.bucket) };
  setListingCache(_libraryCache, cacheKey, payload);
  res.json(payload);
}));

// Changes whenever a series' chapter list would look different: chapters added,
// removed, renamed, replaced or renumbered. An open series page polls it to know
// when to refetch. Page counts are included because a scan fills them in after
// adding the chapter, so a page that refetched mid-scan does so again after it.
function chaptersVersion(db, mangaId) {
  return sha1Short(JSON.stringify(db.prepare(`
    SELECT id, page_count, file_mtime, number, number_end, volume, volume_end, extra_label
    FROM chapters WHERE manga_id = ? ORDER BY id
  `).raw().all(mangaId)));
}

// The requesting user's progress. Scoped to them — otherwise multi-user installs
// would leak whichever account happened to be matched first.
function userProgress(db, userId, mangaId) {
  return progressPayload(db.prepare('SELECT * FROM progress WHERE user_id = ? AND manga_id = ?').get(userId, mangaId));
}

// GET /api/manga/:id/version — the `chapters_version` and `progress.version` a
// fresh /api/manga/:id would carry
router.get('/manga/:id/version', asyncWrapper(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const db = getDb();
  const id = db.prepare('SELECT id FROM manga WHERE id = ?').pluck().get(req.params.id);
  if (!id) return res.status(404).json({ error: 'Manga not found' });
  res.json({
    data: {
      chapters_version: chaptersVersion(db, id),
      progress_version: userProgress(db, req.user.id, id)?.version ?? null,
    },
  });
}));

// GET /api/manga/:id
router.get('/manga/:id', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const chapters = db.prepare(
    `SELECT * FROM chapters WHERE manga_id = ? ORDER BY ${chapterOrderSql()}`
  ).all(manga.id);

  res.json({
    data: {
      ...manga,
      genres: safeJsonParse(manga.genres, []),
      cover_url: manga.cover_image ? thumbnailUrl(manga.cover_image, manga.cover_updated_at) : null,
      chapters,
      chapters_version: chaptersVersion(db, manga.id),
      progress: userProgress(db, req.user.id, manga.id),
    },
  });
}));

// ── Discover Similar Manga ───────────────────────────────────────────────────
// Other manga that share ≥75% of THIS manga's tags (genres) and whose average
// rating clears the caller's Discover quality threshold. The threshold arrives
// as ?min_score= (forwarded from the home_discover_min_score pref) — the server
// stays stateless w.r.t. prefs, exactly like /api/home, so the response cache
// key is derivable purely from the query string. Powers the "Discover Similar
// Manga" ribbon under Art Gallery on the manga-detail page. Read-only.
//
// Fan-out note: at the default threshold (min_score=0) nothing is pruned by
// score, so a manga tagged with a popular genre makes `g.genre IN (…)` match
// many rows before the GROUP BY. Two things bound the cost: the pool LIMIT
// caps output, the 60 s cache below absorbs repeats, and — most importantly —
// the client defers this request behind an IntersectionObserver so it only
// fires when the section nears the viewport, not on every detail-page open.
const SIMILAR_TTL_MS = 60 * 1000;
const SIMILAR_CACHE_MAX = 100;
const _similarCache = new Map(); // `${id}|${minScore}|${limit}|${accessKey}` -> { payload, ts }

router.get('/manga/:id/similar', asyncWrapper(async (req, res) => {
  res.set('Cache-Control', 'private, max-age=30, stale-while-revalidate=300');
  const db = getDb();
  // Strict numeric id — parseInt would accept "5abc" as 5.
  const rawId = req.params.id;
  if (!/^\d+$/.test(rawId)) return res.status(400).json({ error: 'Invalid manga id' });
  const id = parseInt(rawId, 10);

  const minScore = clampScore(req.query.min_score, 0);
  // This is a candidate *pool*, not the display count. The client shuffles it
  // with a per-day seed and slices to a smaller visible window, so a larger
  // pool than the display window is what lets new titles rotate in each day
  // while the tag-match + rating filters (applied below) stay fixed. Same
  // pool-then-client-shuffle split Home's Discover ribbon uses.
  const limit = clampInt(req.query.limit, 60, 1, 100);

  const hidden = hiddenLibraryIds(db, req.user.id);
  const cacheKey = `${id}|${minScore}|${limit}|${accessKey(hidden)}`;
  const cached = _similarCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < SIMILAR_TTL_MS) {
    // Refresh recency for true LRU: a Map keeps a key's original insertion
    // order on set(), so re-insert to move this hot key to the newest slot
    // (otherwise the overflow eviction below is FIFO, not LRU).
    _similarCache.delete(cacheKey);
    _similarCache.set(cacheKey, cached);
    return res.json({ data: cached.payload });
  }

  // The current manga's tag set drives the match. Read it from the normalised,
  // case-insensitive, PK-deduped table rather than the JSON blob.
  const currentTags = db.prepare(
    'SELECT genre FROM manga_genres WHERE manga_id = ?'
  ).all(id).map(r => r.genre);
  const N = currentTags.length;

  // No tags → no basis for similarity, and guards the ceil() below from N=0
  // (which would otherwise set required=0 and match every manga).
  if (N === 0) {
    _similarCache.set(cacheKey, { payload: [], ts: Date.now() });
    return res.json({ data: [] });
  }

  // Required shared-tag count = ceil(0.75 * N), computed in integer arithmetic
  // (floor((3N+3)/4) == ceil(3N/4) == ceil(0.75N)) so no IEEE-754 rounding can
  // creep in. This single rule *binds for every tag count* — it is never capped
  // or subsumed by a flat floor — so the "75% of the tags" promise holds whether
  // a manga has 4 tags or 20: a 5-tag manga needs 4 shared, a 20-tag manga 15.
  // A 4-tag manga needs 3 (3/4 = 75%), so sparsely-tagged titles still surface
  // matches — no separate floor is needed. Manga with 1–3 tags require all of
  // them (2/3 = 67% < 75%), which is the intended strictness at that size.
  const required = Math.floor((3 * N + 3) / 4);

  // Joining only on the current manga's tags means COUNT(DISTINCT g.genre)
  // counts *shared* tags — extra tags on a candidate aren't joined, so they
  // don't affect the count. `m.score >= ?` drops NULL (unrated) scores
  // automatically. show_in_all gate matches every other Home query.
  const placeholders = currentTags.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT m.id, m.title, m.cover_image, m.cover_updated_at, m.score,
           COUNT(DISTINCT g.genre COLLATE NOCASE) AS shared
    FROM   manga m
    JOIN   manga_genres g ON g.manga_id = m.id
    LEFT JOIN libraries l ON l.id = m.library_id
    WHERE  m.id != ?
      AND (m.library_id IS NULL OR l.show_in_all = 1)${visibleLibrarySql(hidden)}
      AND g.genre IN (${placeholders}) COLLATE NOCASE
      AND m.score >= ?
    GROUP BY m.id
    HAVING shared >= ?
    ORDER BY shared DESC, m.score DESC NULLS LAST, m.id ASC
    LIMIT ?
  `).all(id, ...currentTags, minScore, required, limit);

  // `shared` / `total` are used by the SQL (HAVING / ORDER BY) but not the UI,
  // so they're intentionally omitted from the payload.
  const payload = rows.map(r => ({
    id:        r.id,
    title:     r.title,
    cover_url: r.cover_image ? thumbnailUrl(r.cover_image, r.cover_updated_at) : null,
    score:     r.score,
  }));

  // Bounded LRU: on overflow, evict the oldest (insertion-ordered Map).
  _similarCache.set(cacheKey, { payload, ts: Date.now() });
  if (_similarCache.size > SIMILAR_CACHE_MAX) {
    _similarCache.delete(_similarCache.keys().next().value);
  }

  res.json({ data: payload });
}));

// GET /api/manga/:id/offline-package — single batched payload the Android
// app's download queue uses to bootstrap an offline series snapshot. Returns
// manga metadata + cover URL + the full chapter list in one round-trip,
// versus the historical N round-trips (one per call to /manga/:id and
// /manga/:id/chapters).
//
// Per-chapter page lists are intentionally NOT included. /chapters/:id/pages
// is the only call that exercises the CBZ extractor, and pre-extracting an
// entire series synchronously inside a single HTTP request would either
// time out the client or starve the request queue. The downloader fetches
// pages chapter-by-chapter, which keeps memory bounded and lets the user
// cancel mid-series cheaply.
//
// `updated_at` is exposed at the top level so the client can compare against
// its local `downloaded_at` and surface a "refresh offline copy" action when
// the server-side row has been re-scanned / re-tagged.
router.get('/manga/:id/offline-package', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  // The chapters table doesn't have a literal `updated_at` column —
  // its modification timestamp is `file_mtime`, set by the library
  // scanner from the CBZ archive's (or folder's) on-disk mtime and
  // updated on every re-scan. Expose it under the same `updated_at`
  // key the rest of the API uses so the offline downloader's
  // stale-copy detector (see client/src/api/downloader.js,
  // `isChapterStale`) can compare against it without branching.
  const chapters = db.prepare(
    `SELECT id, manga_id, number, number_end, volume, volume_end, extra_label, title, folder_name, page_count, type,
            file_mtime AS updated_at
     FROM chapters
     WHERE manga_id = ?
     ORDER BY ${chapterOrderSql()}`
  ).all(manga.id);

  res.json({
    data: {
      manga: {
        ...manga,
        genres:    safeJsonParse(manga.genres, []),
        cover_url: manga.cover_image ? thumbnailUrl(manga.cover_image, manga.cover_updated_at) : null,
      },
      chapters,
      // Server-side timestamp the client can persist alongside the local
      // snapshot. Compare against the local `downloaded_at` to decide
      // whether the offline copy is stale.
      server_updated_at: manga.updated_at,
      fetched_at:        Math.floor(Date.now() / 1000),
    },
  });
}));

// PATCH /api/manga/:id — update per-manga settings or user-editable metadata
router.patch('/manga/:id', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT id FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  // `track_volumes` from older apps is ignored: volumes are detected per file.
  const { title, author, genres } = req.body;

  if (title !== undefined) {
    const trimmed = String(title).trim();
    if (!trimmed) return res.status(400).json({ error: 'title cannot be empty' });
    db.prepare('UPDATE manga SET title = ?, updated_at = unixepoch() WHERE id = ?')
      .run(trimmed, req.params.id);
  }

  if (author !== undefined) {
    const trimmed = String(author).trim();
    db.prepare('UPDATE manga SET author = ?, updated_at = unixepoch() WHERE id = ?')
      .run(trimmed || null, req.params.id);
  }

  if (genres !== undefined) {
    if (!Array.isArray(genres)) return res.status(400).json({ error: 'genres must be an array' });
    const cleaned = genres
      .map(g => (typeof g === 'string' ? g.trim() : ''))
      .filter(Boolean);
    db.prepare('UPDATE manga SET genres = ?, updated_at = unixepoch() WHERE id = ?')
      .run(JSON.stringify(cleaned), req.params.id);
  }

  const updated = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  res.json({ data: { ...updated, genres: safeJsonParse(updated.genres, []) } });
}));

// DELETE /api/manga/:id — remove manga from DB and delete its files on disk
router.delete('/manga/:id', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare('SELECT * FROM manga WHERE id = ?').get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  // Collect CBZ chapter IDs and cancel any active extractions before the
  // CASCADE clears them. cbzCache.cancelChapters aborts Phase 2 workers,
  // rejects every open page waiter with CHAPTER_REMOVED (→ HTTP 410 from
  // the image route), and removes the per-chapter cache directories. The
  // cache dirs are keyed by `<chapterId>_<mtime>`, which is why the old
  // `fs.rmSync(path.join(CBZ_CACHE_DIR, String(ch.id)))` did nothing
  // useful — it tried to remove `<CACHE_DIR>/<id>` without the mtime
  // suffix and silently no-op'd.
  const cbzIds = db.prepare(
    "SELECT id FROM chapters WHERE manga_id = ? AND type = 'cbz'"
  ).all(manga.id).map(r => r.id);
  if (cbzIds.length > 0) cbzCache.cancelChapters(cbzIds, 'Manga removed');

  // Remove from DB — CASCADE deletes chapters, pages, progress
  const deleted = deleteSeriesRows(db, [manga.id]);

  // Delete the manga folder on disk
  if (manga.path) {
    try {
      fs.rmSync(manga.path, { recursive: true, force: true });
      console.log(`[Delete] Removed manga folder: ${manga.path}`);
    } catch (err) {
      console.warn(`[Delete] Could not remove manga folder: ${err.message}`);
    }
  }

  // Covers and saved metadata. After the folder, so nothing can rescan the
  // series between its rows and its folder going away.
  await removeSeriesFiles(db, deleted);

  res.json({ message: 'Deleted' });
}));

// POST /api/scan — scan all libraries
router.post('/scan', requireAdmin, asyncWrapper(async (req, res) => {
  const status = getScanStatus();
  if (status.running) {
    return res.status(409).json({ error: 'Scan already in progress', status });
  }
  res.json({ message: 'Scan started' });
  runFullScan({ force: true, trigger: 'manual-full' })
    .catch(err => console.error('[Scan] Error:', err.message));
}));

// GET /api/scan/status — current scan progress
router.get('/scan/status', asyncWrapper(async (req, res) => {
  const status = getScanStatus();
  const hidden = hiddenLibraryIds(getDb(), req.user.id);
  if (hidden.includes(status.currentLibrary?.id)) {
    status.currentLibrary = null;
    status.currentMangaName = null;
  }
  // The message can name a folder, and doesn't say which library it came from.
  if (hidden.length > 0 && status.lastError) status.lastError = 'Scan failed';
  res.json({ data: status });
}));

// POST /api/manga/:id/scan — re-scan only this manga's folder.
//
// Cheap alternative to a full library scan when the user just wants to pick
// up freshly-added chapters for one series. Walks `manga.path` only, runs
// the same upsert / chapter-index / cover-thumbnail pipeline as the bulk
// scanner, but never touches sibling manga or runs the per-library cover /
// metadata reinforcement passes — those rely on aggregated state that
// only makes sense after a full pass.
//
// Synchronous: the response is sent only after the rescan completes so the
// MangaDetail page can re-fetch and immediately display the new chapters.
// `scanMangaDirectory` is fast for a single folder (a handful of MB of disk
// I/O at most) so blocking the request here is fine.
// Single-manga rescan is left ungated: it's a MangaDetail user action (refresh
// after dropping new chapters into a folder), not Library Management. The
// admin-only paths are the per-library and full-server scans above.
router.post('/manga/:id/scan', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare(
    'SELECT id, folder_name, path, library_id FROM manga WHERE id = ?'
  ).get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const beforeCount = db.prepare(
    'SELECT COUNT(*) AS n FROM chapters WHERE manga_id = ?'
  ).pluck().get(manga.id);

  const { scanMangaDirectory } = require('../scanner/libraryScanner');
  try {
    await scanMangaDirectory(manga.path, manga.folder_name, manga.library_id, { source: 'manual refresh' });
  } catch (err) {
    return res.status(500).json({ error: 'Scan failed: ' + err.message });
  }

  const afterCount = db.prepare(
    'SELECT COUNT(*) AS n FROM chapters WHERE manga_id = ?'
  ).pluck().get(manga.id);

  res.json({
    data: {
      before_chapter_count: beforeCount,
      after_chapter_count:  afterCount,
      added:                Math.max(0, afterCount - beforeCount),
      removed:              Math.max(0, beforeCount - afterCount),
    },
  });
}));

// GET /api/manga/:id/info — file path, chapter/volume counts, and folder size.
// `file_count` is the number of chapter entries on disk: a chapter folder
// counts as 1, a single CBZ file counts as 1. `chapter_count` + `volume_count`
// split that total by what each entry is. `size_mb` is the recursive
// on-disk size of the manga's folder. Walked on demand so the modal reflects
// the current state of the disk after a refresh, not the last scan rollup.
router.get('/manga/:id/info', asyncWrapper(async (req, res) => {
  const db = getDb();
  const manga = db.prepare(
    'SELECT id, path FROM manga WHERE id = ?'
  ).get(req.params.id);
  if (!manga) return res.status(404).json({ error: 'Manga not found' });

  const { fileCount, volumeCount } = db.prepare(`
    SELECT COUNT(*) AS fileCount, COUNT(CASE WHEN ${isVolumeSql('c')} THEN 1 END) AS volumeCount
    FROM chapters c WHERE c.manga_id = ?
  `).get(manga.id);

  let sizeBytes = 0;
  try {
    sizeBytes = await computeFolderSize(manga.path);
  } catch { /* missing folder → 0 */ }

  // Gaps in the 1..max integer sequence. We bucket each chapter into the
  // integer floor of its `number` / `volume` (so 5.5 still covers chapter 5)
  // and report the integers in [1, max] with no chapter assigned. A single
  // file can span a RANGE (Ch 10-12, v17-18), so each row is expanded into
  // every chapter/volume it covers — otherwise 11, 12 and 18 would be reported
  // missing even though they're bundled inside a multi-chapter/volume file.
  // The client shows each axis only if the series has files of that kind.
  const rows = db.prepare(
    'SELECT number, number_end, volume, volume_end FROM chapters WHERE manga_id = ?'
  ).all(manga.id);

  const chapterNumbers = rows.flatMap(r => expandChapterRange(r.number, r.number_end));
  // Alongside volumes, chapters before the first loose one are most likely
  // inside those volumes, so only gaps after it count as missing.
  const firstChapter = volumeCount > 0 && chapterNumbers.length > 0
    ? Math.floor(chapterNumbers.reduce((a, b) => Math.min(a, b)))
    : 1;
  const missingChapters = computeMissingSequence(chapterNumbers, firstChapter);
  const missingVolumes  = computeMissingSequence(rows.flatMap(r => expandChapterRange(r.volume, r.volume_end)));

  res.json({
    data: {
      path:             manga.path,
      file_count:       fileCount,
      size_mb:          Math.round((sizeBytes / (1024 * 1024)) * 100) / 100,
      chapter_count:    fileCount - volumeCount,
      volume_count:     volumeCount,
      missing_chapters: missingChapters,
      missing_volumes:  missingVolumes,
    },
  });
}));

async function computeFolderSize(rootPath) {
  let total = 0;
  const stack = [rootPath];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.stat(full);
          total += st.size;
        } catch { /* skip unreadable */ }
      }
    }
  }
  return total;
}

// ── Genres ───────────────────────────────────────────────────────────────────
//
// GET /api/genres — every distinct genre across visible libraries plus a
// representative top-rated cover per genre. Powers the Browse By Genre page.
//
// The expensive cover-resolution sub-queries are NOT run on a TTL timer.
// Instead, the payload is built lazily on first request and then kept until
// the CBZ cache auto-clear scheduler fires `genresCache.precompute()` — so
// recomputation rides along with the user's existing maintenance cadence
// (off / daily / weekly, configured in Settings → Database). When auto-clear
// is off, the payload is pinned for the process lifetime by the user's
// explicit choice. See `server/src/genresCache.js`.
//
// Service-worker StaleWhileRevalidate + Cache-Control further mean the
// browser usually paints from disk without ever touching the server.
router.get('/genres', asyncWrapper(async (req, res) => {
  res.set('Cache-Control', 'private, max-age=300, stale-while-revalidate=600');
  res.json({ data: genresCache.getPayload(hiddenLibraryIds(getDb(), req.user.id)) });
}));

// SUM of chapter-equivalents over a progress row's completed chapters that still
// exist on disk — the volume/range-weighted twin of existingCompletedCountSql,
// used for Popular Series ranking. `pAlias` is the progress-row alias in scope.
function weightedCompletedCountSql(pAlias) {
  return `(SELECT COALESCE(SUM(${readWeightSql('c')}), 0)
             FROM json_each(${pAlias}.completed_chapters) je
             JOIN chapters c ON c.id = CAST(je.value AS INTEGER)
            WHERE c.manga_id = ${pAlias}.manga_id)`;
}

// ── Favorite genres (shared) ───────────────────────────────────────────────────
//
// Ranking of genres weighted by reading history, used by BOTH `/api/stats`
// (Statistics → Favorite Genres) and `/api/home` (which feeds the ranking into
// Discover and the per-genre ribbons). Keeping it in one place guarantees the
// two views stay consistent.
//
// Weighting: each completed chapter contributes its chapter-equivalent weight
// (see `readWeightSql`) to every genre tagged on its manga — so a completed
// volume adds 4, a v17-18 file adds 8, a Ch 10-12 file adds 3, a single
// chapter adds 1.
//
// Each completed chapter ID is expanded via `json_each` and joined to
// `chapters`, mirroring the estimated-read-time query — so chapter IDs that no
// longer exist (chapter deleted since it was marked read) drop out, since an
// absent chapter has no weight. Manga with no completed chapters yield no rows
// and so never contribute.
//
// `libJoin` / `libFilter` / `libParams` are the same library-scoping fragments
// the stats route already builds; pass the all-visible-libraries variant for
// Home. Returns rows `[{ genre, chapters_read }]`, ordered by weight then name.
function computeFavoriteGenres(db, { userId, libJoin, libFilter, libParams, limit }) {
  return db.prepare(`
    SELECT g.genre as genre,
           SUM(${readWeightSql('c')}) as chapters_read
    FROM progress p, json_each(p.completed_chapters) je
    JOIN chapters c     ON c.id = CAST(je.value AS INTEGER)
    JOIN manga m        ON m.id = p.manga_id
    JOIN manga_genres g ON g.manga_id = p.manga_id
    ${libJoin}
    WHERE p.user_id = ?
      AND ${libFilter}
    GROUP BY g.genre COLLATE NOCASE
    ORDER BY chapters_read DESC, g.genre ASC
    LIMIT ${Number(limit)}
  `).all(userId, ...libParams);
}

// COUNT of a progress row's completed chapters that still exist on disk.
// Expands the `completed_chapters` JSON array and inner-joins `chapters`, so
// IDs of chapters deleted since they were marked read drop out — the same basis
// used by `computeFavoriteGenres` and the estimated-read-time aggregate. Keeping
// every "chapters read" count on this basis stops the views from disagreeing,
// and prevents a manga's completed_count from ever exceeding its live chapter
// total. `pAlias` is the progress-row alias in scope at the call site. Returns a
// scalar-subquery SQL fragment with no bound params.
//
// Note this is deliberately NOT volume/range-weighted (unlike
// `weightedCompletedCountSql`, used for Popular Series ranking, and
// `computeFavoriteGenres`). It backs Home's "continue reading" progress, where
// the count must be literal chapters and can never exceed a manga's live total.
function existingCompletedCountSql(pAlias) {
  return `(SELECT COUNT(*)
             FROM json_each(${pAlias}.completed_chapters) je
             JOIN chapters c ON c.id = CAST(je.value AS INTEGER)
            WHERE c.manga_id = ${pAlias}.manga_id)`;
}

// ── Statistics ───────────────────────────────────────────────────────────────

// Keyed by library_id (null key = all libraries). Cleared every 5 minutes per
// slot. Keeping the cache at all because the genre aggregates walk json_each
// for every manga; caching keeps the Statistics page snappy when the user
// toggles between libraries.
const _statsCache = new Map(); // key -> { payload, ts }
const STATS_TTL_MS = 5 * 60 * 1000;

function cacheKey(userId, libraryId, hidden) {
  const lib = libraryId == null ? '__all__' : `lib:${libraryId}`;
  return `u:${userId}|${lib}|${accessKey(hidden)}`;
}

// GET /api/stats  —  optional ?library_id=N scopes every aggregate to one
// library; omit for All Libraries.
router.get('/stats', asyncWrapper(async (req, res) => {
  const db = getDb();
  const userId = req.user.id;

  const hidden = hiddenLibraryIds(db, userId);

  let libraryId = null;
  if (req.query.library_id !== undefined && req.query.library_id !== '') {
    const parsed = parseInt(req.query.library_id, 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return res.status(400).json({ error: 'library_id must be a positive integer' });
    }
    const exists = db.prepare('SELECT 1 FROM libraries WHERE id = ?').pluck().get(parsed);
    if (!exists || hidden.includes(parsed)) return res.status(404).json({ error: 'Library not found' });
    libraryId = parsed;
  }

  const key = cacheKey(userId, libraryId, hidden);
  const cached = _statsCache.get(key);
  const now = Date.now();
  if (cached && (now - cached.ts) < STATS_TTL_MS) {
    return res.json({ data: cached.payload });
  }

  // Every aggregate either filters on `m.library_id` directly or joins
  // through `manga` to do so. Building the JOIN + WHERE fragments once keeps
  // each query body consistent. In All-Libraries scope we exclude manga whose
  // library has `show_in_all = 0` — matching the visibility rule already
  // enforced for /api/library, /api/home, /api/genres, and /api/gallery — so
  // hiding a library from All Libraries hides it from these stats too.
  const libJoin   = libraryId == null
    ? 'LEFT JOIN libraries l ON l.id = m.library_id'
    : '';
  const libFilter = libraryId == null
    ? `(m.library_id IS NULL OR l.show_in_all = 1)${visibleLibrarySql(hidden)}`
    : 'm.library_id = ?';
  const libParams = libraryId == null ? [] : [libraryId];

  const { total_manga } = db.prepare(`
    SELECT COUNT(*) as total_manga
    FROM manga m
    ${libJoin}
    WHERE ${libFilter}
  `).get(...libParams);

  // Total Chapters reports chapter-EQUIVALENTS, not raw file rows: a volume
  // counts as 4, a v17-18 file as 8, a Ch 10-12 file as 3 (see readWeightSql).
  // This keeps the inventory tile in the same unit as the reading stats below;
  // it deliberately diverges from the per-file chapter list on MangaDetail.
  const { total_chapters } = db.prepare(`
    SELECT COALESCE(SUM(${readWeightSql('c')}), 0) as total_chapters
    FROM chapters c
    JOIN manga m ON m.id = c.manga_id
    ${libJoin}
    WHERE ${libFilter}
  `).get(...libParams);

  const { total_pages } = db.prepare(`
    SELECT COALESCE(SUM(c.page_count), 0) as total_pages
    FROM chapters c
    JOIN manga m ON m.id = c.manga_id
    ${libJoin}
    WHERE ${libFilter}
  `).get(...libParams);

  // Genre inventory — normalised `manga_genres` table keeps this cheap.
  const { total_genres } = db.prepare(`
    SELECT COUNT(DISTINCT g.genre COLLATE NOCASE) as total_genres
    FROM manga_genres g
    JOIN manga m ON m.id = g.manga_id
    ${libJoin}
    WHERE ${libFilter}
  `).get(...libParams);

  const top_genres = db.prepare(`
    SELECT g.genre as genre, COUNT(*) as count
    FROM manga_genres g
    JOIN manga m ON m.id = g.manga_id
    ${libJoin}
    WHERE ${libFilter}
    GROUP BY g.genre COLLATE NOCASE
    ORDER BY count DESC, g.genre ASC
    LIMIT 10
  `).all(...libParams).map(r => ({ genre: r.genre, count: r.count }));

  // Favorite Genres — ranking weighted by reading history, where a volume
  // counts as 4 chapters. Shared with /api/home so both views agree. See
  // `computeFavoriteGenres` for the weighting and the volume/chapter rule.
  const favorite_genres = computeFavoriteGenres(db, {
    userId, libJoin, libFilter, libParams, limit: 10,
  }).map(r => ({
    genre: r.genre,
    chapters_read: r.chapters_read,
  }));

  // Estimated read time via a single JOIN — no JS iteration over all chapters
  const { estimated_read_time_minutes } = db.prepare(`
    SELECT COALESCE(
      ROUND(SUM(COALESCE(c.page_count, 40) * 0.5)),
      0
    ) as estimated_read_time_minutes
    FROM progress p, json_each(p.completed_chapters) je
    JOIN chapters c ON c.id = CAST(je.value AS INTEGER)
    JOIN manga m    ON m.id = p.manga_id
    ${libJoin}
    WHERE p.user_id = ?
      AND ${libFilter}
  `).get(userId, ...libParams);

  // Popular Series — ranked by chapter-EQUIVALENTS read (volume = 4, ranges
  // expanded; see weightedCompletedCountSql), so a reader of volume-based
  // series ranks alongside one reading single chapters. Counts only chapters
  // that still exist, so a deleted chapter drops out of both value and order.
  const top_manga = db.prepare(`
    SELECT p.manga_id as id, m.title, m.cover_image, m.cover_updated_at,
           ${weightedCompletedCountSql('p')} as chapters_read
    FROM progress p
    JOIN manga m ON m.id = p.manga_id
    ${libJoin}
    WHERE p.user_id = ?
      AND ${libFilter}
    ORDER BY chapters_read DESC
    LIMIT 10
  `).all(userId, ...libParams).map(r => ({
    id: r.id,
    title: r.title,
    cover_url: r.cover_image ? thumbnailUrl(r.cover_image, r.cover_updated_at) : null,
    chapters_read: r.chapters_read,
  }));

  // Total disk size is now a single SUM over cached per-manga values —
  // previously this walked every library, which doesn't scale past a few TB.
  const { total_size_bytes } = db.prepare(`
    SELECT COALESCE(SUM(m.bytes_on_disk), 0) as total_size_bytes
    FROM manga m
    ${libJoin}
    WHERE ${libFilter}
  `).get(...libParams);

  const payload = {
    library_id: libraryId,
    total_manga,
    total_chapters,
    total_pages,
    total_size_bytes,
    total_genres,
    estimated_read_time_minutes: Math.round(estimated_read_time_minutes || 0),
    top_genres,
    favorite_genres,
    top_manga,
  };
  _statsCache.set(key, { payload, ts: Date.now() });

  res.json({ data: payload });
}));

// ── Home page ────────────────────────────────────────────────────────────────
//
// Single aggregate endpoint that powers the Home landing page. Everything is
// scoped to libraries that are visible in the "All Libraries" view
// (`libraries.show_in_all = 1` or `manga.library_id IS NULL`) — a library
// hidden from All Libraries never surfaces on Home either.
//
// Response is cached in-memory with a short TTL (30 s) to absorb the rapid
// repeat-fetches caused by PWA prefetching, client-side StaleWhileRevalidate,
// and bfcache restores. All underlying queries hit indexed columns; cache is
// there to keep per-request cost ~0, not because any single query is slow.

const HOME_TTL_MS = 30 * 1000;
// Cache keyed by `u:<userId>|<sha1(all home params)>` (built in the /home
// handler): per-user because continue-reading / favourites / discover are
// user-scoped, and per-param-hash so two clients with different Discover
// filters never collide. The short TTL keeps memory tiny.
const _homeCache = new Map(); // key -> { payload, ts }

// Periodic eviction for the TTL caches that have no size cap (_homeCache and
// _statsCache only check expiry on read, so entries for departed users /
// param-hashes would otherwise sit in memory for the process lifetime; the
// listing caches near the top of this file are already LRU-capped). Each
// cache is swept against its own TTL. `.unref()` so the timer never holds up
// shutdown.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of _homeCache) {
    if (now - v.ts >= HOME_TTL_MS) _homeCache.delete(k);
  }
  for (const [k, v] of _statsCache) {
    if (now - v.ts >= STATS_TTL_MS) _statsCache.delete(k);
  }
  // _similarCache is size-capped, but sweep expired entries too so a burst of
  // one-off manga views doesn't hold stale payloads until the cap forces them out.
  for (const [k, v] of _similarCache) {
    if (now - v.ts >= SIMILAR_TTL_MS) _similarCache.delete(k);
  }
}, 60 * 1000).unref();

// Caller-tunable limits, bounded to protect the server from pathological
// clients. The client only ever sends defaults right now; these exist so the
// endpoint remains safe if the client layer is ever swapped out.
const HOME_LIMITS = {
  continue:     { default: 15, max: 50 },
  discover:     { default: 30, max: 60 },
  gallery:      { default: 50, max: 100 },
  // Per-genre "Top Manga in X" ribbons return a candidate pool now (the
  // client picks a stable seeded-random ~15-item visible slice on the same
  // cadence as Discover), so the default size is bigger than the old 15.
  genreRibbons: { default: 50, max: 100 },
  recent:       { default: 15, max: 30 }, // recently added titles
};

// Default minimum AniList/MAL score for the per-genre ribbons. The user can
// override this from Settings → Homepage Settings; the value is sent in
// `min_score` and clamped to [0, 10] server-side.
const HOME_DEFAULT_MIN_SCORE = 7;

function clampLimit(q, cfg) {
  const n = parseInt(q, 10);
  if (!Number.isFinite(n) || n <= 0) return cfg.default;
  return Math.min(n, cfg.max);
}

function clampMinScore(q) {
  if (q === undefined || q === null || q === '') return HOME_DEFAULT_MIN_SCORE;
  const n = parseFloat(q);
  if (!Number.isFinite(n)) return HOME_DEFAULT_MIN_SCORE;
  return Math.max(0, Math.min(10, n));
}

// Generic helpers for the Discover-filter query params. The handler tolerates
// missing / malformed input by falling back to the supplied default — bad
// values from a stale client never cause a 500.
function clampScore(q, fallback) {
  if (q === undefined || q === null || q === '') return fallback;
  const n = parseFloat(q);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(10, n));
}
function clampInt(q, fallback, min, max) {
  if (q === undefined || q === null || q === '') return fallback;
  const n = parseInt(q, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
function parseCsv(q) {
  if (typeof q !== 'string' || !q) return [];
  return q.split(',').map(s => s.trim()).filter(Boolean);
}
function parseCsvLower(q) {
  return parseCsv(q).map(s => s.toLowerCase());
}
function parseCsvInt(q) {
  return parseCsv(q)
    .map(s => parseInt(s, 10))
    .filter(n => Number.isFinite(n) && n > 0);
}

// Short hash for the /api/home cache key. We include every filter param in
// the key, so a stable, collision-resistant digest keeps the string compact.
const _crypto = require('crypto');
function sha1Short(s) {
  return _crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

// Drop a single user's /api/home cache slot(s). Called by the userPreferences
// PUT handler when a home-affecting key changes. Walks the small in-memory
// Map; cheap at any realistic size (one slot per (user × param-hash)).
function deleteHomeCacheForUser(userId) {
  const prefix = `u:${userId}|`;
  for (const k of _homeCache.keys()) {
    if (k.startsWith(prefix)) _homeCache.delete(k);
  }
}

// Parse + clamp the /api/home query params into a canonical object. Shared by
// the request handler and the background warmer so both derive the exact same
// cache key from the same inputs — see `homeCacheKey`. Every field falls back
// to a "behave as before" default, so a client that omits a param (or the
// warmer replaying an older param set) still gets today's behaviour.
function parseHomeParams(query) {
  return {
    minScore:               clampMinScore(query.min_score),
    discoverMinScore:       clampScore(query.discover_min_score, 0),
    discoverExcludedGenres: parseCsvLower(query.discover_excluded_genres),
    discoverMinMatchCount:  clampInt(query.discover_min_match_count, 1, 1, 6),
    discoverLibraryIds:     parseCsvInt(query.discover_library_ids),
    discoverSkipBookmarked: query.discover_skip_bookmarked === '1',
    favoriteGenresOverride: parseCsv(query.favorite_genres),
    genreRibbonCount:       clampInt(query.genre_ribbon_count, 4, 1, 8),
    recentWindowHours:      clampInt(query.recent_window_hours, 0, 0, 24 * 365),
    limContinue: clampLimit(query.continue_limit, HOME_LIMITS.continue),
    limDiscover: clampLimit(query.discover_limit, HOME_LIMITS.discover),
    limGallery:  clampLimit(query.gallery_limit,  HOME_LIMITS.gallery),
    limRibbon:   clampLimit(query.ribbon_limit,   HOME_LIMITS.genreRibbons),
    limRecent:   clampLimit(query.recent_limit,   HOME_LIMITS.recent),
  };
}

// Cache key = user_id + a hash of every param that affects the payload.
// continue_reading / favourite genres / discover are all per-user, so one
// user's Home must never be served to another; the param hash keeps two
// clients with different Discover filters from colliding either. The key
// ordering is fixed here (not the caller's object order) so the handler and the
// warmer always produce a byte-identical key for the same params.
//
// `hidden` is the user's hiddenLibraryIds(), so a change of access is a new key.
// `version` is homeVersion(), so new series and chapters are one too.
function homeCacheKey(userId, p, hidden, version) {
  return `u:${userId}|` + sha1Short(JSON.stringify({
    hidden,
    version,
    minScore: p.minScore,
    discoverMinScore: p.discoverMinScore,
    discoverExcludedGenres: p.discoverExcludedGenres,
    discoverMinMatchCount: p.discoverMinMatchCount,
    discoverLibraryIds: p.discoverLibraryIds,
    discoverSkipBookmarked: p.discoverSkipBookmarked,
    favoriteGenresOverride: p.favoriteGenresOverride,
    genreRibbonCount: p.genreRibbonCount,
    recentWindowHours: p.recentWindowHours,
    limContinue: p.limContinue,
    limDiscover: p.limDiscover,
    limGallery: p.limGallery,
    limRibbon: p.limRibbon,
    limRecent: p.limRecent,
  }));
}

// Changes whenever the Recently Added or Recently Updated ribbon would look
// different, whichever way the series or chapters were found (watcher, library
// scan, download). An open Home page polls it to know when to refetch. Titles
// and covers are included because a scan fills them in after adding the series.
// Both queries walk an index and stop at the longest ribbon a client can ask for.
function homeVersion(db, hidden) {
  const newest = (columns, where, order) => db.prepare(`
    SELECT m.id, m.title, m.cover_updated_at${columns}
    FROM manga m
    LEFT JOIN libraries l ON l.id = m.library_id
    WHERE (m.library_id IS NULL OR l.show_in_all = 1)${visibleLibrarySql(hidden)}${where}
    ORDER BY ${order} DESC, m.id DESC
    LIMIT ?
  `).raw().all(HOME_LIMITS.recent.max);
  return sha1Short(JSON.stringify([
    newest('', '', 'm.created_at'),
    newest(', m.chapters_added_at', ' AND m.chapters_added_at IS NOT NULL', 'm.chapters_added_at'),
  ]));
}

// ── Home working-set warmer ──────────────────────────────────────────────────
// Track the most recent param set each user requested Home with. The warmer
// (driven from index.js on an interval) replays these to keep the SQLite + OS
// page cache for the Home working set resident, so a return-after-idle load
// runs against a warm DB instead of cold disk. Replaying the *actual* last-seen
// params (rather than reconstructing them from stored prefs) guarantees the
// warmed cache key matches what the client will next request.
const _homeWarmSet = new Map(); // userId -> { params, ts }

function recordHomeActivity(userId, params) {
  _homeWarmSet.set(userId, { params, ts: Date.now() });
}

// Build the full Home payload for a user. Pure read side — no req/res, so both
// the request handler and the warmer call it. All queries are synchronous
// (better-sqlite3), so this returns the payload directly.
function buildHomePayload(db, userId, p, hidden, version) {
  const visible = `(m.library_id IS NULL OR l.show_in_all = 1)${visibleLibrarySql(hidden)}`;

  // ── Continue Reading ─────────────────────────────────────────────────────
  // Manga the user has opened, most-recent first. Joined to chapters so the
  // UI can show the label of the current chapter without a follow-up fetch.
  const continueReadingRows = db.prepare(`
    SELECT m.id, m.title, m.library_id, m.cover_image, m.cover_updated_at,
           p.current_chapter_id, p.current_page, p.last_read_at,
           c.number AS cur_number, c.number_end AS cur_number_end,
           c.volume AS cur_volume, c.volume_end AS cur_volume_end,
           c.folder_name AS cur_folder, c.extra_label AS cur_extra_label,
           c.page_count AS cur_page_count,
           (SELECT COUNT(*) FROM chapters ch WHERE ch.manga_id = m.id) AS total_chapters,
           ${existingCompletedCountSql('p')} AS completed_count
    FROM progress p
    JOIN manga m ON m.id = p.manga_id
    LEFT JOIN libraries l ON l.id = m.library_id
    LEFT JOIN chapters c  ON c.id = p.current_chapter_id
    WHERE p.user_id = ?
      AND ${visible}
    ORDER BY p.last_read_at DESC
    LIMIT ?
  `).all(userId, p.limContinue);

  const continue_reading = continueReadingRows.map(r => ({
    id:                r.id,
    title:             r.title,
    library_id:        r.library_id,
    cover_url:         r.cover_image ? thumbnailUrl(r.cover_image, r.cover_updated_at) : null,
    current_chapter_id: r.current_chapter_id,
    current_chapter: r.current_chapter_id ? {
      id:          r.current_chapter_id,
      folder_name: r.cur_folder,
      number:      r.cur_number,
      number_end:  r.cur_number_end,
      volume:      r.cur_volume,
      volume_end:  r.cur_volume_end,
      extra_label: r.cur_extra_label,
      page_count:  r.cur_page_count,
    } : null,
    current_page:      r.current_page,
    total_chapters:    r.total_chapters,
    completed_count:   r.completed_count || 0,
    last_read_at:      r.last_read_at,
  }));

  // ── Favorite genres (scoped to visible libraries) ─────────────────────────
  // When the client passes a `favorite_genres` override (the user selected
  // Manual mode in Settings), skip the chapters-read derivation entirely and
  // use the supplied list. Capped at 6 to match the manual picker limit.
  //
  // Otherwise derive the ranking from reading history via the shared
  // `computeFavoriteGenres` helper — the same volume-weighted computation that
  // powers Statistics → Favorite Genres — so Discover and the genre ribbons
  // below stay consistent with the Statistics view. Scoped to all visible
  // libraries (Home has no per-library switch); kept at 8 to bound how many
  // genres feed Discover and the ribbons.
  let favoriteGenres;
  if (p.favoriteGenresOverride.length > 0) {
    favoriteGenres = p.favoriteGenresOverride.slice(0, 6);
  } else {
    favoriteGenres = computeFavoriteGenres(db, {
      userId,
      libJoin:   'LEFT JOIN libraries l ON l.id = m.library_id',
      libFilter: visible,
      libParams: [],
      limit:     8,
    }).map(r => r.genre);
  }

  // A min-match requirement higher than the number of favourite genres in play
  // is unsatisfiable — match_count can never exceed favoriteGenres.length — and
  // would silently empty Discover. Clamp to the available count so the filter
  // degrades to "match as many favourites as you have" rather than returning
  // nothing. The Settings UI caps the control in Manual mode, but this also
  // covers Home forwarding a stale or cross-device pref, and any direct API
  // caller. When favoriteGenres is empty the Discover block below is skipped
  // entirely, so this is only consulted with at least one genre in play.
  const effectiveMinMatchCount = Math.min(p.discoverMinMatchCount, favoriteGenres.length);

  // ── Discover New Series ──────────────────────────────────────────────────
  // Unread manga (no progress row, or a progress row with zero completed
  // chapters) tagged with at least one favorite genre. Ranked by match count
  // so a manga matching 3 of the top genres ranks above one matching 1.
  // Unrated AniList/MAL score sinks to the bottom within each match-count
  // tier so the user sees scored picks first.
  //
  // Optional user-tunable filters layered on top:
  //   * discoverMinScore           — `m.score >= ?` (0 disables)
  //   * discoverExcludedGenres     — drop any manga tagged with a blacklisted
  //                                  genre, not just the genre row itself, so
  //                                  Action+Ecchi is removed wholesale when
  //                                  Ecchi is excluded
  //   * discoverLibraryIds         — restrict to a subset of libraries (also
  //                                  must still pass the show_in_all gate)
  //   * discoverSkipBookmarked     — exclude manga that already appear in any
  //                                  of the user's reading lists
  //   * discoverMinMatchCount      — HAVING-clause filter on the COUNT()
  let discover_candidates = [];
  if (favoriteGenres.length > 0) {
    const placeholders = favoriteGenres.map(() => '?').join(',');
    let extraWhere   = '';
    let havingClause = '';
    const extraParams = [];

    if (p.discoverMinScore > 0) {
      extraWhere += ' AND m.score >= ?';
      extraParams.push(p.discoverMinScore);
    }
    if (p.discoverLibraryIds.length > 0) {
      extraWhere += ` AND m.library_id IN (${p.discoverLibraryIds.map(() => '?').join(',')})`;
      extraParams.push(...p.discoverLibraryIds);
    }
    if (p.discoverExcludedGenres.length > 0) {
      const exPh = p.discoverExcludedGenres.map(() => '?').join(',');
      extraWhere += `
        AND m.id NOT IN (
          SELECT manga_id FROM manga_genres
          WHERE genre IN (${exPh}) COLLATE NOCASE
        )`;
      extraParams.push(...p.discoverExcludedGenres);
    }
    if (p.discoverSkipBookmarked) {
      extraWhere += `
        AND m.id NOT IN (
          SELECT manga_id FROM reading_list_manga
          WHERE list_id IN (SELECT id FROM reading_lists WHERE user_id = ?)
        )`;
      extraParams.push(userId);
    }
    if (effectiveMinMatchCount > 1) {
      havingClause = ' HAVING match_count >= ?';
      extraParams.push(effectiveMinMatchCount);
    }

    discover_candidates = db.prepare(`
      SELECT m.id, m.title, m.library_id, m.cover_image, m.cover_updated_at, m.score,
             COUNT(DISTINCT g.genre COLLATE NOCASE) AS match_count
      FROM manga m
      JOIN manga_genres g ON g.manga_id = m.id
      LEFT JOIN libraries l ON l.id = m.library_id
      LEFT JOIN progress p  ON p.manga_id = m.id AND p.user_id = ?
      WHERE ${visible}
        AND (p.manga_id IS NULL
             OR p.completed_chapters IS NULL
             OR p.completed_chapters = '[]')
        AND g.genre IN (${placeholders}) COLLATE NOCASE
        ${extraWhere}
      GROUP BY m.id
      ${havingClause}
      ORDER BY match_count DESC, m.score DESC NULLS LAST, m.id ASC
      LIMIT ?
    `).all(userId, ...favoriteGenres, ...extraParams, p.limDiscover).map(r => ({
      id:          r.id,
      title:       r.title,
      library_id:  r.library_id,
      cover_url:   r.cover_image ? thumbnailUrl(r.cover_image, r.cover_updated_at) : null,
      score:       r.score,
      match_count: r.match_count,
    }));
  }

  // ── Art Gallery ──────────────────────────────────────────────────────────
  const galleryRows = db.prepare(`
    SELECT ag.id, ag.manga_id, m.title AS manga_title,
           ag.chapter_id, c.folder_name AS chapter_folder,
           c.number AS chapter_number, c.volume AS chapter_volume,
           c.file_mtime AS chapter_file_mtime,
           ag.page_id, pg.page_index, pg.width, pg.height, ag.created_at
    FROM art_gallery ag
    JOIN manga m    ON m.id = ag.manga_id
    JOIN chapters c ON c.id = ag.chapter_id
    JOIN pages pg   ON pg.id = ag.page_id
    LEFT JOIN libraries l ON l.id = m.library_id
    WHERE ${visible}
    ORDER BY ag.created_at DESC
    LIMIT ?
  `).all(p.limGallery);

  const art_gallery = galleryRows.map(r => ({
    id:              r.id,
    manga_id:        r.manga_id,
    manga_title:     r.manga_title,
    chapter_id:      r.chapter_id,
    chapter_folder_name: r.chapter_folder,
    chapter_number:  r.chapter_number,
    chapter_volume:  r.chapter_volume,
    page_id:         r.page_id,
    page_index:      r.page_index,
    // Natural pixel dimensions, so the home-page ribbon can render
    // landscape spreads at the correct aspect ratio (fullSize mode in
    // ArtGalleryRibbon). Same shape as /api/gallery/all returns.
    width:           r.width,
    height:          r.height,
    page_image_url:  `/api/pages/${r.page_id}/image`,
    // Downscaled copy the ribbon renders — see scanner/galleryThumbs.js.
    thumb_url:       galleryThumbUrl(r.page_id, r.chapter_file_mtime),
    created_at:      r.created_at,
  }));

  // ── Top Manga per Favorite Genre (up to 8 ribbons) ───────────────────────
  // Returns a *candidate pool* per genre. The client shuffles each pool with
  // the same seed that drives the Discover ribbon (XORed with a per-genre
  // hash so each ribbon rotates independently) and slices to the visible
  // window. This is why the query is filtered by score >= min_score and
  // ordered by id rather than score — randomisation happens client-side, so
  // the server only needs a deterministic, threshold-filtered candidate set.
  const topByGenreStmt = db.prepare(`
    SELECT m.id, m.title, m.library_id, m.cover_image, m.cover_updated_at, m.score
    FROM manga m
    JOIN manga_genres g ON g.manga_id = m.id
    LEFT JOIN libraries l ON l.id = m.library_id
    WHERE ${visible}
      AND g.genre = ? COLLATE NOCASE
      AND m.score IS NOT NULL
      AND m.score >= ?
    ORDER BY m.id ASC
    LIMIT ?
  `);

  const favorite_genres_ribbons = favoriteGenres.slice(0, p.genreRibbonCount).map(genre => ({
    genre,
    manga: topByGenreStmt.all(genre, p.minScore, p.limRibbon).map(r => ({
      id:        r.id,
      title:     r.title,
      library_id: r.library_id,
      cover_url: r.cover_image ? thumbnailUrl(r.cover_image, r.cover_updated_at) : null,
      score:     r.score,
    })),
  })).filter(r => r.manga.length > 0);

  // ── Recently Added ───────────────────────────────────────────────────────
  // Newest manga rows by created_at, scoped to visible libraries. Surfaces
  // titles produced by the most recent scan without forcing a Library re-sort.
  // `recentWindowHours = 0` (default) keeps today's unbounded behaviour; a
  // positive value caps the ribbon to "added in the last N hours."
  const recentlyAddedRows = db.prepare(`
    SELECT m.id, m.title, m.library_id, m.cover_image, m.cover_updated_at, m.score, m.created_at
    FROM manga m
    LEFT JOIN libraries l ON l.id = m.library_id
    WHERE ${visible}
      AND (? = 0 OR m.created_at >= unixepoch() - ? * 3600)
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT ?
  `).all(p.recentWindowHours, p.recentWindowHours, p.limRecent);
  const recently_added = recentlyAddedRows.map(r => ({
    id:         r.id,
    title:      r.title,
    library_id: r.library_id,
    cover_url:  r.cover_image ? thumbnailUrl(r.cover_image, r.cover_updated_at) : null,
    score:      r.score,
    created_at: r.created_at,
  }));

  // ── Recently Updated ─────────────────────────────────────────────────────
  // Series that gained chapters after they were first added — via the Third
  // Party Updater or files dropped into the library.
  const recently_updated = db.prepare(`
    SELECT m.id, m.title, m.library_id, m.cover_image, m.cover_updated_at, m.score, m.chapters_added_at
    FROM manga m
    LEFT JOIN libraries l ON l.id = m.library_id
    WHERE ${visible}
      AND m.chapters_added_at IS NOT NULL
    ORDER BY m.chapters_added_at DESC, m.id DESC
    LIMIT ?
  `).all(p.limRecent).map(r => ({
    id:                r.id,
    title:             r.title,
    library_id:        r.library_id,
    cover_url:         r.cover_image ? thumbnailUrl(r.cover_image, r.cover_updated_at) : null,
    score:             r.score,
    chapters_added_at: r.chapters_added_at,
  }));

  return {
    version,
    continue_reading,
    discover_candidates,
    recently_added,
    recently_updated,
    art_gallery,
    favorite_genres_ribbons,
  };
}

// Warm the Home working set for recently-active users. Driven from index.js on
// an interval. Replays each warm-set user's last-seen params through
// buildHomePayload — which touches the same tables a real Home request reads —
// so the SQLite + OS page cache stays resident and a return-after-idle load
// runs warm. The rebuilt payload is also written into _homeCache under the
// identical key the client will request, so a return within the TTL is an
// outright cache hit; after the TTL the read path recomputes against the warm
// DB (still fast). Freshness is unchanged — TTL is not extended.
//
// better-sqlite3 is synchronous, so one buildHomePayload blocks the event loop
// for its duration. To avoid a pass of up to `maxUsers` back-to-back queries
// blocking request handling in a single tick, we `await` a macrotask yield
// between users — each user's query still runs synchronously, but a real
// request queued behind the warmer gets serviced between users rather than
// after all of them. Returns a Promise resolving to the number warmed.
//
// The caller (index.js) skips a pass while a scan is running, and guards
// against overlapping passes, since a scan is the most I/O-heavy op and
// warming would only contend with it.
async function warmHome({ maxUsers = 8, windowMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  const now = Date.now();
  // Drop entries outside the window so the map can't grow without bound.
  for (const [uid, v] of _homeWarmSet) {
    if (now - v.ts > windowMs) _homeWarmSet.delete(uid);
  }
  const users = [..._homeWarmSet.entries()]
    .sort((a, b) => b[1].ts - a[1].ts) // most-recently-seen first
    .slice(0, Math.max(0, maxUsers));
  if (users.length === 0) return 0;

  const db = getDb();
  let warmed = 0;
  for (let i = 0; i < users.length; i++) {
    const [userId, { params }] = users[i];
    try {
      const hidden = hiddenLibraryIds(db, userId);
      const version = homeVersion(db, hidden);
      const payload = buildHomePayload(db, userId, params, hidden, version);
      _homeCache.set(homeCacheKey(userId, params, hidden, version), { payload, ts: Date.now() });
      warmed++;
    } catch (err) {
      console.warn(`[Home warm] user ${userId} failed: ${err.message}`);
    }
    // Yield to the event loop between users (not after the last) so pending
    // requests are serviced between warm queries instead of after the whole
    // pass. setImmediate drains I/O callbacks ahead of the next user.
    if (i < users.length - 1) await new Promise(resolve => setImmediate(resolve));
  }
  return warmed;
}

// One-shot warm at startup: seed the default user (id 1) with default params so
// the very first Home load after a cold boot runs against a warm DB. Real
// users' actual param sets enter the warm set as they hit /api/home. The DB
// warmth is largely param-independent (same tables), so even if user 1 has
// custom prefs this still primes the working set.
function warmHomeStartup() {
  try {
    const params = parseHomeParams({});
    recordHomeActivity(1, params);
    const db = getDb();
    const hidden = hiddenLibraryIds(db, 1);
    const version = homeVersion(db, hidden);
    const payload = buildHomePayload(db, 1, params, hidden, version);
    _homeCache.set(homeCacheKey(1, params, hidden, version), { payload, ts: Date.now() });
  } catch (err) {
    console.warn(`[Home warm] startup warm failed: ${err.message}`);
  }
}

// GET /api/home
router.get('/home', asyncWrapper(async (req, res) => {
  // Browser HTTP cache backs up the service worker's StaleWhileRevalidate.
  // Helps non-PWA tabs and incognito windows where the SW isn't active.
  res.set('Cache-Control', 'private, max-age=30, stale-while-revalidate=300');

  const userId = req.user.id;
  const params = parseHomeParams(req.query);

  // Remember this user's most recent param set so the background warmer can
  // replay it (see warmHome). Recorded on every request, hit or miss.
  recordHomeActivity(userId, params);

  const db = getDb();
  const hidden = hiddenLibraryIds(db, userId);
  const version = homeVersion(db, hidden);
  const cacheKey = homeCacheKey(userId, params, hidden, version);
  const cached = _homeCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < HOME_TTL_MS) {
    return res.json({ data: cached.payload });
  }

  const payload = buildHomePayload(db, userId, params, hidden, version);
  _homeCache.set(cacheKey, { payload, ts: Date.now() });

  res.json({ data: payload });
}));

// GET /api/home/version — the `version` a fresh /api/home would carry
router.get('/home/version', asyncWrapper(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const db = getDb();
  res.json({ data: { version: homeVersion(db, hiddenLibraryIds(db, req.user.id)) } });
}));


/**
 * Translate a user-entered search string into a `{ clause, params }` pair that
 * slots into the WHERE of a library listing query.
 *
 * Semantics:
 *   - No comma (single term): title OR author whole-word match via manga_fts,
 *     OR exact genre match via manga_genres. "Yona" finds "Yona of the Dawn";
 *     "Daw" does not. "romance" finds manga tagged Romance.
 *   - Comma-separated: every term must match a genre exactly (AND). Matches
 *     the historical comma-list tag filter.
 *
 * FTS5 MATCH expression is built by stripping everything that isn't a letter,
 * number, or whitespace (neutralising FTS5 operators like *, ", -, : ) and
 * then phrase-quoting each surviving word and joining with AND. An empty
 * input — or one made entirely of punctuation — skips the FTS branch and
 * matches only against exact genre.
 */
function buildSearchClause(search) {
  if (!search) return { clause: '', params: [] };
  const terms = String(search).split(',').map(t => t.trim()).filter(Boolean);
  if (terms.length === 0) return { clause: '', params: [] };

  if (terms.length === 1) {
    const term = terms[0];
    const match = toFtsMatchQuery(term);
    if (!match) {
      return {
        clause: ` AND m.id IN (SELECT manga_id FROM manga_genres WHERE genre = ? COLLATE NOCASE)`,
        params: [term],
      };
    }
    return {
      clause: ` AND (
        m.id IN (SELECT rowid FROM manga_fts WHERE manga_fts MATCH ?)
        OR m.id IN (SELECT manga_id FROM manga_genres WHERE genre = ? COLLATE NOCASE)
      )`,
      params: [match, term],
    };
  }

  // Multi-term comma list: all terms must match a genre. Repeated subquery
  // pattern lets the optimizer hit the manga_genres PK once per term.
  const clause = terms.map(() =>
    ` AND m.id IN (SELECT manga_id FROM manga_genres WHERE genre = ? COLLATE NOCASE)`
  ).join('');
  return { clause, params: terms };
}

function toFtsMatchQuery(text) {
  const words = String(text)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return null;
  return words.map(w => `"${w}"`).join(' AND ');
}

module.exports = router;
// Cache invalidation hook used by routes/userPreferences.js when a
// home-affecting key changes. Kept on the module exports so the prefs route
// doesn't depend on the internal _homeCache Map directly.
module.exports.deleteHomeCacheForUser = deleteHomeCacheForUser;
// Home working-set warmer, driven from index.js. `warmHomeStartup` primes the
// default user once at boot; `warmHome` runs on an interval for recently-active
// users. See buildHomePayload / _homeWarmSet.
module.exports.warmHome = warmHome;
module.exports.warmHomeStartup = warmHomeStartup;
// Exported for tests (seed the warm set / build a canonical param object
// without going through the HTTP handler). Harmless pure helpers.
module.exports.recordHomeActivity = recordHomeActivity;
module.exports.parseHomeParams = parseHomeParams;
