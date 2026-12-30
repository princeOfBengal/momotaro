/**
 * Opening a chapter whose pages are larger than the dimension probe must not
 * crash the server.
 *
 * The probe reads the start of each page and destroys the stream. yauzl queues
 * the reads of one open archive, and a stream destroyed while its read is
 * queued throws from an fs callback, where nothing can catch it. So probes that
 * run in parallel must not share an open archive.
 *
 * Run with:  node test/cbzProbeLargePages.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-probe-'));
process.env.CBZ_CACHE_DIR = path.join(tmpRoot, 'cbz-cache');
fs.mkdirSync(process.env.CBZ_CACHE_DIR, { recursive: true });

const AdmZip = require('adm-zip');
const sharp = require('sharp');
const config = require('../src/config');
const cbzCache = require('../src/scanner/cbzCache');

const PAGE_COUNT = 24;
const WIDTH = 900;
const HEIGHT = 1300;

function buildCbz(name, page, method) {
  const zip = new AdmZip();
  for (let i = 0; i < PAGE_COUNT; i++) {
    const entryName = `page_${String(i + 1).padStart(3, '0')}.jpg`;
    zip.addFile(entryName, page);
    zip.getEntry(entryName).header.method = method;
  }
  const cbzPath = path.join(tmpRoot, name);
  zip.writeZip(cbzPath);
  return cbzPath;
}

(async () => {
  // Noise barely compresses, which keeps the page well above the probe size.
  const page = await sharp(crypto.randomBytes(WIDTH * HEIGHT * 3), {
    raw: { width: WIDTH, height: HEIGHT, channels: 3 },
  }).jpeg({ quality: 95 }).toBuffer();
  assert.ok(page.length > config.CBZ_DIM_PROBE_BUFFER_BYTES * 2, 'page must outgrow the probe');

  let chapterId = 1;
  for (const [label, method] of [['stored', 0], ['deflated', 8]]) {
    const cbzPath = buildCbz(`${label}.cbz`, page, method);
    for (let round = 0; round < 5; round++) {
      const id = chapterId++;
      const { dir, plannedPages } = await cbzCache.ensureChapterExtracted(id, cbzPath, { mode: 'fast' });
      assert.strictEqual(plannedPages.length, PAGE_COUNT);
      for (const p of plannedPages) {
        assert.deepStrictEqual([p.width, p.height], [WIDTH, HEIGHT], `${label}: ${p.originalName} dimensions`);
      }

      // A full-mode call waits for the background extraction to finish.
      await cbzCache.ensureChapterExtracted(id, cbzPath, { mode: 'full' });
      for (const p of plannedPages) {
        assert.ok(fs.readFileSync(path.join(dir, p.cacheFilename)).equals(page), `${label}: ${p.originalName} bytes`);
      }
    }
  }

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('cbzProbeLargePages.test.js: ALL PASSED');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
