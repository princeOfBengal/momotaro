/**
 * Turning a folder name into provider searches, and deciding which of the
 * returned entries (if any) really is that series. Shared by every metadata
 * source so they all see the same search strings and accept/reject rules.
 */

const TAG_WORDS = [
  'Digital', 'Physical', 'Scan', 'Scans', 'Scanned',
  'HQ', 'HD', 'SD', 'Hi[- ]?Res', 'Hi[- ]?Quality', 'High[- ]?Quality',
  'LQ', 'Low[- ]?Quality',
  'Raw', 'Raws',
  'Official', 'Unofficial', 'Fan[- ]?made',
  'Complete', 'Completed', 'Ongoing', 'Finished',
  'Omnibus', 'Collected', 'Collection', 'Compilation', 'Box[- ]?set',
  'Uncensored', 'Censored',
  'WebRip', 'Web[- ]?Rip', 'Web[- ]?dl',
  '(?:\\S+ )?Edition', 'Deluxe',
  'Fix', 'Fixed', 'Repack', 'Reupload', 'Re[- ]?scan',
  'eng', 'English', 'ESP', 'Spanish', 'JPN', 'Japanese',
];
// Trailing position only: release tags follow the title, while the same words
// inside or in front of it are part of the name ("Raw Hero").
const TRAILING_TAG_RE = new RegExp(`\\s+(?:${TAG_WORDS.join('|')})$`, 'i');

function stripBrackets(s) {
  // Repeated so nested brackets collapse: "[[HQ]] Title" → "Title".
  let prev;
  do {
    prev = s;
    s = s
      .replace(/\{[^{}]*\}/g, ' ')
      .replace(/\[[^\[\]]*\]/g, ' ')
      .replace(/\([^()]*\)/g, ' ');
  } while (s !== prev);
  return s;
}

function stripReleaseMarkers(s, { keepTags = false } = {}) {
  // "Vol.01", "Volume 3", "Volumes 1-10", "v01", "v01-05", "v.1".
  s = s.replace(/\b(?:vol(?:ume)?s?|v)\.?\s*\d+(?:[-–.]\d+)?\b/gi, ' ');
  // "Ch.01", "Chapter 03", "Chapters 1-50", "c05", "c.05".
  s = s.replace(/\b(?:ch(?:apter)?s?|c)\.?\s*\d+(?:[-–.]\d+)?\b/gi, ' ');
  // Year ranges only: a lone year can be part of the title ("2001 Nights").
  s = s.replace(/\b(?:19|20)\d{2}\s*[-–]\s*(?:19|20)\d{2}\b/g, ' ');

  // Bare chapter range at the end ("Naruto 001-700").
  s = s.replace(/\s\d{2,}\s*[-–]\s*\d{2,}\s*$/, ' ');

  // Hyphens inside a word belong to the title ("Takagi-san") and some providers
  // rank it badly without them.
  s = s.replace(/(^|\s)[-–—]+|[-–—]+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, '');

  if (keepTags) return s.trim();

  let prev;
  do {
    prev = s;
    s = s.replace(TRAILING_TAG_RE, '');
  } while (s !== prev);
  return s.trim();
}

/**
 * Restore spaces in names that use another separator. Underscores also have to
 * go first because they count as word characters, so "Title_v01" would hide the
 * volume marker from the \b-anchored patterns.
 */
function withSpaces(title) {
  const s = String(title || '').replace(/_/g, ' ');
  // "vinland-saga", "One.Piece.v01-05" — but not between digits, where it
  // marks a range or a decimal.
  return /\s/.test(s.trim()) ? s : s.replace(/(?<!\d)[-.]|[-.](?!\d)/g, ' ');
}

/**
 * Strip release-group / scanner / archive cruft from a folder name.
 *
 *   "Fruits Basket Another (2018-2022) (Digital) (1r0n)" → "Fruits Basket Another"
 *
 * Never returns an empty string for a non-empty input: when the whole title is
 * bracketed ("[Oshi no Ko] v01") the first bracket group is used instead.
 */
function cleanSearchTitle(title) {
  const raw = withSpaces(title);

  const cleaned = stripReleaseMarkers(stripBrackets(raw));
  if (cleaned) return cleaned;

  const group = /[\[({]+([^\[\](){}]+)[\])}]/.exec(raw);
  return (group && stripReleaseMarkers(group[1])) || raw.trim();
}

/** Cut to `maxLength` characters without splitting a word where possible. */
function truncateAtWord(s, maxLength) {
  if (s.length <= maxLength) return s;
  const cut = s.slice(0, maxLength + 1);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut.slice(0, maxLength)).trim();
}

// Providers match on every word, so one stray word in a long folder name can
// return nothing. Progressively shorter prefixes are tried until one matches.
const SHORTENED_WORD_COUNTS = [8, 4];
const MIN_SHORTENED_LENGTH = 3;

/**
 * Ordered search strings to try for a folder name: the full cleaned title, then
 * its first few words. Each is capped at the provider's `maxLength`.
 */
