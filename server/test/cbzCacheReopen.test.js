/**
 * Extractions of one chapter must never overlap in its cache folder. Each case
 * used to lose files or fail with ENOENT:
 *   - several requests arriving at once for a chapter that isn't cached
 *   - reopening a chapter right after it was evicted, cancelled or wiped, while
 *     its old files are still being deleted or its old worker is stopping
 *
 * Run with:  node test/cbzCacheReopen.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-reopen-'));
process.env.CBZ_CACHE_DIR = path.join(tmpRoot, 'cbz-cache');
fs.mkdirSync(process.env.CBZ_CACHE_DIR, { recursive: true });

const AdmZip = require('adm-zip');
const cbzCache = require('../src/scanner/cbzCache');

const PAGE_COUNT = 40;
const ROUNDS = 6;
const pages = Array.from({ length: PAGE_COUNT }, () => crypto.randomBytes(50_000));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const cbzPath = path.join(tmpRoot, 'chapter.cbz');
const zip = new AdmZip();
pages.forEach((p, i) => zip.addFile(`p${String(i + 1).padStart(3, '0')}.jpg`, p));
zip.writeZip(cbzPath);

let nextId = 1;
const open = (id, mode) => cbzCache.ensureChapterExtracted(id, cbzPath, { mode });

async function assertComplete(id, label) {
  const { dir } = await open(id, 'full'); // waits for a background extraction
  await sleep(30); // anything still deleting would show up now
  assert.ok(fs.existsSync(path.join(dir, '.ready')), `${label}: marked complete`);
  pages.forEach((p, i) => {
    const file = path.join(dir, `${String(i + 1).padStart(4, '0')}.jpg`);
    assert.ok(fs.existsSync(file) && fs.readFileSync(file).equals(p), `${label}: page ${i + 1} intact`);
  });
  assert.strictEqual(fs.readdirSync(dir).length, PAGE_COUNT + 1, `${label}: no leftover files`);
  return dir;
}

(async () => {
  for (const mode of ['fast', 'full']) {
    for (let round = 0; round < ROUNDS; round++) {
      const id = nextId++;
      const results = await Promise.all(Array.from({ length: 6 }, () => open(id, mode)));
      assert.strictEqual(results.filter(r => r.freshlyExtracted).length, 1, `${mode}: extracted once`);
      await assertComplete(id, `${mode}, opened by 6 requests at once`);
    }
  }

  const interruptions = {
    evicted:   async id => { await open(id, 'full'); await sleep(5); cbzCache.sweepOlderThan(0); },
    cancelled: async id => { await open(id, 'fast'); cbzCache.cancelChapter(id); },
    wiped:     async id => { await open(id, 'fast'); cbzCache.wipe(); },
    // Caught before the extraction has written anything.
    'cancelled at once': async id => {
      const first = open(id, 'fast');
      while (cbzCache.stats().in_progress_extractions === 0) await sleep(0);
      cbzCache.cancelChapter(id);
      await assert.rejects(first, { code: 'CHAPTER_REMOVED' });
    },
  };
  for (const [how, interrupt] of Object.entries(interruptions)) {
    for (const gap of [0, 1, 5, 20]) {
      const id = nextId++;
      await interrupt(id);
      if (gap) await sleep(gap);
      const { freshlyExtracted } = await open(id, 'fast');
      assert.ok(freshlyExtracted, `${how}: the folder being deleted is not a cache hit`);
      await assertComplete(id, `${how}, reopened after ${gap} ms`);
    }
  }

  // Repeated cancel + reopen of the same chapter.
  const id = nextId++;
  for (let i = 0; i < 5; i++) { open(id, 'fast').catch(() => {}); await sleep(i); cbzCache.cancelChapter(id); }
  await open(id, 'fast');
  const dir = await assertComplete(id, 'cancelled and reopened repeatedly');

  // Size accounting survived all of that.
  cbzCache.wipe();
  await sleep(50);
  assert.strictEqual(cbzCache.stats().size_bytes, 0);
  assert.strictEqual(cbzCache.stats().in_progress_extractions, 0);
  assert.ok(!fs.existsSync(dir));

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('cbzCacheReopen.test.js: ALL PASSED');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
