import { isTransientError } from '../utils/recovery.js';
import { getHiddenLibraries, setHiddenLibraries, clearHiddenLibraries } from './hiddenLibraries.js';

// ── Server URL resolution ────────────────────────────────────────────────────
// PWA / dev: same-origin (BASE = ''), so /api/* hits whatever host served the
// HTML. Android app (wrapped via Capacitor): the WebView serves files from
// `https://localhost`, which obviously can't reach the real Momotaro server —
// the user pairs the app to a server during onboarding and the URL is saved
// to localStorage. Read on every call so a re-pair takes effect without a
// reload.
const BUILD_DEFAULT_BASE = import.meta.env.VITE_API_BASE || '';
const SERVER_URL_KEY = 'momotaro_server_url';

function getServerUrl() {
  const saved = localStorage.getItem(SERVER_URL_KEY);
  if (saved) return saved.replace(/\/+$/, '');
  return BUILD_DEFAULT_BASE;
}

function setServerUrl(url) {
  if (url) localStorage.setItem(SERVER_URL_KEY, url.replace(/\/+$/, ''));
  else     localStorage.removeItem(SERVER_URL_KEY);
  invalidateGateState(); // a different server invalidates any cached gate verdict
}

function clearServerUrl() {
  localStorage.removeItem(SERVER_URL_KEY);
  invalidateGateState();
}

function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function getDeviceId() {
  let id = localStorage.getItem('momotaro_device_id');
  if (!id) {
    id = crypto.randomUUID?.() ?? generateUUID();
    localStorage.setItem('momotaro_device_id', id);
  }
  return id;
}

// ── Gate state (FirstLaunchGate fast path) ──────────────────────────────────
// `momotaro_gate_ok = '1'` records that the last auth-status probe was a
// clean allow. FirstLaunchGate reads it to render the app immediately on
// return visits while the probe revalidates in the background. It MUST be
// invalidated on every auth transition — otherwise a logout could leave a
// stale optimistic allow, or a fresh login could loop on a cached
// `user_required` verdict. Every token/server-url setter below funnels
// through `invalidateGateState()` to guarantee that.
export const GATE_OK_KEY = 'momotaro_gate_ok';

// TTL cache for GET /api/admin/auth-status, consumed by FirstLaunchGate via
// `api.getAuthStatusCached()`. The gate's effect re-runs on every route
// change; without this each navigation issued a fresh probe that competed
// with the destination page's real data fetch. 60 s is short enough that a
// revocation is noticed promptly, long enough to absorb a browsing session's
// navigations. Admin surfaces (RequireAdminAccess, Settings sections) keep
// calling the uncached `getAuthStatus` — they need live `logged_in` state.
const AUTH_STATUS_TTL_MS = 60 * 1000;
let _authStatusCache = { ts: 0, promise: null };

function invalidateGateState() {
  _authStatusCache = { ts: 0, promise: null };
  try { localStorage.removeItem(GATE_OK_KEY); } catch (_) { /* storage disabled */ }
}

// The service-worker caches for /api responses are keyed by URL only — request
// headers are ignored — so payloads cached under account A would be served to
// account B after a switch on the same device, including series in libraries B
// has no access to. Dropping the caches on user-token transitions closes that
// window; Workbox recreates them lazily on the next fetch. Image caches can
// stay: image URLs name the account (see getMediaToken).
function clearPerUserSwCaches() {
  try {
    if (typeof caches !== 'undefined' && caches?.delete) {
      for (const name of ['browse-data', 'chapter-pages-meta', 'api-misc']) {
        caches.delete(name).catch(() => {});
      }
    }
  } catch (_) { /* Cache API unavailable (older WebView) — non-fatal */ }
}

// ── Admin session token ─────────────────────────────────────────────────────
// Set by POST /api/admin/setup or /api/admin/login. Stored in localStorage so
// the admin stays signed in across page reloads. Sent on every request via
// `X-Admin-Token`; the server treats it as a satisfying credential for both
// admin-gated and client-gated routes.
const ADMIN_TOKEN_KEY = 'momotaro_admin_token';

function getAdminToken() {
  return localStorage.getItem(ADMIN_TOKEN_KEY) || null;
}

function setAdminToken(token, mediaToken = null) {
  if (token) localStorage.setItem(ADMIN_TOKEN_KEY, token);
  else       localStorage.removeItem(ADMIN_TOKEN_KEY);
  storeMediaToken(ADMIN_MEDIA_TOKEN_KEY, token ? mediaToken : null);
  invalidateGateState(); // admin session satisfies the gate — verdict changed
}

function clearAdminToken() {
  localStorage.removeItem(ADMIN_TOKEN_KEY);
  localStorage.removeItem(ADMIN_MEDIA_TOKEN_KEY);
  invalidateGateState();
}

// ── Paired-client token ─────────────────────────────────────────────────────
// Issued at the end of the PIN-pairing flow (see `Pairing.jsx`). The Android
// app saves this after onboarding; subsequent requests go out with both the
// `Authorization: Bearer` header (preferred) and the server URL pointing at
// the paired host. The PWA on the same LAN as the server typically does not
// need this — LAN bypass + no auth_enabled covers that case.
const CLIENT_TOKEN_KEY = 'momotaro_client_token';

function getClientToken() {
  return localStorage.getItem(CLIENT_TOKEN_KEY) || null;
}

function setClientToken(token) {
  if (token) localStorage.setItem(CLIENT_TOKEN_KEY, token);
  else       localStorage.removeItem(CLIENT_TOKEN_KEY);
  invalidateGateState(); // pairing state changed — re-probe before next allow
}

function clearClientToken() {
  localStorage.removeItem(CLIENT_TOKEN_KEY);
  invalidateGateState();
}

// ── User session token ───────────────────────────────────────────────────────
// Issued by POST /api/users/login | /register. Identifies *who* is reading
// (distinct from the paired-client token, which identifies the device). Sent on
// every request via `X-User-Token`. `momotaro_active_user_id` mirrors the
// logged-in user's id so non-React utilities (readingProgress) can namespace
// per-user localStorage without a round-trip.
const USER_TOKEN_KEY = 'momotaro_user_token';
// Media tokens go in image URLs as `?u=`, because `<img>` can't send
// `X-User-Token`. The server uses them to decide whether the account may see
// images from a library that requires elevated access; they are good for
// nothing else. An admin session has its own, for browsing without a login.
const MEDIA_TOKEN_KEY = 'momotaro_media_token';
const ADMIN_MEDIA_TOKEN_KEY = 'momotaro_admin_media_token';
const ACTIVE_USER_KEY = 'momotaro_active_user_id';

function getUserToken() {
  return localStorage.getItem(USER_TOKEN_KEY) || null;
}

// `account` is the login response: it also carries the account's media token and
// the libraries hidden from it.
function setUserToken(token, account = {}) {
  if (token) localStorage.setItem(USER_TOKEN_KEY, token);
  else       localStorage.removeItem(USER_TOKEN_KEY);
  storeMediaToken(MEDIA_TOKEN_KEY, token ? account.media_token : null);
  clearHiddenLibraries();
  setHiddenLibraries(account.hidden_library_ids);
  invalidateGateState(); // login / account switch — re-probe before next allow
  clearPerUserSwCaches(); // don't serve the previous account's cached browse data
}

function storeMediaToken(key, token) {
  if (token) localStorage.setItem(key, token);
  else       localStorage.removeItem(key);
}

function getMediaToken() {
  if (getUserToken())  return localStorage.getItem(MEDIA_TOKEN_KEY) || null;
  if (getAdminToken()) return localStorage.getItem(ADMIN_MEDIA_TOKEN_KEY) || null;
  return null;
}

// Identity params for an image URL: `t` = paired device, `u` = account.
function mediaParams() {
  const params = [];
  const client = getClientToken();
  const media  = getMediaToken();
  if (client) params.push(`t=${encodeURIComponent(client)}`);
  if (media)  params.push(`u=${encodeURIComponent(media)}`);
  return params;
}

function toQuery(params) {
  return params.length ? `?${params.join('&')}` : '';
}

function clearUserToken() {
  localStorage.removeItem(USER_TOKEN_KEY);
  localStorage.removeItem(MEDIA_TOKEN_KEY);
  clearHiddenLibraries();
  localStorage.removeItem(ACTIVE_USER_KEY);
  invalidateGateState();
  clearPerUserSwCaches();
}

