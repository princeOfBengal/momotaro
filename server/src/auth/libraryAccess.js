const crypto = require('crypto');
const { getDb, DEFAULT_USER_ID } = require('../db/database');
const { safeEqual } = require('./crypto');
const { getSetting } = require('../utils');

/**
 * Per-account library access.
 *
 * A library with `requires_elevated_access = 1` is hidden from every account
 * except admins and the accounts listed for it in `library_access`. Everything
 * here answers one question: which libraries may this account NOT see?
 *
 * Access follows the *account*, not the admin password. Unlocking the admin
 * panel lets someone manage libraries, but doesn't change what the account they
 * are signed in to can browse.
 */

/**
 * Ids of the libraries hidden from `userId`, ascending. Empty for admin
 * accounts and for the primary account (id 1, which also stands in for "no
 * accounts" and the admin bridge). A null user — an anonymous request on a
 * route that allows one — is treated as an account with no grants.
 */
function hiddenLibraryIds(db, userId) {
  const restricted = db.prepare(
    'SELECT id FROM libraries WHERE requires_elevated_access = 1 ORDER BY id'
  ).pluck().all();
  if (restricted.length === 0) return restricted;
  if (userId == null) return restricted;
  if (userId === DEFAULT_USER_ID) return [];
  if (db.prepare('SELECT is_admin FROM users WHERE id = ?').pluck().get(userId)) return [];

  const granted = new Set(
    db.prepare('SELECT library_id FROM library_access WHERE user_id = ?').pluck().all(userId)
  );
  return restricted.filter(id => !granted.has(id));
}

// SQL to AND onto a query. `hidden` always comes from hiddenLibraryIds, so the
// ids are integers from our own table and safe to inline. Series without a
// library (NULL) are visible to everyone.
function visibleLibrarySql(hidden, column = 'm.library_id') {
  if (hidden.length === 0) return '';
  return ` AND (${column} IS NULL OR ${column} NOT IN (${hidden.join(',')}))`;
}

// Same, for queries that have a manga id but don't join `manga`.
function visibleMangaSql(hidden, column) {
  if (hidden.length === 0) return '';
  return ` AND ${column} NOT IN (SELECT id FROM manga WHERE library_id IN (${hidden.join(',')}))`;
}

// Cache-key fragment. Responses that depend on access must include it, which
// also makes a toggle or a grant take effect without flushing any cache.
function accessKey(hidden) {
  return `hid:${hidden.join(',')}`;
}

// ── Media tokens ─────────────────────────────────────────────────────────────
// Native <img> requests can't carry X-User-Token, so image URLs identify the
// account with `?u=<userId>.<signature>` instead. The token is only accepted for
// image bytes, so having one in a URL doesn't expose the login session. It is
// keyed on the stored password hash: stable across logins (image URLs stay
// cacheable) and invalidated by a password change. An admin session without a
// login has its own, `admin.<signature>`, keyed on the admin password.

function sign(subject, passwordHash) {
  return crypto.createHmac('sha256', String(passwordHash))
    .update(`momotaro-media:${subject}`)
    .digest('base64url');
}

function adminMediaToken(db) {
  const hash = getSetting(db, 'admin_password_hash');
  return hash ? `admin.${sign('admin', hash)}` : null;
}

// What a client needs to know about its account's library access. It uses the
// hidden ids to drop cached responses when they change, and to filter downloads
// left on the device by other accounts.
function accessInfo(db, userId) {
  return { media_token: mediaTokenFor(db, userId), hidden_library_ids: hiddenLibraryIds(db, userId) };
}

function mediaTokenFor(db, userId) {
  const hash = db.prepare('SELECT password_hash FROM users WHERE id = ?').pluck().get(userId);
  return hash ? `${userId}.${sign(userId, hash)}` : null;
}

// Account id for a media token, or null when it is malformed, stale, or the
// account is gone or disabled.
function verifyMediaToken(db, token) {
  const m = typeof token === 'string' ? /^(admin|\d{1,15})\.([\w-]+)$/.exec(token) : null;
  if (!m) return null;
  if (m[1] === 'admin') {
    // Like the session it belongs to, it browses as the primary account.
    const expected = adminMediaToken(db);
    return expected && safeEqual(token, expected) ? DEFAULT_USER_ID : null;
  }
  const userId = Number(m[1]);
  const user = db.prepare('SELECT password_hash, disabled FROM users WHERE id = ?').get(userId);
  if (!user || user.disabled) return null;
  return safeEqual(m[2], sign(userId, user.password_hash)) ? userId : null;
}

// The account behind an image request: the session if there is one, else `?u=`.
function mediaUserId(req) {
  return req.user?.id ?? verifyMediaToken(getDb(), req.query?.u);
}

module.exports = {
  hiddenLibraryIds,
  visibleLibrarySql,
  visibleMangaSql,
  accessKey,
  mediaTokenFor,
  adminMediaToken,
  accessInfo,
  verifyMediaToken,
  mediaUserId,
};