function buildSearchQueries(rawTitle, maxLength = Infinity) {
  const full = cleanSearchTitle(rawTitle);
  if (!full) return [];

  const words = full.split(' ');
  const shortened = SHORTENED_WORD_COUNTS
    .filter(n => words.length > n)
    .map(n => words.slice(0, n).join(' '))
    .filter(q => q.length >= MIN_SHORTENED_LENGTH);

  return [...new Set([full, ...shortened].map(q => truncateAtWord(q, maxLength)))];
}

const ARTICLES = new Set(['a', 'an', 'the']);

/** Lower-cased, accent-free words, ignoring articles unless nothing else is left. */
function tokens(s) {
  const all = String(s || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .replace(/&/g, ' and ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const words = all.filter(t => !ARTICLES.has(t));
  return words.length > 0 ? words : all;
}

/** Dice coefficient over character pairs, 0–1. Tolerates spacing and typos. */
function similarity(aTokens, bTokens) {
  const a = aTokens.join('');
  const b = bTokens.join('');
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;

  const pairs = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const p = a.slice(i, i + 2);
    pairs.set(p, (pairs.get(p) || 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const p = b.slice(i, i + 2);
    const left = pairs.get(p) || 0;
    if (left > 0) {
      shared++;
      pairs.set(p, left - 1);
    }
  }
  return (2 * shared) / (a.length + b.length - 2);
}

// Same words, different spelling or spacing ("Berzerk").
const MIN_SPELLING_SIMILARITY = 0.85;
// One title is the other plus extra words. In a short title those words name a
// different series ("Gantz 2", "Tokyo Ghoul re"); after a long one they are
// usually leftovers from the folder name, or the folder name was cut short.
const MIN_WORDS_FOR_EXTRAS = 5;
const MIN_EXTRAS_SIMILARITY = 0.8;

const digitsOf = words => (words.join(' ').match(/\d+/g) || []).join(' ');
const isSubset = (small, large) => { const set = new Set(large); return small.every(w => set.has(w)); };

/** How well a provider title fits the wanted words (0–1), or null to reject. */
function scoreTitle(wanted, title) {
  const have = tokens(title);
  const score = similarity(wanted, have);
  if (score === 1) return 1;

  // "Frieren" is a common short form of "Frieren: Beyond Journey's End".
  const main = tokens(String(title || '').split(/\s*[:~〜—]\s*|\s[-–]\s/)[0]);
  if (similarity(wanted, main) === 1) return score;

  if (isSubset(wanted, have)) {
    return wanted.length >= MIN_WORDS_FOR_EXTRAS ? score : null;
  }
  if (isSubset(have, wanted)) {
    return have.length >= MIN_WORDS_FOR_EXTRAS && score >= MIN_EXTRAS_SIMILARITY ? score : null;
  }
  return score >= MIN_SPELLING_SIMILARITY && digitsOf(wanted) === digitsOf(have) ? score : null;
}

// Ranking only: a synonym hit loses to an equal hit on the entry's own title,
// and a prose novel loses to the manga of the same name.
const SYNONYM_WEIGHT = 0.95;
const NON_MANGA_PENALTY = 0.1;

/**
 * Pick the candidate that is the series named by `rawTitle`, or null when none
 * is close enough. A wrong match overwrites the displayed title and cover, so
 * leaving a manga unmatched is the safer failure.
 *
 * See `scoreTitle` for what counts as close enough.
 *
 * candidates: [{ titles: [], synonyms: [], notManga: bool, ... }]
 */
function pickBestMatch(rawTitle, candidates) {
  // Also compare with trailing tags kept, for series that end in one of those
  // words ("Junji Ito Collection").
  const wantedForms = [
    tokens(cleanSearchTitle(rawTitle)),
    tokens(stripReleaseMarkers(stripBrackets(withSpaces(rawTitle)), { keepTags: true })),
  ].filter(form => form.length > 0);

  let best = null;
  let bestRank = -Infinity;
  for (const candidate of candidates) {
    let rank = -Infinity;
    const consider = (title, weight) => {
      for (const wanted of wantedForms) {
        const score = scoreTitle(wanted, title);
        if (score !== null) rank = Math.max(rank, score * weight);
      }
    };
    for (const t of candidate.titles || [])   consider(t, 1);
    for (const t of candidate.synonyms || []) consider(t, SYNONYM_WEIGHT);
    if (candidate.notManga) rank -= NON_MANGA_PENALTY;

    // Strict comparison keeps the provider's own relevance order on ties.
    if (rank > bestRank) {
      best = candidate;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Search a provider for `rawTitle`, shortening the query until something
 * matches. `search(query)` resolves to candidates; `beforeRetry` lets the
 * caller pace the extra requests.
 */
async function findMatch(rawTitle, search, { maxLength, beforeRetry } = {}) {
  const queries = buildSearchQueries(rawTitle, maxLength);
  for (let i = 0; i < queries.length; i++) {
    if (i > 0 && beforeRetry) await beforeRetry();
    const match = pickBestMatch(rawTitle, await search(queries[i]));
    if (match) return match;
  }
  return null;
}

module.exports = { cleanSearchTitle, buildSearchQueries, pickBestMatch, findMatch };
