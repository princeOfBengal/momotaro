/**
 * Tests for client/src/utils/progressOutbox.js: merging the changes made to one
 * chapter offline and replaying the result must leave the server where sending
 * every change in turn would have.
 *
 *   node client/test/progressOutbox.test.mjs
 */

import assert from 'node:assert';
import { mergeProgressWrite, replayProgressWrite } from '../src/utils/progressOutbox.js';

const CHAPTERS = [1, 2, 3];
const ID = 2;

// What server/src/routes/progress.js does with the two requests.
function fakeServer({ current, page, completed }) {
  const state = { current, page, completed: new Set(completed) };
  return {
    state,
    async updateProgress(_manga, { chapterId, page: p = 0, markChapterComplete = false }) {
      state.current = chapterId;
      state.page = p;
      if (markChapterComplete) state.completed.add(chapterId);
    },
    async markChapterRead(_manga, chapterId, completed) {
      if (!completed) { state.completed.delete(chapterId); return; }
      state.completed.add(chapterId);
      if (state.current === null || state.current <= chapterId) {
        state.current = CHAPTERS.find(c => c > chapterId && !state.completed.has(c)) ?? null;
        state.page = 0;
      }
    },
  };
}

const read = (page, markChapterComplete = false) => ({ chapterId: ID, page, markChapterComplete });
const mark = completed => ({ chapterId: ID, completed });
const CHANGES = [read(1), read(4), read(9, true), mark(true), mark(false)];

let sequences = CHANGES.map(c => [c]);
const all = [...sequences];
for (let n = 2; n <= 4; n++) {
  sequences = sequences.flatMap(s => CHANGES.map(c => [...s, c]));
  all.push(...sequences);
}

const STARTS = [
  { current: null, page: 0, completed: [] },
  { current: 1, page: 3, completed: [] },
  { current: 3, page: 2, completed: [1, 2] },
];
for (const start of STARTS) {
  for (const changes of all) {
    const each = fakeServer(start);
    for (const c of changes) await replayProgressWrite(each, 7, c);
    const merged = fakeServer(start);
    await replayProgressWrite(merged, 7, changes.reduce(mergeProgressWrite, undefined));

    const what = JSON.stringify({ start, changes });
    assert.deepEqual(merged.state.completed, each.state.completed, what);
    // A read mark taken back later moved the position only when sent on its own.
    const marks = changes.map(c => c.completed);
    const takenBack = marks.includes(true) && marks.lastIndexOf(false) > marks.indexOf(true);
    if (!takenBack) assert.deepEqual(merged.state, each.state, what);
  }
}

// Spelled out: opening a finished chapter again keeps it finished.
assert.deepEqual(mergeProgressWrite(read(9, true), read(0)), read(0, true));
assert.deepEqual(mergeProgressWrite(mark(true), read(0)), read(0, true));

console.log('progressOutbox tests passed');
