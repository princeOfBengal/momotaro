const fetch = require('node-fetch');
const { setCached } = require('./cache');
const { buildSearchQueries, pickBestMatch } = require('./titleMatch');

const ANILIST_URL = 'https://graphql.anilist.co';

const MEDIA_FIELDS = `
  id
  format
  title { romaji english native }
  synonyms
  description(asHtml: false)
  status
  startDate { year }
  genres
  averageScore
  coverImage { large medium }
  staff(perPage: 10, sort: [RELEVANCE]) {
    edges {
      role
      node {
        name { full }
      }
    }
  }
`;

// `isAdult` is intentionally omitted from every query — when no adult filter is
// provided AniList returns both adult and non-adult results, which is what
// users of a self-hosted personal library expect (the library scanner indexes
// whatever the user dropped in; the metadata source should match it).
const MANUAL_SEARCH_QUERY = `
query ($search: String, $page: Int) {
  Page(page: $page, perPage: 10) {
    media(search: $search, type: MANGA) {
      ${MEDIA_FIELDS}
    }
  }
}
`;

const FETCH_BY_ID_QUERY = `
query ($id: Int) {
  Media(id: $id, type: MANGA) {
    ${MEDIA_FIELDS}
  }
}
`;

function buildHeaders(token) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

// Adaptive rate-limit state. AniList's published limit is 90 req/min, but
// they sometimes temporarily degrade it to 30 req/min and signal that via
// `X-RateLimit-Limit`. We read the header on every successful response and
// recompute a target inter-request delay so callers (the bulk loop) pace
// themselves to the actual cap instead of a hardcoded 700 ms that would
// 429 under degraded service.
//
//   - SAFE_DELAY  — what callers should sleep between requests
//   - lastReset   — Unix seconds when the current window resets, used to
//                   serialise spacing when only a few requests remain
const ANILIST_DEFAULT_LIMIT      = 90;          // documented standard
const ANILIST_SAFETY_MARGIN_MS   = 50;          // padding above the math floor
const ANILIST_MIN_DELAY_MS       = 700;         // never go faster than this
const ANILIST_MAX_DELAY_MS       = 5_000;       // bound the slow path

let _adaptiveDelayMs = ANILIST_MIN_DELAY_MS;
let _rateLimitState = {
  limit:     ANILIST_DEFAULT_LIMIT,
  remaining: ANILIST_DEFAULT_LIMIT,
  resetAt:   0,
};

function recommendedDelayMs() {
  return _adaptiveDelayMs;
}

function updateAdaptiveDelay() {
  const { limit, remaining, resetAt } = _rateLimitState;
  // Target steady-state: spread `limit` requests evenly over the 60 s
  // window plus a small safety margin.
  const steadyMs = Math.ceil(60_000 / Math.max(1, limit)) + ANILIST_SAFETY_MARGIN_MS;

  // If we're nearly out of quota in the current window, slow down so the
  // remaining calls land after the window resets.
  if (resetAt && remaining > 0 && remaining <= 5) {
    const msUntilReset = Math.max(0, resetAt * 1000 - Date.now());
    const perCall = Math.ceil(msUntilReset / Math.max(1, remaining)) + ANILIST_SAFETY_MARGIN_MS;
    _adaptiveDelayMs = Math.max(ANILIST_MIN_DELAY_MS, Math.min(ANILIST_MAX_DELAY_MS, Math.max(steadyMs, perCall)));
    return;
  }

  _adaptiveDelayMs = Math.max(ANILIST_MIN_DELAY_MS, Math.min(ANILIST_MAX_DELAY_MS, steadyMs));
}

// AniList charges one rate-limit unit per root field, so a query with ten
// aliases costs ten. Batch requests run one at a time, spaced by their cost, so
// they stay inside the per-minute budget even when two libraries pull at once.
let _batchQueue   = Promise.resolve();
let _batchReadyAt = 0;

function pacedBatchRequest(cost, send) {
  const run = _batchQueue.then(async () => {
    const wait = _batchReadyAt - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    try {
      return await send();
    } finally {
      _batchReadyAt = Date.now() + cost * recommendedDelayMs();
    }
  });
  _batchQueue = run.catch(() => {});
  return run;
}

function readRateHeaders(resp) {
  const limit     = parseInt(resp.headers.get('x-ratelimit-limit')     || '', 10);
  const remaining = parseInt(resp.headers.get('x-ratelimit-remaining') || '', 10);
  const resetAt   = parseInt(resp.headers.get('x-ratelimit-reset')     || '', 10);
  if (Number.isFinite(limit))     _rateLimitState.limit     = limit;
  if (Number.isFinite(remaining)) _rateLimitState.remaining = remaining;
  if (Number.isFinite(resetAt))   _rateLimitState.resetAt   = resetAt;
  updateAdaptiveDelay();
}

