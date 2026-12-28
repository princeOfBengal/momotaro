const fetch = require('node-fetch');
const { createPacer } = require('./_pacer');

// MangaBall source adapter — full chapter download support.
//
// The site was rebuilt as a Next.js app in 2026. Everything now comes from an
// open JSON API on its own host (no cookie, CSRF token or auth for reads):
//
//   POST /title/search/                       {keyword, page, limit, adult_mode}
//        → {data:[{id, name, slug, image, status, tags, …}]}
//   GET  /title/detail/{ObjectId}
//        → {data:{id, name, description:[…], date_published, status, tags, …}}
//   POST /chapter/chapter-listing-by-title-id {title_id, lang?}
//        → {data:[{id, number, volume, name, lang, group, created_at, …}]}
//   GET  /chapter-detail?chapter_id={ObjectId}
//        → {data:{chapter:{pages:[<absolute URL>, …], …}}}
//
// Title and chapter ObjectIds are the same ones the old PHP site used, so
// links recorded before the rebuild keep working.

const SITE_BASE  = 'https://mangaball.net';
const API_BASE   = 'https://api.mangaball.net/api/v1';
const COVER_BASE = 'https://bulbasaur.poke-black-and-white.net/covers';
const USER_AGENT = 'Mozilla/5.0 (Momotaro/1.0; +https://github.com/momotaro)';
const REQUEST_INTERVAL_MS = 250;

const _pacer = createPacer(REQUEST_INTERVAL_MS);

async function apiRequest(path, { json } = {}) {
  await _pacer.wait();

  const resp = await fetch(API_BASE + path, {
    method: json ? 'POST' : 'GET',
    headers: {
      'User-Agent': USER_AGENT,
      'Accept':     'application/json',
      'Referer':    SITE_BASE + '/',
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    },
    body: json ? JSON.stringify(json) : undefined,
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`MangaBall ${resp.status} ${path}: ${body.slice(0, 200)}`);
  }
  const data = await resp.json();
  if (data?.status && data.status !== 'success') {
    throw new Error(`MangaBall: ${data.message || 'API error'}`);
  }
  return data?.data;
}

function seriesUrl(id) {
  // The site redirects any slug to the canonical /title-detail/{id}-{slug}.
  return id ? `${SITE_BASE}/title-detail/series-${id}/` : null;
}

function coverUrl(id, image) {
  const name = image?.cover?.name;
  if (name) return `${COVER_BASE}/${id}/${encodeURIComponent(name)}`;
  return image?.cdn_mangadex || image?.cdn_mangaupdate || null;
}

function names(list) {
  return (Array.isArray(list) ? list : [])
    .map(x => (typeof x === 'string' ? x : x?.name))
    .filter(Boolean);
}

function normalizeSeries(item) {
  if (!item?.id) return null;
  const description = Array.isArray(item.description) ? item.description[0] : item.description;
  const authors = names(item.authors).length ? names(item.authors) : names(item.author);
  return {
    id:             item.id,
    title:          item.name || null,
    description:    description || null,
    author:         authors.join(', ') || null,
    year:           Number.isFinite(item.date_published) ? item.date_published : null,
    status:         item.status || null,
    content_rating: item.is18plus ? 'pornographic' : null,
    genres:         names(item.tags),
    cover_url:      coverUrl(item.id, item.image),
    series_url:     seriesUrl(item.id),
    last_chapter:   item.latest_chapter_number ?? null,
    available_languages: item.availableTranslatedLanguages || [],
  };
}

async function searchSeries(query, { limit = 20 } = {}) {
  if (!query || !query.trim()) return [];
  const cap = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  const items = await apiRequest('/title/search/', {
    json: { keyword: query.trim(), page: 1, limit: cap, adult_mode: 'all' },
  });
  return (items || []).map(normalizeSeries).filter(Boolean);
}

async function getSeries(id) {
  if (!id) throw new Error('id is required');
  const series = normalizeSeries(await apiRequest(`/title/detail/${encodeURIComponent(id)}`));
  if (!series) throw new Error(`MangaBall: series ${id} not found`);
  return series;
}

function normalizeChapter(row) {
  if (!row?.id) return null;
  return {
    id:           row.id,
    number:       Number.isFinite(row.number) ? row.number : null,
    volume:       Number.isFinite(row.volume) && row.volume > 0 ? row.volume : null,
    title:        row.name || null,
    language:     String(row.lang || '').toLowerCase(),
    pages:        0,
    published_at: row.created_at || null,
    group:        row.group_name || row.group?.name || null,
    external_url: null,
  };
}

/**
 * One entry per (language, group) translation, oldest chapter first. The same
 * chapter number usually appears several times, once per scanlation group.
 */
async function getChapters(titleId, { languages = ['en'] } = {}) {
  if (!titleId) throw new Error('titleId is required');
  const rows = await apiRequest('/chapter/chapter-listing-by-title-id', {
    json: { title_id: titleId },
  });
  const langSet = new Set(languages.map(l => l.toLowerCase()));
  const out = (rows || [])
    .map(normalizeChapter)
    .filter(c => c && langSet.has(c.language));
  out.sort((a, b) => {
    const ca = a.number ?? Number.POSITIVE_INFINITY;
    const cb = b.number ?? Number.POSITIVE_INFINITY;
    if (ca !== cb) return ca - cb;
    return String(a.published_at || '').localeCompare(String(b.published_at || ''));
  });
  return out;
}

async function getChapterImages(chapterId) {
  if (!chapterId) throw new Error('chapterId is required');
  const data = await apiRequest(`/chapter-detail?chapter_id=${encodeURIComponent(chapterId)}`);
  const files = (data?.chapter?.pages || []).filter(u => typeof u === 'string' && u);
  if (files.length === 0) {
    throw new Error('MangaBall returned no images for this chapter');
  }
  return { base_url: '', hash: '', files, data_saver_files: [] };
}

module.exports = {
  id: 'mangaball',
  label: 'MangaBall',
  homepage: SITE_BASE,
  searchSeries,
  getSeries,
  getChapters,
  getChapterImages,
  seriesUrl,
  USER_AGENT,
  // Some of the rotating image hosts refuse requests without it.
  IMAGE_HEADERS: { 'Referer': SITE_BASE + '/' },
  // Exposed for tests
  _normalizeSeries:  normalizeSeries,
  _normalizeChapter: normalizeChapter,
};
