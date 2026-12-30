const fs = require('fs');

// Suffix for a CBZ being written; renamed onto the real name only once the
// whole archive is on disk. Not a chapter extension, so the scanner ignores it.
const PARTIAL_SUFFIX = '.partial';

/**
 * Write `zip` to `destCbzPath` without ever leaving a truncated archive under
 * the real name: build the buffer, write it to "<dest><suffix>", check the
 * size, then rename onto the destination (atomic within one volume). Any
 * failure removes the partial file and throws.
 *
 * Deliberately not adm-zip's writeZip: it ignores a short write, so a full disk
 * leaves a truncated .cbz, and it returns without throwing when it can't write
 * (e.g. the target is a directory) — a caller converting a chapter folder would
 * then delete the folder with no archive written.
 */
function writeZipSafely(zip, destCbzPath, suffix = PARTIAL_SUFFIX) {
  const tmp = destCbzPath + suffix;
  try {
    const buf = zip.toBuffer();
    if (!buf || buf.length === 0) throw new Error('Archive came out empty');
    fs.writeFileSync(tmp, buf);
    if (fs.statSync(tmp).size !== buf.length) throw new Error('Archive was not fully written');
    fs.renameSync(tmp, destCbzPath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

module.exports = { writeZipSafely, PARTIAL_SUFFIX };
