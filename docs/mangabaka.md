# MangaBaka Integration

Momotaro integrates with [MangaBaka](https://mangabaka.org/) for **metadata enrichment**: titles, descriptions, genres, cover art, scores, and release status. MangaBaka aggregates AniList, Anime-Planet, Kitsu, MangaUpdates, MyAnimeList and Shikimori, and also lists many doujinshi. It ranks below MangaUpdates and above Doujinshi.info.

API reference: <https://mangabaka.org/developers/api> (generated from <https://mangabaka.org/api.json>).

## Authentication

None. The series endpoints are public, so there is nothing to configure. Personal access tokens and OAuth only cover user libraries, which Momotaro does not use.

## API Requests

```
Base URL: https://api.mangabaka.org/v1
```

MangaBaka declares stability per endpoint. The three below are marked **stable** in v1; their v2 counterparts are still beta.

| Endpoint | Used by |
|---|---|
| `GET /series/search?q=&limit=10` | Auto-fetch (`fetchFromMangaBaka`), manual search (`searchMangaBaka`), bulk matching (`fetchBatchFromMangaBaka`) |
| `GET /series/{id}` | Apply by ID (`fetchByMangaBakaId`), Break Linkage fallback |
| `GET /series/batch?id=&id=…` | Rating refresh (`fetchBatchByMangaBakaIds`), up to 50 IDs per request |

- Search results are complete series, so a match needs no second request.
- Auto-fetch adds `type_not=novel`, because a prose novel often shares its title with the manga. Manual search returns every type.
- No `content_rating` filter is sent, so adult titles are included, as with the other sources.
- Search answers `400` to parameters it doesn't define. Only send documented ones.

### Merged and deleted series

A series can be merged into another. When a lookup by ID returns `state: "merged"`, Momotaro follows `merged_with` and stores the new ID on apply. Batch replies leave out merged and deleted series, so IDs missing from one are looked up individually. A deleted or unknown series counts as "no longer exists": the link and its last known rating stay as they are.

## Manga Fields Used

| MangaBaka field | Momotaro field | Notes |
|---|---|---|
| `id` | `mangabaka_id` | Integer |
| `title`, else `romanized_title`, `native_title` | `title` | The "unknown title" placeholder is skipped |
| `description` | `description` | Markdown and HTML reduced to plain text |
| `status` | `status` | See below |
| `published.start_date`, else `year` | `year` | |
| `genres[]` | `genres` | Slugs turned into labels: `slice_of_life` → `Slice of Life` |
| `rating` | `score` | 0–100 divided by 10. Unrated series store no score |
| `cover.url_template` | `cover_url` | Requested at 480 px wide as JPEG; originals can be several MB |
| `authors[]` + `artists[]` | `author` | Deduplicated, joined with `, ` |

All entries in `titles[]` are used for [title matching](./api.md#bulk-metadata-pull).

| MangaBaka status | Momotaro `status` |
|---|---|
| `completed` | `FINISHED` |
| `releasing` | `RELEASING` |
| `hiatus` | `HIATUS` |
| `cancelled` | `CANCELLED` |
| `upcoming` | `UPCOMING` |
| anything else | `UNKNOWN` |

### Rating

The rating is stored in `mangabaka_score`, shown as its own chip, and included in the average `score`. MangaBaka's rating is itself an average across its sources, so on a manga also linked to AniList, MyAnimeList or MangaUpdates those ratings carry slightly more weight.

## Cover Storage

The cover is saved as `{THUMBNAIL_DIR}/{shard}/{mangaId}_mb.webp` (300 × 430 WebP), with the filename in `mangabaka_cover`. The active cover follows the [cover priority](./scanner.md#cover-priority).

## Rate Limiting

Limits are per client IP and only count requests that miss MangaBaka's CDN cache:

| Budget | Published limit | Momotaro's spacing |
|---|---|---|
| Search | 30 per minute, burst 5 | 2.1 s between requests |
| Everything else | 180 per minute, burst 5 | 350 ms between requests |

The spacing is shared by the whole server. Bulk matching is therefore the slow part: about 28 titles a minute at best, and fewer when a folder name needs a second, shorter search. Rating refreshes cover 50 titles per request.

A `429`, `502`, `503` or `504` pauses every MangaBaka request for the time in `Retry-After` (10 s if absent) and is retried up to 3 times.

## Caching

Every fetched record, including search results, is written to `{DATA_PATH}/metadata-cache/mangabaka/{id}.json`. Export and the Break Linkage fallback read from it.

## API Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /api/mangabaka/search?q=…&page=…` | Manual search, up to 10 results |
| `POST /api/manga/:id/refresh-mangabaka-metadata` | Auto-fetch by title, apply the closest match |
| `POST /api/manga/:id/apply-mangabaka-metadata` | Apply a specific entry by `mangabaka_id` |
| `POST /api/libraries/:id/bulk-metadata` with `source: "mangabaka"` | Match manga not yet on MangaBaka by folder name |
| `POST /api/libraries/:id/bulk-metadata-update` with `source: "mangabaka"` | Update the ratings of manga already on MangaBaka |
| `POST /api/manga/:id/reset-metadata` with `source: "mangabaka"` | Break the MangaBaka link |
| `POST /api/manga/:id/export-metadata` with `source: "mangabaka"` | Write `metadata.json` from the cached record |

## License and Attribution

MangaBaka's own data is [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/): free for personal and non-commercial use, with attribution. Data it takes from other sites stays under their terms. MangaBaka accepts a link in a project's README, or a link to the series next to its data. Momotaro does both: the README credits MangaBaka, and manga displaying its metadata link to the series page.

See [License and attribution](https://mangabaka.org/developers/concepts/license-and-attribution).

## Relevant Files

- [server/src/metadata/mangabaka.js](../server/src/metadata/mangabaka.js): requests, pacing, normalization
- [server/src/routes/metadata.js](../server/src/routes/metadata.js): API endpoints and display priority
- [client/src/pages/MangaDetail.jsx](../client/src/pages/MangaDetail.jsx): `MangaBakaSearchModal` and the Metadata modal
