/**
 * Tests for how the client follows changes of the account's library access:
 * the cached responses it drops, and the identity it puts on requests and image
 * URLs. client.js is bundled first because it reads `import.meta.env`.
 *
 *   node client/test/libraryAccess.test.mjs
 */

import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
};
let dropped = [];
globalThis.caches = { delete: async name => { dropped.push(name); return true; } };

let me = {};            // what /api/users/me answers
let requests = [];
globalThis.fetch = async (url, { headers } = {}) => {
  requests.push({ url, headers });
  const bodies = {
    '/api/users/me': me,
    '/api/users/login': { user_token: 'tok', media_token: '5.sig', hidden_library_ids: [2], user: { id: 5 } },
    '/api/manga/1': { cover_url: '/thumbnails/01/1.webp' },
  };
  return { ok: true, status: 200, json: async () => ({ data: bodies[url] }) };
};

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/api/client.js', import.meta.url))],
  bundle: true, write: false, format: 'esm', splitting: false, logLevel: 'silent',
  external: ['./offlineApi.js'],
  define: { 'import.meta.env.VITE_API_BASE': '""' },
});
const { rawApi } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

const realNow = Date.now;
let now = realNow();
Date.now = () => now;
const settle = () => new Promise(r => setTimeout(r, 0));
const asked = () => requests.filter(r => r.url === '/api/users/me').length;

// Nobody signed in: nothing to ask.
await rawApi.getManga(1); await settle();
assert.equal(asked(), 0);

// Login stores the account's access.
await rawApi.login('dave', 'x'); await settle();
assert.equal(store.get('momotaro_hidden_libraries'), '[2]');

// Requests and image URLs carry it.
requests = []; dropped = [];
me = { id: 5, media_token: '5.sig', hidden_library_ids: [2] };
now += 61_000;
assert.equal((await rawApi.getManga(1)).cover_url, '/thumbnails/01/1.webp?u=5.sig');
assert.equal(requests[0].headers['X-Library-Access'], '2');

// The access is checked again while the app is used, at most once a minute...
await settle();
assert.equal(asked(), 1);
await rawApi.getManga(1); await settle();
assert.equal(asked(), 1);
// ...and caches are only dropped when it changed.
assert.deepEqual(dropped, []);

me = { id: 5, media_token: '5.sig', hidden_library_ids: [2, 3] };
now += 61_000;
await rawApi.getManga(1); await settle();
assert.equal(asked(), 2);
assert.deepEqual(dropped.sort(), ['api-misc', 'browse-data', 'chapter-pages-meta']);
assert.equal(store.get('momotaro_hidden_libraries'), '[2,3]');

// A server without the feature changes nothing.
dropped = []; me = { id: 5 };
await rawApi.getMe();
assert.deepEqual(dropped, []);
assert.equal(store.get('momotaro_hidden_libraries'), '[2,3]');

// Signed out while the request was under way: the answer is ignored.
me = { id: 5, media_token: '5.sig', hidden_library_ids: [2, 3, 4] };
const late = rawApi.getMe();
rawApi.clearUserToken();
await late;
assert.equal(store.has('momotaro_hidden_libraries'), false);
assert.equal(store.has('momotaro_media_token'), false);

// An admin session from before media tokens existed picks one up.
rawApi.setAdminToken('adm');
me = { id: 1, media_token: 'admin.sig', hidden_library_ids: [] };
await rawApi.getMe();
assert.equal((await rawApi.getManga(1)).cover_url, '/thumbnails/01/1.webp?u=admin.sig');

console.log('libraryAccess.test.mjs: ALL PASSED');