// Best-effort short label describing what the caller asked for. Logged on
// every AniList HTTP request so the system log shows exactly when and why
// each ping was issued.
function describeRequest(label, variables) {
  if (label) return label;
  if (!variables) return 'graphql';
  if (variables.search !== undefined) return `search="${variables.search}"`;
  if (variables.id     !== undefined) return `id=${variables.id}`;
  if (variables.mediaId !== undefined) {
    return variables.userId !== undefined
      ? `mediaList(user=${variables.userId}, media=${variables.mediaId})`
      : `mutation(media=${variables.mediaId})`;
  }
  return 'graphql';
}

async function anilistRequest(query, variables, token, { label, attempt = 0 } = {}) {
  const desc = describeRequest(label, variables);
  console.log(`[AniList] → ${desc}${token ? ' (auth)' : ''}`);

  const resp = await fetch(ANILIST_URL, {
    method: 'POST',
    headers: buildHeaders(token),
    body: JSON.stringify({ query, variables }),
  });

  // Rate limited — back off and retry up to 3 times. Pin the adaptive delay
  // to the slowest setting so subsequent callers don't immediately try
  // again at the previous (now-too-fast) cadence.
  if (resp.status === 429) {
    readRateHeaders(resp);
    _adaptiveDelayMs = ANILIST_MAX_DELAY_MS;
    if (attempt < 3) {
      const retryAfter = parseInt(resp.headers.get('retry-after') || '60', 10);
      const delay = Math.min(retryAfter * 1000, 90_000);
      console.warn(`[AniList] Rate limited (${desc}) — retrying in ${delay / 1000}s (attempt ${attempt + 1}/3)`);
      await new Promise(resolve => setTimeout(resolve, delay));
      return anilistRequest(query, variables, token, { label, attempt: attempt + 1 });
    }
    throw new Error('AniList rate limit exceeded after 3 retries');
  }

  readRateHeaders(resp);

  const json = await resp.json();

  // If the token is invalid, retry without it (unauthenticated metadata fetch)
  if (!resp.ok) {
    const isInvalidToken = json?.errors?.some(e =>
      e.message?.toLowerCase().includes('invalid token') ||
      e.message?.toLowerCase().includes('unauthorized')
    );
    if (isInvalidToken && token) {
      console.warn(`[AniList] Stored token is invalid (${desc}) — retrying without authentication`);
      const retry = await fetch(ANILIST_URL, {
        method: 'POST',
        headers: buildHeaders(null),
        body: JSON.stringify({ query, variables }),
      });
      if (!retry.ok) {
        throw Object.assign(new Error(`AniList responded with ${retry.status}`), { statusCode: retry.status });
      }
      return retry.json();
    }
    const msg = json?.errors?.[0]?.message || `HTTP ${resp.status}`;
    throw Object.assign(new Error(`AniList: ${msg}`), { statusCode: resp.status });
  }

  return json;
}

function normalizeStatus(status) {
  const map = {
    RELEASING: 'RELEASING',
    FINISHED: 'FINISHED',
    NOT_YET_RELEASED: 'UPCOMING',
    CANCELLED: 'CANCELLED',
    HIATUS: 'HIATUS',
  };
  return map[status] || 'UNKNOWN';
}

