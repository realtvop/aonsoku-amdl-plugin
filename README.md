# Apple Music for the Aonsoku Companion Server

A Companion Server plugin that brings Apple Music into Aonsoku's
**Explore** page and the Companion's workflows:

- **Search** songs, albums and playlists in the Apple Music catalog, or
  paste an Apple Music link to find exactly that item.
- **Preview** any song: 30-second clips play instantly in Aonsoku's player.
- **Download** songs, albums, playlists and stations in ALAC (up to
  24-bit/192 kHz), Dolby Atmos or AAC, with full tags, artwork and synced
  lyrics, through [AMDL](https://github.com/AMDL-Web/apple-music-downloader).

Search and previews work right after you install the plugin. Downloads
need an Apple Music subscription and a *wrapper*, a small service that
holds your Apple Music sign-in and supplies decryption keys.

> Only download music you are entitled to under your Apple Music
> subscription, for your own personal use. You are responsible for
> complying with Apple's terms and the law where you live.

## How it works

```
Aonsoku ──► Companion Server ──► this plugin ──┬─► Apple Music catalog (search, previews, artwork)
                                               └─► AMDL engine ──► wrapper ──► Apple
                                                    (private, 127.0.0.1)
```

- The plugin reads Apple Music's public catalog with the same token the
  Apple Music web player uses. It needs no account.
- To download, it runs a private AMDL engine (`amdl serve`) on a loopback
  port, with its own config, database and folders under the plugin's data
  folder. The engine fetches, decrypts and tags each track. The plugin then
  moves the finished files into the run's work folder, where the Companion
  stages them for review or imports them into Navidrome.
- The AMDL binary is downloaded on first use from AMDL's GitHub releases,
  checked against the release's `SHA256SUMS`, and kept up to date within
  AMDL 2.x. To use your own build instead, set `AMDL_BIN` in the
  Companion's environment (see below).

## Install

In Aonsoku, open **Settings → Companion → Plugins → Install**, and enter
this repository: `realtvop/aonsoku-amdl-plugin`. The Companion installs
the latest release.

Prebuilt AMDL binaries exist for Linux and macOS on amd64 and arm64. On
any other system, install AMDL yourself and set `AMDL_BIN`.

## Set up a wrapper for downloads

Run AMDL-Web's
[wrapper-manager](https://github.com/AMDL-Web/wrapper/tree/amdl/manager)
next to the Companion. With Docker Compose, copy the commented
`wrapper-manager` service and its `wrapper-data` volume from AMDL's
[`deploy/docker-compose.yml`](https://github.com/AMDL-Web/apple-music-downloader/blob/main/deploy/docker-compose.yml)
into the Companion's compose file. It listens on
`http://wrapper-manager:8080` and keeps its accounts in that volume.

Then point the plugin at it in either of these ways:

- **Plugin setting:** set **Wrapper address** to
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
in **Wrapper key**.

On arm64 hosts wrapper-manager runs only in its QEMU variant. See
[AMDL's deployment notes](https://github.com/AMDL-Web/apple-music-downloader/blob/main/docs/deployment.md)
for that and for NAS setups.

### Sign in to Apple Music

The wrapper has to be signed in to an Apple Music account. Aonsoku cannot
take a password from a plugin yet, so sign in from a terminal with the
helper the plugin writes into its data folder. First run the plugin's
**Check wrapper** action once, which starts the engine. Then run:

```bash
docker exec -it companion /data/plugin-data/apple-music/bin/amdl-cli wrapper login
```

Change `companion` and `/data` to your container's name and data folder.
`amdl-cli` asks for the Apple ID, the password and the two-step code. AMDL
passes them to the wrapper and never stores them. `amdl-cli wrapper status`
shows who is signed in.

A wrapper-manager can hold several accounts, one per storefront. Each
account downloads from its own storefront.

## Settings

| Setting | What it does |
|---|---|
| Storefront | The country whose catalog search and links use, such as `us`, `jp` or `gb`. |
| Wrapper address | The wrapper the downloads use. When empty, the `apple-music-wrapper` service is used. |
| Wrapper key | The key a gateway in front of the wrapper checks, if any. |
| Quality | `alac` (lossless, falling back to AAC), `atmos` (Dolby Atmos, falling back to ALAC then AAC) or `aac`. A workflow input can override it per run. |
| Highest ALAC sample rate | Caps hi-res downloads, such as 48 kHz for players that cannot play 192 kHz. |
| Lyrics | `line` or `word` synced lyrics, embedded and saved as `.lrc`; or `none`. |
| Catalog proxy | An `http://`, `https://` or `socks5://` proxy for Apple Music and GitHub requests, for regions where they are blocked. |

Changing a setting restarts the plugin and its engine. A download in
progress is lost, so wait for it to end first.

### Actions

- **Check wrapper**: starts the engine and reports whether the wrapper is
  reachable and signed in.
- **Update AMDL**: installs the newest AMDL 2.x release now, instead of
  waiting for the plugin's own check every six hours. It waits for running
  downloads to end.

### Using your own AMDL

Set `AMDL_BIN=/path/to/amdl` in the Companion's environment. The plugin
then runs that binary and never downloads one. It needs AMDL 2.3 or later.

## Workflow

`workflows/apple-music-lossless.yml` downloads one link and stages it for
review, or imports it into Navidrome right away. Paste it into the
Companion's workflow editor. Its inputs are:

- `url`: a song, album, playlist or station link. Artist links, music
  videos and private library playlists are refused.
- `quality` and `max_sample_rate`: override the plugin's settings for this
  run.
- `auto_import`: imports into Navidrome without review.

AMDL already writes complete tags, artwork and lyrics, so the workflow has
no metadata or lyrics steps.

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

To publish a release, push a tag such as `v0.1.0` that matches `version` in
`plugin.json`. CI checks the plugin, packs it and attaches the archive and
its `SHA256SUMS` to a GitHub release.

## License

AGPL-3.0-only. AMDL is a separate program under its own license. It is
downloaded at run time and is not part of this plugin.
