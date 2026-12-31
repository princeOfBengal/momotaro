const fetch = require('../fetch');
const { setCached } = require('./cache');
const { findMatch } = require('./titleMatch');

// The v1 series endpoints are the ones MangaBaka marks as stable; v2 is beta.
const MB_API_BASE = 'https://api.mangabaka.org/v1';

// Published limits, per client IP: 30 searches a minute and 180 of everything
// else, each with a burst of 5. Requests are spaced to stay just under them.
const MB_SEARCH_INTERVAL_MS  = 2100;
const MB_DEFAULT_INTERVAL_MS = 350;
const MB_MAX_IDS_PER_REQUEST = 50;

const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRIES = 3;

const _nextSlotAt = { search: 0, default: 0 };
// Set when MangaBaka pushes back, so every other request waits it out too.
let _cooldownUntil = 0;

const sleepUntil = async (time) => {
  const wait = time - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
};

/** Wait for this request's turn in its rate-limit budget. */
async function takeSlot(kind) {
  const startAt = Math.max(Date.now(), _nextSlotAt[kind]);
  _nextSlotAt[kind] = startAt + (kind === 'search' ? MB_SEARCH_INTERVAL_MS : MB_DEFAULT_INTERVAL_MS);
  await sleepUntil(startAt);
  await sleepUntil(_cooldownUntil);
}

async function mbRequest(path, kind = 'default') {
  for (let attempt = 0; ; attempt++) {
    await takeSlot(kind);
    console.log(`[MangaBaka] → GET ${path}`);
    const resp = await fetch(`${MB_API_BASE}${path}`, { headers: { Accept: 'application/json' } });
    if (resp.ok) return (await resp.json()).data;

    if (RETRY_STATUSES.has(resp.status) && attempt < MAX_RETRIES) {
      const retryAfter = parseInt(resp.headers.get('retry-after') || '10', 10) || 10;
      const waitMs = Math.max(1000, Math.min(120_000, retryAfter * 1000));
      _cooldownUntil = Math.max(_cooldownUntil, Date.now() + waitMs);
      console.warn(
        `[MangaBaka] HTTP ${resp.status} (${path}) — backing off ${waitMs / 1000}s ` +
        `(attempt ${attempt + 1}/${MAX_RETRIES})`
      );
      continue;
    }

    const text = await resp.text().catch(() => '');
    throw Object.assign(
      new Error(`MangaBaka: HTTP ${resp.status}${text ? ' — ' + text.slice(0, 120) : ''}`),
      { statusCode: resp.status }
    );
  }
}

// ── Normalization ───────────────────────────────────────────────────────────

const STATUSES = {
  completed: 'FINISHED',
  releasing: 'RELEASING',
  hiatus:    'HIATUS',
  cancelled: 'CANCELLED',
  upcoming:  'UPCOMING',
};

/** "slice_of_life" → "Slice of Life", the way the other sources spell it. */
function genreLabel(slug) {
  return String(slug)
    .split('_')
    .map(word => (word === 'of' ? word : word.replace(/(^|-)\p{L}/gu, c => c.toUpperCase())))
    .join(' ');
}

