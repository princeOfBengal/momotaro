const chokidar = require('chokidar');
const path = require('path');
const fs = require('fs');
const config = require('../config');
const { getDb } = require('../db/database');
const { scanMangaDirectory, getScanStatus } = require('../scanner/libraryScanner');
const { detectChapterType } = require('../scanner/chapterParser');

// Changes are found in three ways, so that cost follows how many series are
// active rather than how many the library holds:
//   - chokidar at depth 0 on each library root sees series folders appear.
//   - A native fs.watch on each *active* series folder (gained a chapter, or
//     was added, within WATCH_ACTIVE_DAYS; capped at WATCH_MAX_SERIES) sees its
//     chapters change live. chokidar at depth 1 would instead put a watch on
//     every chapter file of every series.
//   - A periodic sweep stats every series folder once, since adding an entry to
//     a folder changes its mtime. This finds dormant series that resume,
//     changes made while the server was stopped, and changes on mounts that
//     accept a watch but never deliver events (NFS/SMB, some Docker mounts).

// Entries that are never chapters. Metadata exports, download temp files and
// half-written archives land in series folders and shouldn't trigger a scan.
const NON_CHAPTER_EXTS = new Set([
  '.json', '.xml', '.txt', '.tmp', '.partial', '.jpg', '.jpeg', '.png', '.webp',
]);

// How long to wait after the last event for a manga before acting.
const DEBOUNCE_MS = 3000;

// Stabilization poll. Events only announce that a copy has started: a new
// series or chapter folder appears while its contents are still streaming in.
// So once the debounce fires we poll a signature of the folder and wait until
// it holds steady across one interval before scanning. A 50-chapter drop then
// finishes copying before it's indexed, without the user pressing Rescan.
const STABLE_POLL_MS = 2000;
const STABLE_MAX_WAIT_MS = 300000; // give very large copies up to 5 minutes to settle

const FIRST_SWEEP_DELAY_MS = 60 * 1000; // after the startup scan has begun
const SWEEP_RETRY_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// libraryId -> { library, watcher, series: Map<mangaPath, FSWatcher>,
//                mtimes: Map<mangaPath, folder mtime last found in sync with the DB> }
const watchers = new Map();
// Debounce map: mangaPath -> timer
const pending = new Map();
// Entry names that changed since the last scan: mangaPath -> Set, or null when
// anything in the folder may have.
const changed = new Map();
// Manga folders with a scan currently in flight, so overlapping events don't
// kick off two concurrent scans of the same folder.
const scanning = new Set();
// Folders being rewritten by the server itself: mangaPath -> hold count.
const suspended = new Map();
// Scans run one at a time, so files dropped into many series at once don't
// saturate the disk or starve requests.
let scanQueue = Promise.resolve();

let maintenanceTimer = null;
let retryTimer = null;
let sweeping = false;
let limitWarned = false;

/**
 * Hold off watcher scans of a folder while the server is rewriting it, so a
 * half-renamed folder is never indexed. Returns the release function; events
 * that arrive meanwhile are scanned after release.
 */
function suspendWatch(mangaPath) {
  suspended.set(mangaPath, (suspended.get(mangaPath) || 0) + 1);
  return () => {
    const left = suspended.get(mangaPath) - 1;
    if (left > 0) suspended.set(mangaPath, left);
    else suspended.delete(mangaPath);
  };
}

function isChapter(mangaPath, name) {
  try { return detectChapterType(path.join(mangaPath, name)) !== null; } catch { return false; }
}

/** False for a folder that is gone, unreadable, or holds no chapters. */
function hasChapters(mangaPath) {
  try {
    return fs.readdirSync(mangaPath).some(name => isChapter(mangaPath, name));
  } catch {
    return false;
  }
}