function getActiveUserId() {
  return localStorage.getItem(ACTIVE_USER_KEY) || null;
}

function setActiveUserId(id) {
  if (id === null || id === undefined) localStorage.removeItem(ACTIVE_USER_KEY);
  else localStorage.setItem(ACTIVE_USER_KEY, String(id));
}

/**
 * Walk a parsed JSON response and rewrite any string that points at a gated
 * media endpoint the SPA will load via a native browser element (`<img src>`
 * etc), which can't carry the Authorization header. Two patterns match:
 *
 *   - `/thumbnails/<shard>/<file>` — library cover art baked into many
 *     responses as `cover_url`. Served by express.static, gated by the
 *     same client/admin auth middleware.
 *   - `/api/pages/<id>/image` — manga page bytes. The
 *     `api.pageImageUrl()` helper already does this for paths the SPA
 *     constructs locally; this catches the server-baked `page_image_url`
 *     field used by ArtGalleryRibbon (home page + dedicated /art-gallery).
 *   - `/api/pages/<id>/thumb` — downscaled Art Gallery copies, baked into
 *     gallery responses as `thumb_url`.
 *
 * Two rewrites are applied:
 *   1. Prepend the saved server URL when the URL is server-relative.
 *      Necessary in the Capacitor APK because the WebView origin is
 *      `https://localhost`, so a bare `/thumbnails/...` would otherwise
 *      try to load from the asset shell instead of the real Momotaro
 *      server. In the PWA `getServerUrl()` returns '', so the URL is
 *      left relative and resolves same-origin as before.
 *   2. Append `?t=<device token>&u=<media token>` (whichever are set) so the
 *      image request carries auth.
 *
 * External URLs (AniList covers, MangaDex thumbs) pass through.
 * Already-tagged URLs are not double-tagged. Recurses into arrays and
 * plain objects. Returns a shallow copy; the input is not mutated.
 */
const TOKEN_BEARING_URL_RE = /\/thumbnails\/|\/api\/pages\/\d+\/(?:image|thumb)(?:\?|$|\/)/;

function rewriteMediaUrls(value, serverUrl, params) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (!TOKEN_BEARING_URL_RE.test(value)) return value;
    let out = value;
    if (serverUrl && out.startsWith('/')) {
      out = serverUrl + out;
    }
    if (params.length && !/[?&][tu]=/.test(out)) {
      out = `${out}${out.includes('?') ? '&' : '?'}${params.join('&')}`;
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map(v => rewriteMediaUrls(v, serverUrl, params));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      out[k] = rewriteMediaUrls(value[k], serverUrl, params);
    }
    return out;
  }
  return value;
}

// Library access can change while the app is open. The service worker would keep
// answering from its caches, so ask the server again while the app is in use.
const ACCESS_CHECK_INTERVAL_MS = 60_000;
let _lastAccessCheck = 0;

function refreshAccessSoon() {
  if (Date.now() - _lastAccessCheck < ACCESS_CHECK_INTERVAL_MS) return;
  if (!getUserToken() && !getAdminToken()) return; // no account to ask about
  _rawApi.getMe().catch(() => { /* asked again after the interval */ });
}

async function apiFetch(path, options = {}) {
  // `signal` is the caller-supplied AbortSignal (used by Library to cancel
  // stale debounced fetches when the user keeps typing). It is composed with
  // the internal timeout signal so either one can abort the request, and we
  // can distinguish "user cancelled" from "timed out" in the catch.
  //
  // `raw: true` returns the full JSON envelope ({ data, next_cursor, ... })
  // instead of just `data`. Used for paginated endpoints where the caller
  // needs the cursor + has_more fields alongside the rows.
  //
  // `background: true` marks a poll nobody is waiting for, which doesn't count
  // as the app being in use.
  const { timeoutMs = 15_000, signal: userSignal, raw = false, background = false, ...fetchOptions } = options;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let onUserAbort = null;
  if (userSignal) {
    if (userSignal.aborted) {
      controller.abort();
    } else {
      onUserAbort = () => controller.abort();
      userSignal.addEventListener('abort', onUserAbort, { once: true });
    }
  }

  const adminToken  = getAdminToken();
  const clientToken = getClientToken();
  const userToken   = getUserToken();
  const hiddenLibs  = getHiddenLibraries();
  try {
    const resp = await fetch(`${getServerUrl()}${path}`, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-Device-ID': getDeviceId(),
        ...(adminToken  ? { 'X-Admin-Token': adminToken } : {}),
        ...(clientToken ? { 'Authorization': `Bearer ${clientToken}` } : {}),
        ...(userToken   ? { 'X-User-Token': userToken } : {}),
        // Only a cache key: the server's `Vary` names it, so the browser stops
        // reusing responses from before the account's access changed.
        ...(hiddenLibs.length ? { 'X-Library-Access': hiddenLibs.join(',') } : {}),
        ...fetchOptions.headers,
      },
    });
    const json = await resp.json();
    if (!resp.ok) {
      // Attach the parsed body + status so callers that need structured fields
      // (e.g. login's attempts_remaining / seconds_remaining) can read them.
      // Existing callers keep working — they only read `err.message`.
      const err = new Error(json.error || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.body = json;
      throw err;
    }
    if (!background) refreshAccessSoon();
    // Rewrite any `/thumbnails/*` and `/api/pages/N/image` URLs the server
    // baked into the response so `<img src>` requests (a) hit the real
    // server instead of the Capacitor asset shell, and (b) carry the
    // identity tokens. Skipped when there are none (pre-pairing flows, or a
    // single-user install on the LAN), where the URLs work as they are.
    const media = mediaParams();
    const rewritten = media.length ? rewriteMediaUrls(json, getServerUrl(), media) : json;
    if (raw) return rewritten;
    return rewritten.data !== undefined ? rewritten.data : rewritten;
  } catch (err) {
    if (err.name === 'AbortError') {
      // Bubble user-cancellation as an AbortError so the caller can ignore it
      // without surfacing a misleading "Request timed out" to the UI.
      if (userSignal?.aborted) throw err;
      throw new Error('Request timed out');
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    if (userSignal && onUserAbort) userSignal.removeEventListener('abort', onUserAbort);
  }
}

// Authenticated file download for admin endpoints. Uses fetch + blob + a
// synthetic `<a download>` so the X-Admin-Token header rides along — native
// browser navigation can't attach custom headers. Shared by the per-user
// export and the all-users reading-history CSV.
async function _adminDownload(path, fallbackName) {
  const adminToken = getAdminToken();
  if (!adminToken) throw new Error('Admin session required');
  return _tokenDownload(path, { 'X-Admin-Token': adminToken }, fallbackName);
}

// Same shape as _adminDownload but signed with the per-user session token.
// `requireUser` reads only the X-User-Token header (no ?t= fallback), so any
// CSV/JSON export gated by requireUser has to go through fetch + blob too —
// the same constraint that drove _adminDownload.
async function _userDownload(path, fallbackName) {
  const userToken = getUserToken();
  if (!userToken) throw new Error('Sign in to export your data');
  return _tokenDownload(path, { 'X-User-Token': userToken }, fallbackName);
}

async function _tokenDownload(path, headers, fallbackName) {
  const resp = await fetch(`${getServerUrl()}${path}`, { headers });
  if (!resp.ok) {
    let msg = `HTTP ${resp.status}`;
    try { const j = await resp.json(); if (j?.error) msg = j.error; } catch (_) { /* not JSON */ }
    throw new Error(msg);
  }
  const blob = await resp.blob();
  const cd = resp.headers.get('Content-Disposition') || '';
  const m = /filename="([^"]+)"/.exec(cd);
  const filename = m ? m[1] : fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── Client-side page-dimension reporter ───────────────────────────────────
