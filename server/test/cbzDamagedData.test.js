/**
 * Pages whose compressed data is damaged partway through must be skipped
 * without crashing the server or leaving the archive open.
 *
 * Run with:  node test/cbzDamagedData.test.js
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-damaged-'));
process.env.CBZ_CACHE_DIR = path.join(tmpRoot, 'cbz-cache');
fs.mkdirSync(process.env.CBZ_CACHE_DIR, { recursive: true });

// Track descriptors opened on .cbz files, before yauzl gets hold of `fs`.
const openFds = new Set();
const { open, close } = fs;
fs.open = (file, ...args) => {
  const cb = args.pop();
  open(file, ...args, (err, fd) => {
    if (!err && String(file).endsWith('.cbz')) openFds.add(fd);
    cb(err, fd);
  });
};
fs.close = (fd, cb) => close(fd, (err) => { openFds.delete(fd); if (cb) cb(err); });

const AdmZip = require('adm-zip');
const cbzCache = require('../src/scanner/cbzCache');
const { openCbzEntryStream } = require('../src/scanner/chapterParser');

const PAGE_COUNT = 10;
const BAD = [1, 4, 8]; // page indexes: within fast mode's first pages, and after
const cacheName = i => `${String(i + 1).padStart(4, '0')}.jpg`;

async function assertClosed(label) {
  for (let i = 0; i < 100 && openFds.size > 0; i++) await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(openFds.size, 0, `${label}: archive left open`);
}

(async () => {
  // Hex text compresses to about half, so the pages are really deflated.
  const pages = Array.from({ length: PAGE_COUNT }, () => Buffer.from(crypto.randomBytes(700_000).toString('hex')));
  const zip = new AdmZip();
  pages.forEach((p, i) => zip.addFile(`p${String(i + 1).padStart(2, '0')}.jpg`, p));
  const bytes = zip.toBuffer();
  for (const i of BAD) {
    const start = bytes.indexOf(`p${String(i + 1).padStart(2, '0')}.jpg`);
    bytes.fill(0xff, start + 200_000, start + 200_400);
  }
  const cbzPath = path.join(tmpRoot, 'chapter.cbz');
  fs.writeFileSync(cbzPath, bytes);

  let id = 1;
  for (const mode of ['full', 'fast']) {
    for (let round = 0; round < 3; round++, id++) {
      await cbzCache.ensureChapterExtracted(id, cbzPath, { mode });
      const { dir } = await cbzCache.ensureChapterExtracted(id, cbzPath, { mode: 'full' });
      pages.forEach((p, i) => {
        const file = path.join(dir, cacheName(i));
        if (BAD.includes(i)) assert.ok(!fs.existsSync(file), `${mode}: page ${i + 1} skipped`);
        else assert.ok(fs.readFileSync(file).equals(p), `${mode}: page ${i + 1} intact`);
      });
      await assert.rejects(cbzCache.getCbzPageFile(id, cbzPath, BAD[0]));
    }
    await assertClosed(mode);
  }

  // Covers and gallery thumbnails read straight from the archive.
  for (let round = 0; round < 10; round++) {
    const stream = await openCbzEntryStream(cbzPath, `p${String(BAD[0] + 1).padStart(2, '0')}.jpg`);
    await assert.rejects(new Promise((resolve, reject) => {
      stream.on('data', () => {});
      stream.on('end', resolve);
      stream.on('error', reject);
    }));
  }
  await assertClosed('thumbnails');

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('cbzDamagedData.test.js: ALL PASSED');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