/** Whether a change to `name` inside a series folder can affect its chapters. */
function mayBeChapter(mangaPath, name) {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.cbz' || ext === '.zip') return true;
  try {
    return fs.statSync(path.join(mangaPath, name)).isDirectory();
  } catch {
    return !NON_CHAPTER_EXTS.has(ext); // removed, possibly a chapter folder
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Fingerprint of a manga folder used to detect when an in-progress copy has
 * finished: entry count, total size and newest mtime. Every direct entry is
 * included, but only chapter folders in `names` are walked (all of them when
 * null) — a long series can hold tens of thousands of page images. Async so
 * slow disks don't block request handling.
 */
async function folderSignature(mangaPath, names) {
  let count = 0;
  let size = 0;
  let maxMtime = 0;
  const stack = [mangaPath];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      let stat;
      try {
        stat = await fs.promises.stat(full);
      } catch {
        continue;
      }
      count++;
      if (stat.mtimeMs > maxMtime) maxMtime = stat.mtimeMs;
      if (!stat.isDirectory()) size += stat.size;
      else if (current !== mangaPath || !names || names.has(entry.name)) stack.push(full);
    }
  }
  return `${count}:${size}:${maxMtime}`;
}

/** Wait for a manga folder to stop changing, then rescan it. */
async function scanWhenStable(mangaPath, library) {
  const startedAt = Date.now();
  let previous = await folderSignature(mangaPath, changed.get(mangaPath));
  while (Date.now() - startedAt < STABLE_MAX_WAIT_MS) {
    await sleep(STABLE_POLL_MS);
    const current = await folderSignature(mangaPath, changed.get(mangaPath));
    if (current === previous) break; // settled
    previous = current;
  }

  const scan = scanQueue.then(async () => {
    // The library may have been removed, or pointed at another path, while we
    // waited. Don't resurrect rows for a folder that's no longer in it.
    const entry = watchers.get(library.id);
    if (entry?.library !== library) return;
    // An optimize run started meanwhile: go round again once it's done.
    if (suspended.has(mangaPath)) { arm(mangaPath, library); return; }
    changed.delete(mangaPath);
    // Scanning a folder with no chapters deletes the series along with its
    // reading progress. That's left to a manual scan: here it's as likely that
    // the files are mid-replacement, or the folder is being moved or deleted.
    if (!hasChapters(mangaPath)) return;
    await scanMangaDirectory(mangaPath, path.basename(mangaPath), library.id, { source: 'watcher' });
    // It just changed, so follow it live from here on.
    if (watchers.get(library.id) === entry) watchSeries(entry, mangaPath);
  });
  scanQueue = scan.catch(() => {});
  await scan;
}

function triggerScan(mangaPath, library) {
  // Already being scanned or rewritten — re-arm the debounce so whatever
  // changed is picked up afterwards.
  if (scanning.has(mangaPath) || suspended.has(mangaPath)) {
    arm(mangaPath, library);
    return;
  }
  const folder = path.basename(mangaPath);
  scanning.add(mangaPath);
  console.log(`[Watcher] Change in library "${library.name}": ${folder} — rescanning folder`);
  scanWhenStable(mangaPath, library)
    .catch(err => console.error(`[Watcher] Scan error for ${folder}:`, err.message))
    .finally(() => scanning.delete(mangaPath));
}

function arm(mangaPath, library) {
  clearTimeout(pending.get(mangaPath));
  pending.set(mangaPath, setTimeout(() => {
    pending.delete(mangaPath);
    triggerScan(mangaPath, library);
  }, DEBOUNCE_MS));
}

/** Queue a rescan. `names` lists the changed entries; omit if unknown. */
function scheduleScan(mangaPath, library, names) {
  if (!names) changed.set(mangaPath, null);
  else if (!changed.has(mangaPath)) changed.set(mangaPath, new Set(names));
  else names.forEach(n => changed.get(mangaPath)?.add(n));
  arm(mangaPath, library);
}

// ── Live watches on active series ───────────────────────────────────────────

function unwatchSeries(entry, mangaPath) {
  entry.series.get(mangaPath)?.close();
  entry.series.delete(mangaPath);
}