/** Descriptions are Markdown with the odd HTML tag; store plain text. */
function plainText(s) {
  if (!s) return null;
  return String(s)
    .replace(/\r\n?/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, '$1')
    .replace(/(?<![\\*])(\*{1,3})(?=[^\s*])([^*]*[^\s*\\])\1(?!\*)/g, '$2')
    .replace(/\\([\\`*_{}[\]()#+.!~>-])/g, '$1')
    .replace(/&lt;/g,   '<')
    .replace(/&gt;/g,   '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g,  '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim() || null;
}

// Series with no usable title are served with this placeholder.
const isRealTitle = t => typeof t === 'string' && t.trim() !== '' && !/^unknown title\b/i.test(t);

/** The entry's own titles, best one to display first. */
function mainTitles(m) {
  return [m.title, m.romanized_title, m.native_title].filter(isRealTitle);
}

function coverUrl(cover) {
  // Thumbnails are 300×430, and the originals can be several megabytes.
  if (cover?.url_template) {
    return cover.url_template.replace('{width}', '480').replace('{format}', 'jpg');
  }
  return cover?.raw?.url || null;
}

function normalizeSeries(m) {
  if (!m || !m.id) return null;

  const names = [...(m.authors || []), ...(m.artists || [])]
    .map(n => (typeof n === 'string' ? n.trim() : ''))
    .filter(Boolean);

  const year = parseInt(String(m.published?.start_date || m.year || '').slice(0, 4), 10);
  const rating = Number(m.rating);

  return {
    mangabaka_id:    m.id,
    anilist_id:      null,
    mal_id:          null,
    mangaupdates_id: null,
    doujinshi_id:    null,
    title:           mainTitles(m)[0] || (m.titles || []).map(t => t?.title).find(isRealTitle) || '',
    description:     plainText(m.description),
    status:          STATUSES[m.status] || 'UNKNOWN',
    year:            Number.isFinite(year) ? year : null,
    genres:          (m.genres || []).map(genreLabel),
    // 0–100 upstream; Momotaro stores 0–10. No rating at all is null.
    score:           rating > 0 ? Math.round(rating) / 10 : null,
    cover_url:       coverUrl(m.cover),
    author:          [...new Set(names)].join(', ') || null,
    source:          'mangabaka',
  };
}

function cacheRecord(record) {
  if (record) setCached('mangabaka', record.mangabaka_id, record);
  return record;
}

// ── Lookups ─────────────────────────────────────────────────────────────────

function searchSeries(query, params) {
  // Unknown parameters are rejected, so only documented ones go in here.
  return mbRequest(`/series/search?${new URLSearchParams({ q: query, limit: '10', ...params })}`, 'search');
}

/** Auto-fetch: the best match for a title / folder name, or null. */
async function fetchFromMangaBaka(title) {
  const match = await findMatch(title, async (query) => {
    const series = await searchSeries(query, { type_not: 'novel' });
    return (series || []).filter(m => m?.state === 'active').map(m => ({
      series:   m,
      titles:   mainTitles(m),
      synonyms: (m.titles || []).map(t => t?.title).filter(isRealTitle),
    }));
  });
  // Search results are complete series, so there is no second request by ID.
  return match ? cacheRecord(normalizeSeries(match.series)) : null;
}

/** Manual search: up to 10 results for the user to choose from. */
async function searchMangaBaka(query, page = 1) {
  const series = await searchSeries(query, { page: String(page > 0 ? page : 1) });
  return (series || []).map(normalizeSeries).filter(Boolean).map(cacheRecord);
}

/**
 * Full metadata for a known series ID, or null when it doesn't exist. A series
 * merged into another resolves to the one that replaced it, so the returned
 * `mangabaka_id` can differ from `seriesId`.
 */
async function fetchByMangaBakaId(seriesId) {
  let id = Number(seriesId);
  for (let hops = 0; hops < 5; hops++) {
    const series = await mbRequest(`/series/${id}`).catch(err => {
      if (err.statusCode === 404) return null;
      throw err;
    });
    if (!series || series.state === 'deleted') return null;
    if (series.state !== 'merged' || !series.merged_with) return cacheRecord(normalizeSeries(series));
    id = series.merged_with;
  }
  return null;
}

/**
 * Look up many IDs, 50 per request. One slot per ID: a record, null when the
 * series no longer exists, or an Error when its lookup failed.
 */
async function fetchBatchByMangaBakaIds(ids) {
  const results = [];
  for (let i = 0; i < ids.length; i += MB_MAX_IDS_PER_REQUEST) {
    const chunk = ids.slice(i, i + MB_MAX_IDS_PER_REQUEST);
    const params = new URLSearchParams([...new Set(chunk)].map(id => ['id', String(id)]));
    let found;
    try {
      const series = await mbRequest(`/series/batch?${params}`);
      found = new Map((series || []).map(m => [m.id, m]));
    } catch (err) {
      results.push(...chunk.map(() => err));
      continue;
    }
    for (const id of chunk) {
      const series = found.get(Number(id));
      // Merged series are left out of the batch reply; look those up one by one.
      results.push(series?.state === 'active'
        ? cacheRecord(normalizeSeries(series))
        : await fetchByMangaBakaId(id).catch(err => err));
    }
  }
  return results;
}

/** Match many titles. One slot per title: a record, null for no match, or an Error. */
async function fetchBatchFromMangaBaka(titles) {
  const results = [];
  for (const title of titles) {
    results.push(await fetchFromMangaBaka(title).catch(err => err));
  }
  return results;
}

module.exports = {
  fetchFromMangaBaka,
  searchMangaBaka,
  fetchByMangaBakaId,
  fetchBatchByMangaBakaIds,
  fetchBatchFromMangaBaka,
  MB_MAX_IDS_PER_REQUEST,
};