function normalizeMedia(m) {
  const titleStr = m.title.english || m.title.romaji || m.title.native || '';
  const description = m.description
    ? m.description
        .replace(/<[^>]*>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .trim()
    : null;

  // Extract author/artist from staff edges (Story & Art, Story, Art roles)
  let author = null;
  if (m.staff?.edges?.length > 0) {
    const AUTHOR_ROLES = new Set(['Story & Art', 'Story', 'Art']);
    const names = m.staff.edges
      .filter(e => AUTHOR_ROLES.has(e.role) && e.node?.name?.full)
      .map(e => e.node.name.full);
    const unique = [...new Set(names)];
    if (unique.length > 0) author = unique.join(', ');
  }

  return {
    anilist_id: m.id,
    title: titleStr,
    description,
    status: normalizeStatus(m.status),
    year: m.startDate?.year || null,
    genres: m.genres || [],
    score: m.averageScore ? m.averageScore / 10 : null,
    cover_url: m.coverImage?.large || m.coverImage?.medium || null,
    author,
    source: 'anilist',
    mal_id: null,
  };
}

/**
 * Search several titles in one GraphQL request. Returns one candidate list per
 * query, in order.
 *
 * Uses `Page { media }` rather than `Media(search:)` on purpose: AniList
 * answers a `Media` lookup that finds nothing with a 404 and nulls *every*
 * alias in the request, so one unmatched title would discard the whole batch.
 * A `Page` with no results is just an empty list.
 */
async function searchCandidates(queries, token) {
  const varDefs     = queries.map((_, i) => `$s${i}: String`).join(', ');
  const aliasBlocks = queries
    .map((_, i) => `q${i}: Page(perPage: 10) { media(search: $s${i}, type: MANGA) { ...MediaFields } }`)
    .join('\n  ');
  const query = `
    query (${varDefs}) {
      ${aliasBlocks}
    }
    fragment MediaFields on Media {
      ${MEDIA_FIELDS}
    }
  `;
  const variables = Object.fromEntries(queries.map((s, i) => [`s${i}`, s]));
  const label = queries.length === 1 ? `autoSearch="${queries[0]}"` : `batchSearch(n=${queries.length})`;

  const json = await anilistRequest(query, variables, token, { label });
  // An empty search is not an error, so any reported error means lost results.
  if (json.errors || !json.data) {
    throw new Error(`AniList: ${json.errors?.[0]?.message || 'no data in search response'}`);
  }

  return queries.map((_, i) => (json.data[`q${i}`]?.media || []).map(media => ({
    media,
    titles:   [media.title?.english, media.title?.romaji, media.title?.native],
    synonyms: media.synonyms,
    notManga: media.format === 'NOVEL',
  })));
}

/** Auto-fetch: returns the best match for a title / folder name, or null. */
async function fetchFromAniList(title, token) {
  const [record] = await matchTitles([title], q => searchCandidates(q, token));
  if (record instanceof Error) throw record;
  return record;
}

/**
 * Batch auto-fetch. Returns results in the same order as the input: a record,
 * null for "no match", or an Error when the lookup failed. Titles that find
 * nothing are retried together with progressively shorter queries.
 */
async function fetchBatchFromAniList(titles, token) {
  return matchTitles(titles, q => pacedBatchRequest(q.length, () => searchCandidates(q, token)));
}

async function matchTitles(titles, search) {
  const queries = titles.map(t => buildSearchQueries(t));
  const results = titles.map(() => null);

  for (let round = 0; ; round++) {
    const pending = titles.map((_, i) => i).filter(i => !results[i] && queries[i][round]);
    if (pending.length === 0) return results;

    let candidates;
    try {
      candidates = await search(pending.map(i => queries[i][round]));
    } catch (err) {
      // Keep what earlier rounds matched; only the unresolved titles failed.
      for (const i of pending) results[i] = err;
      return results;
    }
    pending.forEach((i, n) => {
      const match = pickBestMatch(titles[i], candidates[n]);
      if (!match) return;
      const record = normalizeMedia(match.media);
      setCached('anilist', record.anilist_id, record);
      results[i] = record;
    });
  }
}

/** Manual search: returns up to 10 results for user selection. */
async function searchAniList(query, token, page = 1) {
  const json = await anilistRequest(MANUAL_SEARCH_QUERY, { search: query, page }, token, { label: `manualSearch="${query}" page=${page}` });
  if (json.errors || !json.data?.Page?.media) return [];
  const results = json.data.Page.media.map(normalizeMedia);
  // Manual-search results are user-selected one at a time, but caching every
  // result is cheap and lets `apply-metadata` short-circuit when the user
  // picks one — avoids the second round-trip.
  for (const r of results) {
    if (r?.anilist_id) setCached('anilist', r.anilist_id, r);
  }
  return results;
}

/** Fetch full metadata by a known AniList ID, or null when it doesn't exist. */
async function fetchByAniListId(anilistId, token) {
  const json = await anilistRequest(FETCH_BY_ID_QUERY, { id: anilistId }, token, { label: `fetchById=${anilistId}` }).catch(err => {
    if (err.statusCode === 404) return null; // entry was deleted upstream
    throw err;
  });
  if (!json || json.errors || !json.data?.Media) return null;
  const record = normalizeMedia(json.data.Media);
  if (record?.anilist_id) setCached('anilist', record.anilist_id, record);
  return record;
}

const FETCH_BY_IDS_QUERY = `
query ($ids: [Int]) {
  Page(perPage: 50) {
    media(id_in: $ids, type: MANGA) {
      ${MEDIA_FIELDS}
    }
  }
}
`;

// AniList caps `perPage` at 50.
const ANILIST_MAX_IDS_PER_REQUEST = 50;

/**
 * Fetch up to ANILIST_MAX_IDS_PER_REQUEST linked titles in one request, which
 * costs a single rate-limit unit. Returns results in the same order as `ids`;
 * a null slot means AniList no longer has that entry.
 */
async function fetchBatchByAniListIds(ids, token) {
  if (!ids.length) return [];
  const json = await pacedBatchRequest(1, () => anilistRequest(
    FETCH_BY_IDS_QUERY, { ids: [...new Set(ids)] }, token, { label: `batchById(n=${ids.length})` }
  ));
  if (!json.data?.Page) throw new Error(`AniList: ${json.errors?.[0]?.message || 'no data in response'}`);

  const byId = new Map();
  for (const media of json.data.Page.media) {
    const record = normalizeMedia(media);
    setCached('anilist', record.anilist_id, record);
    byId.set(record.anilist_id, record);
  }
  return ids.map(id => byId.get(id) || null);
}

const MEDIA_LIST_ENTRY_QUERY = `
query ($userId: Int, $mediaId: Int) {
  MediaList(userId: $userId, mediaId: $mediaId) {
    status
    progress
    progressVolumes
    score(format: POINT_10_DECIMAL)
    startedAt { year month day }
    completedAt { year month day }
    updatedAt
  }
}
`;

/**
 * Fetch a user's list entry for a specific manga.
 * Returns the entry object or null if not on their list.
 */
async function getMediaListEntry(token, userId, mediaId) {
  const json = await anilistRequest(
    MEDIA_LIST_ENTRY_QUERY,
    { userId: parseInt(userId, 10), mediaId },
    token,
    { label: `mediaList(user=${userId}, media=${mediaId})` },
  );
  if (json.errors || !json.data?.MediaList) return null;
  return json.data.MediaList;
}

const VIEWER_QUERY = `
query {
  Viewer {
    id
    name
    avatar { large medium }
    siteUrl
  }
}
`;

// Built dynamically — see saveMediaListEntry below

/** Fetch the authenticated user's profile. Requires a valid token. */
async function getViewer(token) {
  if (!token) throw new Error('Token required');
  const json = await anilistRequest(VIEWER_QUERY, {}, token, { label: 'viewer' });
  if (json.errors || !json.data?.Viewer) {
    const msg = json?.errors?.[0]?.message || 'no Viewer in response';
    throw new Error(`AniList: ${msg}`);
  }
  return json.data.Viewer;
}

/**
 * Update a manga's reading status and progress on the user's AniList list.
 * Pass either `chapters` or `volumes` (or both) — only the provided fields are
 * included in the mutation so we never accidentally zero-out the other one.
 *
 * status: 'CURRENT' | 'COMPLETED' | 'PLANNING' | 'PAUSED' | 'DROPPED'
 * options: { chapters?: number, volumes?: number, score?: number }
 * score uses POINT_10_DECIMAL format (0–10, one decimal place supported)
 */
async function saveMediaListEntry(token, mediaId, status, { chapters = null, volumes = null, score = null } = {}) {
  if (!token) return null;

  // Build the mutation dynamically — only declare variables that have values
  const argDefs = ['$mediaId: Int', '$status: MediaListStatus'];
  const argVals = ['mediaId: $mediaId', 'status: $status'];
  const variables = { mediaId, status };

  if (chapters !== null) {
    argDefs.push('$progress: Int');
    argVals.push('progress: $progress');
    variables.progress = chapters;
  }
  if (volumes !== null) {
    argDefs.push('$progressVolumes: Int');
    argVals.push('progressVolumes: $progressVolumes');
    variables.progressVolumes = volumes;
  }
  if (score !== null) {
    argDefs.push('$score: Float');
    argVals.push('score: $score');
    variables.score = score;
  }

  const mutation = `
    mutation (${argDefs.join(', ')}) {
      SaveMediaListEntry(${argVals.join(', ')}) {
        id status progress progressVolumes
      }
    }
  `;

  const json = await anilistRequest(
    mutation,
    variables,
    token,
    { label: `saveMediaListEntry(media=${mediaId}, status=${status})` },
  );
  if (json.errors || !json.data?.SaveMediaListEntry) {
    const msg = json?.errors?.[0]?.message || 'no SaveMediaListEntry in response';
    throw new Error(`AniList: ${msg}`);
  }
  return json.data.SaveMediaListEntry;
}

module.exports = { fetchFromAniList, fetchBatchFromAniList, searchAniList, fetchByAniListId, fetchBatchByAniListIds, ANILIST_MAX_IDS_PER_REQUEST, recommendedDelayMs, getViewer, saveMediaListEntry, getMediaListEntry };
