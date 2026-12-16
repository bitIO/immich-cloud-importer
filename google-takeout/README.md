# Google Photos → Immich (planned)

Section 3 of the repo ([`../README.md`](../README.md)). **Status: planned, docs
only. There are no scripts yet.** This is the last phase: bring the photos and
videos stored in Google Photos into Immich from a
[Google Takeout](https://takeout.google.com/) export.

## Plan: which tool

`apple-photos/` and `videos/` upload with the official Immich CLI (`immich upload`).
That CLI does not understand Takeout: Google strips the metadata out of the media
files and writes it to `.json` sidecars (date taken, GPS, description, albums,
favorites, archived/trashed). Uploading the raw files would give wrong dates.

So this section is planned around [`immich-go`](https://github.com/simulot/immich-go),
which reads Takeout zips natively (`upload from-google-photos`): it matches each
media file with its JSON sidecar, restores dates/GPS/description, rebuilds albums,
and skips duplicates already on the server. It is a new tool in the stack; the
Immich CLI stays the one for everything else. Flag names change between
immich-go versions: check `immich-go upload from-google-photos --help` first.

Alternative if we prefer not to add a tool: extract the Takeout, fix dates with
`exiftool` from the sidecars, and upload with `immich upload`. More work and no
album rebuild; only worth it if immich-go misbehaves.

## Prerequisites

- An Immich server and API key (same as the other sections)
- `immich-go` (`brew install immich-go`, or a release binary) — not installed yet
- Free disk space of roughly 2× the export (zips + working copies)
- `direnv`; `cp .envrc.example .envrc && direnv allow` in this folder

## Requesting the Takeout

1. [takeout.google.com](https://takeout.google.com/) → *Deselect all* → tick **Google Photos** only
   (in *All photo albums included* you can pick specific albums).
2. Delivery: *Send download link via email*; frequency *Export once*;
   file type **.zip**; size **50 GB** (fewer, bigger archives; immich-go reads
   multi-part sets as long as all parts are present).
3. Wait (can take hours or days), download **every** part before the link expires
   (about 7 days). A missing part means missing sidecars or media.

## Where to put the archives

Outside the repo, on a disk with space. Set `TAKEOUT_DIR` in `.envrc` to that folder
and keep the original zips there untouched (immich-go reads zips directly; no need
to extract). Zips and any extracted folder are gitignored here as a safety net,
but they should not live in this repo.

## Planned workflow (dry run first)

Same rule as the other sections: nothing uploads unless `--live`.

1. **Inventory** — count what is in the Takeout (photos, videos, sidecars, albums).
2. **Dry run** — `immich-go ... --dry-run` against the server: report what would be
   uploaded, what is a duplicate, what has no sidecar, what fails.
3. **Review** — read the report; decide the open questions below.
4. **Live upload** — same command without `--dry-run`, tagged so the batch can be
   found (and undone) in Immich.
5. **Verify** — compare counts Takeout vs Immich, spot-check dates and albums.
6. **Dashboard** (optional) — a status page like the other two sections.

## Duplicates with what is already on Immich

Most Google Photos content probably overlaps with what `apple-photos/` and
`videos/` already uploaded (phone backups, shared photos, edited copies).

- Same bytes: Immich dedupes by checksum, and immich-go also skips assets already
  on the server.
- Same photo, different bytes (Google compressed it, "Storage saver", edited copy,
  Takeout re-encoded video): **not** caught by checksum. Expect near-duplicates;
  decide a policy (see open questions) and use Immich's duplicate detection afterwards.
- Run this section **last**, so the Apple Photos copy (original quality) is the
  one already on Immich.

## Open questions / TODO

- [ ] Install and pin an `immich-go` version; confirm flags with `--help`.
- [ ] Original quality or "Storage saver" in Google Photos? Decides how much overlaps with Apple Photos.
- [ ] Policy for near-duplicates already on Immich: keep Apple copy, keep Google copy, keep both and review?
- [ ] Albums: recreate Google albums on Immich as they are, or only those not already present from `apple-photos/sync-albums.sh`?
- [ ] People/face tags and shared/partner photos: import, tag, or skip?
- [ ] Archived and trashed items: skip by default?
- [ ] Photos without a sidecar (or with a placeholder date): how to report and fix (cf. `apple-photos/fix-dates.sh`).
- [ ] Live Photos / motion photos (`.MP`, `.MP4` next to the JPG): confirm they are paired correctly.
- [ ] Takeout size and where to store it; delete the zips after verifying?
- [ ] Wrapper script and dashboard, or just documented immich-go commands?
- [ ] Rename the repo directory (still `import-icloud-photos`) and the GitHub remote if needed.
