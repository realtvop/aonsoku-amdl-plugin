# Apple Music plugin for the Aonsoku Companion Server — design

Status: draft (2026-12-09). Target repo: `aonsoku-amdl-plugin`, plugin id `apple-music`.
Host: `aonsoku-reborn/companion-server` (protocol v1, `docs/architecture/companion-server.md` §8).
Reference: [`LYJW131/mygo-music-apple-music`](https://github.com/LYJW131/mygo-music-apple-music) 0.4.x.

## 1. Goals

1. **P0, works today with no Aonsoku changes**: search Apple Music in Discovery, 30-second instant preview,
   download ALAC (up to 24-bit/192 kHz), Atmos or AAC through the wrapper, review the staged files, then commit them to Navidrome.
2. **Standard discovery features**: New Releases, For You, Charts, album/artist/playlist pages, Stations and
   Aonsoku's own **Discovery Station** become Aonsoku features. Any plugin can serve them by declaring the matching
   capability. Apple Music is the first implementation, not a special case.
3. Pick up the limits the reference README lists for the MyGo plugin interface ("插件方案的限制") and fix them in the standard: layout hints, play context,
   autoplay/continuation, quality display, library state.

Non-goals: playing Apple Music as a live source in the main library (the Companion is a sidecar: previews and
downloads only); multi-account wrapper management UI (the wrapper-manager owns that).

## 2. Components

```
aonsoku-amdl-plugin/
  plugin.json                 manifest (capabilities, settings, actions, workflows)
  src/main.ts                 handlers → runPlugin()
  src/protocol.ts             copied from companion-server/plugins/_template (+ v1 extensions)
  src/apple/                  Apple Music API client (amp-api.music.apple.com)
    links.ts                  music.apple.com links and "<sf>:<kind>:<id>" external ids
    token.ts                  developer token scraped from music.apple.com bundle, cached in dataDir
    catalog.ts                search, resources, pages, charts, recommendations → items
    browse.ts                 feed sections and provider pages from catalog answers (P1)
  src/amdl/                   the download engine
    binary.ts                 AMDL release manager (download, SHA256SUMS, unpack, update within 2.x)
    engine.ts                 private `amdl serve` on 127.0.0.1, its config, its /api/v1 client
    download.ts               submit, follow the job, move files into workDir, drop AMDL's record
  workflows/                  apple-music-lossless.yml (README copy for P0; plugin-contributed in P1)
```

- **Plugin process (Bun)**: catalog metadata only. It never decrypts.
- **AMDL engine** ([AMDL-Web/apple-music-downloader](https://github.com/AMDL-Web/apple-music-downloader) 2.x):
  a private `amdl serve` the plugin starts on a loopback port with its own config, SQLite database and folders
  under `plugin-data/apple-music/amdl/`. It does the HLS fetch, FairPlay decrypt through the wrapper, ALAC/EC-3/AAC
  muxing, tags, cover and lyrics (`.lrc`, line or word timing). The plugin drives it through `/api/v1`:
  `POST /downloads` with per-job quality overrides, polls `GET /downloads/{id}`, moves each finished
  `output_path` into the run's `workDir`, then deletes AMDL's record so the next download starts fresh.
  Downloads of one album or playlist wait for each other, since AMDL keeps one record per resource.
  The binary is fetched on first use from AMDL's release for the host (`linux|darwin` × `amd64|arm64`), checked
  against `SHA256SUMS`, and auto-updated within the supported major, like the yt-dlp plugin's `binary.ts`;
  `AMDL_BIN` pins an operator-installed one. An earlier draft planned a Go `amdl-helper` built from `amcore-go`;
  AMDL already ships that pipeline with a documented API, so the plugin reuses it.
- **Wrapper**: AMDL `wrapper-manager` as a Companion **external managed service** `apple-music-wrapper`
  (sibling container, health + semaphore + single-flight warm-up already exist). The plugin takes
  `wrapper_url` setting first, else `services["apple-music-wrapper"].url`. Sign-in: the
  `sign_in` action takes the Apple ID and password as action inputs and calls AMDL's `POST /wrapper/login`; a
  `needs_2fa` answer becomes the action's `next`, asking for the code with only `{loginId, username}` as context, which
  goes to `/wrapper/login/{id}/2fa`. The password is never kept by the plugin or the Companion. `sign_out` calls
  `/wrapper/logout`, `check_wrapper` lists `/accounts`. `bin/amdl-cli` stays for older apps. Search, preview and feeds
  never need it.
- License: **AGPL-3.0**. AMDL is a separate program fetched at run time.

### Manifest (P0 subset is valid today)

```jsonc
{
  "id": "apple-music", "name": "Apple Music", "version": "0.1.0",
  "repository": "realtvop/aonsoku-amdl-plugin",
  "engines": { "companion": ">=0.2.0" }, "protocolVersion": 1,
  "command": ["bun", "src/main.ts"],
  "capabilities": {
    "search": true, "instantPreview": true, "download": true,
    // P1+ (ignored by older servers)
    "lookup": ["album", "artist", "playlist"],
    "feeds": ["for-you", "new-releases", "charts"],
    "releases": true, "stations": true, "recommend": true, "match": true
  },
  "recommendedWorkflowId": "apple-music-track",
  "recommendedWorkflows": { "track": "apple-music-track", "album": "apple-music-album", "playlist": "apple-music-playlist" },
  "workflows": ["workflows/*.yml"],
  "settings": [
    { "key": "storefront", "type": "string", "label": "Storefront", "default": "us" },
    { "key": "media_user_token", "type": "secret", "label": "Media user token" },   // For You, stations, lyrics
    { "key": "wrapper_url", "type": "string", "label": "Wrapper address" },          // when no managed service
    { "key": "wrapper_key", "type": "secret", "label": "Wrapper key" },
    { "key": "wrapper_account", "type": "string", "label": "Wrapper account" },
    { "key": "quality", "type": "select", "label": "Default quality",
      "options": ["alac-hires", "alac", "atmos", "aac"], "default": "alac-hires" },
    { "key": "max_sample_rate", "type": "select", "options": ["192000", "96000", "48000"], "default": "192000" },
    { "key": "lyrics", "type": "select", "options": ["lrc", "enhanced-lrc", "none"], "default": "lrc" }
  ],
  "actions": [
    { "id": "check_sign_in", "label": "Check Apple Music sign-in" },
    { "id": "check_wrapper", "label": "Check wrapper" },
    { "id": "update_amdl", "label": "Update AMDL" }
  ]
}
```

## 3. P0: protocol v1 mapping

| v1 method | Apple Music |
|---|---|
| `search {query,type}` | `/v1/catalog/{sf}/search` (songs, albums, playlists). `qualityHint` from `audioTraits` (`hi-res-lossless`, `lossless`, `atmos`) |
| Names in every list | With Song names from region set, `/v1/catalog/{that sf}/{songs,albums,artists}?ids=` with the anonymous token replaces title, artist and album (`src/apple/names.ts`) in search, feeds, pages and stations. External ids and links keep the listing storefront, so previews and downloads are unchanged; missing ids, a failure or 5 s without an answer keep the names |
| `preview {externalId}` | The whole song: `webPlayback` (developer + media-user-token) → Widevine AAC-LC HLS → amhelper challenge → `acquireWebPlaybackLicense` → amhelper keys and decrypt → cached `.m4a` with an added `sidx` seek index and its `moov` durations zeroed (amhelper writes the whole length there, which AVFoundation adds to the fragments: twice the length), served from a loopback Range server under a random path. Any failure (no token, region, slow first fetch past ~15 s) answers `attributes.previews[0].url` (30 s AAC clip) instead |
| `artwork` | `artwork.url` template at 1200×1200 |
| `download {params,workDir}` | AMDL engine job (song links become album-track links) → `{ files:[{path, metadata, externalId, sourceUrl}] }` with per-track log lines, progress, and cancel → `POST /downloads/{id}/cancel` |
| `health` | token valid? AMDL installed? wrapper reachable and signed in (if configured)? → `healthy` / `degraded` with the reason |

`download.params` (P0): `url` (song, album, playlist or station link), `quality` (`alac` / `atmos` / `aac`),
`max_sample_rate`. Albums and playlists return many files, so the run stages them all for review.

## 4. Standard discovery capabilities (Aonsoku feature, for every plugin)

All of it is **additive to protocol v1**: new optional methods gated by `capabilities.*`. A plugin without the flag
is never called, so `NOT_SUPPORTED` stays the safety net. A server that predates these flags ignores them.

### 4.1 Shared models

```ts
type ItemKind = "track" | "album" | "artist" | "playlist" | "station";
interface DiscoveryItem {
  kind: ItemKind; externalId: string; title: string; subtitle?: string;   // artist line
  artist?: string; album?: string; durationSec?: number; releaseDate?: string;
  artworkUrl?: string; sourceUrl?: string; explicit?: boolean;
  quality?: { badges: ("hires-lossless" | "lossless" | "atmos" | "aac")[]; maxSampleRateHz?: number; maxBitDepth?: number };
  supportsInstantPreview?: boolean; downloadable?: boolean;
  isrc?: string; trackCount?: number; editorialNote?: string;
}
interface Section {
  id: string; title: string; subtitle?: string;
  layout: "hero" | "shelf" | "grid" | "list" | "chart";   // fixes MyGo's "no layout field"
  items: DiscoveryItem[]; more?: { feed: string; cursor: string };
}
interface ArtistRef { name: string; mbid?: string; ids?: Record<string /*provider*/, string> }
```

The server adds `provider`, rewrites artwork to `/v1/discovery/artwork`, and marks `inLibrary` from its commit
memory, as it does for search today.

### 4.2 Plugin methods

| Capability | Method | Returns | Lights up |
|---|---|---|---|
| `lookup: [...]` | `lookup {kind, externalId}` | `{ item, sections }` | Provider album/artist/playlist pages |
| `feeds: [...]` | `feed {feed, cursor?, limit}` | `{ title, sections, nextCursor }` | For You, New Releases, Charts sections on Explore |
| `releases` | `releases {artists: ArtistRef[], since}` | `{ items: DiscoveryItem[] }` (albums) | "New from your artists", "Not in your library" |
| `stations` | `stations {}` / `stationNext {stationId, session, history, feedback}` | `{ stations }` / `{ tracks, session }` | Provider stations |
| `recommend` | `recommend {seeds: {artists, tracks}, exclude, limit}` | `{ tracks }` | Discovery Station (mixer input) |
| `match` | `match {items: [{title, artist, album, durationSec, isrc}]}` | `{ matches: [{index, externalId, confidence, quality}] }` | "Lossless available" upgrade badges |

Standard feed ids: `for-you`, `new-releases`, `charts`. A plugin may add its own `x-<id>` feeds. These show as
extra sections on Explore, after the standard ones, titled with the plugin's name.

### 4.3 Server routes (new, under the `discovery` module)

- `POST /v1/discovery/explore { seeds?, exclude? }` → the Explore landing in one call:
  `{ sections, providerErrors }`, in a fixed order (Discovery Station, New from your artists, For you,
  New releases, Charts, Stations, then plugin `x-` feeds), a few items each, every section with `more`.
  Sections whose capability no plugin has are left out. It is a POST because the seeds travel in the body.
- `GET  /v1/discovery/feeds` → `{ feeds: [{ id, title, providers: [id] }] }`
- `GET  /v1/discovery/feeds/:feed?providers=&cursor=` → merged `{ sections, providerErrors, nextCursor }`
  (per-provider timeout isolation, sections tagged by provider, cached in `feed_cache`: charts 1 h, new releases 6 h).
  Serves a section's *See all* page.
- `GET  /v1/discovery/items/:provider/:kind/:externalId` → lookup page
- `POST /v1/discovery/releases { artists, since, providers? }` → deduplicated albums (normalized artist+title,
  best quality wins, other providers kept as `alternatives`)
- `GET  /v1/discovery/stations` · `POST /v1/discovery/stations/next { station | discovery: { seeds }, sessionId, history, feedback }`
- `POST /v1/discovery/match { items }` (P3)
- Plugin-contributed workflows: manifest `workflows` globs load as read-only presets with `source: "plugin"`.
  `recommendedWorkflows` maps item kind → workflow, so "Download album" needs no per-plugin client code.

### 4.4 Discovery Station (Aonsoku's own)

> Removed after P2: providers' own stations (Apple's Discovery Station among them) cover it, so
> `recommend`, the seeds and the mixer are gone. Kept below as the original plan.

Seeds come **from the client**: favourites, frequent artists, the current song. The client already owns the
account-scoped library, so the Companion needs no Subsonic credentials and stores no per-account taste.
The server mixer:

1. fans `recommend` out to every capable provider (Apple: `similar-artists` → `top-songs`, which needs no user token);
2. interleaves, drops what is in `exclude` (client-side library hits and session history) and repeats;
3. returns 5–10 preview tracks with a `sessionId`; `feedback: {externalId, signal: "more" | "less" | "skip"}`
   reweights seeds for that session (in memory, 2 h TTL).

The client refines `inLibrary` against its own library index (core Library domain), because the server's view is
only its commit memory.

### 4.5 Clients

- **Discovery section** keeps its tabs: **Explore** (today's Search tab, renamed: `ROUTES.COMPANION.ROOT`
  stays `/companion`, with new strings) · Runs · Files · Settings. No new tabs.
- **Explore** has two states driven by the search field:
  - *Empty query* → the landing page (`POST /explore`): a Discovery Station hero card, then the shelves in
    server order, each with *See all*. With no plugin offering any of these capabilities, it shows today's empty state.
  - *Any query* → today's search results replace the landing; clearing the field brings it back without a refetch
    (landing kept in the query cache, stale after 15 min).
- *See all* (`/companion/feed/:feed`) and provider item pages (`/companion/item/:provider/:kind/:id`) are new
  routes inside the Explore tab, added to `KeepAliveOutlet`'s `exclude` like `companion-run`. Explore's query
  and scroll live in a store, not the route.
- **Provider pages**: album header with quality badge ("Hi-Res Lossless · 24-bit/192 kHz"), release date and label,
  preview-playable track list, *Download album* (→ `recommendedWorkflows.album`), per-track *In library* marks.
- **Library integration** (Companion-gated, hidden otherwise): Home row "New from your artists"; artist page
  section "Not in your library"; "Start Discovery Station" on artist and song menus.
- **Station playback** reuses companion preview songs (`companion-preview:<path>`). The queue gets a
  *continuation source* (`{ kind: "companion-station", sessionId }`) that refills when ≤ 3 songs remain. Per the
  playback parity rule this lands in `web-controller` / `native-controller`, the Android `PlayerController` and the iOS
  `PlayerStore` together (core Queue: `continuation` field + `Companion.stationNext` RPC). Station songs stay on
  the device like any preview.
- Player actions on a station song: *Add to library* (single-track run, toast on review), *Less like this*.

### 4.6 What the MyGo plugin interface lacks, and how this design covers it

| MyGo limit | Here |
|---|---|
| No play source | `Section.id` / feed / album travel with the preview song as `playContext` |
| No layout or animated covers | `Section.layout`; `editorialNote`; animated covers deferred |
| No library state for a song | `inLibrary` (server commit memory, refined by the client) |
| No quality display | `DiscoveryItem.quality` badges and sample rate/bit depth |
| No autoplay | Stations + `recommend` + queue continuation source |
| Settings can't list accounts | `check_wrapper` reports them; `sign_in` / `sign_out` change them |

## 5. Phases

| Phase | Scope | Touches |
|---|---|---|
| **P0** | Plugin: search, preview, artwork, download through the AMDL engine; workflow in README | plugin repo only |
| **P1** | `lookup` + `feeds` + plugin workflows + `recommendedWorkflows`; Search → Explore with its landing page, See all and provider pages (web, Apple). Built as `GET /v1/discovery/explore`, `/feeds/:provider/:feed` and `/items/:provider/:kind/:id`; Apple serves `charts` (`/charts`, cursor `<type>:<offset>`) and `for-you` (`/me/recommendations`, needs the media-user-token), and album, playlist and artist pages; Apple has no public new-releases list | companion-server, core companion schemas, `src/`, `ios/` |
| **P2** | `stations` + `recommend` + Discovery Station mixer; queue continuation on every playback stack. Built as `GET /v1/discovery/stations` and `POST /v1/discovery/stations/next` (sessions and the mixer in the server's memory); Apple lists the Personal Station (`/me/stations`, media-user-token) and plays it through `POST /me/stations/next-tracks/{id}`, and recommends from seeds with `top-songs` and `similar-artists` (no user token). Clients keep a station playing by appending previews to the queue when three or fewer remain (web and Electron in the renderer, Apple in `PlayerStore`); Android has no Companion screens yet, so nothing starts a station there | + core Queue, Android, iOS |
| **P3** | `releases` + `match`: New from your artists, Not in your library, lossless upgrade, watched artists with a 6-hourly check and run notifications | + Home, artist pages |

## 6. Risks and open questions

- Apple developer-token scraping breaks when the web player bundle changes. Mitigation: cache the token, re-scrape on 401,
  and report `degraded` health with the reason.
- Downloading requires an active subscription and is for personal use. Plugin README and settings say so.
- The AMDL download depends on GitHub access from the Companion host (same as yt-dlp; honours an http(s) catalog proxy).
- AMDL's `/api/v1` is unauthenticated, so the engine only listens on 127.0.0.1; a new AMDL major is never auto-installed.
- Account-scoped taste: seeds per request keep the Companion device-level. Do we also want server-side watched
  artists (P3)? If so they must be keyed by the client's account scope hash, not stored globally.
- Contract fixtures: every new route needs fixtures in `packages/core/src/companion/fixtures/` and core schemas.
- The local wrapper (Wrapper source `local`) is AMDL's `native-lite`, run by the engine with `amdl serve --wrapper-dir
  --wrapper-bundle`. The plugin downloads the runtime from AMDL's pin (`wrapper-pins/native-lite-runtime-v2.json`),
  accepting only protocol 2 archives from native-lite's GitHub releases with a matching size and sha256. It runs only on
  macOS arm64 and Linux x86_64 (glibc 2.38+); elsewhere a wrapper-manager is still needed. Sign-in uses the same `sign_in` action as a remote wrapper.
- Whole-song previews rely on amcore-go's embedded Widevine L3 device and Apple's web playback endpoints, either of
  which Apple can revoke or change. They degrade to the 30-second clip, and health names the reason. amhelper is built
  by this plugin's release CI from a pinned amcore-go tag and commit, since amcore-go publishes no binaries.
- The experimental AMDL 2.7 (`AmdlLine`) differs from 2.3 in what the plugin has to do: its own engine replaces the
  local wrapper; account tokens are read from `amdl-next/accounts/accounts/<id>/session.json`, after
  `GET /accounts/{id}/media-user-token` has AMDL renew them (it never returns one); the separator between artists is
  a processing rule (`PUT /rules/{id}`), since 2.7 imports `artist_separator` only once; `aac-classic` is 2.3's
  `aac-lc`; and albums bring their music videos, which the plugin asks for in `sd`, cancels once the songs are done
  and leaves out. AMDL migrates its database forward only, so each line keeps its own folder.
