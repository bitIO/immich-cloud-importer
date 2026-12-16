# Migration dashboard

Static web page that shows the state of the Apple Photos → Immich migration (`apple-photos/`):
per-year progress, what is already on Immich, what is missing, and every problem
with the command that fixes it. Problem photos can be browsed in a viewer.

Plain HTML + CSS + JS, no build step. Icons come from [Lucide](https://lucide.dev)
via unpkg (needs internet).

## Usage

```bash
# from apple-photos/
dashboard/build-status.sh            # local state only (~15 s)
dashboard/build-status.sh --sync     # + Immich comparison and thumbnails (several minutes)
python3 dashboard/serve.py                 # open http://localhost:8000 (localhost only)
```

`serve.py` serves the folder like `python3 -m http.server` and adds one endpoint,
`POST /api/dates`, used by *Fechas por corregir* to save a photo's real date in
`dates.json` (gitignored). It only accepts JSON, photos listed in `status.json`
`date_fixes`, and wall-clock dates from 1900 to this year. A plain
`http.server` still shows everything; only saving dates needs `serve.py`.

Opening `index.html` directly does not work: `fetch("status.json")` is blocked
over `file://`, so the folder must be served. Press **Recargar** after re-running
`build-status.sh`.

## What it shows

- **Overall progress**: % of library photos migrated, plus KPIs (library total,
  migrated, pending, finished years, problems, extra assets on Immich).
  "Migrated" is verified against Immich when sync data exists; otherwise it
  counts the photos of fully processed years.
- **Years**: one card per year with status, day progress bar and chips.
  Filterable by status.
- **Problems**: failed days, photos that could not be downloaded from iCloud,
  photos missing from Immich, extra assets on Immich, suspicious/future dates,
  photos without a date, and "never compared with Immich". Each problem has a
  copy-paste command and, when it involves photos, a **Ver fotos** viewer
  (←/→, Esc, filmstrip, "Abrir en Immich" link for Immich assets).
- **Next steps**: follow a running year, resume an unfinished one, start the
  next pending year, refresh the dashboard, and the album pass at the end.

Year status (same rules as `list-years.sh`, plus the Immich comparison):

| Status | Meaning |
|--------|---------|
| Migrado | every day processed, nothing missing |
| Atención | failed days, iCloud misses, photos missing in Immich, or a suspicious/future year |
| En curso | a `migrate-year.sh` process for that year is running |
| A medias | started, days left, nothing running |
| Pendiente | never started |

## Data flow

```
$EXPORT_ROOT/year-YYYY/.state, missing.txt, progress.log ─┐
osxphotos query (photos per year) ────────────────────────┼─> build-status.sh ─> status.json ─> index.html
sync-check.sh --all --json  ─> sync.json (only --sync) ───┘                  └─> thumbs/
```

Generated files (`status.json`, `sync.json`, `thumbs/`) hold personal filenames
and pictures and are gitignored.

Thumbnails (`--sync` only, cached across runs):

- photos missing from Immich → copied from the Photos library derivatives
  (available even for iCloud-only photos);
- extra assets on Immich → downloaded from the Immich API using the key in
  `~/.config/immich/auth.yml` (the key is never written to the dashboard).

Photos only listed in `missing.txt` get a thumbnail only if they also appear in
the Immich comparison.

## `status.json` shape

```jsonc
{
  "generated_at": "2026-12-11T18:27:11",
  "library": "/Volumes/T9/Photos Library.photoslibrary",
  "export_root": "/Volumes/HP/immich-import",
  "immich_web": "http://192.168.1.40:2283",   // null without auth.yml
  "current_year": 2026,
  "nodate": 0,                                // photos without a usable date
  "sync_generated_at": null,                  // set once --sync has run
  "years": [{
    "year": 2025, "photos": 1466, "started": true, "running": false,
    "days": { "expected": 365, "done": 85, "empty": 280, "failed": ["2025-03-02"] },
    "missing": [{ "uuid": "…", "filename": "…", "date": "2025-01-10" }],   // missing.txt
    "last_activity": "2026-12-11T18:23:27",
    "sync": null | {                                                        // from sync.json
      "photos": 1466, "immich": 1465, "matched": 1463,
      "missing": [{ "filename": "…", "date": "…", "uuid": "…", "cloud_only": true, "thumb": "thumbs/<uuid>.jpeg" }],
      "extra":   [{ "filename": "…", "date": "…", "id": "…", "thumb": "thumbs/<id>.webp" }]
    }
  }]
}
```

## Files

| File | Purpose |
|------|---------|
| `build-status.sh` | Builds `status.json` (and, with `--sync`, `sync.json` + `thumbs/`) |
| `collage.json` | Written by `../collage-dates.py`: per collage, the confirmed source photos (`matches`), weaker `maybe` ones and the probable date (gitignored) |
| `serve.py` | Local server: the dashboard + `POST /api/dates` → `dates.json` (applied by `../fix-dates.sh`) |
| `index.html` | Page layout and viewer `<dialog>` |
| `style.css` | Dark theme, animations (respects `prefers-reduced-motion`) |
| `app.js` | Status rules, rendering, viewer; `console.assert` self-checks at load |
