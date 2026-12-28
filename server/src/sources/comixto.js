const fetch = require('node-fetch');
const { createPacer } = require('./_pacer');

// Comix source adapter — series details and URL recording only.
//
// The site moved from comix.to to comix.li in 2026 (comix.name lists the
// current official domains; .st and .ws are mirrors). The adapter id stays
// `comixto` because it is stored in the database.
//
// Every /api/v1 endpoint, including search, now answers 403
// {"code":"missing_token"} without a token minted by the site's obfuscated
// browser code. Reproducing it would mean defeating the site's access control,
// so momotaro doesn't. What stays open is the server-rendered title page,
// which embeds the series detail as JSON in <script id="initial-data">:
//
//   searchSeries     pasted title URL only
//   getSeries        yes
//   getChapters      no — throws GATED_ERR
//   getChapterImages no — throws GATED_ERR

const SITE_BASE  = 'https://comix.li';
const USER_AGENT = 'Mozilla/5.0 (Momotaro/1.0; +https://github.com/momotaro)';
const REQUEST_INTERVAL_MS = 250;

const TITLE_URL_RE = /^https?:\/\/(?:www\.)?comix\.(?:to|li|st|ws|name)\/title\/([a-z0-9]{3,10})(?:[-/?#]|$)/i;

const _pacer = createPacer(REQUEST_INTERVAL_MS);

function seriesUrl(hid) {
  return hid ? `${SITE_BASE}/title/${hid}` : null;
}

function absoluteUrl(u) {
  return u ? new URL(u, SITE_BASE).href : null;
}

function normalizeSeries(item) {
  if (!item) return null;
  const names = (list) => (list || []).map(x => x?.title || x?.name).filter(Boolean);
  return {
    id:          item.hid,
    title:       item.title,
    description: item.synopsis || null,
    author:      names(item.authors).join(', ') || null,
    year:        item.year || null,
    status:      item.status || null,
    content_rating: item.contentRating || null,
    genres:      names(item.genres),
    cover_url:   absoluteUrl(item.poster?.large || item.poster?.medium),
    series_url:  seriesUrl(item.hid),
    last_chapter: item.latestChapter || item.finalChapter || null,
    available_languages: item.originalLanguage ? [item.originalLanguage] : [],
    // Links to the same series elsewhere, useful for finding a source that
    // can actually download it.
    cross_links: item.links || null,
  };
}

function parseTitlePage(html) {
  const m = html.match(/<script[^>]*\bid="initial-data"[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  const queries = JSON.parse(m[1]).queries || {};
  const key = Object.keys(queries).find(k => k.startsWith('["manga","detail",'));
  return key ? normalizeSeries(queries[key]) : null;
}

async function getSeries(hid) {
  if (!hid) throw new Error('hid is required');
  await _pacer.wait();
  const resp = await fetch(`${SITE_BASE}/title/${encodeURIComponent(hid)}`, {
    headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html,*/*;q=0.8' },
  });
  if (!resp.ok) throw new Error(`Comix ${resp.status} for title ${hid}`);
  const series = parseTitlePage(await resp.text());
  if (!series) throw new Error(`Comix: no series data on the page for ${hid}`);
  return series;
}

async function searchSeries(query) {
  if (!query || !query.trim()) return [];
  const m = query.trim().match(TITLE_URL_RE);
  if (m) return [await getSeries(m[1])];
  throw new Error(
    'Comix keyword search now requires a browser-only security token. Paste a ' +
    `${SITE_BASE}/title/… URL to look up a series, or search another source.`
  );
}

// The scheduler shows this verbatim in `last_result` and the downloader in
// `download_jobs.error`.
const GATED_ERR =
  'Comix chapter access is gated by a browser-only security token; ' +
  'use another source for downloads.';

async function getChapters() {
  throw new Error(GATED_ERR);
}

async function getChapterImages() {
  throw new Error(GATED_ERR);
}

module.exports = {
  id: 'comixto',
  label: 'Comix',
  homepage: SITE_BASE,
  searchSeries,
  getSeries,
  getChapters,
  getChapterImages,
  seriesUrl,
  USER_AGENT,
  GATED_ERROR: GATED_ERR,
  // Exposed for tests
  _parseTitlePage: parseTitlePage,
};
