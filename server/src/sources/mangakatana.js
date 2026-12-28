const fetch = require('node-fetch');
const { createPacer } = require('./_pacer');

// MangaKatana source adapter — full download support. Plain server-rendered
// HTML, no auth:
//
//   GET /?search={query}&search_by=book_name  → result cards in #book_list
//   GET /manga/{slug}.{id}                    → detail + full chapter table
//   GET /manga/{slug}.{id}/c{N}               → reader; the page list is an
//        inline script array of absolute, signed image URLs
//
// Series ids are the `{slug}.{id}` path segment; chapter ids are
// `{slug}.{id}/{chapter path}`.

const SITE_BASE  = 'https://mangakatana.com';
const USER_AGENT = 'Mozilla/5.0 (Momotaro/1.0; +https://github.com/momotaro)';
const REQUEST_INTERVAL_MS = 500;
const SERIES_HREF = /href="https?:\/\/mangakatana\.com\/manga\/([a-z0-9_-]+\.\d+)"/i;

const _pacer = createPacer(REQUEST_INTERVAL_MS);

async function htmlGet(url) {
  await _pacer.wait();
  const resp = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      'Accept':     'text/html,*/*;q=0.8',
      'Referer':    SITE_BASE + '/',
    },
  });
  if (!resp.ok) throw new Error(`MangaKatana ${resp.status} ${url}`);
  return { html: await resp.text(), finalUrl: resp.url };
}

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&amp;/g, '&');
}

