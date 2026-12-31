/**
 * Bulk Metadata Pull matches manga missing a link to the chosen provider by
 * folder name and skips the rest. Bulk Metadata Update refreshes the chosen
 * provider's rating on manga already linked to it.
 *
 * Provider HTTP is faked at the node-fetch level, so the real clients, title
 * matching and DB writes all run. The AniList fake copies the live API's
 * behaviour of failing a whole request with 404 when one `Media` lookup misses.
 *
 * Run:  node test/bulkMetadata.test.js
 */

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-bulk-'));
process.env.DATA_PATH = tmp;
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.SCAN_ON_STARTUP = 'false';

// ── Fake providers ──────────────────────────────────────────────────────────

const LONG_TITLE = 'I Was Reincarnated as the 7th Prince So I Can Take My Time Perfecting My Magical Ability';
const ANILIST = [
  { id: 1, format: 'NOVEL', english: 'The Apothecary Diaries', romaji: 'Kusuriya no Hitorigoto', score: 88 },
  { id: 2, format: 'MANGA', english: 'The Apothecary Diaries', romaji: 'Kusuriya no Hitorigoto', score: 87 },
  { id: 3, format: 'MANGA', english: LONG_TITLE, romaji: 'Tensei Shitara Dainana Ouji', score: 75 },
  { id: 4, format: 'MANGA', english: 'Horimiya', romaji: 'Horimiya', score: 82 },
  { id: 5, format: 'MANGA', english: 'Naruto', romaji: 'NARUTO', score: 79 },
];
const requests = { anilist: [], mal: [], mu: [], mb: [], cover: [] };
let malDown = false;
let muRating = 6.5;
let muGate = null; // promise the MangaUpdates by-ID reply waits for

// Like the live API: batch replies leave out merged and deleted series.
const MANGABAKA = {
  90: { id: 90, state: 'active', title: 'MB title', romanized_title: 'MB romaji', native_title: null,
        titles: [{ language: 'en', title: 'MB other name' }], type: 'manga', status: 'completed', rating: 73.6,
        published: { start_date: '2014-05-01' }, genres: ['slice_of_life', 'sci-fi'],
        authors: ['Writer'], artists: ['Writer', 'Artist'],
        description: 'By *the* **author** of [Other](https://x.test/1).<br>2 * 3 * 4\n\n\\- point',
        cover: { url_template: 'https://covers.test/w{width}/mb.{format}', raw: { url: 'https://covers.test/raw' } } },
  91: { id: 91, state: 'merged', merged_with: 90, title: 'Old entry', rating: 10 },
  92: { id: 92, state: 'active', title: 'Unrated', rating: null, status: 'something new' },
};
let mbRateLimited = 0; // how many of the next MangaBaka requests answer 429

function mangabakaReply(url) {
  const { pathname, searchParams } = new URL(url);
  if (mbRateLimited > 0) { mbRateLimited--; return [429, { status: 429, message: 'Too Many Requests' }]; }
  if (pathname === '/v1/series/search') {
    const known = new Set(['q', 'limit', 'page', 'type_not']);
    if ([...searchParams.keys()].some(k => !known.has(k))) return [400, { status: 400, message: 'Unrecognized key' }];
    const q = searchParams.get('q').toLowerCase();
    return [200, { status: 200, data: Object.values(MANGABAKA).filter(m => m.title.toLowerCase().includes(q)) }];
  }
  if (pathname === '/v1/series/batch') {
    const series = searchParams.getAll('id').map(id => MANGABAKA[id]).filter(m => m?.state === 'active');
    return [200, { status: 200, data: series }];
  }
  const series = MANGABAKA[pathname.split('/').pop()];
  return series ? [200, { status: 200, data: series }] : [404, { status: 404, message: 'NOT_FOUND' }];
}

const toMedia = m => ({
  id: m.id, format: m.format, synonyms: [], status: 'FINISHED', genres: ['Drama'],
  title: { english: m.english, romaji: m.romaji, native: null },
  description: 'fetched', startDate: { year: 2011 }, averageScore: m.score,
  coverImage: { large: `https://covers.test/${m.id}` }, staff: { edges: [] },
});
// Like the live search: every query word has to appear in the title.
const searchMedia = q => ANILIST.filter(m => {
  const words = `${m.english} ${m.romaji}`.toLowerCase().split(/\s+/);
  return q.toLowerCase().split(/\s+/).every(w => words.includes(w));
}).map(toMedia);

