// Queues `markChapterRead` / `updateProgress` calls that can't reach the server
// in the progress outbox, and flushes it up to the server when connectivity
// returns, or every RETRY_MS while the app believes it is online. Designed to be safe
// to call concurrently — a second `flushOutbox()` while one is already in
// flight returns the in-flight promise instead of starting a parallel
// drain.
//
// Strategy:
//   1. Read every row in `progress_outbox`, oldest first so the chapter read
//      last ends up as the reading position (one row per chapter — writes for
//      the same chapter were already merged at enqueue time).
//   2. For each row, replay against the corresponding server endpoints, see
//      utils/progressOutbox.js.
//   3. On success, delete the outbox row.
//   4. On failure, leave the row in place so the next flush retries it.
//
// We deliberately don't batch multiple rows into a single request: the
// server endpoints are per-manga/per-chapter writes, so the "batch" is
// just an in-process for-loop. Each row is independent so the server
// refusing a single chapter doesn't block the rest. If the server can't be
// reached at all, the rest waits too, which keeps the order.

import { enqueueProgressWrite, listOutboxForUser, clearOutboxEntry, getActiveUserIdSync } from './offlineDb.js';
import { rawApi, isOfflineNow, setProgressWaiting } from './client.js';
import { isTransientError } from '../utils/recovery.js';
import { replayProgressWrite } from '../utils/progressOutbox.js';

const RETRY_MS = 15_000;

let _flushPromise = null;
let _lastFlushAt  = 0;
let _retryTimer   = null;

/** Store a progress change (see utils/progressOutbox.js) and send it once possible. */
export async function queueProgressWrite(mangaId, payload) {
  await enqueueProgressWrite({ manga_id: mangaId, chapter_id: payload.chapterId, payload });
  setProgressWaiting(true);
  if (isOfflineNow()) return; // flushed on reconnect, see DownloaderBootstrap
  // A flush already under way may have listed the rows before this one.
  Promise.resolve(_flushPromise)
    .then(() => flushOutbox({ minIntervalMs: 0 }))
    .catch(() => { /* the row stays for the next flush */ });
}

export async function flushOutbox({ minIntervalMs = 5_000 } = {}) {
  // Coalesce: if a flush is in-flight, return it. The in-flight promise is
  // assigned SYNCHRONOUSLY below — before the first `await` — so two callers
  // firing back-to-back (e.g. an `online` event alongside a visibility change)
  // can't both pass this guard and start parallel drains. The rate-limit
  // short-circuit lives inside the started task for the same reason: doing its
  // `await listOutboxForUser` out here, ahead of the assignment, was the gap
  // that let a second caller slip through.
  if (_flushPromise) return _flushPromise;

  const run = (async () => {
    // If one finished very recently and the *current* user has nothing
    // pending, skip the round-trip. A no-op skip deliberately does NOT bump
    // _lastFlushAt — only a real drain does — so a burst of skips can't push
    // the next genuine flush past the window.
    if (Date.now() - _lastFlushAt < minIntervalMs) {
      const userId = getActiveUserIdSync();
      let rows = [];
      try { rows = await listOutboxForUser(userId); }
      catch { /* IDB hiccup — fall through to a full drain attempt */ }
      if (rows.length === 0) return { drained: 0, failed: 0 };
    }
    try {
      return await doFlush();
    } finally {
      _lastFlushAt = Date.now();
    }
  })();

  _flushPromise = run.finally(() => { _flushPromise = null; });
  return _flushPromise;
}

async function doFlush() {
  // Only replay rows belonging to the currently logged-in user, since the
  // X-User-Token attached by `rawApi.*` is theirs. Other users' rows stay in
  // the outbox until that user signs in and triggers a flush.
  const userId = getActiveUserIdSync();
  let rows;
  try { rows = await listOutboxForUser(userId); }
  catch { return { drained: 0, failed: 0 }; }

  let drained = 0;
  let failed  = 0;
  let dropped = 0;
  let unreachable = false;

  for (const row of rows) {
    try {
      await replayProgressWrite(rawApi, row.manga_id, row.payload || {});
      await clearOutboxEntry(row);
      drained++;
    } catch (err) {
      // A 404 is the one status that means this replay can NEVER succeed: the
      // chapter (or its manga) was deleted server-side after the write was
      // queued offline, so the progress route now rejects it. Drop the row —
      // leaving it would poison-pill the queue (retried on every reconnect,
      // forever). Everything else is treated as transient and retried, on
      // purpose: 401 (token needs refresh), 403 (no access to the library
      // right now; it may be granted later), 429/408 (throttled/timeout),
      // 5xx, and network errors are all recoverable, and dropping an unsynced
      // progress write on one of those would lose the user's reading position.
      // `err.status` is attached by rawApi (undefined for network failures).
      if (err && err.status === 404) {
        try { await clearOutboxEntry(row); } catch { /* ignore */ }
        dropped++;
      } else {
        failed++;
        if (isTransientError(err)) { unreachable = true; break; }
      }
    }
  }
  setProgressWaiting(unreachable);
  clearTimeout(_retryTimer);
  if (unreachable) {
    _retryTimer = setTimeout(() => {
      if (!isOfflineNow()) flushOutbox({ minIntervalMs: 0 }).catch(() => {});
    }, RETRY_MS);
  }
  return { drained, failed, dropped };
}
