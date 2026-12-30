/**
 * LOG_LEVEL filtering, the extraction warnings, and the crash report. Each case
 * runs in its own process because the level is read once at startup and the
 * crash report has to see a real crash.
 *
 * Run with:  node test/logging.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momotaro-logging-'));
const AdmZip = require('adm-zip');
const sharp = require('sharp');

let run = 0;
function runChild(body, env = {}) {
  const cacheDir = path.join(tmpRoot, `cache-${run++}`);
  fs.mkdirSync(cacheDir);
  const script = `
    const fs = require('fs'), path = require('path');
    const logger = require('./src/logger');
    logger.install();
    require('./src/crashReport').install();
    const cbzCache = require('./src/scanner/cbzCache');
    const cbz = process.env.TEST_CBZ;
    (async () => { ${body} })();
  `;
  const childEnv = { ...process.env, CBZ_CACHE_DIR: cacheDir, CBZ_FAST_PREFIX: '2', ...env };
  if (!('LOG_LEVEL' in env)) delete childEnv.LOG_LEVEL;
  const res = spawnSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'), env: childEnv, encoding: 'utf8', timeout: 60000,
  });
  return { status: res.status, out: res.stdout + res.stderr };
}

async function makeCbz(name, pageCount, badPage) {
  const jpeg = await sharp({
    create: { width: 50, height: 70, channels: 3, background: { r: 10, g: 20, b: 30 } },
  }).jpeg().toBuffer();
  const zip = new AdmZip();
  for (let i = 0; i < pageCount; i++) {
    zip.addFile(`page_${String(i + 1).padStart(3, '0')}.jpg`, i === badPage ? Buffer.from('not an image') : jpeg);
  }
  const file = path.join(tmpRoot, name);
  zip.writeZip(file);
  return file;
}

const count = (out, text) => out.split(text).length - 1;

(async () => {
  const good = await makeCbz('good.cbz', 12);
  const badImage = await makeCbz('bad-image.cbz', 12, 7);

  // ── Levels ──
  const levels = "console.log('L-info'); console.warn('L-warn'); console.error('L-error'); logger.debug('L-debug');" +
    "console.warn('BUFFER ' + logger.getEntries().map(e => e.level).join());";
  const seen = (env) => {
    const { out } = runChild(levels, env);
    return { out, shown: ['debug', 'info', 'warn', 'error'].filter(l => out.includes(`L-${l}`)).join() };
  };
  assert.strictEqual(seen().shown, 'info,warn,error', 'debug is off by default');
  assert.ok(seen().out.includes('BUFFER info,warn,error'));
  const debugRun = seen({ LOG_LEVEL: 'DEBUG' });
  assert.strictEqual(debugRun.shown, 'debug,info,warn,error');
  assert.ok(debugRun.out.includes('BUFFER info,warn,error,debug'));
  assert.strictEqual(seen({ LOG_LEVEL: 'warn' }).shown, 'warn,error');
  const typo = seen({ LOG_LEVEL: 'verbos' });
  assert.strictEqual(typo.shown, 'info,warn,error');
  assert.ok(typo.out.includes('Unknown LOG_LEVEL "verbos"'));

  // ── A healthy chapter: silent by default, timings at debug ──
  const open = "await cbzCache.ensureChapterExtracted(7, cbz, { mode: 'fast' });" +
    "await cbzCache.ensureChapterExtracted(7, cbz, { mode: 'full' });";
  assert.strictEqual(runChild(open, { TEST_CBZ: good }).out.trim(), '');
  const timed = runChild(open, { TEST_CBZ: good, LOG_LEVEL: 'debug' }).out;
  assert.ok(/Prepared chapter 7 .*2 of 12 pages extracted in \d+ ms/.test(timed), timed);
  assert.ok(/Finished extracting chapter 7 .* in \d+ ms/.test(timed), timed);

  // ── Pages that can't be measured: one line per chapter ──
  const unmeasured = runChild(open, { TEST_CBZ: badImage }).out;
  assert.ok(unmeasured.includes('1 of 12 pages of chapter 7 '), unmeasured);
  assert.strictEqual(count(unmeasured, 'could not be measured'), 1);

  // ── Pages that can't be extracted: named, and capped with a total ──
  const blocked = `
    const { dir } = await cbzCache.ensureChapterExtracted(7, cbz, { mode: 'fast' });
    for (let i = 3; i <= 12; i++) {
      try { fs.mkdirSync(path.join(dir, String(i).padStart(4, '0') + '.jpg.tmp')); } catch {}
    }
    await cbzCache.ensureChapterExtracted(7, cbz, { mode: 'full' });`;
  const failed = runChild(blocked, { TEST_CBZ: good }).out;
  assert.ok(/Page \d+ \("page_\d+\.jpg"\) of chapter 7 \(.*good\.cbz\) failed to extract: E/.test(failed), failed);
  assert.strictEqual(count(failed, 'failed to extract: '), 5, failed);
  assert.ok(/ of 12 pages of chapter 7 .* failed to extract/.test(failed), failed);

  // ── A chapter deleted mid-extraction is not a failure ──
  const cancelled = runChild(`
    await cbzCache.ensureChapterExtracted(7, cbz, { mode: 'fast' });
    cbzCache.cancelChapter(7);
    await new Promise(r => setTimeout(r, 300));`, { TEST_CBZ: good });
  assert.strictEqual(cancelled.out.trim(), '');
  assert.strictEqual(cancelled.status, 0);

  // ── Crash: names the chapter, keeps the stack trace, still exits ──
  const crash = runChild(`
    cbzCache.ensureChapterExtracted(7, cbz, { mode: 'fast' }).catch(() => {});
    const t = setInterval(() => {
      if (cbzCache.activeExtractions().length) { clearInterval(t); throw new TypeError('boom'); }
    }, 0);`, { TEST_CBZ: good });
  assert.ok(/\[Crash\] uncaughtException: boom\. Chapters being extracted: chapter 7 \(.*good\.cbz\), \d+\/\d+ pages done/.test(crash.out), crash.out);
  assert.ok(/TypeError: boom\s+at /.test(crash.out), 'stack trace still printed');
  assert.notStrictEqual(crash.status, 0, 'process must still exit');

  const rejection = runChild("Promise.reject(new Error('lost'));");
  assert.ok(rejection.out.includes('[Crash] unhandledRejection: lost. No chapters were being extracted.'), rejection.out);
  assert.notStrictEqual(rejection.status, 0);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('logging.test.js: ALL PASSED');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