// Buffer for dims learned from <img onLoad> in the reader. The browser's
// naturalWidth/Height is authoritative — sometimes more reliable than the
// server-side sharp probe (which can fail on a 256 KB header sniff or on
// formats sharp doesn't fully support). We batch reports because the reader
// can fire dozens in rapid succession as the prefetch hook warms images
// near where the user is reading.
//
// Map keyed by page_id automatically dedupes parallel reports for the same
// page (the displayed <img> in ReaderPaged AND the new Image() in the
// prefetch hook may both fire onLoad). One flush per chapter open is
// typical; bursts of >16 trigger an immediate flush.
const _pageDimMap = new Map();   // pageId -> { width, height }
let   _pageDimTimer = null;
const PAGE_DIM_BATCH_SIZE   = 16;
const PAGE_DIM_FLUSH_IDLE_MS = 800;

function _flushPageDims() {
  if (_pageDimTimer) { clearTimeout(_pageDimTimer); _pageDimTimer = null; }
  if (_pageDimMap.size === 0) return;
  const batch = Array.from(_pageDimMap.entries()).map(([pageId, { width, height }]) => ({
    page_id: pageId,
    width,
    height,
  }));
  _pageDimMap.clear();
  // Fire-and-forget. The server's UPDATE filter (`AND width IS NULL OR
  // height IS NULL`) guarantees we never clobber good data even if the
  // batch races with a Phase 2 server-side re-probe. Failure is harmless —
  // the cache-hit heal pass on the next chapter open will catch any null
  // dims that didn't reach the server.
  apiFetch('/api/pages/dims', {
    method: 'POST',
    body: JSON.stringify({ dims: batch }),
  }).catch(() => { /* best-effort persistence */ });
}

function _reportPageDimensions(pageId, width, height) {
  if (!Number.isInteger(pageId) || pageId <= 0) return;
  if (!Number.isFinite(width)  || width  <= 0 || width  > 30000) return;
  if (!Number.isFinite(height) || height <= 0 || height > 30000) return;
  // Dedupe: if already buffered, ignore. Different observers (the displayed
  // <img> and the prefetch's new Image()) frequently fire for the same page.
  if (_pageDimMap.has(pageId)) return;
  _pageDimMap.set(pageId, { width: Math.round(width), height: Math.round(height) });
  if (_pageDimMap.size >= PAGE_DIM_BATCH_SIZE) {
    _flushPageDims();
  } else if (!_pageDimTimer) {
    _pageDimTimer = setTimeout(_flushPageDims, PAGE_DIM_FLUSH_IDLE_MS);
  }
}

// The latest updateProgress() request; settles when it does, never rejects.
let _progressWrite = Promise.resolve();

