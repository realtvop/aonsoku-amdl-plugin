# Apple Music for the Aonsoku Companion Server

A Companion Server plugin that brings Apple Music into Aonsoku's
**Explore** page and the Companion's workflows:

- **Search** songs, albums and playlists in the Apple Music catalog, or
  paste an Apple Music link to find exactly that item.
- **Preview** any song in Aonsoku's player: the whole song, in the AAC
  the Apple Music website plays, or Apple's 30-second clip when it cannot
  be played whole.
- **Download** songs, albums, playlists and stations in ALAC (up to
  24-bit/192 kHz), Dolby Atmos or AAC, with full tags, artwork and synced
  lyrics, through [AMDL](https://github.com/AMDL-Web/apple-music-downloader).

Search and 30-second previews work right after you install the plugin.
Whole-song previews need an Apple Music subscription, either through a
wrapper or a `media-user-token` (see below). Downloads need a
subscription and a *wrapper*, a small service that holds your Apple Music
sign-in and supplies decryption keys. The plugin can download and run one
for you on macOS (Apple silicon) and Linux x86_64.

> Only download music you are entitled to under your Apple Music
> subscription, for your own personal use. You are responsible for
> complying with Apple's terms and the law where you live.

## How it works

```
Aonsoku ──► Companion Server ──► this plugin ──┬─► Apple Music catalog (search, clips, artwork)
                                               ├─► amhelper ──► Apple web playback (whole songs)
                                               └─► AMDL engine ──► wrapper ──► Apple
                                                (both private, 127.0.0.1)
```

- The plugin reads Apple Music's public catalog with the same token the
  Apple Music web player uses. It needs no account.
- To download, it runs a private AMDL engine (`amdl serve`) on a loopback
  port, with its own config, database and folders under the plugin's data
  folder. The engine fetches, decrypts and tags each track. The plugin then
  moves the finished files into the run's work folder, where the Companion
  stages them for review or imports them into Navidrome.
- The AMDL binary is downloaded on first use from AMDL's GitHub releases,
  checked against the release's `SHA256SUMS`, and kept on AMDL 2.3, the
  release this plugin was tested with (patches of it are taken). Newer
  AMDL has no local wrapper for the plugin to start, so it runs only with
  the experimental setting below; one installed earlier without it is
  replaced by 2.3. To use your own build instead, set `AMDL_BIN` in the
  Companion's environment (see below).
- Previews play the way music.apple.com does: Apple's web playback answers
  a Widevine-protected AAC stream (256 kbit/s), and amhelper, the web
  playback helper from [amcore-go](https://github.com/AMDL-Web/amcore-go),
  gets its key and decrypts it. The plugin keeps each song whole on the
  server (up to 500 MB, the least recently played go first), so the player
  can seek, and serves it to the Companion on a loopback port. The first
  play of a song that takes more than about 15 seconds to fetch plays its
  30-second clip, and the next play is whole. Previews never leave the
  device that plays them, and they are not downloads: downloads always go
  through AMDL in lossless.
- amhelper has no releases of its own, so this plugin's releases build it
  from a pinned amcore-go version for Linux and macOS (x86-64 and arm64).
  The plugin downloads the build from the release of its own version and
  checks it against that release's `SHA256SUMS`. To use your own build,
  set `AMHELPER_BIN`.

## Install

In Aonsoku, open **Settings → Companion → Plugins → Install**, and enter
this repository: `realtvop/aonsoku-amdl-plugin`. The Companion installs
the latest release.

Prebuilt AMDL binaries exist for Linux and macOS on amd64 and arm64. On
any other system, install AMDL yourself and set `AMDL_BIN`.

## Set up a wrapper for downloads

There are two ways: let the plugin run AMDL's own wrapper on the
Companion's machine, or run a wrapper-manager yourself.

### A wrapper on this server (simplest)

Set **Wrapper** to `On this server`. The plugin then downloads AMDL's `native-lite`
wrapper for this machine (about 30 MB), the same build `amdl wrapper
install` would pick: it reads AMDL's pin file and checks the download
against its sha256. The download engine runs it on a loopback port, starts
it again after a crash, and points downloads at it. It needs no extra
container, no QEMU and no privileges. The plugin checks AMDL's pin every
six hours and the engine moves to a new build without losing signed-in
accounts, which live in the plugin's data folder under `amdl/wrapper`.

- It runs on **macOS on Apple silicon** and **Linux x86_64** only. On
  Linux it needs glibc 2.38 or newer (the Companion's Docker image has
  2.41). Linux arm64 hosts and Intel Macs need a wrapper-manager (below).
- Health says `Downloading AMDL's local wrapper` until it is ready, then
  asks you to sign in, as below.
- If it does not start, health shows the wrapper's error, and the server
  log has its output under `[amdl]`.

Nothing of Apple's ships with this plugin: the runtime comes from AMDL's
releases only when you set **Wrapper** to `On this server`.

### AMDL 2.7 (experimental)

AMDL 2.7 signs in to Apple Music and decrypts by itself, so it needs no
local wrapper. Set **AMDL version** to `2.7 (experimental)` to try it:

- The plugin installs AMDL 2.7 instead of 2.3. It keeps 2.7's database and
  accounts in `amdl-next` in its data folder, apart from 2.3's `amdl`, so
  turning it off goes back to 2.3 as it was. Sign in again (Sign in on this
  page) after turning it on.
- It replaces the `2.4 (experimental)` of plugin 0.7, which now means 2.7
  and keeps its accounts. AMDL migrates 2.4's database on the first start,
  and leaves a copy next to it (`amdl.db.*.bak`), since 2.4 cannot open the
  new one.
- With **Wrapper** `On this server`, no wrapper is downloaded. AMDL keeps
  each account's media-user-token with the account, and whole-song
  previews, For You and stations read it from there, so they need no
  token in the settings.
- With **Wrapper** `Remote`, AMDL 2.7 uses the wrapper-manager as before;
  accounts signed in here are used first for their storefronts.
- AMDL 2.7 also downloads the music videos of an album or playlist, and
  has no setting against it. The plugin asks for the smallest ones, stops
  the job once its songs are done, and leaves the videos out.
- It runs wherever AMDL 2.7 has a build: macOS and Linux, amd64 and arm64.

### A wrapper-manager

Run AMDL-Web's
[wrapper-manager](https://github.com/AMDL-Web/wrapper/tree/amdl/manager)
next to the Companion. With Docker Compose, copy the commented
`wrapper-manager` service and its `wrapper-data` volume from AMDL's
[`deploy/docker-compose.yml`](https://github.com/AMDL-Web/apple-music-downloader/blob/main/deploy/docker-compose.yml)
into the Companion's compose file. It listens on
`http://wrapper-manager:8080` and keeps its accounts in that volume.

Leave **Wrapper** at `Remote` and point the plugin at it in either of
these ways:

- **Plugin setting:** set **Remote wrapper address** to
  `http://wrapper-manager:8080`.
- **Companion service:** declare it in the Companion's `config.toml`, so
  other plugins and workflows can use it as well:

  ```toml
  [[services]]
  id = "apple-music-wrapper"
  name = "Apple Music wrapper"
  type = "external"
  url = "http://wrapper-manager:8080"
  health_url = "http://wrapper-manager:8080/status"
  ```

If the wrapper sits behind a gateway that checks a key, put the same key
in **Remote wrapper key**.

On arm64 hosts wrapper-manager runs only in its QEMU variant. See
[AMDL's deployment notes](https://github.com/AMDL-Web/apple-music-downloader/blob/main/docs/deployment.md)
for that and for NAS setups.

### Sign in to Apple Music

Either wrapper has to be signed in to an Apple Music account. On the
plugin's page in Aonsoku (Settings → Companion → Plugins → Apple Music),
run **Sign in**: it asks for the Apple ID and password, then for the
six-digit code Apple shows on your other devices. Enter the code within a
minute. AMDL passes them to the wrapper, and neither the plugin nor the
Companion stores them. **Check wrapper** lists who is signed in, and
**Sign out** signs an account out. Signing in needs an Aonsoku app recent
enough to show action fields; with an older one, sign in from a terminal
with the helper the plugin writes into its data folder:

```bash
docker exec -it companion /data/plugin-data/apple-music/bin/amdl-cli wrapper login
```

Change `companion` and `/data` to your container's name and data folder.
A bare wrapper-lite cannot sign in either way; sign in where it runs.

Both kinds of wrapper can hold several accounts, one per storefront. Each
account downloads from its own storefront.

## Explore

With a Companion that has Explore (P1), the plugin fills Discovery's
landing page and its pages:

- **For You**: your Apple Music recommendations. They need the account's
  `media-user-token` (the setting, or a wrapper-manager v2 or local wrapper
  that hands it out, as for whole-song previews); without one the section
  is not shown. When Apple refuses the token the plugin asks the wrapper
  for a fresh one and tries again; when it still fails, Discovery shows
  the error and loads For You again next time instead of hiding it.
- **Album, playlist and artist pages**: an album's or playlist's tracks to
  preview and download, and an artist's top songs, albums, singles and
  similar artists. Songs, also those from search, For You and stations,
  link to their artist's and album's page (Go to artist, Go to album).

Apple's public API has no New Releases list, so the plugin leaves that
section to other plugins.

With a Companion that has stations (P2):

- **Stations**: your Personal Station, then the stations Apple recommends
  to you (such as Apple's Discovery Station), played a few songs at a time.
  They need the media-user-token; without one none is listed. For You
  leaves them out, so each shows once.

## Whole-song previews

Whole songs need a `media-user-token`, the token music.apple.com keeps for
a signed-in subscriber. The plugin finds one in either of two ways:

- **The wrapper** (nothing to set): with a wrapper-manager v2 (an address
  or the `apple-music-wrapper` service) or the local wrapper, amhelper
  asks it for the token of its signed-in account, and gets a new one when
  Apple refuses the old.
- **Media user token** setting: sign in at
  [music.apple.com](https://music.apple.com) in a browser, open the
  developer tools, and copy the value of the `media-user-token` cookie.
  It lasts months, but this plugin cannot renew it; paste a new one when
  previews fall back to clips with "token rejected" in the log.

Health says which previews play (`Previews: whole songs`, or the reason
they are clips). Songs not sold in the account's region play their clips.
Set **Previews** to `clip` to never fetch whole songs.

## Settings

| Setting | What it does |
|---|---|
| Search region | The country search and links use, such as `us` or `jp`. |
| Song names from region | Discover, previews and tags use this country's names and language. See [Names from another region](#names-from-another-region). |
| Wrapper | `Remote` (a wrapper-manager you run) or `On this server` (AMDL's own, downloaded here). |
| AMDL version | `2.3`, or `2.7 (experimental)`, which signs in itself instead of using a local wrapper. See [AMDL 2.7](#amdl-27-experimental). The version running shows in the plugin's status. |
| Remote wrapper address, key | The wrapper-manager and its gateway key. Empty address: the `apple-music-wrapper` service. |
| Previews | `Whole song` (falling back to the clip) or `30-second clip`. |
| Media user token | For whole-song previews; empty asks a wrapper-manager v2. |
| Download quality | `Lossless`, `Dolby Atmos`, `AAC` (each falling back to the next) or `Custom`. |
| Custom codec order | With `Custom`: any of `alac`, `ec3`, `ac3`, `aac`, `aac-binaural`, `aac-downmix`, `aac-classic` (the AAC of older releases; AMDL 2.3 calls it `aac-lc`), in order; also `he`, `xhe`, `he-binaural`, `he-downmix` on AMDL 2.7 (codecs the running AMDL lacks are left out). |
| Fall back to the next codec | Off: a song Apple lacks in the first codec is skipped. |
| Max sample rate, Max bit depth | Lossless limits. |
| Lossless files | `ALAC (.m4a)`, as Apple serves them, or `FLAC (.flac)`, converted without loss. FLAC needs AMDL 2.7; on 2.3 files stay ALAC and the run's log says so. AAC and Dolby files are always `.m4a`. A picture in a FLAC file is at most 16 MiB, so prefer JPG covers. |
| Lyrics, Lyrics extras | Synced lyrics by line or word; translation and romanization lines. |
| Cover size, Cover format, Embed cover | The embedded artwork. |
| Separator between artists | Joins several credited artists in the tags, such as `; `. |
| Verify files, Damaged lossless audio | Check each file; for Apple's damaged Lossless frames, keep them bit-exact or remove the click. |
| Albums at once, Songs at once, Attempts per step | AMDL's concurrency and retries. |
| Apple CDN IP | An Apple audio server to use instead of DNS. |
| Proxy | For Apple Music catalog and GitHub requests; audio stays direct. |

Choices from 0.5 and earlier (`alac`, `192000`, `local`…) still read the
same.

Changing a setting restarts the plugin and its engine. A download in
progress is lost, so wait for it to end first.

AMDL's file layout, standalone cover files, animated covers and `.ttml`
lyrics are not offered: the server names and files each song itself on
import.

### Names from another region

With Song names from region set, songs, albums and artists show that
storefront's names in search, For You, the album, playlist and artist pages,
stations and the player: with the account in Taiwan and `jp` here,
"Uchiagehanabi" is 打上花火. Only the names change; items still play and
download from the region that listed them. Something that storefront lacks
under the same id keeps its name, and so does everything when the names
cannot be read within five seconds. Playlists, stations and shelf titles keep
the names Apple gives them. Songs already in the queue or the play history
keep the names they were played with.

The same names go into the tags of downloads.

AMDL reads song details with the signed-in account, and Apple serves an
account only its own region, so its tags are in that region's names (AMDL
2.3 also asks for Simplified Chinese where the region offers it). With
Song names from region set, the plugin reads each downloaded song again from
that storefront, in its own language, with the anonymous web token, which
any storefront answers, and returns its title, artist, album, album
artist, genre, track and disc numbers and year as the file's metadata,
several artists joined by Separator between artists as AMDL does. The
Companion writes them into the file as soon as the download is staged
(it needs `python3` with mutagen, as in its Docker image), with the sort
names that matched AMDL's; it keeps the track and disc totals and the full
release date. A song the storefront lacks keeps AMDL's tags. The composer,
lyrics and their translation still come from the account.

### Actions

- **Check wrapper**: starts the engine and reports whether the wrapper is
  reachable, and which accounts are signed in with their storefronts.
- **Sign in**: signs an Apple Music account in, with its two-step code.
- **Sign out**: signs an account out of the wrapper (by its Apple ID, as
  Check wrapper lists it) and deletes its data there.
- **Update AMDL**: installs the newest AMDL 2.3 release (2.7 with the
  experimental setting) now, instead of
  waiting for the plugin's own check every six hours. It waits for running
  downloads to end.

### Using your own AMDL

Set `AMDL_BIN=/path/to/amdl` in the Companion's environment. The plugin
then runs that binary and never downloads one. It needs AMDL 2.3, or 2.7
with **AMDL version** `2.7 (experimental)` (2.7 no longer takes the local
wrapper's `--wrapper-dir`).

Likewise, `AMHELPER_BIN=/path/to/amhelper` runs your own amhelper, such as
one built with
`go install github.com/AMDL-Web/amcore-go/cmd/amhelper@v0.2.4`, on
platforms this plugin's releases have no build for.

## Workflow

`workflows/apple-music-lossless.yml` downloads one link and stages it for
review, or imports it into Navidrome right away. Paste it into the
Companion's workflow editor. Its inputs are:

- `url`: a song, album, playlist or station link. Artist links, music
  videos and private library playlists are refused.
- Quality and Max sample rate: `Default` uses the plugin's settings;
  anything else overrides them for this run.
- `auto_import`: imports into Navidrome without review.

AMDL writes complete tags, artwork and lyrics, and the Companion writes
the plugin's localized names into the files when they are staged, so a
workflow pasted before 0.6.0, without the Write tags step, gets them too
(with a Companion that has this change). The Write tags step
(`builtin/metadata-normalize`) only tidies the tags after that.

## Develop

```bash
bun install
bun test
bunx tsc --noEmit
bunx biome check .
```

To try a call against a local Companion checkout, run this from its
`companion-server/` folder:

```bash
bun run plugin:run ../path/to/aonsoku-amdl-plugin search '{"query":"daft punk","type":"track"}'
```

The tests run a fake `amdl` (`test/fixtures/fake-amdl.ts`) and never reach
Apple or GitHub.

To publish a release, run the **Release** workflow on `main` from the
Actions tab with `patch`, `minor`, `major` or an exact version such as
`0.8.0` (a version with a hyphen, such as `0.8.0-beta.1`, is a prerelease).
It sets `version` in `plugin.json`, commits and tags that, checks the
plugin, packs it, builds amhelper and attaches them with their
`SHA256SUMS` to a GitHub release. Pushing a tag such as `v0.8.0` that
matches `version` in `plugin.json` releases it the same way.

## License

AGPL-3.0-only. AMDL is a separate program under its own license. It is
downloaded at run time and is not part of this plugin.
