# Third Party Sourcing

In-app downloader that fetches chapters from third-party sources, writes them
as CBZ archives into the user's library, and records the source linkage so a
future scheduler can re-check those series for new releases.

Title search, manual chapter selection, and scheduled auto-checks are all
wired up. Source linkage is recorded automatically on download, and can also
be set without downloading: with the **Match to this series** button on the
sourcing page, or from the per-manga URL manager. Successful per-manga
schedules dispatch missing chapters through the same download queue.

**Available source adapters** (registered in [server/src/sources/index.js](../server/src/sources/index.js); enumerated by `GET /api/sources`):

- **MangaDex** — full support (search, series detail, chapter listing, image download).
- **WeebCentral** — full support (HTML-scraping; no auth, no Cloudflare gate). See [WeebCentral notes](#weebcentral-notes) below.
- **MangaBall** — full support (open JSON API at `api.mangaball.net`). See [MangaBall notes](#mangaball-notes) below.
- **MangaTaro** — full support (uses the site's `/auth/*` JSON API; chapter list requires a time-derived MD5 token reproduced server-side, page list is open).
- **MangaDotNet** — full support (clean `/api/*` REST surface from a React Router v7 SSR app; no auth, no token).
- **MangaKatana** — full support (HTML scraping). See [MangaKatana notes](#mangakatana-notes) below.
- **Dynasty Reader** — full support (JSON API; yuri-focused catalogue). See [Dynasty Reader notes](#dynasty-reader-notes) below.
- **Atsumaru** — full support (JSON API). See [Atsumaru notes](#atsumaru-notes) below.
- **Comix** — series details and URL recording only; search, chapter lists and images need a browser-only token. See [Comix limitations](#comix-limitations) below.
- **MangaKakalot** — full support (search, series detail, chapter listing, image download) via the `mangakakalove.com` mirror, built on the shared [MangaBox base](#mangabox-family-mangakakalot--natomanga). See [MangaBox notes](#mangabox-family-mangakakalot--natomanga) below.
- **Natomanga** — full support (search, series detail, chapter listing, image download); the Manganato/Natomanga family, built on the same shared MangaBox base (search via `natomanga.com`, content via `manganato.gg`). See [MangaBox notes](#mangabox-family-mangakakalot--natomanga) below.

To check them all against the live sites, run `node scripts/verify-sources.cjs`
(or name the ones to check). It searches, opens a series, lists chapters and
decodes real page images for each source, without writing anything. Comix is
expected to fail.

**Removed in December 2026:**

- ComiKuro: the site and its API were replaced by an "Under construction" page.
- MangaFire: the rebuilt site answers every request, including search, with
  `403 {"code":"missing_token"}` unless it carries a token minted by obfuscated
  browser code, which momotaro does not reproduce.

Their `comikuro_id` and `mangafire_id` columns remain in the database, unused.

The reference projects called out in the spec —
[keiyoushi/extensions-source](https://github.com/keiyoushi/extensions-source)
(Tachiyomi/Mihon extensions) and
[manga-download/hakuneko](https://github.com/manga-download/hakuneko) — were
used as parser/UX reference for the MangaDex adapter and the chapter-naming
convention. The MangaBox-family adapters (MangaKakalot, Natomanga) are a
direct port of keiyoushi's `MangaBox` multisrc theme — see
[MangaBox notes](#mangabox-family-mangakakalot--natomanga). The general
lesson taken from Mihon: these "blocked" sites expose a clean JSON chapter
API and run un-gated mirrors; the right move is to follow the extension's
endpoint map rather than scrape the Cloudflare-gated public host.

## UI entry point

A **Third Party Sourcing** link sits in the left sidebar (`AppSidebar`) directly
below Art Gallery on every page that mounts `AppSidebar` (Home, Library, manga
pages, Genres, Art Gallery, ThirdPartySourcing itself). Clicking it routes to
[/third-party-sourcing](../client/src/pages/ThirdPartySourcing.jsx).

The page has four panes:

1. **Source picker + search** — source dropdown populated from
   `GET /api/sources` (MangaDex, WeebCentral, MangaBall, MangaTaro,
   MangaDotNet, Comix, MangaKakalot, Natomanga, MangaKatana, Dynasty
   Reader, Atsumaru) and
   a title query box. When the page is opened from a per-manga *Find more sources*
   link (`/third-party-sourcing?manga_id=N`), the search box is pre-filled
   with the manga's title and the target is locked to mode='existing' for
   that manga.
2. **Search results** — title / cover / author / year / status / genres,
   click-through to a series detail.
3. **Series detail + chapter picker** — the user picks which chapters to grab,
   plus the destination:
   - **Save as a new series** — choose a library and a folder name (defaults
     to a sanitized form of the source title). The folder is created on demand.
   - **Add to existing series** — pick from a list of suggested matches
     (`GET /api/sources/match-existing` runs an FTS5 lookup against the user's
     library titles) so chapters land in the right folder. Chapter rows whose
     number matches a chapter already on disk for the chosen manga are flagged
     `already in library` and uncheckable, preventing duplicate downloads.
     **Match to this series** records the source linkage without downloading
     anything (see [Matching without a download](#matching-without-a-download)).
4. **Downloads queue** — live list of every job (queued / running / done /
   failed / cancelled) with a per-job page-progress counter and a cancel
   button. Polls `/api/sources/downloads` every 2 s while there's active work,
   every 10 s when idle.

## Server architecture

| File | Responsibility |
|---|---|
| [server/src/sources/index.js](../server/src/sources/index.js) | Registry of source adapters keyed by id |
| [server/src/sources/_pacer.js](../server/src/sources/_pacer.js) | Shared per-adapter rate-limit pacer — `createPacer(intervalMs)` returns `{ wait() }` enforcing a minimum gap between calls. Each adapter creates its own instance so upstreams are paced independently. |
| [server/src/sources/_mangabox.js](../server/src/sources/_mangabox.js) | Shared base for the MangaBox-family sites (MangaKakalot, Natomanga). `createMangaBoxAdapter(cfg)` returns a full adapter from a host config — ported from Mihon/keiyoushi's `MangaBox` multisrc theme. |
| [server/src/sources/urlParser.js](../server/src/sources/urlParser.js) | URL ↔ `(source, source_id)` translation for every adapter |
| [server/src/sources/mangadex.js](../server/src/sources/mangadex.js) | MangaDex API client — search, series, chapters, MangaDex@Home image URLs |
| [server/src/sources/weebcentral.js](../server/src/sources/weebcentral.js) | WeebCentral HTML/HTMX scraper |
| [server/src/sources/mangaball.js](../server/src/sources/mangaball.js) | MangaBall `api.mangaball.net` JSON client |
| [server/src/sources/mangataro.js](../server/src/sources/mangataro.js) | MangaTaro `/auth/*` JSON client with time-derived token |
| [server/src/sources/mangadotnet.js](../server/src/sources/mangadotnet.js) | MangaDotNet `/api/*` REST client |
| [server/src/sources/mangakatana.js](../server/src/sources/mangakatana.js) | MangaKatana HTML scraper |
| [server/src/sources/dynasty.js](../server/src/sources/dynasty.js) | Dynasty Reader JSON client |
| [server/src/sources/atsumaru.js](../server/src/sources/atsumaru.js) | Atsumaru JSON client |
| [server/src/sources/comixto.js](../server/src/sources/comixto.js) | Comix series detail from the title page; everything else gated |
| [server/src/sources/mangakakalot.js](../server/src/sources/mangakakalot.js) | MangaKakalot — thin MangaBox config (full support via `mangakakalove.com` mirror) |
| [server/src/sources/natomanga.js](../server/src/sources/natomanga.js) | Natomanga / Manganato — thin MangaBox config (full support; search via `natomanga.com`, content via `manganato.gg`) |
| [server/src/downloader/queue.js](../server/src/downloader/queue.js) | Persistent FIFO download queue with configurable concurrency + per-page delay |
| [server/src/scheduler/index.js](../server/src/scheduler/index.js) | Per-manga `manga_schedules` polling loop and `checkOneManga` worker |
| [server/src/routes/sources.js](../server/src/routes/sources.js) | `/api/sources/*` REST endpoints + manga linkage + schedule routes |

### Source adapter contract

Each source module in `server/src/sources/<id>.js` exports:

```js
module.exports = {
  id:    'mangadex',
  label: 'MangaDex',
  homepage: 'https://mangadex.org',
  searchSeries(query, { limit }) -> Promise<Series[]>,
  getSeries(id)                  -> Promise<Series>,
  getChapters(id, { languages }) -> Promise<Chapter[]>,
  getChapterImages(chapterId)    -> Promise<{ files: string[], ... }>,
  USER_AGENT: 'Momotaro/1.0 (...)', // sent on image fetches too
  IMAGE_HEADERS: { Referer: '…' }, // optional — merged onto image fetches
};
```

`IMAGE_HEADERS` is optional. When present, the downloader merges it onto every
image request (on top of `User-Agent` + `Accept`). It exists for source CDNs
that validate the `Referer` — e.g. the MangaBox family's `*.2xstorage.com`
host returns 403 for any fetch whose Referer isn't one of the family's
domains. Adapters that don't set it (MangaDex, WeebCentral, …) are unaffected.

`Series` shape: `{ id, title, author, year, status, content_rating, genres,
cover_url, description, last_chapter, available_languages }`.

`Chapter` shape: `{ id, number, volume, title, language, pages, published_at,
group, external_url }`. `external_url` is non-null when MangaDex hosts the
chapter on a third-party reader and `getChapterImages` won't work — the picker
flags those rows so the user knows in advance.

### MangaBall notes

MangaBall ([server/src/sources/mangaball.js](../server/src/sources/mangaball.js))
was rebuilt as a Next.js app in 2026. Reads come from an open JSON API at
`https://api.mangaball.net/api/v1`, with no session or CSRF token:

- `POST /title/search/`: body `{keyword, page, limit, adult_mode}`.
- `GET /title/detail/{ObjectId}`: series detail.
- `POST /chapter/chapter-listing-by-title-id`: body `{title_id}`. One row per
  translation, with `lang`, `number`, `volume` and group.
- `GET /chapter-detail?chapter_id={ObjectId}`: absolute page URLs in
  `data.chapter.pages`.

Images come from several rotating hosts. Some refuse requests without a
MangaBall `Referer`, so the adapter exports `IMAGE_HEADERS`.

**Linkage:** `manga.mangaball_id` holds the 24-hex ObjectId. The rebuild kept the
old ids, so earlier links still work. The URL parser accepts both the current
`{ObjectId}-{slug}` form and the old `{slug}-{ObjectId}` form.

**Duplicates:** a chapter usually appears once per scanlation group, so the
picker shows the same number several times (720 English rows for Horimiya). The
scheduler compares by chapter number and queues each one once.

### WeebCentral notes

The WeebCentral adapter ([server/src/sources/weebcentral.js](../server/src/sources/weebcentral.js))
is the **second source after MangaDex with full chapter download support**.
The site is HTMX-driven and serves clean HTML fragments from a small set
of openly-accessible endpoints — no auth, no Cloudflare gate, no token
challenge.

**Endpoints (all open):**

- `POST /search/simple?location=main` with body `text={query}` — returns
  an HTMX fragment with one `<a href="/series/{ULID}/{slug}">` per hit
  plus inline cover image. The adapter wraps this with `HX-Request: true`
  to mirror what the site's own search box sends.
- `GET /series/{ULID}` — series detail HTML. The trailing slug is purely
  SEO; the bare ULID URL returns the same content. The adapter
  canonicalises to the bare-ULID form.
- `GET /series/{ULID}/full-chapter-list` — full chapter list as an HTMX
  fragment. Each chapter block carries the chapter ULID
  (`<a href="…/chapters/{ULID}">`), the publish timestamp
  (`x-data="checkNewChapter('ISO8601')"`), and the label
  (`<span class="">Page. N</span>` — WeebCentral's house style for
  chapter labels).
- `GET /chapters/{ULID}/images?reading_style=long_strip` — page list
  HTMX fragment with one `<img src="https://official.lowee.us/manga/…">`
  per page. **The `reading_style` query is required** — without it the
  endpoint 307s into a 400 page (the SPA's reader sets the value from a
  hidden form before triggering the swap).

**Image host:** images come from `https://official.lowee.us/manga/{Title}/{NNNN-NNN}.png`.
Verified end-to-end with a real `curl` of `0001-001.png` returning ~235 KB
of valid JPEG (the `.png` extension is a misnomer in the site's URL
template — the actual content is JFIF).

**Linkage:** stored in `manga.weebcentral_id` as the bare ULID, kept in
sync by `syncDenormalizedLinkage` the same way `mangadex_id` is.

**Verified live with Horimiya** (`https://weebcentral.com/series/01J76XY7PBJ0A3GC5PC79VET42/Horimiya`):

- Search: returns `Horimiya · 01J76XY7PBJ0A3GC5PC79VET42` with cover
- Series detail: title `Horimiya`, author `HAGIWARA Daisuke , HERO`,
  year `2011`, status `Complete`, genres `Comedy, Romance, School Life,
  Shounen, Slice of Life`, full description
- Chapters: 136 entries, sorted oldest-first (Ch.1 → Ch.130 + 6 extras),
  each with stable ULID id and ISO publish date
- Image fetch: chapter 1 returns 39 page URLs, all under `official.lowee.us`

### MangaTaro notes

The MangaTaro adapter ([server/src/sources/mangataro.js](../server/src/sources/mangataro.js))
talks to the site's small `/auth/*` JSON API (the prefix is misleading —
no auth is required for the read endpoints).

**Endpoints:**

- `POST /auth/search` — body `{query, limit}`. Returns `{results:[{id, title,
  slug, alt_titles, authors, permalink, thumbnail, description, type, status}]}`.
  `id` is the numeric series id; `slug` is the URL slug the user pastes.
- `GET /auth/manga-chapters?manga_id={id}&offset=0&limit=500&order=ASC&_t={token}&_ts={timestamp}` —
  the chapter list endpoint requires a 16-char MD5-prefix token derived from
  the timestamp plus an hour-based secret. The token algorithm is reproduced
  server-side in `generateToken()` so the adapter doesn't need to scrape the
  site bundle. The site rejects timestamps a few minutes off with `Invalid
  request`, so the adapter corrects for local clock drift using the `Date`
  header of its responses.
- `GET /auth/chapter-content?chapter_id={id}` — page list, no token required.
  Image URLs are absolute (`mangataro.yachts` CDN); the downloader fetches
  them directly.

**Linkage:** stored in `manga.mangataro_id` as the slug. The slug → numeric
manga_id lookup needed for the chapter-list call is resolved through the
series page on demand.

### MangaDotNet notes

The MangaDotNet adapter ([server/src/sources/mangadotnet.js](../server/src/sources/mangadotnet.js))
hits a clean REST API exposed by the site's React Router v7 SSR app. No
auth, no token, no Cloudflare gate.

**Endpoints:**

- `GET /_rr/suggestions?q={query}` — search / autocomplete. Returns
  `{suggestions:[{id, title, photo, genres, chapter_count, status, …}]}`.
- `GET /api/manga/{id}` — series detail including authors / artists (both
  JSON-string-encoded) and alt-titles.
- `GET /api/manga/{id}/chapters/list` — full chapter list. Optional `?lang=`
  and `?group_id=` filters mirror the site UI; the adapter omits them so the
  user sees every translation and post-filters client-side.
- `GET /api/uploads/{chapterId}/images` — page list for chapters listed with
  `source: "user"`, which is most of them. Upload ids are separate from chapter
  ids, so the adapter stores them as `user:{id}`. Needs a `Referer`.
- `GET /api/chapters/{chapterId}/images` — page list for the other chapters, with `{url, w, h}` per
  image. URLs are site-relative and absolutised by the downloader.

**Linkage:** stored in `manga.mangadotnet_id` as the numeric series id.

### MangaKatana notes

MangaKatana ([server/src/sources/mangakatana.js](../server/src/sources/mangakatana.js))
is server-rendered HTML with no auth: `/?search=…&search_by=book_name` for
search, `/manga/{slug}.{id}` for detail and the full chapter table, and
`/manga/{slug}.{id}/c{N}` for the reader, which inlines the page URLs in a script
array. Covers are hotlink-protected, so `cover_url` is null and the UI shows its
placeholder.

**Linkage:** `manga.mangakatana_id` holds `{slug}.{id}`.

### Dynasty Reader notes

Dynasty Reader ([server/src/sources/dynasty.js](../server/src/sources/dynasty.js))
is a yuri-focused scanlation site, so most mainstream titles are absent. Series
and chapter pages return JSON when `.json` is appended; search is parsed from
HTML. Only entries the site classes as *Series* are searched, not one-shots,
doujins or anthologies. Search results have no cover until a series is opened.

**Linkage:** `manga.dynasty_id` holds the series permalink.

### Atsumaru notes

Atsumaru ([server/src/sources/atsumaru.js](../server/src/sources/atsumaru.js))
has an open JSON API: `/collections/manga/documents/search` for search,
`/api/manga/page` for detail, `/api/manga/allChapters` for chapters and
`/api/read/chapter` for pages. Images are on `cdn.atsu.moe`; the same paths on
`atsu.moe` return 410. Reading a chapter needs the series id too, so chapter ids
are stored as `{mangaId}/{chapterId}`.

**Linkage:** `manga.atsumaru_id` holds the case-sensitive series id.

### MangaBox family (MangaKakalot & Natomanga)

MangaKakalot and Natomanga/Manganato are the same codebase operated by the
same group, so both are now **full-support** adapters sharing one base:
[server/src/sources/_mangabox.js](../server/src/sources/_mangabox.js). The
base — `createMangaBoxAdapter(cfg)` — is a direct port of Mihon/keiyoushi's
`MangaBox` multisrc theme (`lib-multisrc/mangabox`), where one Kotlin base
class backs thin per-site subclasses that only supply the domain(s). The two
momotaro adapters are likewise one-line host configs:

- [mangakakalot.js](../server/src/sources/mangakakalot.js) — `searchBase`/`contentBase`
  both `https://www.mangakakalove.com`.
- [natomanga.js](../server/src/sources/natomanga.js) — `searchBase`
  `https://www.natomanga.com`, `contentBase` `https://www.manganato.gg`.

**Why this works (the Cloudflare story):** the public-facing hosts
(`mangakakalot.gg`, `natomanga.com`) put an interactive *"Just a moment…"*
JS challenge in front of their HTML pages, which is why the old adapter was
search-only. The challenge is **per-host**, though, and the operator runs
several mirrors of the same database (same slugs, same image CDN). Mihon's
extension lists those mirrors; probing them showed that for every surface
there is at least one mirror that serves it with no challenge:

| Surface | Endpoint | Open host(s) |
|---|---|---|
| Search | `GET /home/search/json?searchword={alias}` | `mangakakalove.com`, `natomanga.com` |
| Series detail | `GET /manga/{slug}` (HTML) | `mangakakalove.com`, `manganato.gg` |
| Chapter list | `GET /api/manga/{slug}/chapters?limit=-1` (JSON) | `mangakakalove.com`, `manganato.gg` |
| Reader / images | `GET /manga/{slug}/{chapterSlug}` (HTML) | `mangakakalove.com`, `manganato.gg` |

The chapter list is a clean JSON API (`{success, data:{chapters:[{chapter_name,
chapter_num, chapter_slug, updated_at}]}}`) — this is the key endpoint Mihon's
`Mangakakalot.kt` hits, and it is **never** Cloudflare-gated. The reader page
embeds image data inline as `cdns = [...]`, `backupImage = [...]`, and
`chapterImages = ["{slug}/{ch}/{n}.webp", …]` script arrays; the adapter
joins `cdns[0]` + each `chapterImages` path (ported from `MangaBox.kt`'s
`pageListParse` / `extractArray`), with a `div.container-chapter-reader > img`
fallback.

**Search normalisation:** both mirror the site's `change_alias()` JS
(lowercase, Unicode NFD diacritic fold, `đ`→`d`, replace non-alphanumeric runs
with `_`, collapse, trim) so the query matches what the browser autocomplete
sends. Exposed as `_changeAlias` for tests.

**Image CDN:** pages are served from `imgs-N.2xstorage.com`, which validates
the `Referer` against the family's domains (any other Referer → 403). Each
adapter therefore exports `IMAGE_HEADERS = { Referer: … }`, which the
downloader merges onto image fetches (see [Source adapter contract](#source-adapter-contract)).

**Chapter id contract:** `getChapters` returns chapter `id` as
`"{slug}/{chapterSlug}"` (e.g. `horimiya/chapter-1`) so the worker can rebuild
the reader URL from the chapter id alone in `getChapterImages`.

**Linkage:** stored in `manga.mangakakalot_id` / `manga.natomanga_id` as the
slug, kept in sync by `syncDenormalizedLinkage` the same way `mangadex_id` is.
The scheduler diff works against both like it does for MangaDex.

**Verified end-to-end** (Horimiya, June 2026): search → series (title/author/
status/genres/cover/description) → 272 chapters via the API → 81 image URLs
for Ch.1 → a real 538 KB `.webp` page download from `imgs-2.2xstorage.com`
(403 without the Referer, confirming the `IMAGE_HEADERS` wiring is required).
Both adapters resolve the same data because the mirrors share one slug
namespace.

### Comix limitations

Comix ([server/src/sources/comixto.js](../server/src/sources/comixto.js)) moved
from comix.to to **comix.li** in 2026; `comix.name` lists its current domains. The
adapter id is still `comixto` because it is stored in the database, and the URL
parser accepts the old and new domains.

Its whole `/api/v1` surface, now including search, needs a token minted by
obfuscated browser code, which momotaro does not reproduce. The server-rendered
title page is still open, so this much works:

- Pasting a title URL into the search box, which returns that series
- Series detail (cover, synopsis, year, status, genres, latest chapter)
- Recording a Comix URL against a manga

Keyword search, chapter lists and downloads fail with a clear message.

### MangaDex specifics

- All endpoints used are public (no OAuth):
  - `GET https://api.mangadex.org/manga?title=…` for search
  - `GET https://api.mangadex.org/manga/{id}/feed` for chapters
  - `GET https://api.mangadex.org/at-home/server/{chapterId}` for image hosts
- A static `User-Agent: Momotaro/1.0` header is sent on every request — MangaDex
  rejects requests without one.
- A 250 ms floor between metadata requests is enforced per-process so quick
  back-to-back searches can't burst past MangaDex's 5 req/sec global cap.
- Image fetches go through the downloader queue, which adds the user-configured
  per-page delay on top.
- All four `contentRating` buckets (`safe`, `suggestive`, `erotica`,
  `pornographic`) are included on search and chapter listing — the user is
  picking what to download, so filtering at the source level would only hide
  results.
- Languages: defaults to English (`en`); the chapter endpoint accepts
  `?lang=…,…` if a future UI exposes multi-language download.

### Download queue

`downloader/queue.js` is a single-process FIFO that picks the oldest `queued`
row from the `download_jobs` table, fetches every page via the source adapter,
zips them into a CBZ with `adm-zip`, atomically renames the result into the
target folder, and triggers `scanMangaDirectory` so the chapter is indexed
immediately.

**Concurrency knobs** (`tps_max_concurrent_chapters`, `tps_page_delay_ms`)
live in the SQLite `settings` table and are exposed in
**Settings → Third Party Sourcing**. Validation:

| Key | Range | Default |
|---|---|---|
| `tps_max_concurrent_chapters` | 1 – 8 | 1 |
| `tps_page_delay_ms` | 0 – 60 000 | 500 |

The Settings PUT route calls `downloader.applySettings()` after a successful
write, so the new concurrency takes effect on the next pump tick — no server
restart needed.

**Crash recovery:** on startup `init()` flips any `running` rows back to
`queued`. The CBZ is written via `<file>.cbz.tmp` → `rename` so a partial
download never lands at the final filename — the next worker run starts that
chapter over from page 1 without colliding with the already-rebuilt archive.
A bounded best-effort sweep also deletes leftover `.cbz.tmp` files inside
configured library paths during init.

**Cancellation:** the API route flips the row to `cancelled` and (for running
jobs) calls `AbortController.abort()` on the in-flight image fetch. The worker
also re-checks the row's status between pages, so cancellations land within one
page-delay window even if the current `fetch` has already buffered.

**Filename convention** (`buildChapterFilename` in `queue.js`):

```text
Vol. {NN} Ch. {NNNN}.cbz                 if both volume and chapter present
Ch. {NNNN}.cbz                           if chapter only
Vol. {NN}.cbz                            if volume only
{title}.cbz                              one-shots / extras
"{base} - {title}.cbz"                   when chapter title is set
```

`{NNNN}` preserves fractional chapter numbers (so 23.5 stays 23.5) but
zero-pads the integer part to 4 digits so natural-sort orders correctly. The
result is sanitized against `<>:"/\|?*` plus Windows-reserved device names
(CON, NUL, etc.).

## Source linkage

There are two layers, and they're kept in sync:

1. **`manga_source_urls`** — the authoritative log of every third-party URL
   ever associated with a manga. Multiple rows per manga are normal (alternate
   mirror, replacement after a dead link, second source like WeebCentral once it
   ships). Each row carries `(source, source_id, url, label, created_at,
   last_used_at)`.
2. **Per-source columns on `manga`** (`mangadex_id`, …) — denormalized
   "active" pointers used by the cover/metadata pipelines and by the future
   scheduler when picking the canonical URL to re-poll. Maintained by
   `syncDenormalizedLinkage()` in [routes/sources.js](../server/src/routes/sources.js):
   after every insert/update/delete on the URL table the column is set to the
   `source_id` of the most recent matching row, or NULL if no row of that
   source remains.

| Column | Source | Filled by |
|---|---|---|
| `mangadex_id` | MangaDex (UUID string) | Most recent `manga_source_urls` row with `source='mangadex'` |
| `comixto_id` | Comix (hid) | Most recent `manga_source_urls` row with `source='comixto'` |
| `mangakakalot_id` | MangaKakalot (slug) | Most recent `manga_source_urls` row with `source='mangakakalot'` |
| `weebcentral_id` | WeebCentral (ULID) | Most recent `manga_source_urls` row with `source='weebcentral'` |
| `mangaball_id` | MangaBall (24-hex ObjectId) | Most recent `manga_source_urls` row with `source='mangaball'` |
| `mangataro_id` | MangaTaro (slug) | Most recent `manga_source_urls` row with `source='mangataro'` |
| `mangadotnet_id` | MangaDotNet (numeric id) | Most recent `manga_source_urls` row with `source='mangadotnet'` |
| `natomanga_id` | Natomanga (slug) | Most recent `manga_source_urls` row with `source='natomanga'` |
| `mangakatana_id` | MangaKatana (`{slug}.{id}`) | Most recent `manga_source_urls` row with `source='mangakatana'` |
| `dynasty_id` | Dynasty Reader (permalink) | Most recent `manga_source_urls` row with `source='dynasty'` |
| `atsumaru_id` | Atsumaru (series id) | Most recent `manga_source_urls` row with `source='atsumaru'` |

### Auto-recording

Every `POST /api/sources/:source/download` writes a URL row before the queue
starts work, so even a cancelled/failed download leaves a record:

- **mode='existing'** — written synchronously in the route handler (the manga
  row already exists).
- **mode='new'** — written by the queue worker right after the post-download
  rescan creates the manga row (`recordSourceUrlForPath` in
  [downloader/queue.js](../server/src/downloader/queue.js)).

Both paths bump `last_used_at` so the future scheduler can sort series by
recency-of-download when pacing checks.

### Matching without a download

With **Add to an existing series** chosen and a series picked (or locked via
`?manga_id=N`), the sourcing page shows a **Match to this series** button. It
calls `POST /api/manga/:id/source-urls` with `{ source, source_id, label }`,
which writes the same URL row and `<source>_id` column as a download would, but
queues nothing and leaves `last_used_at` empty. The button reads **✓ Matched**
when that source series is already recorded for the chosen manga, including
right after a download is queued. To undo a match, remove its URL in the
[URL manager](#mangadetail-integration).

### REST endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET`    | `/api/manga/:id/source-urls`              | List recorded URLs for this manga |
| `POST`   | `/api/manga/:id/source-urls`              | Body: `{ url }` (auto-detect) or `{ source, source_id, url?, label? }` |
| `PATCH`  | `/api/manga/:id/source-urls/:urlId`       | Body: `{ url?, label? }` — replace the URL when a slug changes or the user moves to a mirror |
| `DELETE` | `/api/manga/:id/source-urls/:urlId`       | Remove a dead/wrong URL |

URL parsing lives in [sources/urlParser.js](../server/src/sources/urlParser.js).
A URL that doesn't match any known pattern is rejected with HTTP 400 — the
response includes the list of accepted patterns so the user knows what to
paste. Recognised today:

- `https://mangadex.org/title/{uuid}` (also `.cc` and `.com` legacy mirrors)
- `https://comix.li/title/{hid}[-{seo-slug}[/{chapter-id}-chapter-N]]` (also `comix.to`, `.st`, `.ws`, `.name`)
- `https://www.mangakakalot.gg/manga/{slug}`
- `https://weebcentral.com/series/{ULID}`
- `https://mangaball.net/title-detail/{ObjectId}-{slug}` (also the older `{slug}-{ObjectId}/`)
- `https://mangataro.org/manga/{slug}` (also `/read/{slug}`)
- `https://mangadot.net/manga/{id}`
- `https://www.natomanga.com/manga/{slug}` (also `manganato.gg`, `nelomanga.com`, `nelomanga.net` mirrors)
- `https://mangakatana.com/manga/{slug}.{id}`
- `https://dynasty-scans.com/series/{slug}`
- `https://atsu.moe/manga/{id}` (also `/read/{id}/{chapterId}`)

### Legacy direct-linkage routes

The original single-column-per-source endpoints still exist for callers that
want to set just the `<source>_id` column without going through the URL log
(e.g. a future bulk-linkage import). They write the column directly and don't
touch `manga_source_urls`:

| Method | Path | Purpose |
|---|---|---|
| `POST`   | `/api/manga/:id/link-source`            | Body: `{ source, source_id }` |
| `DELETE` | `/api/manga/:id/link-source/:source`    | Clear that source's linkage |

Prefer the `/source-urls` endpoints for any user-facing linkage work — they
keep the URL log and the denormalized column consistent.

## Scheduled auto-checking

Per-manga schedules drive automatic re-checks of every recorded source URL.
Implementation lives in [server/src/scheduler/index.js](../server/src/scheduler/index.js).

### Lifecycle

1. **Startup** — `scheduler.start()` (called from [server/src/index.js](../server/src/index.js))
   backfills `next_run_at` for any rows that lost it (e.g. after an
   export/import round-trip), starts a 60-second `setInterval`, and fires
   one tick after a 5-second delay so anything overdue from the previous
   process is handled promptly. The interval is `.unref()`'d so a pending
   tick never blocks graceful shutdown.
2. **Poll tick** — `runDueChecks()` selects every `manga_schedules` row
   where `enabled = 1 AND next_run_at <= now`, capped at 50 per tick. The
   query is backed by `idx_manga_schedules_due` so cost is `O(log n)` even
   with thousands of scheduled series.
3. **Per-manga check** — for each due row, `checkOneManga(mangaId)` runs:
   - Loads every URL in `manga_source_urls` for the manga and dedupes by
     `(source, source_id)` — multiple URLs that point at the same series at
     the same source (alternate mirror) are fetched once.
   - For each unique target, calls the adapter's `getChapters(seriesId)`.
     Failures are logged and recorded in `last_result` but never disable
     the schedule — a transient network blip shouldn't pause auto-checking.
   - Diffs the remote chapter list against the local set, computed from
     `chapters.number` (already populated by the scanner via
     `parseChapterInfo` in [chapterParser.js](../server/src/scanner/chapterParser.js),
     which recognises `Chapter 1`, `ch 01`, `c01`, `ch.1`, etc.). Numeric
     comparison uses a `1e-3` tolerance to absorb float jitter on `23.5`
     fractional chapters.
   - Enqueues every missing chapter into the existing download queue with
     `target_mode='existing'` and `target_manga_id=<this manga>`, so they
     land in the same folder.
   - Inter-manga delay of 1 second between checks within a tick keeps us
     polite when many schedules fire at the same minute.
4. **Result persistence** — `recordRunResult` writes `last_checked_at`,
   `last_result` (e.g. `"Queued 3 new chapters"`, `"No new chapters"`,
   `"error: Network timeout"`), and the new `next_run_at` to the row. The
   poll loop only ever reads indexed fields, so the per-tick query stays
   cheap regardless of run history.

### Time math

`computeNextRunAt({ frequency, day_of_week, time_of_day })` runs in **server
local time** (matches `cbzCacheSchedule`):

- **daily** — today at `HH:MM` if still in the future, otherwise tomorrow.
- **weekly** — next occurrence of (`day_of_week`, `HH:MM`) on or after now;
  if today matches and `HH:MM` hasn't passed, today wins.

Returns `null` on invalid input so the route handler can reject with 400
instead of saving a row that never fires.

### Schedule storage

`manga_schedules` (one row per manga; UNIQUE on `manga_id`):

| Column | Notes |
|---|---|
| `id` | INTEGER PK |
| `manga_id` | FK to `manga(id)` ON DELETE CASCADE — removing a manga removes its schedule |
| `enabled` | INTEGER 0/1 — when 0, `next_run_at` is set to NULL so the poll skips it cheaply |
| `frequency` | `daily` \| `weekly` |
| `day_of_week` | 0..6 (0 = Sunday) when `frequency = 'weekly'`, else NULL |
| `time_of_day` | `HH:MM` 24-hour, server local |
| `last_checked_at` | Unix seconds of the last fire |
| `last_result` | Short status string from the last fire |
| `next_run_at` | Unix seconds — the index this table is queried by |

Index: `idx_manga_schedules_due ON manga_schedules(next_run_at) WHERE enabled = 1`.

### Schedule REST endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/manga/:id/schedule` | Current schedule, or `null` when none exists |
| `PUT` | `/api/manga/:id/schedule` | Body: `{ frequency, time_of_day, day_of_week?, enabled? }` — recomputes `next_run_at` |
| `DELETE` | `/api/manga/:id/schedule` | Remove |
| `POST` | `/api/manga/:id/schedule/run-now` | One-shot check independent of the schedule; updates `last_checked_at` / `last_result` if a row exists |

### UI

The schedule editor lives inside the **Third Party Sources** modal on
MangaDetail (`ScheduleEditor` in [MangaDetail.jsx](../client/src/pages/MangaDetail.jsx)).
Sits below the URL list because both surfaces are the same conceptual
operation (point this manga at a third-party source). Has:

- Enabled toggle, frequency (daily/weekly), day-of-week (when weekly), and
  HH:MM time inputs (server local).
- **Save / Update / Remove schedule** buttons.
- **Run check now** that calls the run-now endpoint and surfaces the
  `{ ok, summary, enqueued }` response inline.
- Last-run + next-run readouts, formatted in the user's local timezone.

The editor is disabled until at least one URL has been recorded — the
scheduler has nothing to check otherwise. Adding a URL flips the buttons
back on without a reload.

## MangaDetail integration

A **Third Party Sources** button in the manga detail page (and in the mobile
Settings dropdown) opens the URL manager modal
([SourceUrlsModal in MangaDetail.jsx](../client/src/pages/MangaDetail.jsx)).
The modal:

1. Has a top button that routes to
   `/third-party-sourcing?manga_id=<id>`. The TPS page reads that query param,
   pre-fills the search box with the manga's title, locks the target picker to
   mode='existing' + this manga, and auto-runs the search — so any chapters
   the user queues land in the right folder with no extra clicks.
2. Lists every recorded URL with **Edit** (paste a corrected URL — the new
   `(source, source_id)` is re-derived from it) and **Remove** (with confirm).
3. Has a **paste a new URL** form for sources the user found themselves.

## REST endpoints

| Method | Path | Notes |
|---|---|---|
| `GET`  | `/api/sources` | List available source adapters |
| `GET`  | `/api/sources/:source/search?q=…` | Title search, capped at 20 results |
| `GET`  | `/api/sources/:source/series/:id` | Single series detail |
| `GET`  | `/api/sources/:source/series/:id/chapters?lang=en[&manga_id=…]` | Chapter list, annotated with `already_downloaded` |
| `POST` | `/api/sources/:source/download` | Enqueue chapters; body documented in [routes/sources.js](../server/src/routes/sources.js) |
| `GET`  | `/api/sources/downloads?limit=50` | Recent jobs newest-first |
| `DELETE` | `/api/sources/downloads/:id` | Cancel queued or running job |
| `POST` | `/api/sources/downloads/:id/retry` | Re-queue a failed or cancelled job |
| `POST` | `/api/sources/downloads/clear-finished` | Drop done/failed/cancelled rows |
| `GET`  | `/api/sources/match-existing?title=…` | FTS5 lookup against the user's library |
| `POST` | `/api/manga/:id/link-source` | Set `<source>_id` on a manga row |
| `DELETE` | `/api/manga/:id/link-source/:source` | Clear that linkage |
| `GET`  | `/api/manga/:id/source-urls` | List recorded URLs for this manga |
| `POST` | `/api/manga/:id/source-urls` | Add a URL — body `{url}` (auto-detect) or `{source, source_id, url?, label?}` |
| `PATCH` | `/api/manga/:id/source-urls/:urlId` | Replace URL and/or label |
| `DELETE` | `/api/manga/:id/source-urls/:urlId` | Remove a URL row |
| `GET`  | `/api/schedules` | Every per-manga schedule with each manga's URLs embedded |
| `GET`  | `/api/manga/:id/schedule` | Current schedule or `null` |
| `PUT`  | `/api/manga/:id/schedule` | Upsert — body `{frequency, time_of_day, day_of_week?, enabled?}` |
| `DELETE` | `/api/manga/:id/schedule` | Remove the schedule |
| `POST` | `/api/manga/:id/schedule/run-now` | One-shot check; writes `last_checked_at`/`last_result` if a schedule exists |

## Database

`download_jobs` (added in [database.js](../server/src/db/database.js) by
`createDownloadJobsTable`):

| Column | Notes |
|---|---|
| `id` | INTEGER PK |
| `source` | TEXT — source adapter id, e.g. `mangadex` |
| `source_series_id` | TEXT — `manga.<source>_id` value |
| `source_series_title` | TEXT — frozen at enqueue time for display |
| `source_chapter_id` | TEXT |
| `chapter_number`, `chapter_volume` | REAL — preserved verbatim from the source |
| `chapter_title` | TEXT |
| `target_mode` | `new` \| `existing` |
| `target_library_id`, `target_manga_id`, `target_folder_name` | mode-dependent |
| `target_chapter_filename` | Filled by the worker once the CBZ name is decided |
| `status` | `queued` \| `running` \| `done` \| `failed` \| `cancelled` |
| `error` | First-500-chars of the error message when `status = 'failed'` |
| `pages_downloaded`, `pages_total` | Live progress counter for the UI |
| `created_at`, `started_at`, `finished_at` | Unix timestamps |

Indexes: `idx_download_jobs_status` and `idx_download_jobs_created_at` keep
the listing query and the worker's "next queued job" pick fast even after
thousands of historical rows.
