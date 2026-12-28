/**
 * Tests for client/src/utils/recovery.js, which decides when a failed page load
 * is retried and when a render crash is a missing chunk.
 *
 *   node client/test/recovery.test.mjs
 */

import assert from 'node:assert';
import {
  RETRY_DELAYS_MS,
  retryDelay,
  isTransientError,
  isChunkLoadError,
} from '../src/utils/recovery.js';

const httpError = status => Object.assign(new Error(`HTTP ${status}`), { status });

// Backoff never shrinks, and stays at the last step.
assert.ok(RETRY_DELAYS_MS.every((d, i) => i === 0 || d > RETRY_DELAYS_MS[i - 1]));
assert.equal(retryDelay(0), RETRY_DELAYS_MS[0]);
assert.equal(retryDelay(999), RETRY_DELAYS_MS.at(-1));

// No HTTP answer, or a proxy saying the server is away: retry.
assert.equal(isTransientError(new TypeError('Failed to fetch')), true);
assert.equal(isTransientError(new Error('Request timed out')), true);
for (const s of [502, 503, 504]) assert.equal(isTransientError(httpError(s)), true);

// A real answer from the server: don't.
for (const s of [400, 401, 403, 404, 410, 500]) assert.equal(isTransientError(httpError(s)), false);

// Chunk failures, as worded by Chromium, Firefox, Safari and Vite.
for (const msg of [
  'Failed to fetch dynamically imported module: http://host/assets/Reader-abc.js',
  'error loading dynamically imported module: http://host/assets/Reader-abc.js',
  'Importing a module script failed.',
  "'text/html' is not a valid JavaScript MIME type.",
  'Unable to preload CSS for /assets/Reader-abc.css',
]) assert.equal(isChunkLoadError(new TypeError(msg)), true, msg);
assert.equal(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'length')")), false);
assert.equal(isChunkLoadError(undefined), false);

console.log('recovery: all tests passed');
