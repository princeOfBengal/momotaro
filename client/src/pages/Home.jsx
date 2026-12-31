import React, { useEffect, useMemo, useRef, useState, useCallback, lazy, Suspense, memo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, isOfflineNow } from '../api/client';
import Ribbon from '../components/Ribbon';
import AppSidebar from '../components/AppSidebar';
import { useUserPref } from '../context/PreferencesContext';
import { useLibraryNames } from '../hooks/useLibraryNames';
import { useAutoRecover } from '../hooks/useAutoRecover';
import { useRefreshOnChange } from '../hooks/useRefreshOnChange';
import { isTransientError } from '../utils/recovery';
// MangaCard is also statically imported by Library, so it lives in the main
// chunk regardless — no benefit to lazy-loading it here.
import MangaCard from '../components/MangaCard';
import LibraryLabel from '../components/LibraryLabel';
import { fmtSpan, withExtraLabel } from '../utils/format';
import { shuffleWithSeed } from '../utils/shuffle';
import { reconcileRibbonOrder } from '../utils/ribbonOrder';
import './Library.css';
import './Home.css';

// Only used below the fold (after every other ribbon). Lazy split keeps the
// initial Home bundle smaller; ArtGalleryRibbon's CSS animation is also
// expensive enough to be worth deferring.
const ArtGalleryRibbon = lazy(() => import('../components/ArtGalleryRibbon'));

// localStorage keys for the per-device transient rotation state. Everything
// else has moved to user_preferences (see PreferencesContext); these two
// stay local because they're shuffle bookkeeping that should differ across
// devices on purpose.
const LS_LAST_REFRESH   = 'home_discover_last_refresh';
const LS_SEED           = 'home_discover_seed';

const GALLERY_ORDER_VALUES  = ['chronological', 'random'];
const DEFAULT_GALLERY_ORDER = 'chronological';

const DEFAULT_DISCOVER_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily
const DEFAULT_DISCOVER_VISIBLE     = 15;
const GENRE_VISIBLE_COUNT          = 15;
const DEFAULT_GENRE_MIN_SCORE      = 7;

// Default ribbon order — kept in sync with Settings → Homepage Settings
// (DEFAULT_RIBBON_ORDER over there). When no pref is set or an unknown id
// appears, Home reconciles against this canonical list.
const DEFAULT_RIBBON_ORDER = [
  { id: 'continue', visible: true },
  { id: 'recent',   visible: true },
  { id: 'updated',  visible: true },
  { id: 'discover', visible: true },
  { id: 'gallery',  visible: true },
  { id: 'genres',   visible: true },
];

// Cover dimensions reserved at layout time so the browser doesn't reflow as
// images stream in. Matches the actual rendered size on desktop and is a
// single hint — CSS responsive rules still control the painted width.
const COVER_W = 140;
const COVER_H = 210;

// mulberry32 / shuffleWithSeed live in ../utils/shuffle (shared with
// MangaDetail). The Discover shuffle stays stable for an entire refresh window
// because the seed only changes when the cadence elapses (see resolveDiscoverSeed).

