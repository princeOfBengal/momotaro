/**
 * Progress changes made offline wait in the outbox as one payload per chapter:
 *
 *   { chapterId, page, markChapterComplete }  read in the Reader
 *   { chapterId, completed }                  marked read or unread by hand
 *
 * or both together. Replayed, the first is sent before the second.
 */

/**
 * Add a change to the one already waiting for the same chapter, so that
 * replaying the result ends where replaying both would have. The exception is a
 * read mark that was taken back: it no longer moves the position either.
 */
export function mergeProgressWrite(waiting, next) {
  if (!waiting) return next;
  if ('completed' in next) {
    // The mark has the last word on completion; the reading position stays.
    return 'page' in waiting ? { ...waiting, ...next, markChapterComplete: false } : next;
  }
  if (next.markChapterComplete) return next;
  // Opening a chapter again doesn't undo that it was finished or marked.
  if (waiting.completed === false) return { ...next, completed: false };
  return { ...next, markChapterComplete: !!(waiting.markChapterComplete || waiting.completed) };
}

/** Send a waiting payload through `api` (updateProgress, markChapterRead). */
export async function replayProgressWrite(api, mangaId, payload) {
  const { completed, ...position } = payload;
  if (completed === undefined || 'page' in position) await api.updateProgress(mangaId, position);
  if (completed !== undefined) await api.markChapterRead(mangaId, payload.chapterId, completed);
}
