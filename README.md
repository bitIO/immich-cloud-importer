# Immich cloud importer

Personal tooling to migrate my media into a self-hosted [Immich](https://immich.app/)
server, in independent sections. Each one is run from its own folder, with
its own `.envrc` (direnv) and its own gitignored local data.

| Section | What | Status |
|---------|------|--------|
| [`apple-photos/`](apple-photos/README.md) | Apple Photos (iCloud) library → Immich: `osxphotos` export + Immich CLI upload, year-by-year, sync check, dates fixer, albums, web dashboard | done |
| [`videos/`](videos/README.md) | Hockey videos from an external disk → Immich: inventory, duplicates, reviewed upload, web dashboard | done |
| [`google-takeout/`](google-takeout/README.md) | Google Photos photos and videos → Immich, from a Google Takeout export | inventory, dashboard and upload of reviewed items; albums pending |
| [`fixer/`](fixer/README.md) | Fixes on what is already on Immich: photos without a location (proposals from nearby, duplicate or similar photos, map, bulk apply) | locations |

Order: Apple Photos first, videos second, Google Takeout last (it is the one
most likely to overlap with what is already on Immich).

## Shared prerequisites

- An Immich server with an API key (Web UI → User Settings → API Keys)
- [`@immich/cli`](https://www.npmjs.com/package/@immich/cli) (`npm i -g @immich/cli`),
  logged in with `immich login <url> <key>` (stored in `~/.config/immich/auth.yml`,
  which the scripts also read for API calls)
- [`direnv`](https://direnv.net/): `cd <section> && cp .envrc.example .envrc && direnv allow`
- Section-specific tools (`osxphotos`, `ffmpeg`, `immich-go`…) are listed in each section's README

## Conventions

- Destructive or uploading actions are a **dry run by default**; add `--live`.
- Personal data (`.envrc`, logs, generated dashboard JSON, thumbnails, Takeout
  archives) is gitignored per section; only code and docs are committed.
- Agents: see [`AGENTS.md`](AGENTS.md).

## License

Unlicense — do whatever you want.
