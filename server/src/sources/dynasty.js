const fetch = require('node-fetch');
const { createPacer } = require('./_pacer');

// Dynasty Reader (dynasty-scans.com) source adapter — full download support.
// A long-running yuri-focused scanlation reader, so mainstream titles are
// mostly absent.
//
// Any page on the site also answers as JSON when `.json` is appended:
//
//   GET /search?q={query}&classes[]=Series   (HTML; search has no JSON form)
//   GET /series/{permalink}.json             → {name, tags, cover, description,
//        taggings: [{header:"Volume 1"} | {title, permalink, released_on, tags}]}
//   GET /chapters/{permalink}.json           → {title, pages:[{name, url}]}

const SITE_BASE  = 'https://dynasty-scans.com';
const USER_AGENT = 'Mozilla/5.0 (Momotaro/1.0; +https://github.com/momotaro)';
const REQUEST_INTERVAL_MS = 500;

const _pacer = createPacer(REQUEST_INTERVAL_MS);

async function pacedFetch(path, accept) {
  await _pacer.wait();
  const resp = await fetch(SITE_BASE + path, {
    headers: { 'User-Agent': USER_AGENT, 'Accept': accept },
  });
  if (!resp.ok) throw new Error(`Dynasty Reader ${resp.status} ${path}`);
  return resp;
}

async function getJson(path) {
  return (await pacedFetch(path, 'application/json')).json();
}

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&amp;/g, '&');
}

function stripHtml(s) {
  return s ? decodeEntities(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : null;
}

function seriesUrl(id) {
  return id ? `${SITE_BASE}/series/${id}` : null;
}

function absoluteUrl(u) {
  return u ? new URL(u, SITE_BASE).href : null;
}

function emptySeries(id, title) {
  return {
    id,
    title,
    description:    null,
    author:         null,
    year:           null,
    status:         null,
    content_rating: null,
    genres:         [],
    cover_url:      null,
    series_url:     seriesUrl(id),
    last_chapter:   null,
    available_languages: ['en'],
  };
}

function parseSearchHits(html) {
  const out = [];
  for (const m of html.matchAll(/<a href="\/series\/([a-z0-9_]+)"[^>]*class="name"[^>]*>([^<]+)<\/a>/gi)) {
    out.push(emptySeries(m[1], decodeEntities(m[2]).trim()));
  }
  return out;
}

async function searchSeries(query, { limit = 20 } = {}) {
  if (!query || !query.trim()) return [];
  const params = new URLSearchParams({ q: query.trim() });
  params.append('classes[]', 'Series');
  const html = await (await pacedFetch(`/search?${params}`, 'text/html')).text();
  return parseSearchHits(html).slice(0, Math.max(parseInt(limit, 10) || 20, 1));
}

function tagNames(tags, type) {
  return (tags || []).filter(t => t.type === type).map(t => t.name);
}

function normalizeSeries(data) {
  return {
    ...emptySeries(data.permalink, data.name),
    description: stripHtml(data.description),
    author:      tagNames(data.tags, 'Author').join(', ') || null,
    status:      tagNames(data.tags, 'Status')[0] || null,
    genres:      tagNames(data.tags, 'General'),
    cover_url:   absoluteUrl(data.cover),
  };
}

async function getSeries(id) {
  if (!id) throw new Error('id is required');
  return normalizeSeries(await getJson(`/series/${encodeURIComponent(id)}.json`));
}

/** `taggings` mixes volume headers and chapters, in reading order. */
function parseTaggings(taggings) {
  const out = [];
  let volume = null;
  for (const t of taggings || []) {
    if (t.header !== undefined) {
      const m = String(t.header || '').match(/^volume\s+(\d+(?:\.\d+)?)/i);
      volume = m ? parseFloat(m[1]) : null;
      continue;
    }
    if (!t.permalink) continue;
    const m = String(t.title || '').match(/^chapter\s+(\d+(?:\.\d+)?)/i);
    out.push({
      id:           t.permalink,
      number:       m ? parseFloat(m[1]) : null,
      volume,
      title:        t.title || null,
      language:     'en',
      pages:        0,
      published_at: t.released_on || null,
      group:        tagNames(t.tags, 'Scanlator').join(', ') || null,
      external_url: null,
    });
  }
  return out;
}

async function getChapters(id) {
  if (!id) throw new Error('id is required');
  const data = await getJson(`/series/${encodeURIComponent(id)}.json`);
  const out = parseTaggings(data.taggings);
  // Array#sort is stable, so unnumbered extras keep their reading order.
  out.sort((a, b) =>
    (a.number ?? Number.MAX_VALUE) - (b.number ?? Number.MAX_VALUE));
  return out;
}

async function getChapterImages(chapterId) {
  if (!chapterId) throw new Error('chapterId is required');
  const data = await getJson(`/chapters/${encodeURIComponent(chapterId)}.json`);
  const files = (data.pages || []).map(p => absoluteUrl(p?.url)).filter(Boolean);
  if (files.length === 0) {
    throw new Error('Dynasty Reader returned no images for this chapter');
  }
  return { base_url: '', hash: '', files, data_saver_files: [] };
}

module.exports = {
  id: 'dynasty',
  label: 'Dynasty Reader',
  homepage: SITE_BASE,
  searchSeries,
  getSeries,
  getChapters,
  getChapterImages,
  seriesUrl,
  USER_AGENT,
  // Exposed for tests
  _parseSearchHits: parseSearchHits,
  _parseTaggings:   parseTaggings,
};
