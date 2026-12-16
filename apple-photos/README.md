# Apple Photos → Immich migration

Section 1 of the repo ([`../README.md`](../README.md)). Run everything from this
folder (`apple-photos/`), with its own `.envrc`.

Step-by-step migration of an Apple Photos (iCloud) library to a self-hosted
[Immich](https://immich.app/) server, running on macOS.

The whole approach is: **export from Apple Photos with `osxphotos`, upload with
the Immich CLI.** This repo wraps those two tools so the migration can run in
incremental, reviewable steps (one day, one month, one year) instead of one
giant risky operation.

> Based on [From Apple Photos to Immich](https://baty.net/posts/2025/12/from-apple-photos-to-immich/)
> and the [osxphotos README](https://github.com/RhetTbull/osxphotos).

## Files

| File | Purpose |
|------|---------|
| `migrate.sh` | Main tool: single-day/month/year export, upload, review, retry, doctor |
| `migrate-year.sh` | Fire-and-forget whole-year migration, day by day, backward |
| `list-years.sh` | Print every year in the library: photo counts + migration status (emoji table) |
| `sync-check.sh` | Compare a year's assets in Apple Photos vs Immich; report discrepancies + suggested commands |
| `collage-dates.py` | Find the date of 1970 collages by recognising their source photos in the library (read-only; run with `uv`) |
| `fix-dates.sh` | Apply dates picked in the dashboard to placeholder-date (1970) photos: Photos + Immich, uploads only those |
| `sync-albums.sh` | Recreate the Apple Photos albums and favorites on Immich from already-uploaded photos (no download) |
| `dashboard/` | Static web dashboard of the migration status — see [`dashboard/README.md`](dashboard/README.md) |
| `AGENTS.md` | Conventions and safety notes for coding agents working on this repo |
| `.envrc.example` | Template for your local `.envrc` (gitignored — copy it, then edit paths) |
| `immich-import/` | Working directory for exports, reports, logs (gitignored) |

## Requirements

- macOS with the Apple Photos library you want to migrate
- [`osxphotos`](https://github.com/RhetTbull/osxphotos) 0.76+ — install:
  `brew tap RhetTbull/osxphotos && brew install osxphotos`
- [`@immich/cli`](https://www.npmjs.com/package/@immich/cli) — install: `npm i -g @immich/cli`
- An Immich server with an API key (Web UI → User Settings → API Keys)
- The **Photos app open** while exporting if the library is set to *Optimize Mac
  Storage* (originals are downloaded from iCloud on demand)

> **macOS 26 (Tahoe)** is only partially supported by osxphotos; shared albums
> may not be readable. Run `migrate.sh doctor` to check.

## Setup

```bash
cd apple-photos
cp .envrc.example .envrc            # create your local config
direnv allow                          # loads .envrc (env vars + usage banner)
migrate.sh doctor                     # check tools + library detection
migrate.sh login http://your-immich:2283/api YOUR_API_KEY
list-years.sh                         # see what years you have
```

## Workflow

1. **Inventory** — `list-years.sh` shows which years have photos.
2. **Start small** — export a single day and upload it, to validate end-to-end:
   ```bash
   migrate.sh export --date 2026-07-06 --download-missing
   migrate.sh upload --path ~/immich-import/2026-07-06 --live
   ```
3. **Go by year** — fire and forget one year at a time:
   ```bash
   migrate-year.sh 2024 --dry-run     # preview the day-by-day plan
   nohup migrate-year.sh 2024 > year-2024.log 2>&1 &
   ```
4. **Retry what couldn't be downloaded** — see *Missing photos* below.
5. **Verify with sync-check** — after (or while) migrating, check a year end-to-end:
   ```bash
   sync-check.sh --year 2025
   sync-check.sh --all --out sync-report.txt
   ```
   It pulls every asset from Immich (via the API, using the key from `auth.yml`)
   and matches them against Apple Photos by filename (case-insensitive, handles
   `_edited.*` variants, osxphotos `name (1).ext` clash renames, several photos
   sharing one filename, and phone-backup copies). Hidden Live Photo video parts
   are never reported as extra. Accents are compared Unicode-normalized; duplicates
   inside Apple Photos (same name and second) count once, as Immich stores them
   once; and a photo not found by name is confirmed by file hash (SHA-1 vs Immich
   checksum), which catches placeholder dates like 2001-01-01. Burst frames that
   Photos hides show up as extra. The report lists assets
   **missing from Immich** with a suggested `migrate.sh export --date …` /
   `retry-missing` command per date, and **extra assets on Immich** not present
   in Apple Photos (phone backups / duplicates to review).
6. **Dashboard** — a web view of the whole migration (per-year progress,
   what is on Immich, what is missing, problems with their fix command):
   ```bash
   dashboard/build-status.sh            # local state only (fast)
   dashboard/build-status.sh --sync     # + Immich comparison (sync-check --all --json)
   python3 dashboard/serve.py           # open http://localhost:8000
   ```
7. **Fix placeholder dates** — photos dated 1970-01-01 (no real date) are listed
   in the dashboard under *Fechas por corregir*, with a thumbnail and date hints
   from photos with a nearby camera number. These photos are Instagram collages:
   `./collage-dates.py` (needs [`uv`](https://docs.astral.sh/uv/)) splits each one
   along its white lines, finds every piece among the library photos taken around
   the hints (SIFT features + RANSAC, so crops, rotation and filters are fine) and
   suggests the newest source photo's date. The dashboard shows the photos it
   recognised (green = confirmed piece, ≥30 matching points; dashed amber =
   possible, 15–29) next to the collage, with their dates. Redo one collage with a
   wider window: `./collage-dates.py --days 30 --only IMG_6857.JPG`. Pick a date and save (needs
   `dashboard/serve.py`, which stores it in `dashboard/dates.json`), then:
   ```bash
   ./fix-dates.sh            # dry run
   ./fix-dates.sh --live     # Photos (osxphotos timewarp) + export + upload + Immich date
   ```
   It changes the date **in the Photos library too**, uploads only those photos
   and sets `dateTimeOriginal` on Immich (verified afterwards). Applied photos
   leave `dates.json`; failed ones stay for a retry.
8. **Albums last** — once everything is migrated, recreate the Photos albums on Immich:
   ```bash
   ./sync-albums.sh          # dry run: albums, photos found, photos to add
   ./sync-albums.sh --live   # create missing albums and add the photos
   ```
   It downloads nothing: each album photo is matched to its Immich asset by name and
   date (by file hash as a fallback). Folders become part of the name
   (`Hockey/2018 - Benfica` → `Hockey · 2018 - Benfica`). Rerunning only adds what is missing.
   It ends with a table per album: photos in Photos, expected on Immich, what Immich
   holds now (re-read from the server) and a status (`ok`, `N missing`, `N extra`).
   It also marks Photos favorites as favorites on Immich (and reports them).
   `--live` exits non-zero if an album or the favorites still lack photos.

## `migrate.sh` commands

```
export --year YYYY | --month YYYY-MM | --date YYYY-MM-DD [--download-missing|--no-download-missing]
    Export one batch to $EXPORT_ROOT/<label>. Re-running the same batch only
    exports what's new/changed (osxphotos export DB). --download-missing is on
    by default (Optimize Mac Storage); needs Photos running.

upload --path DIR [--live] [--albums] [--delete]
    Upload a folder to Immich. Defaults to a DRY RUN; add --live to actually
    upload. --albums creates Immich albums from subfolders (use for the album
    pass later). --delete removes local files after upload.

review
    List photos with missing/suspicious dates (epoch placeholders, future
    dates) — the ones no date batch will ever cover.

retry-missing --year YYYY [--dry-run]
    Re-attempt photos recorded in $EXPORT_ROOT/year-YYYY/missing.txt: re-download
    from iCloud, upload recovered ones, prune them from the list. Backfills the
    list automatically if absent. Photos no longer in iCloud stay in the list —
    edit missing.txt to drop them once verified.

status          List exported batches under $EXPORT_ROOT with file counts.
login <url> <api-key>   Store Immich credentials.
doctor          Check tools, library detection, and readiness.
help            This help.
```

## `list-years.sh`

Year inventory with migration status, read from the per-year folders under
`$EXPORT_ROOT` (`.state`, `missing.txt`):

```
YEAR    PHOTOS  ST   INFO
1970        13  ⚠️  suspicious date — check · not migrated
2024      1022  ✅  migrated
2026       471  ⬜  not migrated

  ✅ migrated        all days exported + uploaded
  ⚠️ needs attention  failed days or still-missing photos (retry-missing)
  ⏳ in progress      some days left to process
  ⬜ not migrated     no export started (run migrate-year.sh)
```

## `migrate-year.sh`

Fire-and-forget whole-year migration:

```
migrate-year.sh 2024            # Dec 31 2024 → Jan 1 2024, day by day
migrate-year.sh 2026            # today → Jan 1 2026 (current year)
migrate-year.sh 2026 --dry-run  # preview the plan
```

For each day (newest → oldest): `osxphotos export` that single day → `immich
upload` → real delete of local files → empty `~/.Trash`. It is:

- **Resumable** — re-running skips days already done (state in
  `immich-import/year-YYYY/.state`); failed days are retried.
- **Fault-tolerant** — 3 attempts per day, aborts only after 10 consecutive
  failures (server down), and wraps itself in `caffeinate -dim` so the Mac
  won't sleep mid-run.
- **Re-run safe** — done days are skipped entirely, and even a re-upload can't
  duplicate: the Immich CLI hashes before upload and the server dedupes.

Artifacts per year, under `$EXPORT_ROOT/year-YYYY/`:

- `<date>/` — per-day export folders (removed after successful upload)
- `.state` — `DONE`/`EMPTY`/`FAILED` per day
- `progress.log` — per-day lines
- `report.txt` — run summary + a SUMMARY block + the still-missing list
- `missing.txt` / `missing-detail.txt` — photos that couldn't be downloaded
  (see below)

## Missing photos

With *Optimize Mac Storage*, some originals can't be downloaded from iCloud
(corrupt, removed from the cloud, shared-album content…). Those days are still
marked `DONE` (other files uploaded), so the misses are tracked in
`missing.txt` (UUIDs) and `missing-detail.txt` (UUID, filename, date).

`migrate.sh retry-missing --year YYYY` re-attempts them and prunes whatever
exports + uploads. It prunes by what *actually exported* (osxphotos export
report), not by the disk-missing flag — because originals stay cloud-only under
Optimize Mac Storage even after a successful retry. Photos that retry exports
their **edited version** (originals cloud-only), consistent with
`--skip-original-if-edited` elsewhere.

## Configuration (env vars)

| Variable | Default | Meaning |
|----------|---------|---------|
| `EXPORT_ROOT` | `~/immich-import` | Where exports/reports/logs go |
| `LIBRARY` | *(last opened)* | Path to a specific `.photoslibrary` |
| `DOWNLOAD_MISSING` | `1` | Use `--download-missing` on export |
| `EMPTY_TRASH` | `1` | Empty `~/.Trash` after each migrated day |
| `RETRIES` | `3` | Export+upload attempts per day |
| `ABORT_AFTER` | `10` | Consecutive failed days before aborting |
| `CAFFEINATE` | `1` | Prevent macOS sleep during a year run |

## Gotchas

- **`--to-date` is exclusive** — date ranges are computed as `[from, to)`, so a
  single day becomes `--to-date next-day`. Month/year ranges end on the first
  day of the next month/year.
- **`rm` is not real `rm`** on some setups (aliased to `trash`). The scripts
  always use `/bin/rm` and explicitly empty `~/.Trash`, so a year-long sweep
  actually frees disk.
- **Photos app must stay open** during exports with `--download-missing`.
- **`immich upload` is dry-run by default** in `migrate.sh`; add `--live`.

## When changing code

Keep these in sync on every change:

1. This `README.md` (commands, config, workflow).
2. `.envrc.example` usage banner (the `show_command` lines) — not `.envrc`, which is
   local and gitignored.
3. `migrate.sh help` text, where applicable.

## License

Unlicense — do whatever you want.