/** Returns false once the OS or WATCH_MAX_SERIES allows no more watches. */
function watchSeries(entry, mangaPath) {
  if (!entry || entry.series.has(mangaPath)) return true;
  let total = 0;
  for (const e of watchers.values()) total += e.series.size;
  if (total >= config.WATCH_MAX_SERIES) return false;
  try {
    const w = fs.watch(mangaPath, (_event, name) => {
      if (!name) scheduleScan(mangaPath, entry.library); // platform omitted it
      else if (mayBeChapter(mangaPath, name)) scheduleScan(mangaPath, entry.library, [name]);
    });
    // Windows reports a deleted watched folder as an error.
    w.on('error', () => unwatchSeries(entry, mangaPath));
    entry.series.set(mangaPath, w);
  } catch (err) {
    if (err.code === 'ENOSPC' || err.code === 'EMFILE') {
      if (!limitWarned) {
        limitWarned = true;
        console.warn(
          `[Watcher] The system allows no more file watches (${err.code}); remaining series rely on the ` +
          'periodic sweep. Raise fs.inotify.max_user_watches / max_user_instances, or lower WATCH_MAX_SERIES.'
        );
      }
      return false;
    }
    if (err.code !== 'ENOENT') console.warn(`[Watcher] Cannot watch ${mangaPath}: ${err.message}`);
  }
  return true;
}

/** Match the live watches to the series that are currently active. */
function refreshSeriesWatches() {
  const cutoff = config.WATCH_ACTIVE_DAYS > 0
    ? Math.floor(Date.now() / 1000) - config.WATCH_ACTIVE_DAYS * 86400
    : 0;
  const active = getDb().prepare(`
    SELECT path, library_id, MAX(created_at, COALESCE(chapters_added_at, 0)) AS active_at
    FROM manga
    WHERE library_id IS NOT NULL AND active_at >= ?
    ORDER BY active_at DESC
    LIMIT ?
  `).all(cutoff, config.WATCH_MAX_SERIES);

  const wanted = new Set(active.map(m => m.path));
  for (const entry of watchers.values()) {
    for (const mangaPath of [...entry.series.keys()]) {
      if (!wanted.has(mangaPath)) unwatchSeries(entry, mangaPath);
    }
  }
  for (const m of active) {
    if (!watchSeries(watchers.get(m.library_id), m.path)) break;
  }
}

// ── Periodic sweep ────────────────────────────────────────────────

/** Chapter entries that differ between disk and the DB. */
async function changedChapters(mangaPath, mangaId) {
  const onDisk = new Set(await fs.promises.readdir(mangaPath));
  const indexed = new Set(mangaId
    ? getDb().prepare('SELECT folder_name FROM chapters WHERE manga_id = ?').pluck().all(mangaId)
    : []);
  return [
    ...[...indexed].filter(name => !onDisk.has(name)),
    ...[...onDisk].filter(name => !indexed.has(name) && isChapter(mangaPath, name)),
  ];
}