// FNV-1a 32-bit string hash. Used to derive a stable per-genre offset for the
// Top Manga ribbons so each genre rotates independently from `discoverSeed`
// (same cadence — different ordering, so the genres don't all happen to
// promote the same indexed positions in their respective candidate pools).
function hashStr32(s) {
  let h = 2166136261 | 0;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

// Compose the Discover ribbon's empty-state message. Distinguishes "your
// filters are too aggressive" from "you haven't read anything yet" so the
// user knows whether to loosen Settings or just keep reading. Returns null
// to suppress the message when the ribbon has tiles to show.
function discoverEmptyMessage(data, filters) {
  if (!data) return null;
  if (data.discover_candidates.length > 0) return null;
  const {
    discoverMinScore, excludedGenres, minMatchCount,
    discoverLibIds, skipBookmarked, favGenresMode, favGenresManual,
  } = filters;
  const anyFilterActive =
    (discoverMinScore && discoverMinScore > 0) ||
    (Array.isArray(excludedGenres) && excludedGenres.length > 0) ||
    (minMatchCount && minMatchCount > 1) ||
    (Array.isArray(discoverLibIds) && discoverLibIds.length > 0) ||
    skipBookmarked ||
    (favGenresMode === 'manual' && Array.isArray(favGenresManual) && favGenresManual.length > 0);
  if (anyFilterActive) {
    return 'No titles match your Discover filters. Try loosening them in Settings → Homepage Settings.';
  }
  return 'Read some chapters so we can learn your favourite genres.';
}


// `intervalMs` is supplied by the caller from the per-user preference rather
// than read from localStorage — Home reads its prefs via useUserPref and
// passes the value in. 0 means manual-only.
function resolveDiscoverSeed(intervalMs, now = Date.now()) {
  const lastRaw = localStorage.getItem(LS_LAST_REFRESH);
  const last = lastRaw ? parseInt(lastRaw, 10) : 0;

  // Interval of 0 means "manual-only" — keep whatever seed we have (or mint
  // one on first load) and never auto-rotate.
  if (intervalMs === 0) {
    let seed = parseInt(localStorage.getItem(LS_SEED) || '0', 10);
    if (!seed) {
      seed = (Math.random() * 0x7fffffff) | 0;
      localStorage.setItem(LS_SEED, String(seed));
      localStorage.setItem(LS_LAST_REFRESH, String(now));
    }
    return seed;
  }

  if (!last || now - last >= intervalMs) {
    const seed = (Math.random() * 0x7fffffff) | 0;
    localStorage.setItem(LS_SEED, String(seed));
    localStorage.setItem(LS_LAST_REFRESH, String(now));
    return seed;
  }
  const existing = parseInt(localStorage.getItem(LS_SEED) || '0', 10);
  return existing || 1;
}

function forceDiscoverSeed() {
  const seed = (Math.random() * 0x7fffffff) | 0;
  localStorage.setItem(LS_SEED, String(seed));
  localStorage.setItem(LS_LAST_REFRESH, String(Date.now()));
  return seed;
}

// Schedule a low-priority callback. Sidebar fetches use this so they don't
// compete with `/api/home` for the initial network slot.
function whenIdle(cb) {
  if (typeof window === 'undefined') return cb();
  if ('requestIdleCallback' in window) {
    return window.requestIdleCallback(cb, { timeout: 1500 });
  }
  return setTimeout(cb, 250);
}

// ── Tile components ───────────────────────────────────────────────────────

// `eager` is set on the first tile in each ribbon so the LCP cover doesn't
// wait on lazy-loading. The browser otherwise can't tell how far inside a
// horizontally-scrolling list any tile is.
function CoverImg({ src, alt, eager = false }) {
  if (!src) {
    return <div className="ribbon-tile-cover-fallback" aria-hidden="true">📕</div>;
  }
  return (
    <img
      src={src}
      alt={alt}
      width={COVER_W}
      height={COVER_H}
      loading={eager ? 'eager' : 'lazy'}
      fetchpriority={eager ? 'high' : 'low'}
      decoding="async"
      draggable={false}
    />
  );
}

const ContinueReadingTile = memo(function ContinueReadingTile({ manga, eager, libraryName }) {
  const cc = manga.current_chapter;
  const label = cc
    ? (cc.number != null
        ? withExtraLabel(`Chapter ${fmtSpan(cc.number, cc.number_end)}`, cc.extra_label)
        : (cc.volume != null
            ? withExtraLabel(`Volume ${fmtSpan(cc.volume, cc.volume_end)}`, cc.extra_label)
            : cc.folder_name || '—'))
    : '—';
  const pct = manga.total_chapters > 0
    ? Math.min(100, Math.round((manga.completed_count / manga.total_chapters) * 100))
    : 0;
  return (
    <Link
      to={`/manga/${manga.id}`}
      className="ribbon-tile"
      role="listitem"
      aria-label={`${manga.title} — continue at ${label}`}
    >
      <div className="ribbon-tile-cover">
        <CoverImg src={manga.cover_url} alt="" eager={eager} />
        <LibraryLabel name={libraryName} />
        {pct > 0 && (
          <span
            className="ribbon-tile-progress"
            style={{ width: `${pct}%` }}
            aria-hidden="true"
          />
        )}
      </div>
      <div className="ribbon-tile-meta">
        <p className="ribbon-tile-title">{manga.title}</p>
        <p className="ribbon-tile-sub">{label}</p>
      </div>
    </Link>
  );
});

const MangaTile = memo(function MangaTile({ manga, sub, eager, libraryName }) {
  return (
    <Link
      to={`/manga/${manga.id}`}
      className="ribbon-tile"
      role="listitem"
      aria-label={manga.title}
    >
      <div className="ribbon-tile-cover">
        <CoverImg src={manga.cover_url} alt="" eager={eager} />
        <LibraryLabel name={libraryName} />
        {manga.score != null && (
          <span className="ribbon-tile-score" aria-label={`Score ${manga.score}`}>
            ★ {Number(manga.score).toFixed(1)}
          </span>
        )}
      </div>
      <div className="ribbon-tile-meta">
        <p className="ribbon-tile-title">{manga.title}</p>
        {sub && <p className="ribbon-tile-sub">{sub}</p>}
      </div>
    </Link>
  );
});

// Resume hero — single big card surfaced above all ribbons, pointing the user
// at the most recently read manga's current chapter and page. Highest-intent
// action on a return visit; replaces the small first tile of Continue Reading.
function ResumeHero({ manga, libraryName }) {
  if (!manga || !manga.current_chapter_id) return null;
  const cc = manga.current_chapter;
  const label = cc?.number != null
    ? withExtraLabel(`Chapter ${fmtSpan(cc.number, cc.number_end)}`, cc.extra_label)
    : (cc?.volume != null
        ? withExtraLabel(`Volume ${fmtSpan(cc.volume, cc.volume_end)}`, cc.extra_label)
        : cc?.folder_name || '—');
  const page = manga.current_page ? Number(manga.current_page) : 0;
  const pageCount = manga.current_chapter?.page_count || 0;
  const pct = pageCount > 0
    ? Math.min(100, Math.round(((page + 1) / pageCount) * 100))
    : 0;
  const resumeHref = `/read/${manga.current_chapter_id}?mangaId=${manga.id}${page ? `&page=${page}` : ''}`;
  return (
    <section className="home-hero" aria-label="Resume reading">
      <Link to={resumeHref} className="home-hero-cover" aria-hidden="true" tabIndex={-1}>
        {manga.cover_url
          ? <img src={manga.cover_url} alt="" width={140} height={210}
              fetchpriority="high" decoding="async" draggable={false} />
          : <div className="home-hero-cover-fallback">📕</div>}
      </Link>
      <div className="home-hero-body">
        <p className="home-hero-eyebrow">Pick up where you left off</p>
        <Link to={`/manga/${manga.id}`} className="home-hero-title">{manga.title}</Link>
        <p className="home-hero-sub">
          {label}
          {page > 0 && <> · page {page + 1}</>}
        </p>
        <LibraryLabel name={libraryName} />
        {pct > 0 && (
          <div className="home-hero-progress" aria-label={`${pct} percent complete`}>
            <span style={{ width: `${pct}%` }} />
          </div>
        )}
        <div className="home-hero-actions">
          <Link to={resumeHref} className="btn btn-primary">Resume reading</Link>
          <Link to={`/manga/${manga.id}`} className="btn btn-ghost">Open detail</Link>
        </div>
      </div>
    </section>
  );
}

// Skeleton scaffold rendered before /api/home resolves. Reserves the same
// vertical real-estate as the hydrated page so the layout doesn't jump when
// data arrives.
function HomeSkeleton() {
  const tiles = Array.from({ length: 7 });
  return (
    <div aria-hidden="true">
      <div className="home-hero home-hero-skeleton">
        <div className="home-hero-cover skeleton-block" />
        <div className="home-hero-body">
          <div className="skeleton-line skeleton-line-sm" />
          <div className="skeleton-line skeleton-line-lg" />
          <div className="skeleton-line skeleton-line-md" />
          <div className="skeleton-line skeleton-line-progress" />
        </div>
      </div>
      {[0, 1, 2].map(i => (
        <section className="ribbon" key={i}>
          <header className="ribbon-head">
            <div className="skeleton-line skeleton-title" />
          </header>
          <div className="ribbon-track">
            {tiles.map((_, j) => (
              <div className="ribbon-tile skeleton-tile" key={j}>
                <div className="ribbon-tile-cover skeleton-block" />
                <div className="ribbon-tile-meta">
                  <div className="skeleton-line skeleton-line-sm" />
                  <div className="skeleton-line skeleton-line-xs" />
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────

export default function Home() {
  const navigate = useNavigate();
  const [data, setData]       = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState(null);
  const [failed, setFailed]   = useState(false);      // last load failed, worth retrying
  const [offlineData, setOfflineData] = useState(false); // `data` is the offline copy

  // Per-user, server-synced preferences. Defaults match Home's pre-rollout
  // behaviour so an empty prefs store renders exactly the same page.
  const [discoverIntervalMs] = useUserPref('home_discover_refresh_ms', DEFAULT_DISCOVER_INTERVAL_MS);
  const [genreMinScore]      = useUserPref('home_genre_score_threshold', DEFAULT_GENRE_MIN_SCORE);
  const [galleryOrderRaw]    = useUserPref('home_gallery_order', DEFAULT_GALLERY_ORDER);
  const galleryOrder = GALLERY_ORDER_VALUES.includes(galleryOrderRaw) ? galleryOrderRaw : DEFAULT_GALLERY_ORDER;

  // Discover filter prefs
  const [discoverMinScore]     = useUserPref('home_discover_min_score', 0);
  const [excludedGenres]       = useUserPref('home_discover_excluded_genres', []);
  const [favGenresMode]        = useUserPref('home_favorite_genres_mode', 'auto');
  const [favGenresManual]      = useUserPref('home_favorite_genres_manual', []);
  const [minMatchCount]        = useUserPref('home_discover_min_match_count', 1);
  const [discoverLibIds]       = useUserPref('home_discover_library_ids', []);
  const [skipBookmarked]       = useUserPref('home_discover_skip_bookmarked', false);
  const [discoverPoolSize]     = useUserPref('home_discover_pool_size', 30);
  const [discoverVisibleCount] = useUserPref('home_discover_visible_count', DEFAULT_DISCOVER_VISIBLE);

  // Layout prefs
  const [savedRibbonOrder]   = useUserPref('home_ribbon_order', DEFAULT_RIBBON_ORDER);
  const ribbonOrder = useMemo(
    () => reconcileRibbonOrder(savedRibbonOrder, DEFAULT_RIBBON_ORDER.map(r => r.id)),
    [savedRibbonOrder],
  );
  const [resumeHeroEnabled]  = useUserPref('home_resume_hero_enabled', true);
  const [genreRibbonCount]   = useUserPref('home_genre_ribbon_count', 4);
  const [recentWindowHours]  = useUserPref('home_recent_window_hours', 0);

  // Discover seed driving the rotation. Recomputed whenever the user-selected
  // interval changes (Settings change → prefs sync → new seed window applies
  // immediately rather than waiting out the previous cadence).
  const [discoverSeed, setDiscoverSeed] = useState(() => resolveDiscoverSeed(discoverIntervalMs));
  useEffect(() => {
    setDiscoverSeed(resolveDiscoverSeed(discoverIntervalMs));
  }, [discoverIntervalMs]);

  // Per-mount shuffle seed — stable across re-renders within a Home session,
  // reshuffles on navigate-away-and-back. Only consumed when galleryOrder
  // === 'random', but mint unconditionally so it's a no-cost constant otherwise.
  const [galleryShuffleSeed] = useState(() => (Math.random() * 0x7fffffff) | 0);

  // Sidebar data + drawer state. The sidebar is shared with the Library
  // page; here every selection navigates the user over to /library with
  // the chosen filter pre-applied via React Router location state.
  const [libraries, setLibraries] = useState([]);
  const libraryNames = useLibraryNames(libraries);
  const [readingLists, setReadingLists] = useState([]);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Search — when non-empty, the ribbons collapse and a flat results grid
  // is shown instead. Scoped to All Libraries: `api.getLibrary({ search })`
  // omits `library_id`, which the server resolves to "every manga in a
  // library where show_in_all = 1, plus orphan rows".
  const [search, setSearch] = useState('');
  const [searchResults, setSearchResults] = useState(null); // null = idle
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState(null);

  const loadLibraries    = useCallback(() => {
    api.getLibraries().then(d => setLibraries(d)).catch(() => {});
  }, []);
  const loadReadingLists = useCallback(() => {
    api.getReadingLists().then(d => setReadingLists(d)).catch(() => {});
  }, []);

  // Sidebar data isn't on the critical path to first paint — defer it so
  // /api/home gets the first network slot. Drawer-only on mobile; on desktop
  // the rail still appears within a frame or two.
  useEffect(() => {
    const handle = whenIdle(() => {
      loadLibraries();
      loadReadingLists();
    });
    return () => {
      if (typeof handle === 'number') clearTimeout(handle);
      else if (typeof window !== 'undefined' && 'cancelIdleCallback' in window) {
        window.cancelIdleCallback(handle);
      }
    };
  }, [loadLibraries, loadReadingLists]);

  // Bumped by each load() so only the latest one updates the page. A request
  // stalled by a dead connection can fail long after its retry succeeded.
  const loadSeqRef = useRef(0);

  const load = useCallback(async ({ fresh = false } = {}) => {
    const seq = ++loadSeqRef.current;
    const offline = isOfflineNow();
    try {
      setLoading(true);
      const fetched = await api.getHome({
        minScore: genreMinScore,
        discoverMinScore,
        discoverExcludedGenres: excludedGenres,
        discoverMinMatchCount: minMatchCount,
        discoverLibraryIds: discoverLibIds,
        discoverSkipBookmarked: skipBookmarked,
        discoverPoolSize,
        favoriteGenres: favGenresMode === 'manual' ? favGenresManual : undefined,
        genreRibbonCount,
        recentWindowHours,
        fresh,
      });
      if (seq !== loadSeqRef.current) return;
      setData(fetched);
      setOfflineData(offline);
      setError(null);
      setFailed(false);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err.message);
      setFailed(isTransientError(err));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [
    genreMinScore, discoverMinScore, excludedGenres, minMatchCount,
    discoverLibIds, skipBookmarked, discoverPoolSize, favGenresMode,
    favGenresManual, genreRibbonCount, recentWindowHours,
  ]);

  // Fire /api/home as soon as we can, without blocking on the preferences
  // round-trip. On return visits PreferencesContext warm-starts from its
  // localStorage mirror, so `load` already carries the user's real params on
  // the first render — the common path is a single correctly-parameterised
  // fetch. Only on a truly cold visit (first-ever, or after the browser evicted
  // localStorage — the same long-idle case that leaves the server cold) is
  // `load` initially built from hard-coded defaults; we fetch immediately with
  // those rather than wait, and when prefs resolve to something different the
  // pref-derived deps change `load`'s identity and this effect re-runs with the
  // correct params. `data` is left in place across that second load (the
  // skeleton only renders while `!data`), so the user sees content rather than
  // a spinner. A default-pref user's prefs resolve to the same values, so
  // `load`'s identity is stable and no second fetch happens.
  //
  // Server-side the two requests carry different param hashes only when the
  // prefs actually differ from defaults, so they occupy distinct cache slots —
  // the second never reads a stale defaults-keyed entry.
  useEffect(() => {
    load();
  }, [load]);

  useAutoRecover({
    reload: () => { load(); loadLibraries(); loadReadingLists(); },
    loading, failed, offlineData,
  });

  // Pick up series and chapters found while Home is open.
  useRefreshOnChange({
    enabled: !!data && !offlineData,
    version: data?.version,
    getVersion: api.getHomeVersion,
    refresh: () => load({ fresh: true }),
  });

  // Debounced search. 300 ms matches the Library page so cross-page muscle
  // memory is consistent. Empty query → reset state and let the ribbons show.
  useEffect(() => {
    const q = search.trim();
    if (!q) {
      setSearchResults(null);
      setSearchError(null);
      setSearchLoading(false);
      return;
    }
    let cancelled = false;
    setSearchLoading(true);
    const t = setTimeout(async () => {
      try {
        const results = await api.getLibrary({ search: q });
        if (cancelled) return;
        setSearchResults(results);
        setSearchError(null);
      } catch (err) {
        if (cancelled) return;
        setSearchError(err.message);
        setSearchResults([]);
      } finally {
        if (!cancelled) setSearchLoading(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [search]);

  // Slice discover candidates to a stable visible window. Memoized on the
  // seed so React does not re-shuffle on every unrelated render. Visible
  // count comes from the user's `home_discover_visible_count` preference.
  const discoverVisible = useMemo(() => {
    if (!data?.discover_candidates?.length) return [];
    const shuffled = shuffleWithSeed(data.discover_candidates, discoverSeed);
    return shuffled.slice(0, discoverVisibleCount);
  }, [data, discoverSeed, discoverVisibleCount]);

  // Continue Reading minus the first row when the Resume Hero is enabled —
  // that one becomes the hero card. With the hero disabled, every title
  // stays in the ribbon.
  const continueRest = useMemo(() => {
    if (!data?.continue_reading?.length) return [];
    return resumeHeroEnabled ? data.continue_reading.slice(1) : data.continue_reading;
  }, [data, resumeHeroEnabled]);

  // Art Gallery ribbon ordering. Server returns newest-first; Random mode
  // applies an in-place Fisher–Yates pass (≤100 items, O(n)) using the
  // per-mount seed so the order is stable within a session.
  const galleryItems = useMemo(() => {
    const raw = data?.art_gallery ?? [];
    if (galleryOrder !== 'random' || raw.length < 2) return raw;
    return shuffleWithSeed(raw, galleryShuffleSeed);
  }, [data, galleryOrder, galleryShuffleSeed]);

  // Genre ribbon visible slices. Each genre's pool is shuffled with a seed
  // derived from `discoverSeed` XOR a per-genre hash, so all genre ribbons
  // and Discover rotate on the *same* cadence (driven by Home's
  // home_discover_refresh_ms in Settings) but each shows a different
  // ordering. Sliced to GENRE_VISIBLE_COUNT for display.
  const genreRibbonsVisible = useMemo(() => {
    if (!data?.favorite_genres_ribbons?.length) return [];
    return data.favorite_genres_ribbons.map(r => {
      const seed = (discoverSeed ^ hashStr32(r.genre)) >>> 0;
      return {
        genre: r.genre,
        manga: shuffleWithSeed(r.manga, seed).slice(0, GENRE_VISIBLE_COUNT),
      };
    });
  }, [data, discoverSeed]);

  // The one ribbon whose first tile keeps loading="eager" +
  // fetchpriority="high" (alongside the hero, which is always high). Marking
  // the first tile of EVERY ribbon eager — the previous behaviour — promoted
  // up to ~9 covers to high priority, competing with the actual LCP image on
  // HTTP/1.1's six-connection budget. Walks the user's configured ribbon
  // order and picks the first one that will really render tiles; the Art
  // Gallery ribbon is skipped because ArtGalleryRibbon owns its own image
  // markup (and is usually below the fold anyway).
  const firstEagerRibbonId = useMemo(() => {
    if (!data) return null;
    for (const r of ribbonOrder) {
      if (!r.visible) continue;
      if (r.id === 'continue' && continueRest.length > 0) return 'continue';
      if (r.id === 'recent' && (data.recently_added?.length ?? 0) > 0) return 'recent';
      if (r.id === 'updated' && (data.recently_updated?.length ?? 0) > 0) return 'updated';
      if (r.id === 'discover' && discoverVisible.length > 0) return 'discover';
      if (r.id === 'genres' && genreRibbonsVisible.length > 0) return 'genres';
    }
    return null;
  }, [data, ribbonOrder, continueRest, discoverVisible, genreRibbonsVisible]);

  function handleManualDiscoverRefresh() {
    setDiscoverSeed(forceDiscoverSeed());
  }

  // Pick a single random unread title and navigate to its detail page. Uses
  // the discover candidate pool so it respects the user's favorite genres.
  function handleSurpriseMe() {
    const pool = data?.discover_candidates;
    if (!pool || pool.length === 0) return;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    navigate(`/manga/${pick.id}`);
  }

  return (
    <div className="library-page home-page">
      <nav className="navbar">
        {/* Hamburger — mobile only, opens the shared sidebar as a drawer */}
        <button
          className="lib-hamburger"
          onClick={() => setDrawerOpen(true)}
          aria-label="Open menu"
        >
          <svg viewBox="0 0 20 20" fill="currentColor" width="18" height="18">
            <path fillRule="evenodd" d="M3 5h14a1 1 0 010 2H3a1 1 0 010-2zm0 4h14a1 1 0 010 2H3a1 1 0 010-2zm0 4h14a1 1 0 010 2H3a1 1 0 010-2z" clipRule="evenodd" />
          </svg>
        </button>
        <Link to="/" className="navbar-brand">
          <img src="/logo.png" alt="Momotaro" className="navbar-logo" />
        </Link>
        {/* Desktop search lives in the navbar; the mobile copy below the
            navbar is the touch-friendly version (the navbar one shrinks
            unusably small between the brand and the right-side actions on
            phones). Mirrors the dual-input pattern Library already uses. */}
        <div className="library-search-wrap lib-desktop-only">
          <input
            className="library-search"
            type="search"
            placeholder="Search across All Libraries"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>
        <div className="navbar-spacer" />
        <Link to="/library" className="btn btn-ghost home-nav-btn">
          Library
        </Link>
        <button
          className="btn-settings"
          onClick={() => navigate('/settings')}
          aria-label="Open settings"
          title="Settings"
        >
          ⚙
        </button>
      </nav>

      {/* Mobile-only search row, lifted out of the sticky navbar so the
          input is full-width and easy to tap on a phone. CSS:
          .lib-mobile-search-row in Library.css (loaded by Home too). */}
      <div className="lib-mobile-search-row">
        <input
          className="library-search"
          type="search"
          placeholder="Search across All Libraries"
          value={search}
          onChange={e => setSearch(e.target.value)}
          enterKeyHint="search"
          autoComplete="off"
        />
      </div>

      {/* Backdrop for the mobile sidebar drawer */}
      <div
        className={`library-drawer-backdrop${drawerOpen ? ' open' : ''}`}
        onClick={() => setDrawerOpen(false)}
      />

      <div className="library-layout">
        <AppSidebar
          libraries={libraries}
          readingLists={readingLists}
          drawerOpen={drawerOpen}
          onCloseDrawer={() => setDrawerOpen(false)}
          onReadingListsChanged={loadReadingLists}
        />

        <main className="home-main">
        {/* Search mode — when the user types, ribbons collapse and a flat
            grid replaces them. Empty input restores the ribbon layout. */}
        {search.trim() ? (
          <>
            {searchLoading && searchResults === null && (
              <div className="loading-center"><div className="spinner" /></div>
            )}
            {searchError && (
              <div className="error-message">
                <h2>Search failed</h2>
                <p>{searchError}</p>
              </div>
            )}
            {searchResults !== null && !searchError && (
              searchResults.length === 0 ? (
                <div className="library-empty">
                  <div className="library-empty-icon">🔍</div>
                  <h2>No results for "{search.trim()}"</h2>
                  <p>
                    {search.includes(',')
                      ? 'Try fewer genres or check spelling.'
                      : 'Try a different keyword, or browse the full library.'}
                  </p>
                </div>
              ) : (
                <>
                  <p className="library-count">
                    {searchResults.length} {searchResults.length === 1 ? 'result' : 'results'}
                    {' '}across All Libraries
                  </p>
                  <div className="manga-grid">
                    {searchResults.map(m => (
                      <Link key={m.id} to={`/manga/${m.id}`}>
                        <MangaCard manga={m} libraryName={libraryNames?.get(m.library_id)} />
                      </Link>
                    ))}
                  </div>
                </>
              )
            )}
          </>
        ) : (
        <>
        {loading && !data && <HomeSkeleton />}

        {error && !data && !loading && (
          <div className="error-message">
            <h2>Failed to load Home</h2>
            <p>{error}</p>
            <button className="btn btn-primary" style={{ marginTop: 16 }} onClick={load}>
              Retry
            </button>
          </div>
        )}

        {data && (
          <>
            {data.continue_reading.length === 0
              && data.discover_candidates.length === 0
              && (data.recently_added?.length ?? 0) === 0
              && (data.recently_updated?.length ?? 0) === 0
              && data.art_gallery.length === 0
              && data.favorite_genres_ribbons.length === 0 ? (
              <div className="home-empty">
                <div className="home-empty-icon">📚</div>
                <h2>Welcome to Momotaro</h2>
                <p>Your Home will fill in as you add manga and start reading.</p>
                <Link to="/library" className="btn btn-primary" style={{ marginTop: 16 }}>
                  Browse Library
                </Link>
              </div>
            ) : (
              <>
                {resumeHeroEnabled && (
                  <ResumeHero
                    manga={data.continue_reading[0]}
                    libraryName={libraryNames?.get(data.continue_reading[0]?.library_id)}
                  />
                )}

                {/* Ribbons render in the order the user picked in Settings.
                    Each entry is { id, visible }; hidden entries are skipped.
                    reconcileRibbonOrder handles unknown and missing ids. */}
                {ribbonOrder.filter(r => r.visible).map(r => {
                  switch (r.id) {
                    case 'continue':
                      return continueRest.length > 0 ? (
                        <Ribbon key="continue" title="Continue Reading">
                          {continueRest.map((m, i) => (
                            <ContinueReadingTile
                              key={m.id}
                              manga={m}
                              libraryName={libraryNames?.get(m.library_id)}
                              eager={firstEagerRibbonId === 'continue' && i === 0}
                            />
                          ))}
                        </Ribbon>
                      ) : null;
                    case 'recent':
                      return data.recently_added && data.recently_added.length > 0 ? (
                        <Ribbon
                          key="recent"
                          title="Recently Added"
                          viewAllTo={{ pathname: '/library', state: { search: '' } }}
                        >
                          {data.recently_added.map((m, i) => (
                            <MangaTile
                              key={m.id}
                              manga={m}
                              libraryName={libraryNames?.get(m.library_id)}
                              eager={firstEagerRibbonId === 'recent' && i === 0}
                            />
                          ))}
                        </Ribbon>
                      ) : null;
                    case 'updated':
                      return data.recently_updated?.length > 0 ? (
                        <Ribbon key="updated" title="Recently Updated">
                          {data.recently_updated.map((m, i) => (
                            <MangaTile
                              key={m.id}
                              manga={m}
                              libraryName={libraryNames?.get(m.library_id)}
                              eager={firstEagerRibbonId === 'updated' && i === 0}
                            />
                          ))}
                        </Ribbon>
                      ) : null;
                    case 'discover':
                      return (
                        <Ribbon
                          key="discover"
                          title="Discover New Series"
                          actions={
                            discoverVisible.length > 0 && (
                              <>
                                <button
                                  className="btn btn-ghost btn-sm"
                                  onClick={handleSurpriseMe}
                                  title="Open a random unread series"
                                >
                                  Surprise me
                                </button>
                                <button
                                  className="btn btn-ghost btn-sm"
                                  onClick={handleManualDiscoverRefresh}
                                  title="Shuffle new picks"
                                >
                                  Refresh
                                </button>
                              </>
                            )
                          }
                          emptyMessage={discoverEmptyMessage(data, {
                            discoverMinScore, excludedGenres, minMatchCount,
                            discoverLibIds, skipBookmarked,
                            favGenresMode, favGenresManual,
                          })}
                        >
                          {discoverVisible.map((m, i) => (
                            <MangaTile
                              key={m.id}
                              manga={m}
                              libraryName={libraryNames?.get(m.library_id)}
                              eager={firstEagerRibbonId === 'discover' && i === 0}
                              sub={m.match_count > 1
                                ? `${m.match_count} matching genres`
                                : '1 matching genre'}
                            />
                          ))}
                        </Ribbon>
                      );
                    case 'gallery':
                      return (
                        <Suspense key="gallery" fallback={null}>
                          {/* fullSize: render each tile at the page's natural
                              aspect ratio (landscape spreads aren't cropped),
                              matching the dedicated /art-gallery page. Requires
                              width/height to be present on each item, which
                              /api/home started returning alongside this change. */}
                          <ArtGalleryRibbon
                            items={galleryItems}
                            titleHref="/art-gallery"
                            fullSize
                          />
                        </Suspense>
                      );
                    case 'genres':
                      return (
                        <React.Fragment key="genres">
                          {genreRibbonsVisible.map((g, gi) => (
                            <Ribbon
                              key={g.genre}
                              title={`Top Manga in ${g.genre}`}
                              viewAllTo={{ pathname: '/library', state: { search: g.genre } }}
                            >
                              {g.manga.map((m, i) => (
                                <MangaTile
                                  key={m.id}
                                  manga={m}
                                  libraryName={libraryNames?.get(m.library_id)}
                                  eager={firstEagerRibbonId === 'genres' && gi === 0 && i === 0}
                                />
                              ))}
                            </Ribbon>
                          ))}
                        </React.Fragment>
                      );
                    default:
                      return null;
                  }
                })}
              </>
            )}
          </>
        )}
        </>
        )}
        </main>
      </div>
    </div>
  );
}
