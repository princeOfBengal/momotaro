// Pure helpers behind useAutoRecover and ErrorBoundary. Kept free of React so
// they can be tested from plain Node (see client/test/recovery.test.mjs).

// Wait before each automatic retry. The first is short because the usual cause
// is a phone or laptop waking up with its network a second or two behind.
export const RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15000, 30000];

export function retryDelay(attempt) {
  return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
}

// True for failures that can clear up by themselves: the request never got an
// HTTP answer (no `status`: network down, timeout, offline shim), or a proxy
// reported the server as temporarily away. A real answer such as 401 or 404
// won't change on retry.
export function isTransientError(err) {
  const status = err?.status;
  return status === undefined || status === 502 || status === 503 || status === 504;
}

// True when a lazily-loaded chunk could not be fetched. Each engine words it
// differently (Chromium, Firefox, Safari, then Vite's CSS preload).
const CHUNK_ERROR_RE = /dynamically imported module|importing a module script failed|valid JavaScript MIME type|unable to preload css/i;

export function isChunkLoadError(err) {
  return CHUNK_ERROR_RE.test(String(err?.message || err || ''));
}