function anilistReply({ query, variables }) {
  requests.anilist.push(variables);
  if (variables.ids) {
    return [200, { data: { Page: { media: ANILIST.filter(m => variables.ids.includes(m.id)).map(toMedia) } } }];
  }
  if (variables.id) {
    const hit = ANILIST.find(m => m.id === variables.id);
    return hit
      ? [200, { data: { Media: toMedia(hit) } }]
      : [404, { errors: [{ message: 'Not Found.', status: 404 }], data: { Media: null } }];
  }
  const usesPage = /Page\(/.test(query);
  const data = {};
  for (const [key, q] of Object.entries(variables)) {
    const media = searchMedia(q);
    if (!usesPage && media.length === 0) {
      return [404, { errors: [{ message: 'Not Found.', status: 404 }], data: null }];
    }
    data[key.replace('s', 'q')] = usesPage ? { media } : media[0];
  }
  return [200, { data }];
}

function respond(status, body, extraHeaders = {}) {
  return {
    ok: status < 400, status,
    headers: { get: h => ({ 'x-ratelimit-limit': '6000', 'content-type': 'application/json', ...extraHeaders }[h.toLowerCase()] ?? null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

async function fakeFetch(url, opts = {}) {
  if (url.startsWith('https://graphql.anilist.co')) {
    return respond(...anilistReply(JSON.parse(opts.body)));
  }
  if (url.startsWith('https://api.myanimelist.net')) {
    requests.mal.push(url);
    if (malDown) return respond(500, { error: 'boom' });
    if (/\/manga\/999\?/.test(url)) return respond(404, { error: 'not_found' });
    if (/\/manga\/\d+/.test(url)) return respond(200, { id: 70, title: 'MAL title', mean: 9.1 });
    return respond(200, { data: [] });
  }
  if (url.startsWith('https://api.mangaupdates.com')) {
    requests.mu.push(url);
    if (url.endsWith('/series/search')) {
      return respond(200, { results: [{ hit_title: 'MU title', record: { series_id: 80, title: 'MU title', type: 'Manga' } }] });
    }
    if (url.endsWith('/series/999')) return respond(404, {});
    if (muGate) await muGate;
    return respond(200, { series_id: 80, title: 'MU title', bayesian_rating: muRating });
  }
  if (url.startsWith('https://api.mangabaka.org')) {
    requests.mb.push(url);
    return respond(...mangabakaReply(url), { 'retry-after': '1' });
  }
  requests.cover.push(url);
  return respond(404, {});
}
require.cache[require.resolve('node-fetch')] = { exports: fakeFetch, loaded: true, id: 'node-fetch' };

// ── App under test ──────────────────────────────────────────────────────────

const express = require('express');
const { getDb } = require('../src/db/database');
const adminSession = require('../src/auth/adminSession');
const taskRegistry = require('../src/admin/taskRegistry');
const { thumbnailPath, ensureShardDir } = require('../src/scanner/thumbnailPaths');
const { cleanSearchTitle, buildSearchQueries, pickBestMatch } = require('../src/metadata/titleMatch');

const db = getDb();
const setSetting = (k, v) => db.prepare(
  'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
).run(k, v);
setSetting('admin_password_hash', 'x');
const ADMIN = adminSession.createSession();

const app = express();
app.use(express.json());
app.use('/api', require('../src/routes/metadata'));

let nextLib = 1;
function makeLibrary(rows) {
  const lib = nextLib++;
  db.prepare('INSERT INTO libraries (id, name, path) VALUES (?, ?, ?)').run(lib, `L${lib}`, `/l${lib}`);
  return {
    lib,
    ids: rows.map(({ folder, ...cols }) => {
      const row = { library_id: lib, folder_name: folder, path: `/l${lib}/${folder}`, title: folder, ...cols };
      const keys = Object.keys(row);
      return db.prepare(
        `INSERT INTO manga (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`
      ).run(...Object.values(row)).lastInsertRowid;
    }),
  };
}
const row = id => db.prepare('SELECT * FROM manga WHERE id = ?').get(id);

let base;
const post = (lib, source, route = 'bulk-metadata') => fetch(`${base}/api/libraries/${lib}/${route}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Admin-Token': ADMIN },
  body: JSON.stringify({ source }),
});
async function waitUntil(done, what) {
  const deadline = Date.now() + 20_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
}
async function run(route, lib, source) {
  for (const k of Object.keys(requests)) requests[k].length = 0;
  const resp = await post(lib, source, route);
  assert.strictEqual(resp.status, 200);
  const body = await resp.json();
  await waitUntil(() => taskRegistry.get('bulk-metadata', lib).status !== 'running', `${route} to finish`);
  const task = taskRegistry.get('bulk-metadata', lib);
  assert.strictEqual(task.status, 'done', task.error);
  return { body, result: task.result };
}
const pull = (lib, source = 'anilist') => run('bulk-metadata', lib, source);
const update = (lib, source = 'anilist') => run('bulk-metadata-update', lib, source);
const requestCount = () => Object.values(requests).reduce((n, list) => n + list.length, 0);

let count = 0;
let failed = 0;
async function test(name, fn) {
  count++;
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.error(`FAIL  ${name}\n      ${err.stack}`); }
}

(async () => {
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  await test('cleanSearchTitle strips release cruft but keeps the title', () => {
    assert.strictEqual(cleanSearchTitle('Fruits Basket Another (2018-2022) (Digital) (1r0n)'), 'Fruits Basket Another');
    assert.strictEqual(cleanSearchTitle('One_Piece_v01_Digital'), 'One Piece');
    assert.strictEqual(cleanSearchTitle('Raw Hero (2018)'), 'Raw Hero');
    assert.strictEqual(cleanSearchTitle('Takagi-san - Extra v01-05 (Digital)'), 'Takagi-san Extra');
    assert.strictEqual(cleanSearchTitle('vinland-saga-v01-05'), 'vinland saga');
    assert.strictEqual(cleanSearchTitle('One.Piece.v01'), 'One Piece');
    assert.strictEqual(cleanSearchTitle('Dr. Stone Volumes 01-10'), 'Dr. Stone');
    assert.strictEqual(cleanSearchTitle('Bleach Chapters 1-50'), 'Bleach');
    assert.strictEqual(cleanSearchTitle('Naruto 001-700'), 'Naruto');
    assert.strictEqual(cleanSearchTitle('Berserk Deluxe Edition'), 'Berserk');
    assert.strictEqual(cleanSearchTitle('[Oshi no Ko] v01 (2020) (Digital)'), 'Oshi no Ko');
  });

  await test('buildSearchQueries shortens on word boundaries within the limit', () => {
    const queries = buildSearchQueries(`${LONG_TITLE} by Somebody`, 64);
    assert.ok(queries.length > 1);
    for (const q of queries) {
      assert.ok(q.length <= 64, q);
      assert.ok(`${LONG_TITLE} by Somebody `.startsWith(`${q} `), q);
    }
    assert.deepStrictEqual(buildSearchQueries('Horimiya'), ['Horimiya']);
  });

  await test('pickBestMatch prefers the closest title and rejects unrelated ones', () => {
    const c = title => ({ titles: [title] });
    assert.strictEqual(pickBestMatch('Monster', [c('Monster Musume'), c('MONSTER')]).titles[0], 'MONSTER');
    assert.strictEqual(pickBestMatch('Naruto The Seventh Hokage', [c('Naruto')]), null);
    assert.strictEqual(pickBestMatch(
      'That Time I Got Reincarnated as a Slime The Ways of the Monster Nation',
      [c('That Time I Got Reincarnated as a Slime')]), null);
    assert.strictEqual(pickBestMatch('Naruto - The Seventh Hokage', [c('Naruto')]), null);
    assert.strictEqual(pickBestMatch('Horimiya', [c('Something Else')]), null);
    assert.strictEqual(pickBestMatch('Gantz 2', [c('Gantz'), c('Gantz 3')]), null);
    assert.strictEqual(pickBestMatch('Tokyo Ghoul re', [c('Tokyo Ghoul')]), null);
    assert.strictEqual(pickBestMatch('Yu-Gi-Oh!', [c('Yu-Gi-Oh R')]), null);
    assert.strictEqual(pickBestMatch('Monster', [c('A Monster That Imitates the Words of the Prey It Eats')]), null);
  });

  await test('pickBestMatch accepts common variations of a title', () => {
    const c = title => ({ titles: [title] });
    const accepts = (folder, title) => assert.strictEqual(pickBestMatch(folder, [c(title)])?.titles[0], title, folder);
    accepts('Frieren', "Frieren: Beyond Journey’s End");
    accepts('Berzerk of Gluttony', 'Berserk of Gluttony');
    accepts('Apothecary Diaries', 'The Apothecary Diaries');
    accepts('Teasing Master Takagi san', 'Teasing Master Takagi-san');
    accepts('I Was Reincarnated as the 7th Prince', LONG_TITLE);
    const [other, exact] = [c('Junji Ito'), c('Junji Ito Collection')];
    assert.strictEqual(pickBestMatch('Junji Ito Collection', [exact, other]), exact);
  });

  await test('one unmatchable folder does not stop the others from matching', async () => {
    const { lib, ids } = makeLibrary([
      { folder: 'The Apothecary Diaries (Digital) (1r0n)' },
      { folder: 'zzz not a manga' },
      { folder: 'Horimiya' },
    ]);
    const { body, result } = await pull(lib);
    assert.strictEqual(body.to_search, 3);
    assert.deepStrictEqual([result.applied, result.no_match, result.errors], [2, 1, 0]);
    assert.strictEqual(row(ids[0]).anilist_id, 2, 'manga preferred over the novel of the same name');
    assert.strictEqual(row(ids[0]).description, 'fetched');
    assert.strictEqual(row(ids[0]).anilist_score, 8.7);
    assert.strictEqual(row(ids[1]).metadata_source, 'none');
    assert.strictEqual(row(ids[2]).anilist_id, 4);
  });

  await test('over-long folder names are shortened until they match', async () => {
    const { lib, ids } = makeLibrary([{ folder: `${LONG_TITLE} Some Scanlator Extra Words` }]);
    await pull(lib);
    assert.strictEqual(row(ids[0]).anilist_id, 3);
    assert.ok(requests.anilist.length > 1);
  });

  await test('searches by folder name, not by an edited title', async () => {
    const { lib, ids } = makeLibrary([{ folder: 'Horimiya', title: 'My favourite' }]);
    await pull(lib);
    assert.strictEqual(row(ids[0]).anilist_id, 4);
  });

  await test('a pull skips manga already linked to the chosen provider', async () => {
    const { lib, ids } = makeLibrary([
      { folder: 'Naruto', title: 'Custom', metadata_source: 'anilist',
        anilist_id: 4, anilist_score: 5, mal_id: 70, mal_score: 5, score: 5 },
    ]);
    const before = row(ids[0]);
    const { body } = await pull(lib);
    assert.deepStrictEqual([body.total, body.to_search], [1, 0]);
    assert.strictEqual(requestCount(), 0);
    assert.deepStrictEqual(row(ids[0]), before);
  });

  await test('an update refreshes only the chosen provider, and only its rating', async () => {
    setSetting('mal_client_id', 'cid');
    const { lib, ids } = makeLibrary([
      { folder: 'a', title: 'Custom', description: 'mine', metadata_source: 'anilist',
        anilist_id: 4, anilist_score: 5, mal_id: 70, mal_score: 3, mangaupdates_id: 80, score: 4 },
      { folder: 'Horimiya', title: 'Unlinked', mal_id: 70, mal_score: 3, score: 3 },
    ]);
    const unlinked = row(ids[1]);
    const { body, result } = await update(lib);
    assert.deepStrictEqual([body.total, body.to_update], [2, 1]);
    assert.deepStrictEqual([result.ratings_checked, result.ratings_updated, result.errors], [1, 1, 0]);
    assert.strictEqual(requestCount(), requests.anilist.length, 'only AniList is asked');

    const a = row(ids[0]);
    assert.deepStrictEqual([a.anilist_score, a.mal_score, a.mangaupdates_score, a.score], [8.2, 3, null, 5.6]);
    assert.deepStrictEqual([a.title, a.description, a.metadata_source], ['Custom', 'mine', 'anilist']);
    assert.deepStrictEqual(row(ids[1]), unlinked, 'not matched by an update');

    await update(lib, 'myanimelist');
    assert.deepStrictEqual(ids.map(id => row(id).mal_score), [9.1, 9.1]);
    await update(lib, 'mangaupdates');
    assert.deepStrictEqual(ids.map(id => row(id).mangaupdates_score), [6.5, null]);
  });

  await test('manga linked elsewhere also get linked to the chosen provider', async () => {
    const { lib, ids } = makeLibrary([
      { folder: 'Horimiya', title: 'MAL title', metadata_source: 'myanimelist', mal_id: 70, mal_score: 5 },
      { folder: 'Naruto', title: 'Mine', metadata_source: 'local', mal_id: 70, mal_score: 9.1, local_score: 4 },
      { folder: 'zzz not a manga', title: 'Kept', metadata_source: 'myanimelist', mal_id: 70, mal_score: 5 },
    ]);
    const { body, result } = await pull(lib);
    assert.strictEqual(body.to_search, 3);
    assert.strictEqual(requests.mal.length, 0, 'existing ratings are not refreshed');
    assert.deepStrictEqual([result.applied, result.linked, result.no_match, result.errors], [1, 1, 1, 0]);

    // AniList outranks MAL, so it is displayed; both links and ratings stay.
    const a = row(ids[0]);
    assert.deepStrictEqual([a.mal_id, a.anilist_id, a.metadata_source], [70, 4, 'anilist']);
    assert.deepStrictEqual([a.mal_score, a.anilist_score, a.score], [5, 8.2, 6.6]);
    // Local metadata outranks AniList: linked and rated, display untouched.
    const b = row(ids[1]);
    assert.deepStrictEqual([b.mal_id, b.anilist_id, b.metadata_source, b.title], [70, 5, 'local', 'Mine']);
    assert.deepStrictEqual([b.mal_score, b.anilist_score, b.score], [9.1, 7.9, 7]);
    // No match on AniList: the MAL link keeps working.
    const c = row(ids[2]);
    assert.deepStrictEqual([c.mal_id, c.anilist_id, c.mal_score, c.title], [70, null, 5, 'Kept']);
  });

  await test('a lower-priority provider adds its rating without taking over the display', async () => {
    const { lib, ids } = makeLibrary([
      { folder: 'MU title', title: 'Mine', metadata_source: 'anilist', anilist_id: 4, anilist_score: 8.2 },
    ]);
    const { result } = await pull(lib, 'mangaupdates');
    assert.strictEqual(result.linked, 1);
    const r = row(ids[0]);
    assert.deepStrictEqual([r.anilist_id, r.mangaupdates_id, r.metadata_source, r.title], [4, 80, 'anilist', 'Mine']);
    assert.deepStrictEqual([r.anilist_score, r.mangaupdates_score], [8.2, 6.5]);
  });

  await test('MangaBaka ranks below MangaUpdates and above Doujinshi.info', async () => {
    const { lib, ids } = makeLibrary([
      { folder: 'MB title', title: 'Mine', metadata_source: 'mangaupdates', mangaupdates_id: 80, mangaupdates_score: 6.5 },
      { folder: 'MB title (Digital)', title: 'Theirs', metadata_source: 'doujinshi', doujinshi_id: 'slug' },
    ]);
    const { result } = await pull(lib, 'mangabaka');
    assert.deepStrictEqual([result.linked, result.applied, result.errors], [1, 1, 0]);

    const a = row(ids[0]);
    assert.deepStrictEqual([a.mangabaka_id, a.metadata_source, a.title], [90, 'mangaupdates', 'Mine']);
    assert.deepStrictEqual([a.mangaupdates_score, a.mangabaka_score, a.score], [6.5, 7.4, 7]);

    const b = row(ids[1]);
    assert.deepStrictEqual([b.mangabaka_id, b.doujinshi_id, b.metadata_source], [90, 'slug', 'mangabaka']);
    assert.deepStrictEqual([b.title, b.status, b.year, b.author], ['MB title', 'FINISHED', 2014, 'Writer, Artist']);
    assert.deepStrictEqual(JSON.parse(b.genres), ['Slice of Life', 'Sci-Fi']);
    assert.strictEqual(b.description, 'By the author of Other.\n2 * 3 * 4\n\n- point');
    assert.ok(requests.cover.includes('https://covers.test/w480/mb.jpg'), 'a resized cover, not the original');
  });

  await test('breaking the MangaUpdates link falls back to MangaBaka before Doujinshi.info', async () => {
    const { ids } = makeLibrary([{ folder: 'x', title: 'MU title', metadata_source: 'mangaupdates',
      mangaupdates_id: 80, mangaupdates_score: 6.5, mangabaka_id: 90, doujinshi_id: 'slug' }]);
    const resp = await fetch(`${base}/api/manga/${ids[0]}/reset-metadata`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: 'mangaupdates' }),
    });
    assert.strictEqual(resp.status, 200);
    const r = row(ids[0]);
    assert.deepStrictEqual([r.metadata_source, r.title, r.mangaupdates_id, r.mangabaka_id, r.score],
      ['mangabaka', 'MB title', null, 90, 7.4]);
  });

  await test('MangaBaka ratings: batched, following merges, and backing off when rate limited', async () => {
    const { lib, ids } = makeLibrary([
      { folder: 'current', anilist_id: 4, mangabaka_id: 90 },
      { folder: 'merged', anilist_id: 4, mangabaka_id: 91 },
      { folder: 'unrated', anilist_id: 4, mangabaka_id: 92, mangabaka_score: 3 },
      { folder: 'gone', anilist_id: 4, mangabaka_id: 999, mangabaka_score: 5 },
    ]);
    mbRateLimited = 1;
    const { result } = await update(lib, 'mangabaka');
    assert.strictEqual(result.errors, 1);
    assert.deepStrictEqual(ids.map(id => row(id).mangabaka_score), [7.4, 7.4, null, 5]);
    assert.strictEqual(requests.mb.filter(u => u.includes('/series/batch')).length, 2, 'one batch, retried once');
  });

  await test('applying a merged MangaBaka entry stores the ID that replaced it', async () => {
    const { ids } = makeLibrary([{ folder: 'x' }]);
    const resp = await fetch(`${base}/api/manga/${ids[0]}/apply-mangabaka-metadata`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mangabaka_id: 91 }),
    });
    assert.strictEqual((await resp.json()).data.mangabaka_id, 90);
  });

  await test('an unrated MangaUpdates series does not drag the average down', async () => {
    const { lib, ids } = makeLibrary([
      { folder: 'x', anilist_id: 4, anilist_score: 8.2, mangaupdates_id: 80, mangaupdates_score: 0, score: 4.1 },
    ]);
    muRating = 0;
    await update(lib, 'mangaupdates');
    muRating = 6.5;
    const r = row(ids[0]);
    assert.deepStrictEqual([r.mangaupdates_score, r.score], [null, 8.2]);
  });

  await test('a link broken mid-update does not get its rating back, and reset is refused', async () => {
    const { lib, ids } = makeLibrary([{ folder: 'x', anilist_id: 4, mangaupdates_id: 80 }]);
    let release;
    muGate = new Promise(r => { release = r; });
    requests.mu.length = 0;
    const running = update(lib, 'mangaupdates');
    await waitUntil(() => requests.mu.length > 0, 'the MangaUpdates request');

    const reset = await fetch(`${base}/api/libraries/${lib}/reset-metadata`, {
      method: 'POST', headers: { 'X-Admin-Token': ADMIN },
    });
    assert.strictEqual(reset.status, 409);
    db.prepare('UPDATE manga SET mangaupdates_id = NULL WHERE id = ?').run(ids[0]);
    release();
    muGate = null;
    await running;
    assert.strictEqual(row(ids[0]).mangaupdates_score, null);
  });

  await test('a deleted AniList entry does not block the other ratings', async () => {
    const { lib, ids } = makeLibrary([
      { folder: 'gone', anilist_id: 999, anilist_score: 6, score: 6 },
      { folder: 'there', anilist_id: 5 },
    ]);
    const { result } = await update(lib);
    assert.deepStrictEqual([result.errors, result.ratings_updated], [1, 1]);
    assert.strictEqual(row(ids[0]).anilist_score, 6);
    assert.strictEqual(row(ids[1]).anilist_score, 7.9);
  });

  await test('applying an entry the provider no longer has answers 404', async () => {
    setSetting('mal_client_id', 'cid');
    const { ids } = makeLibrary([{ folder: 'x' }]);
    for (const [route, body] of [
      ['apply-metadata', { anilist_id: 999 }],
      ['apply-mal-metadata', { mal_id: 999 }],
      ['apply-mangaupdates-metadata', { mangaupdates_id: 999 }],
      ['apply-mangabaka-metadata', { mangabaka_id: 999 }],
    ]) {
      const resp = await fetch(`${base}/api/manga/${ids[0]}/${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.strictEqual(resp.status, 404, route);
      assert.match((await resp.json()).error, /^Entry not found/);
    }
  });

  await test('breaking a link drops its cover right away, but keeps a hand-picked one', async () => {
    const { ids } = makeLibrary([
      { folder: 'dj', metadata_source: 'local', doujinshi_id: 'slug' },
      { folder: 'mal', metadata_source: 'local', mal_id: 70 },
      { folder: 'full', metadata_source: 'anilist', anilist_id: 4 },
      { folder: 'picked', metadata_source: 'local', mal_id: 70, cover_user_set: 1 },
      { folder: 'mb', metadata_source: 'local', mangabaka_id: 90 },
    ]);
    const write = (name, text) => { ensureShardDir(name); fs.writeFileSync(thumbnailPath(name), text); };
    const active = id => fs.readFileSync(thumbnailPath(`${id}.webp`), 'utf8');
    const breakLink = (id, source) => fetch(`${base}/api/manga/${id}/reset-metadata`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source }),
    }).then(r => assert.strictEqual(r.status, 200));

    const columns = ['doujinshi_cover', 'mal_cover', 'anilist_cover', 'mal_cover', 'mangabaka_cover'];
    ids.forEach((id, i) => {
      write(`${id}_src.webp`, 'provider');
      write(`${id}_original.webp`, 'original');
      write(`${id}.webp`, i === 3 ? 'picked' : 'provider');
      db.prepare(`UPDATE manga SET ${columns[i]} = ?, original_cover = ?, cover_image = ? WHERE id = ?`)
        .run(`${id}_src.webp`, `${id}_original.webp`, `${id}.webp`, id);
    });

    await breakLink(ids[0], 'doujinshi');
    await breakLink(ids[1], 'myanimelist');
    await breakLink(ids[2]);
    await breakLink(ids[3], 'myanimelist');
    await breakLink(ids[4], 'mangabaka');
    assert.deepStrictEqual(ids.map(active), ['original', 'original', 'original', 'picked', 'original']);
    ids.forEach((id, i) => assert.strictEqual(row(id)[columns[i]], null));
  });

  await test('provider failures count as errors, not as "no match"', async () => {
    malDown = true;
    const { lib } = makeLibrary([{ folder: 'Horimiya' }]);
    const { result } = await pull(lib, 'myanimelist');
    malDown = false;
    assert.deepStrictEqual([result.errors, result.no_match], [1, 0]);
  });

  await test('refuses MyAnimeList without a Client ID, and overlapping runs', async () => {
    setSetting('mal_client_id', '');
    const { lib } = makeLibrary([{ folder: 'Horimiya' }]);
    assert.strictEqual((await post(lib, 'myanimelist')).status, 400);
    assert.strictEqual((await post(lib, 'myanimelist', 'bulk-metadata-update')).status, 400);
    const [first, second] = await Promise.all([post(lib, 'anilist'), post(lib, 'anilist', 'bulk-metadata-update')]);
    assert.deepStrictEqual([first.status, second.status].sort(), [200, 409]);
  });

  await test('an update needs a provider that has ratings', async () => {
    const { lib } = makeLibrary([{ folder: 'x', doujinshi_id: 'slug' }]);
    for (const source of ['doujinshi', 'nope', undefined]) {
      assert.strictEqual((await post(lib, source, 'bulk-metadata-update')).status, 400, String(source));
    }
  });

  console.log(`\n${count - failed} / ${count} passing`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('TEST RUNNER CRASHED:', err); process.exit(2); });