function text(s) {
  if (!s) return null;
  return decodeEntities(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() || null;
}

function seriesUrl(id) {
  return id ? `${SITE_BASE}/manga/${id}` : null;
}

function linkTexts(html) {
  return [...String(html || '').matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map(m => decodeEntities(m[1]).trim());
}

function baseSeries(id, block) {
  return {
    id,
    title:          null,
    description:    text(block.match(/<div class="summary[^"]*">(?:\s*<div class="label">[^<]*<\/div>)?([\s\S]*?)<\/div>/)?.[1]),
    author:         null,
    year:           null,
    status:         text(block.match(/<div class="[^"]*\bstatus (?:ongoing|completed)[^"]*">([\s\S]*?)<\/div>/)?.[1]),
    content_rating: null,
    genres:         linkTexts(block.match(/<div class="genres[^"]*">([\s\S]*?)<\/div>/)?.[1]),
    cover_url:      null, // covers are hotlink-protected; the client shows its placeholder
    series_url:     seriesUrl(id),
    last_chapter:   null,
    available_languages: ['en'],
  };
}

function parseSearchHits(html) {
  const start = html.indexOf('id="book_list"');
  if (start < 0) return [];
  // The sidebar's "Hot Manga" cards use the same markup as the results.
  const end = html.indexOf('id="genre_side"', start);
  const list = html.slice(start, end < 0 ? undefined : end);
  const out = [];
  for (const block of list.split(/<div class="item"/).slice(1)) {
    const id = block.match(SERIES_HREF)?.[1];
    if (!id) continue;
    const title = text(block.match(/<h3 class="title">\s*<a [^>]*>([\s\S]*?)<\/a>/)?.[1]);
    out.push({ ...baseSeries(id, block), title });
  }
  return out;
}

function parseSeriesHtml(html, id) {
  const start = html.indexOf('<div class="cover">');
  const end = html.indexOf('<div class="chapters"><table');
  const block = html.slice(Math.max(start, 0), end < 0 ? undefined : end);
  return {
    ...baseSeries(id, block),
    title:  text(block.match(/<h1 class="heading">([\s\S]*?)<\/h1>/)?.[1]),
    author: linkTexts(block.match(/<div class="[^"]*\bauthors">([\s\S]*?)<\/div>/)?.[1]).join(', ') || null,
  };
}

async function searchSeries(query, { limit = 20 } = {}) {
  if (!query || !query.trim()) return [];
  const params = new URLSearchParams({ search: query.trim(), search_by: 'book_name' });
  const { html, finalUrl } = await htmlGet(`${SITE_BASE}/?${params}`);
  // A single match may redirect straight to the series page.
  const direct = finalUrl.match(/\/manga\/([a-z0-9_-]+\.\d+)$/i);
  if (direct) return [parseSeriesHtml(html, direct[1])];
  return parseSearchHits(html).slice(0, Math.max(parseInt(limit, 10) || 20, 1));
}

async function getSeries(id) {
  if (!id) throw new Error('id is required');
  const series = parseSeriesHtml((await htmlGet(seriesUrl(id))).html, id);
  if (!series.title) throw new Error(`MangaKatana: series ${id} not found`);
  return series;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "Jul-10-2026" → "2026-07-10" */
function parseDate(s) {
  const m = String(s || '').match(/^([a-z]{3})-(\d{1,2})-(\d{4})$/i);
  const month = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  if (month < 0) return null;
  return `${m[3]}-${String(month + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

function parseChapterList(html, id) {
  const table = html.match(/<div class="chapters"><table[\s\S]*?<\/table>/)?.[0] || '';
  const out = [];
  for (const row of table.split('<tr').slice(1)) {
    const m = row.match(/<a href="[^"]*\/manga\/[^"/]+\/([^"/]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!m) continue;
    const label = text(m[2]) || '';
    const number = label.match(/chapter\s+(\d+(?:\.\d+)?)/i);
    const volume = label.match(/vol(?:ume)?\.?\s*(\d+(?:\.\d+)?)/i);
    out.push({
      id:           `${id}/${m[1]}`,
      number:       number ? parseFloat(number[1]) : null,
      volume:       volume ? parseFloat(volume[1]) : null,
      title:        label || null,
      language:     'en',
      pages:        0,
      published_at: parseDate(text(row.match(/<div class="update_time">([^<]*)/)?.[1])),
      group:        null,
      external_url: null,
    });
  }
  // The table is newest first; reversing before the stable sort keeps
  // same-numbered and unnumbered entries oldest first.
  out.reverse();
  out.sort((a, b) =>
    (a.number ?? Number.MAX_VALUE) - (b.number ?? Number.MAX_VALUE));
  return out;
}

async function getChapters(id) {
  if (!id) throw new Error('id is required');
  return parseChapterList((await htmlGet(seriesUrl(id))).html, id);
}

/**
 * The reader inlines two URL arrays: a one-image preload and the full page
 * list. Their variable names aren't stable, so take the longest.
 */
function parsePageList(html) {
  let best = [];
  for (const m of html.matchAll(/var\s+\w+\s*=\s*\[('https?:\/\/[^\]]+)\]/g)) {
    const urls = [...m[1].matchAll(/'(https?:\/\/[^']+)'/g)].map(x => x[1]);
    if (urls.length > best.length) best = urls;
  }
  return best;
}

async function getChapterImages(chapterId) {
  if (!chapterId) throw new Error('chapterId is required');
  const { html } = await htmlGet(`${SITE_BASE}/manga/${chapterId}`);
  const files = parsePageList(html);
  if (files.length === 0) {
    throw new Error('MangaKatana returned no images for this chapter');
  }
  return { base_url: '', hash: '', files, data_saver_files: [] };
}

module.exports = {
  id: 'mangakatana',
  label: 'MangaKatana',
  homepage: SITE_BASE,
  searchSeries,
  getSeries,
  getChapters,
  getChapterImages,
  seriesUrl,
  USER_AGENT,
  IMAGE_HEADERS: { 'Referer': SITE_BASE + '/' },
  // Exposed for tests
  _parseSearchHits:  parseSearchHits,
  _parseSeriesHtml:  parseSeriesHtml,
  _parseChapterList: parseChapterList,
  _parsePageList:    parsePageList,
};
