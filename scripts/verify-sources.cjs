#!/usr/bin/env node
// Live end-to-end check of the Third Party Sourcing adapters.
//
//   node scripts/verify-sources.cjs                  # every registered source
//   node scripts/verify-sources.cjs mangadex dynasty  # only the named ones
//   node scripts/verify-sources.cjs --query "berserk" # different test title
//
// For each source it runs the same path a real download takes: search →
// series detail → chapter list → page list → fetch the first and last image
// of a chapter and decode them. Nothing is written to disk or to the database.
//
// Exits non-zero if any source fails a step, so it can be run from cron/CI.

const path = require('path');

const SERVER = path.join(__dirname, '..', 'server');
const { getSource, listSources } = require(path.join(SERVER, 'src', 'sources'));
const { parseUrl, buildUrl } = require(path.join(SERVER, 'src', 'sources', 'urlParser'));
const fetch = require(path.join(SERVER, 'node_modules', 'node-fetch'));
const sharp = require(path.join(SERVER, 'node_modules', 'sharp'));

const DEFAULT_QUERIES = ['Horimiya', 'Berserk', 'One Piece'];
// Dynasty is yuri-focused and doesn't carry the default titles.
const SOURCE_QUERIES = { dynasty: ['Citrus'] };
const STEP_TIMEOUT_MS = 60000;

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Same headers as fetchImage() in server/src/downloader/queue.js.
async function checkImage(source, url) {
  const resp = await fetch(url, {
    headers: {
      'User-Agent': source.USER_AGENT || 'Momotaro/1.0',
      'Accept': 'image/*',
      ...(source.IMAGE_HEADERS || {}),
    },
  });
  if (!resp.ok) throw new Error(`image HTTP ${resp.status} (${new URL(url).host})`);
  const buf = await resp.buffer();
  const meta = await sharp(buf).metadata();
  return `${meta.width}x${meta.height} ${meta.format} ${Math.round(buf.length / 1024)}KB @ ${new URL(url).host}`;
}

async function verify(source, queries) {
  const steps = [];
  const step = async (name, fn) => {
    try {
      const { value, note } = await withTimeout(fn(), STEP_TIMEOUT_MS, name);
      steps.push({ name, ok: true, note });
      return value;
    } catch (err) {
      steps.push({ name, ok: false, note: err.message.replace(/\s+/g, ' ').slice(0, 200) });
      return null;
    }
  };

  const hit = await step('search', async () => {
    for (const q of queries) {
      const results = await source.searchSeries(q, { limit: 10 });
      const match = results.find(r => r.title?.toLowerCase() === q.toLowerCase())
        || results.find(r => r.title?.toLowerCase().includes(q.toLowerCase()));
      if (match) return { value: match, note: `${results.length} hits for "${q}", using "${match.title}" (${match.id})` };
    }
    throw new Error(`no matching hit for ${queries.join(' / ')}`);
  });
  if (!hit) return steps;

  await step('series', async () => {
    const s = await source.getSeries(hit.id);
    if (!s?.title) throw new Error('no title');
    const missing = ['author', 'description', 'cover_url', 'status'].filter(k => !s[k]);
    return { value: s, note: `"${s.title}"${missing.length ? ` — missing ${missing.join(', ')}` : ''}` };
  });

  await step('url', async () => {
    const url = buildUrl(source.id, hit.id);
    if (!url) throw new Error('buildUrl returned nothing');
    const parsed = parseUrl(url);
    const parsedId = parsed?.source_id;
    if (parsed?.source !== source.id || String(parsedId) !== String(hit.id)) {
      throw new Error(`round trip mismatch: ${url} → ${JSON.stringify(parsed)}`);
    }
    return { value: url, note: url };
  });

  const chapters = await step('chapters', async () => {
    const list = await source.getChapters(hit.id, { languages: ['en'] });
    if (!list.length) throw new Error('empty chapter list');
    const numbered = list.filter(c => c.number != null);
    if (!numbered.length) throw new Error('no chapter has a number');
    return { value: list, note: `${list.length} (${numbered[0].number} → ${numbered[numbered.length - 1].number})` };
  });
  if (!chapters) return steps;

  const readable = chapters.filter(c => !c.external_url);
  const chapter = readable[Math.floor(readable.length / 2)];
  const files = await step('pages', async () => {
    if (!chapter) throw new Error('every chapter is hosted externally');
    const { files } = await source.getChapterImages(chapter.id);
    if (!files?.length) throw new Error('no image URLs');
    return { value: files, note: `${files.length} pages in ch. ${chapter.number}` };
  });
  if (!files) return steps;

  await step('images', async () => {
    const first = await checkImage(source, files[0]);
    if (files.length > 1) await checkImage(source, files[files.length - 1]);
    return { value: true, note: first };
  });
  return steps;
}

async function main() {
  const args = process.argv.slice(2);
  const queries = [];
  const ids = [];
  while (args.length) {
    const a = args.shift();
    if (a === '--query') queries.push(args.shift());
    else ids.push(a);
  }
  const sources = (ids.length ? ids : listSources().map(s => s.id)).map(getSource);

  // Every source is a different host with its own pacer, so run in parallel.
  const reports = await Promise.all(
    sources.map(async s => ({ s, steps: await verify(s, queries.length ? queries : (SOURCE_QUERIES[s.id] || DEFAULT_QUERIES)) }))
  );

  let failed = 0;
  for (const { s, steps } of reports) {
    const ok = steps.every(x => x.ok);
    if (!ok) failed++;
    console.log(`\n${ok ? 'PASS' : 'FAIL'}  ${s.label} (${s.id})`);
    for (const x of steps) console.log(`  ${x.ok ? 'ok  ' : 'FAIL'} ${x.name.padEnd(9)} ${x.note}`);
  }
  console.log(`\n${reports.length - failed}/${reports.length} sources passed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(2); });
