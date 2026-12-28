const fetch = require('node-fetch');
const { createPacer } = require('./_pacer');

// Atsumaru (atsu.moe) source adapter — full download support over the site's
// open JSON API:
//
//   GET /collections/manga/documents/search?q=…&query_by=…  (Typesense)
//   GET /api/manga/page?id={id}                → {mangaPage:{…}}
//   GET /api/manga/allChapters?mangaId={id}    → {chapters:[…]}
//   GET /api/read/chapter?mangaId=…&chapterId=… → {readChapter:{pages:[{image}]}}
//
// Reading a chapter needs the series id too, so chapter ids are stored as
// `{mangaId}/{chapterId}`. Ids are case-sensitive.

const SITE_BASE  = 'https://atsu.moe';
const CDN_BASE   = 'https://cdn.atsu.moe'; // /static on the main host is 410 Gone
const USER_AGENT = 'Mozilla/5.0 (Momotaro/1.0; +https://github.com/momotaro)';
const REQUEST_INTERVAL_MS = 500;

const _pacer = createPacer(REQUEST_INTERVAL_MS);

async function getJson(path) {
  await _pacer.wait();
  const resp = await fetch(SITE_BASE + path, {
    headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' },
  });
  if (!resp.ok) throw new Error(`Atsumaru ${resp.status} ${path}`);
  return resp.json();
}

function seriesUrl(id) {
  return id ? `${SITE_BASE}/manga/${id}` : null;
}

/** Paths appear both as "/static/posters/x.jpg" and as bare "posters/x.jpg". */
function assetUrl(p) {
  if (!p) return null;
  if (/^https?:\/\//i.test(p)) return p;
  return p.startsWith('/') ? CDN_BASE + p : `${CDN_BASE}/static/${p}`;
}

function normalizeSeries(item) {
  if (!item?.id) return null;
  const names = (list) => (list || []).map(x => (typeof x === 'string' ? x : x?.name)).filter(Boolean);
  const poster = typeof item.poster === 'string' ? item.poster : item.poster?.image;
  return {
    id:             item.id,
    title:          item.englishTitle || item.title || null,
    description:    item.synopsis || null,
    author:         names(item.authors).join(', ') || null,
    year:           item.released ? new Date(item.released).getUTCFullYear() : null,
    status:         item.status || null,
    content_rating: item.isAdult ? 'pornographic' : null,
    genres:         names(item.genres),
    cover_url:      assetUrl(poster),
    series_url:     seriesUrl(item.id),
    last_chapter:   item.totalChapterCount ?? null,
    available_languages: ['en'],
  };
}

async function searchSeries(query, { limit = 20 } = {}) {
  if (!query || !query.trim()) return [];
  const params = new URLSearchParams({
    q:        query.trim(),
    query_by: 'title,englishTitle,otherNames',
    per_page: String(Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50)),
  });
  const data = await getJson(`/collections/manga/documents/search?${params}`);
  return (data.hits || []).map(h => normalizeSeries(h.document)).filter(Boolean);
}

async function getMangaPage(id) {
  if (!id) throw new Error('id is required');
  const { mangaPage } = await getJson(`/api/manga/page?id=${encodeURIComponent(id)}`);
  if (!mangaPage) throw new Error(`Atsumaru: series ${id} not found`);
  return mangaPage;
}

async function getSeries(id) {
  return normalizeSeries(await getMangaPage(id));
}

function normalizeChapter(row, mangaId, groups) {
  return {
    id:           `${mangaId}/${row.id}`,
    number:       Number.isFinite(row.number) ? row.number : null,
    volume:       null,
    title:        row.title || null,
    language:     'en',
    pages:        row.pageCount || 0,
    published_at: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    group:        groups.get(row.scanlationMangaId) || null,
    external_url: null,
  };
}

async function getChapters(id) {
  // Group names only appear on the series page.
  const page = await getMangaPage(id);
  const groups = new Map((page.scanlators || []).map(s => [s.id, s.name]));
  const data = await getJson(`/api/manga/allChapters?mangaId=${encodeURIComponent(id)}`);
  const out = (data.chapters || []).map(c => normalizeChapter(c, id, groups));
  out.sort((a, b) => {
    const ca = a.number ?? Number.MAX_VALUE;
    const cb = b.number ?? Number.MAX_VALUE;
    if (ca !== cb) return ca - cb;
    return String(a.published_at || '').localeCompare(String(b.published_at || ''));
  });
  return out;
}

async function getChapterImages(chapterId) {
  const [mangaId, id] = String(chapterId || '').split('/');
  if (!mangaId || !id) throw new Error('chapterId must be "{mangaId}/{chapterId}"');
  const params = new URLSearchParams({ mangaId, chapterId: id });
  const { readChapter } = await getJson(`/api/read/chapter?${params}`);
  const files = (readChapter?.pages || [])
    .slice()
    .sort((a, b) => a.number - b.number)
    .map(p => assetUrl(p.image))
    .filter(Boolean);
  if (files.length === 0) {
    throw new Error('Atsumaru returned no images for this chapter');
  }
  return { base_url: '', hash: '', files, data_saver_files: [] };
}

module.exports = {
  id: 'atsumaru',
  label: 'Atsumaru',
  homepage: SITE_BASE,
  searchSeries,
  getSeries,
  getChapters,
  getChapterImages,
  seriesUrl,
  USER_AGENT,
  // Exposed for tests
  _normalizeSeries: normalizeSeries,
};
