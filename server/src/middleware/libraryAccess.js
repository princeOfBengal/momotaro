const path = require('path');
const { getDb } = require('../db/database');
const { hiddenLibraryIds, mediaUserId } = require('../auth/libraryAccess');
const { requireClientOrAdmin } = require('./auth');
const { requireUser } = require('./userAuth');

/**
 * Blocks requests for a series, chapter, page, or cover in a library the
 * caller's account can't access. Runs in front of every /api router, so a new
 * `/manga/:id/...` route is covered without doing anything. Routes that list
 * series, or take an id in the body, filter for themselves with the helpers in
 * auth/libraryAccess.js.
 *
 * Blocked items answer 404, like an id that doesn't exist. The exception is
 * writing reading progress, which answers 403: the client's offline outbox drops
 * a queued write on 404 ("deleted, can never succeed") but keeps it on 403, so
 * chapters read offline still sync once access is granted.
 */

// Express matches routes case-insensitively, so this must too.
const ITEM_RE = /^\/(manga|progress|chapters|pages)\/([^/]+)(?:\/([^/]+))?/i;

// Admin-only operations on a series (requireAdmin on their routers). They act
// on the server, not as a reader, so the signed-in account doesn't matter.
const ADMIN_MANGA_ROUTES = new Set(['optimize', 'schedule', 'source-urls', 'link-source']);

const LIBRARY_OF = {
  manga:    'SELECT library_id FROM manga WHERE id = ?',
  chapters: 'SELECT m.library_id FROM chapters c JOIN manga m ON m.id = c.manga_id WHERE c.id = ?',
  pages:    `SELECT m.library_id FROM pages p JOIN chapters c ON c.id = p.chapter_id
             JOIN manga m ON m.id = c.manga_id WHERE p.id = ?`,
};
LIBRARY_OF.progress = LIBRARY_OF.manga;

function isHidden(db, kind, rawId, hidden) {
  const stmt = db.prepare(LIBRARY_OF[kind]).pluck();
  // Handlers pass the id to SQLite as text or through parseInt, and those read
  // odd ids ("5abc", "5.0") differently. Check both.
  return hidden.includes(stmt.get(rawId)) || hidden.includes(stmt.get(parseInt(rawId, 10)));
}

const NOUN = { manga: 'Manga', progress: 'Manga', chapters: 'Chapter', pages: 'Page' };

function notFound(res, kind) {
  // no-store so a URL that failed before access was granted works afterwards.
  res.set('Cache-Control', 'no-store');
  res.status(404).json({ error: `${NOUN[kind]} not found` });
}

function blocked(req, res, kind) {
  if (kind === 'progress' && req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(403).json({ error: 'This account has no access to this library' });
  }
  notFound(res, kind);
}

function enforceLibraryAccess(req, res, next) {
  const m = ITEM_RE.exec(req.path);
  const kind = m?.[1].toLowerCase();
  const isImage = kind === 'pages' && /^(image|thumb)$/i.test(m[3] || '');

  // What an account sees depends on its token, so the browser must not reuse
  // one account's cached response for another, nor one from before the account's
  // access changed (X-Library-Access). Images are identified by URL.
  if (!isImage) res.vary('X-User-Token, X-Admin-Token, X-Library-Access');

  if (!m) return next();
  if (kind === 'manga' && ADMIN_MANGA_ROUTES.has((m[3] || '').toLowerCase())) return next();

  let rawId;
  try { rawId = decodeURIComponent(m[2]); } catch { return next(); } // Express answers 400

  const db = getDb();
  const userId = isImage ? mediaUserId(req) : (req.user?.id ?? null);
  const hidden = hiddenLibraryIds(db, userId);
  if (hidden.length === 0 || !isHidden(db, kind, rawId, hidden)) return next();

  // Run the normal gates first: an unpaired device must get the same 401 as for
  // any other id, and an expired login must read as one.
  requireClientOrAdmin(req, res, () => {
    if (userId === null && !isImage) return requireUser(req, res, () => blocked(req, res, kind));
    blocked(req, res, kind);
  });
}

/**
 * The same for the static /thumbnails tree. Cover files are named
 * `<mangaId>[_suffix].webp`; gallery thumbnails live under `gallery/` and are
 * named `<pageId>_<version>.webp`.
 */
function enforceThumbnailAccess(req, res, next) {
  const db = getDb();
  const hidden = hiddenLibraryIds(db, mediaUserId(req));
  if (hidden.length === 0) return next();

  let file;
  try {
    // Resolve the path the way express.static will.
    file = path.posix.normalize(decodeURIComponent(req.path).replace(/\\/g, '/'));
  } catch { return notFound(res, 'manga'); }
  const id = /^(\d+)(?:_\w+)?\.webp$/i.exec(path.posix.basename(file))?.[1];
  const kind = /^\/*gallery\//i.test(file) ? 'pages' : 'manga';
  if (!id || isHidden(db, kind, id, hidden)) return notFound(res, kind);
  next();
}

module.exports = { enforceLibraryAccess, enforceThumbnailAccess };
