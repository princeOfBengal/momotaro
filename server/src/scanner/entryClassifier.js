/**
 * Decides whether each file/folder in a series is a volume or a chapter.
 *
 * Most names say so outright ("v03", "Ch 12") and are taken at their word.
 * Two kinds of name don't:
 *
 *   - Bare numbers ("05.cbz", "Berserk 05.cbz"), which parseChapterInfo reads
 *     as chapter 5.
 *   - A volume plus a stray number ("Kaiju No. 8 v01.cbz"), which it reads as
 *     Vol 1 Ch 8.
 *
 * Page count settles those: a chapter runs to a few dozen pages, a collected
 * volume to well over a hundred.
 *
 * The verdict is stored in the existing columns — a volume has `volume` set
 * and `number` NULL — so sorting, statistics, gap detection, AniList sync and
 * offline copies all follow it with no extra flag.
 */

const { parseEntryName } = require('./chapterParser');
const { VOLUME_MIN_PAGES } = require('../utils');

// At or below this many pages per number, an entry is a chapter. Between here
// and VOLUME_MIN_PAGES the count alone isn't conclusive.
const CHAPTER_MAX_PAGES = 80;
// No series has this many volumes; a long bare-numbered entry numbered higher
// means a webtoon cut into many small images, so its folder is all chapters.
const MAX_PLAUSIBLE_VOLUME = 250;
// Same cap the name parser puts on volume ranges.
const MAX_VOLUME_SPAN = 50;

function pagesPerNumber(info, pages) {
  const covered = info.chapterEnd === null ? 1 : Math.floor(info.chapterEnd - info.chapter) + 1;
  return pages / covered;
}

/**
 * Classify every entry of one series folder.
 * `entries` = [{ name, pages }]; pass `pages: 0` when the count is unknown.
 *
 * Returns Map of name → { chapter, chapterEnd, volume, volumeEnd, inferred }.
 * `inferred` is true when the page count, not the name, made it a volume.
 */
function classifyEntries(entries) {
  const parsed = entries.map(({ name, pages }) => {
    const { bareChapter, ...info } = parseEntryName(name);
    return { name, info, bareChapter, perNumber: bareChapter ? pagesPerNumber(info, pages || 0) : 0 };
  });

  const bare = parsed.filter(p => p.bareChapter && p.info.volume === null);
  const long = bare.filter(p => p.perNumber >= VOLUME_MIN_PAGES);
  const short = bare.filter(p => p.perNumber > 0 && p.perNumber <= CHAPTER_MAX_PAGES);
  const slicedWebtoon = long.some(p => (p.info.chapterEnd ?? p.info.chapter) > MAX_PLAUSIBLE_VOLUME);
  // Inconclusive entries (in-between or unknown length) go with their siblings.
  const siblingsAreVolumes = long.length > short.length;

  const volumeKey = (info) => `${info.volume}|${info.volumeEnd}`;
  const volumeUses = new Map();
  for (const { info } of parsed) {
    if (info.volume !== null) volumeUses.set(volumeKey(info), (volumeUses.get(volumeKey(info)) || 0) + 1);
  }

  const out = new Map();
  for (const { name, info, bareChapter, perNumber } of parsed) {
    let result = { ...info, inferred: false };
    if (bareChapter && info.volume === null) {
      const isVolume = !slicedWebtoon
        && (info.chapterEnd ?? info.chapter) - info.chapter <= MAX_VOLUME_SPAN
        && (perNumber >= VOLUME_MIN_PAGES
          || (siblingsAreVolumes && (perNumber === 0 || perNumber > CHAPTER_MAX_PAGES)));
      if (isVolume) {
        result = { chapter: null, chapterEnd: null, volume: info.chapter, volumeEnd: info.chapterEnd, inferred: true };
      }
    } else if (bareChapter) {
      // Several entries sharing one volume are its chapters ("Vol 1 005",
      // "Vol 1 006"), so the number is real whatever the length.
      if (perNumber > CHAPTER_MAX_PAGES && volumeUses.get(volumeKey(info)) === 1) {
        result = { ...info, chapter: null, chapterEnd: null, inferred: true };
      }
    }
    out.set(name, result);
  }
  return out;
}

/**
 * Re-derive number/volume for every chapter row of a series from its names and
 * page counts, writing only rows that change. Returns how many did.
 */
function classifySeries(db, mangaId) {
  const rows = db.prepare(
    'SELECT id, folder_name, page_count, number, number_end, volume, volume_end FROM chapters WHERE manga_id = ?'
  ).all(mangaId);
  const verdicts = classifyEntries(rows.map(r => ({ name: r.folder_name, pages: r.page_count })));
  const update = db.prepare(
    'UPDATE chapters SET number = ?, number_end = ?, volume = ?, volume_end = ? WHERE id = ?'
  );
  let changed = 0;
  db.transaction(() => {
    for (const r of rows) {
      const v = verdicts.get(r.folder_name);
      if (r.number === v.chapter && r.number_end === v.chapterEnd
        && r.volume === v.volume && r.volume_end === v.volumeEnd) continue;
      update.run(v.chapter, v.chapterEnd, v.volume, v.volumeEnd, r.id);
      changed++;
    }
  })();
  return changed;
}

module.exports = { classifyEntries, classifySeries };
