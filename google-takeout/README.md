# Google Photos → Immich

Section 3 of the repo ([`../README.md`](../README.md)). **Status: inventory, dashboard
and per-item upload done; reviewing the remaining items, albums pending.** This is the last phase: bring the photos and
videos stored in Google Photos into Immich from a
[Google Takeout](https://takeout.google.com/) export.

## Inventory and dashboard

```bash
./takeout.py scan             # reads every zip in $TAKEOUT_DIR, no extraction -> dashboard/status.json
python3 dashboard/serve.py    # http://localhost:8002
```

`scan` is read-only (zips and Immich). It hashes every file inside the zips (SHA-1, the
checksum Immich uses): ~250 GB takes about 5 minutes on the T9; hashes are cached in
`dashboard/cache.json`, so re-runs are quick. Then it asks Immich which checksums it
already has, and for the rest looks for another copy by name + date (e.g. the Apple
Photos original). If Immich is unreachable it still writes the inventory and says so.

The dashboard shows: files vs distinct photos (album copies), in Immich / probable /
to upload per year and per Google album, items without a Google JSON, archived,
favorites, Live Photos, JSON files without their photo (a missing part), and a grid
with thumbnails made on demand from the zips.

Click any thumbnail (or a Google/Immich pair) to open the viewer: the Takeout file and its
Immich copy side by side, full size, videos playable (HEIC is converted to JPEG for the
browser; videos that are not H.264, such as HEVC or AVI, are converted once with ffmpeg).
Decide like Immich's duplicate review: **1** keep Google, **2** keep Immich,
**3** keep both, **S** skip; for files with no copy in Immich, **1** upload / **2** don't.
Pressing the same key again undoes it; ←/→ move. Decisions are saved in
`dashboard/decisions.json` (by SHA-1) for the upload step. Opened files are cached in
`dashboard/media/` and thumbnails in `dashboard/thumbs/` (gitignored; delete them to free
space, they are made again on demand).

How a Takeout is split: one export = several zips (`takeout-<time>-<n>-<part>.zip`).
They are **not incremental**: each file is in exactly one zip, every folder is spread
across all of them, and a photo's JSON sidecar can be in a different zip. All parts
are read together. A photo in an album is stored twice (year folder + album folder),
same bytes. Sidecars are `<name>.supplemental-metadata.json`, truncated by Google on
long names; `<name>(1).jpg` pairs with `<name>.jpg.supplemental-metadata(1).json`.

## Keeping Immich's metadata when the Google copy wins

The viewer shows the metadata of both copies: camera, EXIF date and GPS read from the
Takeout file (macOS ImageIO via `image-meta.js`, `ffprobe` for videos), plus what Immich
has. A sample of 150 "probable" pairs (2026-12-16) showed that Google files keep their
EXIF: only 3 lacked the GPS. What lives only in Immich is what could be lost: named
people (51% of the pairs), descriptions (12%), and rarely albums or favorites.

Upload for **"Quedarme con Google"** (`./takeout.py apply`, see below):

1. Upload the Google file.
2. `PUT /assets/copy` old → new: albums, favorite, stack, shared links, sidecar (what
   Immich's own duplicate review uses).
3. `PUT /assets/{new}`: description and rating from the old asset; date and GPS only
   if the Google file lacks them. Tags re-added to the new asset.
4. Faces are not copied: Immich re-detects them and matches them to the named people.
   The old asset's named people are recorded in `dashboard/applied.json`; comparing
   them with the new asset after the face jobs is not built yet.
5. The old asset goes to Immich's **trash** (recoverable), never deleted outright.

"Quedarme con las dos" uploads the Google file and leaves the Immich one untouched.

### Applying the decisions

```bash
./takeout.py apply                 # dry run: what each pending decision would do
./takeout.py apply --live          # upload every pending "Subir" / "Quedarme con Google" / "con las dos"
./takeout.py apply --live <sha1>   # only these items
```

The dashboard runs the same thing: **Simular decisiones** and **Aplicar decisiones** in
Herramientas, **Subir ahora** in the viewer for an item already decided, and in «Fotos y vídeos»
a button that uploads every «Por subir» file of the current filter or search (marks the ones with
no decision as «Subir»; a manual «No subir» is kept). «Por decidir» has the same for the pairs of
the current bucket or search: Quedarme con Google / con Immich / con las dos for every undecided pair
(`POST /api/decide-many`; never overrides a manual choice; Immich only saves, the others also upload). On the
right, «Subir las N decididas» uploads the pairs of that list already decided (Google / las dos) and
not yet on Immich. Every upload asks first in a popup that explains what will happen. The buckets only list
what is left to resolve; pairs kept with Immich or already uploaded move to «Resueltas». Uploads go
straight to the Immich API (`POST /assets`, streamed from the zip, date from the JSON
sidecar when there is one); a Live Photo goes up with its video, linked. Each applied
item is recorded in `dashboard/applied.json` (never applied twice) and marked as on
Immich in `status.json`, so no rescan is needed; a later scan finds it by checksum anyway.
Not done yet: recreating Google albums, and writing sidecar GPS/description into files
that lack them.

## Upload: which tool

`apple-photos/` and `videos/` upload with the official Immich CLI (`immich upload`).
That CLI does not understand Takeout: Google strips the metadata out of the media
files and writes it to `.json` sidecars (date taken, GPS, description, albums,
favorites, archived/trashed). Uploading the raw files would give wrong dates.

The per-item decisions are applied with our own API uploader (above), which reads the
JSON date. For a bulk upload of the remaining files we could still use [`immich-go`](https://github.com/simulot/immich-go),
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
- Python 3 (stdlib only), `ffmpeg`/`ffprobe` for video thumbnails and playback
- Optional: `immich-go` (`brew install immich-go`) for a bulk upload; not needed by `apply`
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

## Workflow

Same rule as the other sections: nothing uploads unless `--live` (or a dashboard button).

1. **Inventory** — `./takeout.py scan` + dashboard.
2. **Review** — decide each pair in «Por decidir» and the files in «Fotos y vídeos».
3. **Dry run** — `./takeout.py apply` (or «Simular decisiones»).
4. **Upload** — `./takeout.py apply --live` (or «Aplicar decisiones», «Subir ahora», the list buttons).
5. **Verify** — rescan; compare counts Takeout vs Immich, spot-check dates and albums.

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

- [x] `immich-go` installed (confirm flags with `--help` before using it).
- [x] Original quality or "Storage saver"? Answered by the scan (2026-12-16): 39,006 of 50,614 are byte-identical to Immich, so mostly originals.
- [ ] Policy for near-duplicates already on Immich (7,896 "probable"): review in the dashboard (pairs + similarity %). First look: ≥95% are the same photo; <80% are mostly different photos (Google MIX collages, same-second shots) and should be uploaded.
- [x] Albums: recreate only the Google albums not already on Immich.
- [x] People/face tags and shared/partner photos: skip.
- [x] Archived and trashed items: the Takeout has none (0 archived, 0 in Google's trash).
- [x] Broken videos on Immich (2026-12-16): 8 iPhone MOVs of 990–994 bytes. 7 replaced by their Takeout copy (broken ones in Immich's trash); IMG_2436.MOV (2024-09-20) is not in the Takeout.
- [ ] Corrupt photos on Immich (2026-12-16): 13 images Immich could not make thumbnails for (truncated JPEGs, grey bottom). The viewer falls back to the original. With a fuller copy here ("probable"): 2013-05-03 18.55.05, 19.14.12, 19.24.26, 20130503_185554/185559, 2013-05-27 20.13.02, 2013-06-20 11.39.26, IMG_0362. Only a byte-identical (also broken) copy or none: IMG_9143, IMG_9032, P1020249, P1000251, IMG_6574_edited.jpeg. The similarity % does not see truncation.
- [ ] Photos without a sidecar: only 25 (filter "Sin JSON de Google" in the dashboard); Live Photo videos inherit their photo's JSON. Decide after looking at them.
- [ ] Live Photos / motion photos (`.MP`, `.MP4` next to the JPG): confirm they are paired correctly.
- [ ] Delete the zips (~245 GB on the T9) after verifying?
- [x] Uploader: our own (`./takeout.py apply`) for the dashboard's decisions; immich-go only if a bulk upload is ever needed.