async function sweepLibrary(entry) {
  const { library } = entry;
  // `updated_at` is bumped by every scan but also by metadata edits, so the
  // newest chapter row bounds when the folder was last known to be indexed.
  const rows = new Map(getDb().prepare(`
    SELECT id, path, MIN(updated_at, COALESCE(
      (SELECT MAX(created_at) FROM chapters WHERE manga_id = manga.id), 0
    )) AS indexed_at
    FROM manga WHERE library_id = ?
  `).all(library.id).map(m => [m.path, m]));

  for (const dirent of await fs.promises.readdir(library.path, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    if (watchers.get(library.id) !== entry || getScanStatus().running) return;
    const mangaPath = path.join(library.path, dirent.name);
    if (suspended.has(mangaPath) || pending.has(mangaPath) || scanning.has(mangaPath)) continue;
    try {
      const { mtimeMs } = await fs.promises.stat(mangaPath);
      if (entry.mtimes.get(mangaPath) === mtimeMs) continue;
      const row = rows.get(mangaPath);
      if (entry.mtimes.has(mangaPath) || !row || mtimeMs / 1000 >= row.indexed_at) {
        // Metadata exports touch the folder too; only a chapter change counts.
        const names = await changedChapters(mangaPath, row?.id);
        if (names.length > 0 && hasChapters(mangaPath)) {
          // Not recorded as in sync until a later sweep confirms the scan took.
          scheduleScan(mangaPath, library, names);
          continue;
        }
      }
      entry.mtimes.set(mangaPath, mtimeMs);
    } catch { /* folder went away or is unreadable — next sweep retries */ }
  }
}

async function runMaintenance({ sweep }) {
  if (sweeping) return;
  // Don't compete with a library scan; come back once it's over.
  const retryLater = () => {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => runMaintenance({ sweep }), SWEEP_RETRY_MS).unref();
  };
  if (getScanStatus().running) { retryLater(); return; }
  sweeping = true;
  try {
    refreshSeriesWatches();
    if (sweep) {
      for (const entry of [...watchers.values()]) {
        await sweepLibrary(entry).catch(err =>
          console.warn(`[Watcher] Sweep of "${entry.library.name}" failed: ${err.message}`));
      }
      if (getScanStatus().running) retryLater(); // cut short by a scan
    }
  } catch (err) {
    console.warn(`[Watcher] Maintenance failed: ${err.message}`);
  } finally {
    sweeping = false;
  }
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Start file watchers for an array of library objects.
 * @param {{ id: number, name: string, path: string }[]} libraries
 */
function startWatcher(libraries) {
  for (const library of libraries) {
    addLibraryWatch(library);
  }
  if (maintenanceTimer) return;
  const sweep = config.WATCH_SWEEP_INTERVAL_MS > 0;
  // SCAN_ON_STARTUP=false asks for no library I/O at boot.
  if (sweep && config.SCAN_ON_STARTUP) {
    setTimeout(() => runMaintenance({ sweep }), config.SCAN_STARTUP_DELAY_MS + FIRST_SWEEP_DELAY_MS).unref();
  }
  maintenanceTimer = setInterval(
    () => runMaintenance({ sweep }),
    sweep ? config.WATCH_SWEEP_INTERVAL_MS : HOUR_MS,
  ).unref();
}

/**
 * Begin watching a single library path.
 * Safe to call multiple times — skips if already watching.
 * @param {{ id: number, name: string, path: string }} library
 */
function addLibraryWatch(library) {
  if (watchers.has(library.id)) return;

  const watcher = chokidar.watch(library.path, {
    depth: 0,
    ignoreInitial: true,
  });
  const entry = { library, watcher, series: new Map(), mtimes: new Map() };

  // Series folder for a direct child of the library root, in the same form the
  // scanner stores it; null for the root itself.
  const seriesPath = dirPath => {
    const rel = path.relative(library.path, dirPath);
    return rel && !rel.includes(path.sep) ? path.join(library.path, rel) : null;
  };
  watcher.on('addDir', dirPath => {
    const mangaPath = seriesPath(dirPath);
    if (!mangaPath) return;
    unwatchSeries(entry, mangaPath); // a folder recreated under the same name
    watchSeries(entry, mangaPath);
    scheduleScan(mangaPath, library);
  });
  watcher.on('unlinkDir', dirPath => {
    const mangaPath = seriesPath(dirPath);
    if (mangaPath) unwatchSeries(entry, mangaPath);
  });
  watcher.on('error', err => console.error(`[Watcher] Error (${library.name}):`, err));

  watchers.set(library.id, entry);
  refreshSeriesWatches();
  console.log(`[Watcher] Watching library "${library.name}": ${library.path} (${entry.series.size} active series)`);
}

/**
 * Stop watching a library and clean up its watcher.
 * @param {number} libraryId
 */
async function removeLibraryWatch(libraryId) {
  const entry = watchers.get(libraryId);
  if (!entry) return;
  watchers.delete(libraryId);
  await entry.watcher.close(); // first, so it can't add series watches back
  for (const mangaPath of [...entry.series.keys()]) unwatchSeries(entry, mangaPath);

  // Cancel any debounce timers still pending for folders under this library so
  // a late-firing timer can't kick off a scan (and re-create rows) for a
  // library that's just been removed. An already-running scanWhenStable can't
  // be cancelled, but it checks `watchers` before scanning.
  for (const [mangaPath, timer] of pending) {
    if (path.dirname(mangaPath) === path.dirname(path.join(entry.library.path, 'x'))) {
      clearTimeout(timer);
      pending.delete(mangaPath);
      changed.delete(mangaPath);
    }
  }
}

module.exports = { startWatcher, addLibraryWatch, removeLibraryWatch, suspendWatch, runMaintenance };