const _rawApi = {
  // Library
  getLibrary: (params = {}, options = {}) => {
    const q = new URLSearchParams(params).toString();
    return apiFetch(`/api/library${q ? '?' + q : ''}`, options);
  },
  // First-letter buckets ('#','A'..'Z') that have titles in scope — feeds the
  // Library A–Z quick-jump rail so empty letters render disabled.
  getLibraryLetters: (params = {}) => {
    const q = new URLSearchParams(params).toString();
    return apiFetch(`/api/library/letters${q ? '?' + q : ''}`);
  },
  // `fresh` (here and in getHome) skips the browser's and the service worker's
  // copies and replaces them. The service worker looks for this cache mode, see
  // vite.config.js.
  getManga: (id, { fresh = false } = {}) =>
    apiFetch(`/api/manga/${id}`, fresh ? { cache: 'reload' } : {}),
  // Manga that share ≥75% of this manga's tags (genres) and clear the given
  // average-rating floor. `minScore` is the caller's home_discover_min_score
  // pref, forwarded as ?min_score= (the server stays stateless w.r.t. prefs).
  getSimilar: (id, { minScore } = {}) => {
    const params = new URLSearchParams();
    if (minScore) params.set('min_score', String(minScore));
    const qs = params.toString();
    return apiFetch(`/api/manga/${id}/similar${qs ? '?' + qs : ''}`);
  },
  // Single batched payload for the offline-download bootstrap: manga +
  // cover URL + full chapter list, plus a `server_updated_at` field the
  // client persists to detect a stale local copy later.
  getOfflinePackage: (id) => apiFetch(`/api/manga/${id}/offline-package`),
  updateManga: (id, body) =>
    apiFetch(`/api/manga/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteManga: (id) =>
    apiFetch(`/api/manga/${id}`, { method: 'DELETE' }),
  getChapters: (mangaId) => apiFetch(`/api/manga/${mangaId}/chapters`),
  // The `chapters_version` and `progress.version` a getManga() result would
  // have now, as { chapters_version, progress_version }. Waits for a progress
  // write under way: leaving the Reader sends its last one just as the series
  // page opens and asks for this.
  getMangaVersion: async (mangaId) => {
    await _progressWrite;
    return apiFetch(`/api/manga/${mangaId}/version`, { background: true });
  },
  getChapter: (id) => apiFetch(`/api/chapters/${id}`),
  getPages: (chapterId) => apiFetch(`/api/chapters/${chapterId}/pages`),
  // Variant of getPages that returns the full server envelope including the
  // `extracting` flag and `total_pages` count emitted by the first-page-fast
  // CBZ path. The plain `getPages` above stays array-returning so the
  // downloader and offline shim don't need to change. Used by Reader.jsx,
  // which forwards `fast` and `resumePage` from the reader's setting and
  // schedules a late dim re-fetch when `extracting` is true.
  getPagesWithMeta: (chapterId, { fast = false, resumePage = null, prefetch = false } = {}) => {
    const params = new URLSearchParams();
    if (fast) params.set('fast', '1');
    if (Number.isInteger(resumePage) && resumePage >= 0) params.set('resume_page', String(resumePage));
    // `prefetch=1` tells the server this is a background next-chapter
    // pre-extraction so its Phase 2 takes a lower-priority, capped slot and
    // doesn't starve the chapter the user is actively reading.
    if (prefetch) params.set('prefetch', '1');
    const q = params.toString();
    return apiFetch(
      `/api/chapters/${chapterId}/pages${q ? '?' + q : ''}`,
      { raw: true }
    );
  },
  // Tell the server to extract these page indices ahead of others still
  // queued in Phase 2. Called when the reader scrubs / jumps so the user
  // doesn't time out waiting on pages way past the current Phase 2 pointer.
  // Fire-and-forget from the caller's perspective; 404 + 200 both fine.
  prioritizePages: (chapterId, pageIndices) =>
    apiFetch(`/api/chapters/${chapterId}/prioritize-pages`, {
      method: 'POST',
      body: JSON.stringify({ page_indices: pageIndices }),
    }).catch(() => { /* best-effort priority hint — never block the reader */ }),
  // Synchronous client-side helper — buffers dims learned from <img onLoad>
  // and flushes them to the server in batches. See _reportPageDimensions
  // above for the buffering policy.
  reportPageDimensions: _reportPageDimensions,
  triggerScan: () => apiFetch('/api/scan', { method: 'POST' }),
  getScanStatus: () => apiFetch('/api/scan/status'),
  // Re-scan only one manga's folder. Synchronous on the server — the
  // promise resolves once the folder walk + chapter index + thumbnail
  // generation finish, so the caller can immediately re-fetch the manga
  // and show the new chapters. Returns { added, removed,
  // before_chapter_count, after_chapter_count }. The default 15 s timeout
  // is plenty: a single folder rarely has more than ~200 chapters and the
  // incremental mtime check skips anything unchanged.
  scanManga: (id) => apiFetch(`/api/manga/${id}/scan`, { method: 'POST', timeoutMs: 60_000 }),

  // Progress
  getProgress: (mangaId) => apiFetch(`/api/progress/${mangaId}`),
  updateProgress: (mangaId, body) => {
    const write = apiFetch(`/api/progress/${mangaId}`, { method: 'PUT', body: JSON.stringify(body) });
    _progressWrite = write.catch(() => {});
    return write;
  },
  resetProgress: (mangaId) =>
    apiFetch(`/api/progress/${mangaId}`, { method: 'DELETE' }),
  markChapterRead: (mangaId, chapterId, completed) =>
    apiFetch(`/api/progress/${mangaId}/chapter/${chapterId}`, {
      method: 'PATCH',
      body: JSON.stringify({ completed }),
    }),

  // Art Gallery
  getGallery: (mangaId) => apiFetch(`/api/manga/${mangaId}/gallery`),
  addToGallery: (mangaId, pageId) =>
    apiFetch(`/api/manga/${mangaId}/gallery`, {
      method: 'POST',
      body: JSON.stringify({ pageId }),
    }),
  removeFromGalleryByPage: (mangaId, pageId) =>
    apiFetch(`/api/manga/${mangaId}/gallery/page/${pageId}`, { method: 'DELETE' }),
  removeFromGallery: (mangaId, itemId) =>
    apiFetch(`/api/manga/${mangaId}/gallery/${itemId}`, { method: 'DELETE' }),

  // Settings
  getSettings: () => apiFetch('/api/settings'),
  saveSettings: (body) =>
    apiFetch('/api/settings', { method: 'PUT', body: JSON.stringify(body) }),
  saveMalClientId: (clientId) =>
    apiFetch('/api/settings', { method: 'PUT', body: JSON.stringify({ mal_client_id: clientId }) }),
  clearAnilistToken: () =>
    apiFetch('/api/settings/anilist_token', { method: 'DELETE' }),

  // AniList auth
  anilistExchange: (code, redirect_uri) =>
    apiFetch('/api/auth/anilist/exchange', { method: 'POST', body: JSON.stringify({ code, redirect_uri }) }),
  anilistLogout: () =>
    apiFetch('/api/auth/anilist', { method: 'DELETE' }),

  // Doujinshi.info auth
  doujinshiLogin: (email, password) =>
    apiFetch('/api/auth/doujinshi/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  doujinshiLogout: () =>
    apiFetch('/api/auth/doujinshi', { method: 'DELETE' }),

  // Libraries
  getLibraries: () => apiFetch('/api/libraries'),
  createLibrary: (body) =>
    apiFetch('/api/libraries', { method: 'POST', body: JSON.stringify(body) }),
  updateLibrary: (id, body) =>
    apiFetch(`/api/libraries/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  // Every library regardless of the signed-in account's access (admin session).
  adminListLibraries: () => apiFetch('/api/admin/libraries'),
  // Accounts with access to a library that requires elevated access.
  adminGetLibraryAccess: (id) => apiFetch(`/api/admin/libraries/${id}/access`),
  adminSetLibraryAccess: (id, userId, granted) =>
    apiFetch(`/api/admin/libraries/${id}/access/${userId}`, {
      method: 'PUT',
      body: JSON.stringify({ granted }),
    }),
  deleteLibrary: (id) =>
    apiFetch(`/api/libraries/${id}`, { method: 'DELETE' }),
  scanLibrary: (id) =>
    apiFetch(`/api/libraries/${id}/scan`, { method: 'POST' }),

  // Metadata
  refreshMetadata: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/refresh-metadata`, { method: 'POST' }),
  refreshDoujinshiMetadata: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/refresh-doujinshi-metadata`, { method: 'POST' }),
  bulkMetadata: (libraryId, source = 'anilist') =>
    apiFetch(`/api/libraries/${libraryId}/bulk-metadata`, {
      method: 'POST',
      body: JSON.stringify({ source }),
    }),
  bulkMetadataUpdate: (libraryId, source) =>
    apiFetch(`/api/libraries/${libraryId}/bulk-metadata-update`, {
      method: 'POST',
      body: JSON.stringify({ source }),
    }),
  bulkOptimize: (libraryId) =>
    apiFetch(`/api/libraries/${libraryId}/bulk-optimize`, { method: 'POST' }),
  exportMetadata: (libraryId) =>
    apiFetch(`/api/libraries/${libraryId}/export-metadata`, {
      method: 'POST',
      // Local-source manga linked to a third-party trigger per-item API fetches,
      // so allow up to 10 minutes for very large libraries.
      timeoutMs: 600_000,
    }),
  // Wipe every third-party metadata field for every manga in a library and
  // delete any local metadata JSON sidecars saved into their folders. Walks
  // the whole library on disk, so allow up to 10 minutes.
  resetLibraryMetadata: (libraryId) =>
    apiFetch(`/api/libraries/${libraryId}/reset-metadata`, {
      method: 'POST',
      timeoutMs: 600_000,
    }),
  searchAnilist: (q, page = 1) =>
    apiFetch(`/api/anilist/search?${new URLSearchParams({ q, page })}`),
  applyMetadata: (mangaId, anilistId) =>
    apiFetch(`/api/manga/${mangaId}/apply-metadata`, {
      method: 'POST',
      body: JSON.stringify({ anilist_id: anilistId }),
    }),
  searchDoujinshi: (q, page = 1) =>
    apiFetch(`/api/doujinshi/search?${new URLSearchParams({ q, page })}`),
  applyDoujinshiMetadata: (mangaId, slug) =>
    apiFetch(`/api/manga/${mangaId}/apply-doujinshi-metadata`, {
      method: 'POST',
      body: JSON.stringify({ slug }),
    }),
  resetMetadata: (mangaId, source) =>
    apiFetch(`/api/manga/${mangaId}/reset-metadata`, {
      method: 'POST',
      body: JSON.stringify(source ? { source } : {}),
    }),
  // Per-manga export. Pass `source` ('anilist' | 'myanimelist' | 'doujinshi')
  // to fetch from that specific source's linkage and write a metadata.json
  // tagged with that source — overwrites any existing file unconditionally.
  // Omit `source` for the legacy auto-priority behaviour (highest-priority
  // linked source wins).
  exportMangaMetadata: (mangaId, source) =>
    apiFetch(`/api/manga/${mangaId}/export-metadata`, {
      method: 'POST',
      body: JSON.stringify(source ? { source } : {}),
    }),
  refreshMalMetadata: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/refresh-mal-metadata`, { method: 'POST' }),
  searchMal: (q, page = 1) =>
    apiFetch(`/api/mal/search?${new URLSearchParams({ q, page })}`),
  applyMalMetadata: (mangaId, malId) =>
    apiFetch(`/api/manga/${mangaId}/apply-mal-metadata`, {
      method: 'POST',
      body: JSON.stringify({ mal_id: malId }),
    }),

  // MangaUpdates — public read endpoints, no auth needed.
  refreshMangaUpdatesMetadata: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/refresh-mangaupdates-metadata`, { method: 'POST' }),
  searchMangaUpdates: (q, page = 1) =>
    apiFetch(`/api/mangaupdates/search?${new URLSearchParams({ q, page })}`),
  applyMangaUpdatesMetadata: (mangaId, mangaUpdatesId) =>
    apiFetch(`/api/manga/${mangaId}/apply-mangaupdates-metadata`, {
      method: 'POST',
      body: JSON.stringify({ mangaupdates_id: mangaUpdatesId }),
    }),

  // MangaBaka — public read endpoints, no auth needed.
  refreshMangaBakaMetadata: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/refresh-mangabaka-metadata`, { method: 'POST' }),
  searchMangaBaka: (q, page = 1) =>
    apiFetch(`/api/mangabaka/search?${new URLSearchParams({ q, page })}`),
  applyMangaBakaMetadata: (mangaId, mangaBakaId) =>
    apiFetch(`/api/manga/${mangaId}/apply-mangabaka-metadata`, {
      method: 'POST',
      body: JSON.stringify({ mangabaka_id: mangaBakaId }),
    }),

  getAnilistStatus: (mangaId) => apiFetch(`/api/manga/${mangaId}/anilist-status`),
  updateAnilistProgress: (mangaId, body) =>
    apiFetch(`/api/manga/${mangaId}/anilist-progress`, { method: 'PATCH', body: JSON.stringify(body) }),

  // Reading Lists
  getReadingLists: () => apiFetch('/api/reading-lists'),
  createReadingList: (body) =>
    apiFetch('/api/reading-lists', { method: 'POST', body: JSON.stringify(body) }),
  deleteReadingList: (id) =>
    apiFetch(`/api/reading-lists/${id}`, { method: 'DELETE' }),
  getReadingListManga: (id, params = {}, options = {}) => {
    const q = new URLSearchParams(params).toString();
    return apiFetch(`/api/reading-lists/${id}/manga${q ? '?' + q : ''}`, options);
  },
  addToReadingList: (listId, mangaId) =>
    apiFetch(`/api/reading-lists/${listId}/manga`, { method: 'POST', body: JSON.stringify({ manga_id: mangaId }) }),
  removeFromReadingList: (listId, mangaId) =>
    apiFetch(`/api/reading-lists/${listId}/manga/${mangaId}`, { method: 'DELETE' }),
  getMangaReadingLists: (mangaId) => apiFetch(`/api/manga/${mangaId}/reading-lists`),

  // Thumbnail
  setPageAsThumbnail: (mangaId, pageId) =>
    apiFetch(`/api/manga/${mangaId}/set-thumbnail`, {
      method: 'POST',
      body: JSON.stringify({ page_id: pageId }),
    }),
  setThumbnailFromFile: (mangaId, savedFilename) =>
    apiFetch(`/api/manga/${mangaId}/set-thumbnail`, {
      method: 'POST',
      body: JSON.stringify({ saved_filename: savedFilename }),
    }),
  getThumbnailOptions: (mangaId) => apiFetch(`/api/manga/${mangaId}/thumbnail-options`),
  generateChapterCovers: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/generate-chapter-covers`, {
      method: 'POST',
      // Generates one 300×430 webp per chapter (one CBZ extract each on a cold
      // cache); long-tail manga can have hundreds of chapters, so allow up to
      // 10 minutes before the client gives up.
      timeoutMs: 600_000,
    }),

  // Optimize
  optimizeManga: (id) => apiFetch(`/api/manga/${id}/optimize`, { method: 'POST' }),

  // Info
  getMangaInfo: (id) => apiFetch(`/api/manga/${id}/info`),

  // Admin / Database Management
  getCbzCacheSize: () => apiFetch('/api/admin/cbz-cache-size'),
  clearCbzCache: () => apiFetch('/api/admin/clear-cbz-cache', { method: 'POST' }),
  getCbzCacheSettings: () => apiFetch('/api/admin/cbz-cache-settings'),
  saveCbzCacheSettings: (body) =>
    apiFetch('/api/admin/cbz-cache-settings', { method: 'PUT', body: JSON.stringify(body) }),
  regenerateThumbnails: () => apiFetch('/api/admin/regenerate-thumbnails', { method: 'POST' }),
  resetThumbnails:      () => apiFetch('/api/admin/reset-thumbnails',      { method: 'POST' }),
  vacuumDb: () => apiFetch('/api/admin/vacuum-db', { method: 'POST' }),
  // Read-only, but walks the whole data folder, so allow for a slow disk.
  previewDataCleanup: () => apiFetch('/api/admin/cleanup-data/preview', { timeoutMs: 300_000 }),

  // Config backup (export/import). Routed through _adminDownload so the
  // X-Admin-Token header rides along — `requireAdmin` is mount-line on
  // configRoutes/adminRoutes and doesn't accept a `?t=` query token, so a
  // native browser navigation (window.location.href) would 401.
  exportConfig: () => _adminDownload('/api/admin/export-config', 'momotaro-config.json'),
  // CSV download: one row per manga, columns: Library, Series Name
  // (AniList/MAL/MangaUpdates/MangaBaka/Doujinshi.info), Folder path, Number of
  // chapters, Number of volumes, Author. Used for manually spot-checking
  // that third-party metadata matches are correct.
  exportSeriesList: () => _adminDownload('/api/admin/export-series-list', 'momotaro-series-list.csv'),
  importConfig: (payload) =>
    apiFetch('/api/admin/import-config', {
      method: 'POST',
      body: JSON.stringify(payload),
      // Import can touch every row in the DB; allow up to 5 minutes.
      timeoutMs: 300_000,
    }),

  // System Logs
  getSystemLogs: () => apiFetch('/api/admin/logs'),
  exportSystemLogs: () => _adminDownload('/api/admin/logs/export', 'momotaro-system-logs.txt'),

  // Home page — single aggregate fetch for every ribbon (continue reading,
  // discover, recently added, art gallery, top-manga-per-genre). Scoped
  // server-side to visible libraries; cached for 30 s in-process keyed by the
  // full filter set. Every option is optional; omitted values fall back to
  // today's defaults server-side.
  //
  // Options:
  //   minScore                    — `min_score` (per-genre ribbons rating cap)
  //   discoverMinScore            — quality threshold for Discover (0 = off)
  //   discoverExcludedGenres      — string[] of genres to drop from Discover
  //   discoverMinMatchCount       — 1..6 (require ≥N favorite-genre matches)
  //   discoverLibraryIds          — number[] (empty = all visible libraries)
  //   discoverSkipBookmarked      — boolean (exclude bookmarked manga)
  //   discoverPoolSize            — caps the candidate pool (clamped server-side)
  //   favoriteGenres              — string[] (manual override; max 6)
  //   genreRibbonCount            — 1..8 (number of per-genre ribbons)
  //   recentWindowHours           — 0 = unbounded; else "added in last N hours"
  //   fresh                       — skip the browser's and service worker's copies
  getHome: ({
    minScore,
    discoverMinScore,
    discoverExcludedGenres,
    discoverMinMatchCount,
    discoverLibraryIds,
    discoverSkipBookmarked,
    discoverPoolSize,
    favoriteGenres,
    genreRibbonCount,
    recentWindowHours,
    fresh = false,
  } = {}) => {
    const params = new URLSearchParams();
    if (minScore !== undefined && minScore !== null) {
      params.set('min_score', String(minScore));
    }
    if (discoverMinScore !== undefined && discoverMinScore !== null) {
      params.set('discover_min_score', String(discoverMinScore));
    }
    if (Array.isArray(discoverExcludedGenres) && discoverExcludedGenres.length > 0) {
      params.set('discover_excluded_genres', discoverExcludedGenres.join(','));
    }
    if (discoverMinMatchCount !== undefined && discoverMinMatchCount !== null) {
      params.set('discover_min_match_count', String(discoverMinMatchCount));
    }
    if (Array.isArray(discoverLibraryIds) && discoverLibraryIds.length > 0) {
      params.set('discover_library_ids', discoverLibraryIds.join(','));
    }
    if (discoverSkipBookmarked) {
      params.set('discover_skip_bookmarked', '1');
    }
    if (discoverPoolSize !== undefined && discoverPoolSize !== null) {
      params.set('discover_limit', String(discoverPoolSize));
    }
    if (Array.isArray(favoriteGenres) && favoriteGenres.length > 0) {
      params.set('favorite_genres', favoriteGenres.join(','));
    }
    if (genreRibbonCount !== undefined && genreRibbonCount !== null) {
      params.set('genre_ribbon_count', String(genreRibbonCount));
    }
    if (recentWindowHours !== undefined && recentWindowHours !== null) {
      params.set('recent_window_hours', String(recentWindowHours));
    }
    const qs = params.toString();
    return apiFetch(`/api/home${qs ? '?' + qs : ''}`, fresh ? { cache: 'reload' } : {});
  },

  // Differs from the `version` of a getHome() result once series or chapters
  // have been added since.
  getHomeVersion: () => apiFetch('/api/home/version', { background: true }),

  // Per-user preferences, synced server-side via /api/user/preferences.
  // GET returns every key as a flat object; PUT merges (each key in the body
  // is upserted; keys absent from the body stay untouched) and returns the
  // full merged object. Backs the PreferencesContext provider; see
  // docs/design/homepage-settings-expansion.md.
  getUserPreferences: () => apiFetch('/api/user/preferences'),
  putUserPreferences: (patch) =>
    apiFetch('/api/user/preferences', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  // Genres — every distinct genre across visible libraries with a
  // representative top-rated cover per genre. Powers the Browse By Genre page.
  getGenres: () => apiFetch('/api/genres'),

  // Every saved art-gallery page across visible libraries, grouped by series.
  // Items include `width` / `height` so landscape pages can render at their
  // natural aspect ratio on the dedicated Art Gallery page.
  getAllGallery: () => apiFetch('/api/gallery/all'),

  // Statistics. Pass a library ID to scope every aggregate to that library;
  // omit or pass null for the All Libraries view.
  getStats: (libraryId = null) => {
    const q = libraryId == null ? '' : `?library_id=${encodeURIComponent(libraryId)}`;
    return apiFetch(`/api/stats${q}`);
  },

  // Third Party Sourcing — search and download chapters from external sources
  // (MangaDex today; comix.to + scheduler are explicit follow-ups). All
  // download work happens server-side via the queue in
  // server/src/downloader/queue.js — these endpoints just enqueue and report.
  listSources: () => apiFetch('/api/sources'),
  searchSource: (source, q) =>
    apiFetch(`/api/sources/${source}/search?${new URLSearchParams({ q })}`),
  getSourceSeries: (source, id) =>
    apiFetch(`/api/sources/${source}/series/${encodeURIComponent(id)}`),
  // Pass `mangaId` to also flag chapters whose chapter-number matches one
  // already in that local manga folder (so the picker can pre-uncheck them).
  getSourceChapters: (source, id, { lang = 'en', mangaId } = {}) => {
    const params = new URLSearchParams({ lang });
    if (mangaId) params.set('manga_id', String(mangaId));
    return apiFetch(`/api/sources/${source}/series/${encodeURIComponent(id)}/chapters?${params}`);
  },
  enqueueSourceDownload: (source, body) =>
    apiFetch(`/api/sources/${source}/download`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listSourceDownloads: (limit = 50) =>
    apiFetch(`/api/sources/downloads?limit=${limit}`),
  cancelSourceDownload: (id) =>
    apiFetch(`/api/sources/downloads/${id}`, { method: 'DELETE' }),
  // Re-queues a failed or cancelled job. Server resets run-state and bumps
  // created_at so the retry lands at the back of the queue.
  retrySourceDownload: (id) =>
    apiFetch(`/api/sources/downloads/${id}/retry`, { method: 'POST' }),
  clearFinishedDownloads: () =>
    apiFetch('/api/sources/downloads/clear-finished', { method: 'POST' }),
  matchExistingManga: (title) =>
    apiFetch(`/api/sources/match-existing?${new URLSearchParams({ title })}`),
  linkMangaToSource: (mangaId, source, sourceId) =>
    apiFetch(`/api/manga/${mangaId}/link-source`, {
      method: 'POST',
      body: JSON.stringify({ source, source_id: sourceId }),
    }),
  unlinkMangaFromSource: (mangaId, source) =>
    apiFetch(`/api/manga/${mangaId}/link-source/${source}`, { method: 'DELETE' }),

  // Per-manga record of known source URLs. The download flow auto-inserts
  // these whenever a chapter is queued for the manga, the sourcing page's Match
  // button adds one without a download, and the user can also add/edit/remove
  // via the MangaDetail Third Party Sources modal.
  getMangaSourceUrls: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/source-urls`),
  addMangaSourceUrl: (mangaId, body) =>
    apiFetch(`/api/manga/${mangaId}/source-urls`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateMangaSourceUrl: (mangaId, urlId, body) =>
    apiFetch(`/api/manga/${mangaId}/source-urls/${urlId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteMangaSourceUrl: (mangaId, urlId) =>
    apiFetch(`/api/manga/${mangaId}/source-urls/${urlId}`, { method: 'DELETE' }),

  // Per-manga schedule for auto-checking the recorded source URLs and
  // downloading any new chapters. Server poll cadence is one minute, so the
  // schedule's effective resolution is "the minute you set in time_of_day,
  // give or take 60s".
  listSchedules: () => apiFetch('/api/schedules'),
  getMangaSchedule: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/schedule`),
  saveMangaSchedule: (mangaId, body) =>
    apiFetch(`/api/manga/${mangaId}/schedule`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteMangaSchedule: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/schedule`, { method: 'DELETE' }),
  // Triggers an immediate check, independent of the schedule. Returns the
  // same { ok, summary, enqueued } shape the poll loop writes to last_result.
  runMangaScheduleNow: (mangaId) =>
    apiFetch(`/api/manga/${mangaId}/schedule/run-now`, {
      method: 'POST',
      // The check fetches one HTTP request per linked URL plus inserts; on a
      // slow network with several mirrors this can take longer than the
      // default 15s budget.
      timeoutMs: 60_000,
    }),

  // ── Remote-access admin + pairing ──────────────────────────────────────
  // These endpoints back the Client Management section in Settings. The
  // admin token returned by `adminSetup` and `adminLogin` is persisted by
  // `setAdminToken` so subsequent requests in the same browser session pick
  // it up via the `X-Admin-Token` header.
  getAuthStatus: () => apiFetch('/api/admin/auth-status'),

  // TTL-cached variant for FirstLaunchGate. Returns the in-flight/settled
  // probe promise while it's fresh, so per-navigation gate re-evaluations
  // don't each hit the network. Failures are evicted immediately — a
  // transient outage must not suppress retries for the whole TTL window.
  // Any token or server-url change invalidates the cache synchronously
  // (see invalidateGateState), so a just-logged-in user is re-probed rather
  // than bounced by a stale `user_required` verdict.
  getAuthStatusCached: () => {
    const now = Date.now();
    if (_authStatusCache.promise && (now - _authStatusCache.ts) < AUTH_STATUS_TTL_MS) {
      return _authStatusCache.promise;
    }
    const p = apiFetch('/api/admin/auth-status').catch(err => {
      if (_authStatusCache.promise === p) {
        _authStatusCache = { ts: 0, promise: null };
      }
      throw err;
    });
    _authStatusCache = { ts: now, promise: p };
    return p;
  },

  // ── User accounts (login / register / logout / me) ─────────────────────
  // login & register persist the returned session token (and the active user
  // id, for per-user localStorage namespacing) so every subsequent request
  // carries `X-User-Token`. logout revokes server-side then clears locally.
  register: async (username, password, displayName) => {
    const data = await apiFetch('/api/users/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, display_name: displayName }),
    });
    if (data?.user_token) setUserToken(data.user_token, data);
    if (data?.user?.id != null) setActiveUserId(data.user.id);
    return data;
  },
  login: async (username, password) => {
    const data = await apiFetch('/api/users/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    if (data?.user_token) setUserToken(data.user_token, data);
    if (data?.user?.id != null) setActiveUserId(data.user.id);
    return data;
  },
  logout: async () => {
    try {
      await apiFetch('/api/users/logout', { method: 'POST' });
    } finally {
      clearUserToken();
    }
  },
  // Also refreshes what we know about the account's library access: the media
  // token (sessions from before it existed pick one up here) and the hidden
  // libraries. When those changed, cached responses are out of date.
  getMe: async () => {
    _lastAccessCheck = Date.now();
    const userToken  = getUserToken();
    const adminToken = getAdminToken();
    const me = await apiFetch('/api/users/me');
    // Signed in or out in the meantime: the answer is about someone else.
    if (userToken !== getUserToken() || adminToken !== getAdminToken()) return me;
    if (me?.media_token) {
      storeMediaToken(userToken ? MEDIA_TOKEN_KEY : ADMIN_MEDIA_TOKEN_KEY, me.media_token);
    }
    if (setHiddenLibraries(me?.hidden_library_ids)) clearPerUserSwCaches();
    return me;
  },
  userExists: (username) =>
    apiFetch(`/api/users/exists?${new URLSearchParams({ username })}`),
  // Change the signed-in user's own password. The server revokes every other
  // session for this account and mints a fresh token for the calling device,
  // which we persist immediately so the next request still authenticates.
  changeUserPassword: async (currentPassword, newPassword) => {
    const data = await apiFetch('/api/users/me/password', {
      method: 'PUT',
      body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
    });
    if (data?.user_token) setUserToken(data.user_token, data);
    return data;
  },
  // The caller's own reading-history timeline.
  getHistory: (limit = 100) => apiFetch(`/api/history?limit=${limit}`),
  clearHistory: () => apiFetch('/api/history', { method: 'DELETE' }),
  // Blob downloads for the caller's own data — fetch + blob so the
  // X-User-Token header rides along (the mount-line requireUser gate is
  // header-only, same constraint as _adminDownload).
  exportReadingHistoryCsv: () =>
    _userDownload('/api/history?format=csv', 'momotaro-reading-history.csv'),
  exportReadingListsCsv: () =>
    _userDownload('/api/reading-lists.csv', 'momotaro-reading-lists.csv'),

  adminSetup: async (password) => {
    const data = await apiFetch('/api/admin/setup', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    if (data?.admin_token) setAdminToken(data.admin_token, data.media_token);
    return data;
  },
  adminLogin: async (password) => {
    const data = await apiFetch('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    if (data?.admin_token) setAdminToken(data.admin_token, data.media_token);
    return data;
  },
  adminLogout: async () => {
    try {
      await apiFetch('/api/admin/logout', { method: 'POST' });
    } finally {
      clearAdminToken();
    }
  },
  changeAdminPassword: async (currentPassword, newPassword) => {
    const data = await apiFetch('/api/admin/password', {
      method: 'PUT',
      body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
    });
    if (data?.admin_token) setAdminToken(data.admin_token, data.media_token);
    return data;
  },
  getSecuritySettings: () => apiFetch('/api/admin/security-settings'),
  saveSecuritySettings: (body) =>
    apiFetch('/api/admin/security-settings', { method: 'PUT', body: JSON.stringify(body) }),
  listPendingPairings: () => apiFetch('/api/admin/pairings/pending'),
  cancelPendingPairing: (id) =>
    apiFetch(`/api/admin/pairings/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listPairedClients: () => apiFetch('/api/admin/clients'),
  revokePairedClient: (id) =>
    apiFetch(`/api/admin/clients/${id}`, { method: 'DELETE' }),
  // Pairing-PIN brute-force lockout settings — configurable cap and the list
  // of IPs currently sitting out a 24-hour lockout.
  getPairingPinSettings: () => apiFetch('/api/admin/pairing-pin-settings'),
  savePairingPinSettings: (body) =>
    apiFetch('/api/admin/pairing-pin-settings', { method: 'PUT', body: JSON.stringify(body) }),
  clearPairingPinLockout: (ip) =>
    apiFetch(`/api/admin/pairing-pin-lockouts/${encodeURIComponent(ip)}`, { method: 'DELETE' }),

  // ── User management (admin) ────────────────────────────────────────────
  // The operator's total control over accounts (requirement #10). All gated
  // server-side by requireAdmin (the X-Admin-Token rides along automatically).
  adminListUsers: () => apiFetch('/api/admin/users'),
  adminCreateUser: (body) =>
    apiFetch('/api/admin/users', { method: 'POST', body: JSON.stringify(body) }),
  adminUpdateUser: (id, body) =>
    apiFetch(`/api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  adminDeleteUser: (id) =>
    apiFetch(`/api/admin/users/${id}`, { method: 'DELETE' }),
  adminRevokeUserSessions: (id) =>
    apiFetch(`/api/admin/users/${id}/revoke-sessions`, { method: 'POST' }),
  adminGetUserHistory: (id, limit = 200) =>
    apiFetch(`/api/admin/users/${id}/history?limit=${limit}`),
  adminGetReadingHistory: (filters = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const suffix = qs.toString() ? `?${qs}` : '';
    return apiFetch(`/api/admin/reading-history${suffix}`);
  },
  adminGetLoginLockouts: () => apiFetch('/api/admin/login-lockouts'),
  adminClearLoginLockout: (key) =>
    apiFetch(`/api/admin/login-lockouts/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  // Blob downloads (carry X-Admin-Token via fetch, like the connection-log CSV).
  adminExportUser: (id) => _adminDownload(`/api/admin/users/${id}/export`, 'momotaro-user.json'),
  adminDownloadReadingHistoryCsv: (filters = {}) => {
    const qs = new URLSearchParams({ format: 'csv' });
    for (const [k, v] of Object.entries(filters)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    return _adminDownload(`/api/admin/reading-history?${qs}`, 'momotaro-reading-history.csv');
  },

  // Forensic connection log — every pairing attempt, wrong-PIN guess,
  // lockout, denied request, and admin write is logged with the
  // requesting IP, OS, browser, device type, Accept-Language, reverse-DNS,
  // GeoIP country/city, client hints, request path + response status.
  // The CSV bundle is intended as an incident-response artefact (admin
  // downloads it after a suspicious lockout to identify the attacker).
  //
  // `filters` accepts: limit, cursor, event_type (comma-separated),
  // severity ('all' | 'failures' | 'successes'), ip, q, paired_client_id,
  // since (unix sec), until (unix sec).
  getConnectionLog: (filters = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const suffix = qs.toString() ? `?${qs}` : '';
    return apiFetch(`/api/admin/connection-log${suffix}`);
  },
  // Grouped-by-source rollup: one row per unique (real_ip, UA) pair with
  // first/last seen, country, browser, event counts, and a paired-client
  // link when the source is authenticated.
  getConnectionSources: (since) => {
    const qs = since ? `?since=${encodeURIComponent(since)}` : '';
    return apiFetch(`/api/admin/connection-log/sources${qs}`);
  },
  clearConnectionLog: () =>
    apiFetch('/api/admin/connection-log', { method: 'DELETE' }),
  downloadConnectionLogCsv: () =>
    _adminDownload('/api/admin/connection-log.csv', 'momotaro-connection-log.csv'),

  // ── Port forwarding (UPnP) ─────────────────────────────────────────────
  // Backs the Port Forwarding section. `getNetworkStatus` is what the UI
  // polls every few seconds while the section is open — returns both the
  // user-saved config and the live UPnP state. Probe is a one-shot check
  // for whether the router answers SSDP at all.
  getNetworkStatus: () => apiFetch('/api/admin/network/status'),
  saveNetworkConfig: (body) =>
    apiFetch('/api/admin/network/config', { method: 'PUT', body: JSON.stringify(body), timeoutMs: 30_000 }),
  probeUpnp: () =>
    apiFetch('/api/admin/network/probe', { method: 'POST', timeoutMs: 30_000 }),
  refreshUpnpMapping: () =>
    apiFetch('/api/admin/network/refresh', { method: 'POST', timeoutMs: 30_000 }),
  // HTTP-based — doesn't touch the router. Used by Manual mode where
  // talking to UPnP would be the wrong thing to do.
  detectPublicIp: () =>
    apiFetch('/api/admin/network/public-ip', { method: 'POST', timeoutMs: 15_000 }),

  // ── Pairing (client-side flow, used by Pairing.jsx) ─────────────────────
  // These hit the public pairing endpoints — no admin token required. The
  // wrapper writes the resulting client token to localStorage on success so
  // every subsequent `api.*` call from the same browser/APK includes it.
  pairingRequest: (deviceName, platform) =>
    apiFetch('/api/pairing/request', {
      method: 'POST',
      body: JSON.stringify({ device_name: deviceName, platform }),
    }),
  pairingStatus: (id) =>
    apiFetch(`/api/pairing/status/${encodeURIComponent(id)}`),
  pairingSubmitPin: async (pairingId, pin) => {
    const data = await apiFetch('/api/pairing/submit-pin', {
      method: 'POST',
      body: JSON.stringify({ pairing_id: pairingId, pin }),
    });
    if (data?.token) setClientToken(data.token);
    return data;
  },
  // Public health check used by the pairing wizard to validate the server
  // URL before asking the user for a device name.
  healthCheck: () => apiFetch('/api/health'),

  // Public app-version metadata — used by the native apps' update check.
  // Sends `platform` so the server picks the right channel: 'linux' for the
  // Electron desktop app (AppImage), 'android' otherwise (APK; also the
  // server's default for back-compat). Returns { version, download_url,
  // apk_url|appimage_url, released_at, notes, size_bytes }, or 404 when the
  // server has nothing published for that platform (swallowed silently).
  getAppVersion: () => {
    const isElectron = typeof window !== 'undefined'
      && window.Capacitor
      && typeof window.Capacitor.getPlatform === 'function'
      && window.Capacitor.getPlatform() === 'electron';
    const platform = isElectron ? 'linux' : 'android';
    return apiFetch(`/api/app/version?platform=${platform}`);
  },

  // Helpers
  // `<img src>` requests are initiated by the browser, not by our
  // `fetch()` wrapper, so they can't carry the Authorization header. The
  // server accepts the same paired-client token via the `?t=` query
  // string as a fallback (see [server/src/middleware/auth.js]). On the
  // LAN with auth disabled this just produces a slightly longer URL
  // that the server ignores.
  // `fast: true` appends `?fast=1` so the server serves CBZ pages through the
  // fast-open per-page streaming path (mode='fast') instead of blocking on a
  // full chapter extraction. The reader sets it only when the per-device "Fast
  // chapter open" setting is on. Other callers (cover thumbnails, the page
  // downloader via buildPageImageUrl) omit it and get the legacy full path.
  pageImageUrl: (pageId, { fast = false } = {}) => {
    const params = mediaParams();
    if (fast) params.push('fast=1');
    return `${getServerUrl()}/api/pages/${pageId}/image${toQuery(params)}`;
  },
  thumbnailUrl,
  getAdminToken,
  setAdminToken,
  clearAdminToken,
  getClientToken,
  setClientToken,
  clearClientToken,
  getUserToken,
  setUserToken,
  clearUserToken,
  getActiveUserId,
  setActiveUserId,
  getServerUrl,
  setServerUrl,
  clearServerUrl,
};

// Thumbnails are sharded by `mangaId % 256` into 2-digit hex subdirectories,
// e.g. `5.webp` is served from `/thumbnails/05/5.webp`. The server migrates
// any legacy flat files at startup; the API also returns a `cover_url` field
// that's already sharded, so prefer that when available.
//
// `?t=<token>` is appended for the same reason as on `pageImageUrl`:
// `<img src>` requests don't carry the Authorization header, and the
// /thumbnails route is now gated by the client-or-admin auth check.
function thumbnailUrl(filename) {
  if (!filename) return null;
  const qs  = toQuery(mediaParams());
  const m   = String(filename).match(/^(\d+)/);
  if (!m) return `${getServerUrl()}/thumbnails/${filename}${qs}`;
  const shard = (parseInt(m[1], 10) % 256).toString(16).padStart(2, '0');
  return `${getServerUrl()}/thumbnails/${shard}/${filename}${qs}`;
}

// ── Offline routing ────────────────────────────────────────────────────────
// The user-facing `api` proxy delegates to `offlineApi` when the
// ConnectivityContext reports offline. The raw (always-network) surface is
// re-exported as `rawApi` for callers that must hit the server regardless
// of mode — most notably the download queue, which has nothing to download
// from when offline.
//
// `setConnectivityProbe` is called once by ConnectivityProvider on mount;
// it hands us a `() => boolean` that returns true when we should route to
// the offline shim. Until it's wired we default to "online" so the existing
// PWA/browser flow is unaffected.
//
// `OFFLINE_ROUTED_METHODS` enumerates which methods get routed. Anything not
// listed always uses the raw network path — for read endpoints that means
// the call will fail with a fetch error when offline (and the calling
// component is expected to handle it), and for write endpoints that's the
// desired behaviour (we don't want to silently swallow a save attempt
// while offline unless we explicitly buffer it).

let _isOffline = () => false;

export function setConnectivityProbe(fn) {
  _isOffline = (typeof fn === 'function') ? fn : (() => false);
}

// Sync helper used by the few components that must branch on connectivity
// from outside React (e.g. the page-image src builder).
export function isOfflineNow() {
  try { return !!_isOffline(); } catch { return false; }
}

// Build a `/api/pages/:id/image` URL with the auth-token query param. Used
// by the downloader (which fetches the bytes directly via fetch) and by
// the online pageImageUrl. Exported so downloader.js can call it without
// having to know about token internals.
export function buildPageImageUrl(pageId) {
  return `${getServerUrl()}/api/pages/${pageId}/image${toQuery(mediaParams())}`;
}

// Same idea for thumbnails — downloader.js uses this to grab the cover
// bytes during the manga snapshot step.
export function buildThumbnailUrl(filename) {
  return thumbnailUrl(filename);
}

// Allowlist of methods that have an offline equivalent. Anything not
// listed here is left as-is on the routed `api` — calling such a method
// while offline simply hits the network path and fails-fast, which is what
// the UI lockdown code already handles. The allowlist approach avoids two
// subtle traps:
//
//   1. Wrapping sync helpers like `getServerUrl` / `getClientToken` would
//      otherwise have to deal with the case where the lazy offlineApi
//      module hasn't resolved yet — returning a Promise instead of the
//      expected string would break every caller (notably the connectivity
//      ping itself).
//   2. The wrapper would otherwise route methods to undefined shim
//      implementations and then fall through, which obscures bugs where a
//      method really *should* have offline support and we forgot.
const OFFLINE_ROUTED_METHODS = new Set([
  'getLibrary',
  'getManga',
  'getChapters',
  'getChapter',
  'getPages',
  'getPagesWithMeta',
  'getProgress',
  'getHome',
  'getLibraries',
  'getReadingLists',
  'getReadingListManga',
  'getGenres',
  'getAllGallery',
  // Per-manga metadata that MangaDetail + Reader fire on mount. Without
  // these the parallel Promise.all in MangaDetail rejects on the first
  // TypeError("Failed to fetch") and the whole page renders an error
  // even though the offline manga data itself was reachable.
  'getAnilistStatus',
  'getMangaReadingLists',
  'getGallery',
]);

// Progress writes that can't reach the server wait in the outbox (outboxSync.js)
// instead of being lost. This doesn't rely on `isOfflineNow()` alone: it lags
// behind, and in the PWA the service worker can answer the health ping from its
// cache. While any are waiting, new ones join them, because sending those
// directly would let an older reading position overwrite them later.
let _progressWaiting = false;
export function setProgressWaiting(waiting) { _progressWaiting = waiting; }

function queueWhenUnreachable(send, toPayload) {
  const queue = async (mangaId, args) => {
    const { queueProgressWrite } = await import('./outboxSync.js');
    await queueProgressWrite(mangaId, toPayload(...args));
    return { ok: true, offline: true };
  };
  return async (mangaId, ...args) => {
    if (_progressWaiting || isOfflineNow()) return queue(mangaId, args);
    try {
      return await send(mangaId, ...args);
    } catch (err) {
      if (!isTransientError(err)) throw err;
      return queue(mangaId, args);
    }
  };
}

function createRoutedApi(raw) {
  // Lazy-import the offline shim so the offline subsystem isn't loaded by
  // every consumer of `api` — keeps the initial bundle of the PWA path
  // unchanged. Once loaded the same instance is reused.
  let _offlinePromise = null;
  function loadOffline() {
    if (!_offlinePromise) _offlinePromise = import('./offlineApi.js').then(m => m.offlineApi);
    return _offlinePromise;
  }

  // Synchronous lookup populated on demand. `null` = not yet resolved,
  // otherwise the offlineApi module reference. The first call from
  // `isOfflineNow()==true` triggers the dynamic import; further calls hit
  // the cached module. Eagerly importing here would pull the offline
  // subsystem (idb + offlineDb + the shim) into the main bundle for every
  // online session.
  let _offline = null;
  function primeOffline() {
    if (_offline || _offlinePromise) return;
    loadOffline().then(o => { _offline = o; }).catch(() => { /* not fatal */ });
  }

  const wrapped = {};
  for (const key of Object.keys(raw)) {
    const original = raw[key];
    if (typeof original !== 'function' || !OFFLINE_ROUTED_METHODS.has(key)) {
      wrapped[key] = original;
      continue;
    }
    wrapped[key] = (...args) => {
      if (isOfflineNow()) {
        if (_offline && typeof _offline[key] === 'function') {
          return _offline[key](...args);
        }
        // First-ever offline call: prime + await the chunk. Subsequent
        // calls hit the cached shim. Every listed method already returns
        // a Promise so the extra microtask is invisible.
        primeOffline();
        return loadOffline().then(off => {
          if (typeof off[key] === 'function') return off[key](...args);
          return original(...args);
        });
      }
      return original(...args);
    };
  }

  // Special-case `pageImageUrl`: synchronous, no async fallback, returns
  // either the network URL or the locally-cached one populated by
  // `getPages`. The offline shim keeps a small Map keyed by page_id.
  // First call when offline primes the chunk so subsequent renders hit
  // the cached map directly.
  wrapped.pageImageUrl = (pageId, opts) => {
    if (isOfflineNow()) {
      if (_offline) {
        // Offline reads come from local files — no extraction, so `fast` is
        // irrelevant and intentionally ignored here.
        const local = _offline.pageImageUrl(pageId);
        if (local) return local;
      } else {
        primeOffline();
      }
    }
    return raw.pageImageUrl(pageId, opts);
  };

  wrapped.updateProgress  = queueWhenUnreachable(raw.updateProgress, body => body);
  wrapped.markChapterRead = queueWhenUnreachable(raw.markChapterRead, (chapterId, completed) => ({ chapterId, completed }));

  return wrapped;
}

export const rawApi = _rawApi;
export const api    = createRoutedApi(_rawApi);
