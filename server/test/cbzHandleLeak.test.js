/**
 * openCbzEntryStream must not leave the archive open once its stream is done.
 * On Windows an open handle stops the user renaming or moving the series
 * folder; everywhere else it slowly uses up file descriptors.
 *
 * Run with:  node test/cbzHandleLeak.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
const { openCbzEntryStream } = require('../src/scanner/chapterParser');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-cbzhandle-'));
const page = Buffer.from('page bytes '.repeat(400));

function makeCbz(name, corrupt) {
  const zip = new AdmZip();
  zip.addFile('001.jpg', page);
  const bytes = zip.toBuffer();
  if (corrupt) corrupt(bytes);
  const file = path.join(tmpRoot, name);
  fs.writeFileSync(file, bytes);
  return file;
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', c => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

async function assertAllClosed(label) {
  for (let i = 0; i < 100 && openFds.size > 0; i++) await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(openFds.size, 0, `${label}: archive left open`);
}

(async () => {
  const good = makeCbz('good.cbz');

  assert.ok((await readAll(await openCbzEntryStream(good, '001.jpg'))).equals(page));
  await assertAllClosed('read to the end');

  const copies = await Promise.all(Array.from({ length: 10 }, async () =>
    readAll(await openCbzEntryStream(good, '001.jpg'))));
  assert.ok(copies.every(c => c.equals(page)));
  await assertAllClosed('parallel reads');

  const abandoned = await openCbzEntryStream(good, '001.jpg');
  abandoned.on('error', () => {});
  abandoned.destroy();
  await assertAllClosed('destroyed early');

  // Data starts after the 30-byte local header and the entry name.
  const badData = makeCbz('bad-data.cbz', b => b.fill(0xff, 37, 47));
  await assert.rejects(async () => readAll(await openCbzEntryStream(badData, '001.jpg')));
  await assertAllClosed('corrupt page data');

  const badHeader = makeCbz('bad-header.cbz', b => b.writeUInt32LE(0, 0));
  await assert.rejects(openCbzEntryStream(badHeader, '001.jpg'));
  await assertAllClosed('corrupt local header');

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('cbzHandleLeak.test.js: ALL PASSED');
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
