# Hockey videos → Immich

Section 2 of the repo ([`../README.md`](../README.md)). Run everything from this
folder (`videos/`), with its own `.envrc`.

Imports the videos in `/Volumes/T9/hockey-videos` (roller hockey, mostly) into
Immich, the same way `../apple-photos/` did for the photo library:
inventory first, a status dashboard, duplicate tools, then a reviewed upload.

## Requirements

- `ffmpeg`/`ffprobe` (`brew install ffmpeg`), `python3` (stdlib only)
- [`@immich/cli`](https://www.npmjs.com/package/@immich/cli) logged in
  (`immich login <url> <key>`): `~/.config/immich/auth.yml` is also read for the API.

## Workflow

```bash
cd videos
cp .envrc.example .envrc && direnv allow
./videos.py scan                  # hash + ffprobe + thumbnail per file, checked against Immich
python3 dashboard/serve.py        # http://localhost:8001
```

1. **Status** — each video is *En Immich* (same SHA-1 as an Immich asset),
   *Probable en Immich* (same name and duration, different file: a re-encode),
   *Por subir*, or a problem (*No es vídeo*, *En papelera Immich*).
2. **Not hockey** — mark it in the dashboard (*No es hockey*): it is never uploaded.
3. **Duplicates** — exact copies (same hash) are detected automatically and the
   copy with the cleanest name is kept. Similar files (same duration ±1 s and same name without
   `copia`/`(1)`/` 2`, or same creation second; a `copia` of another length is a trim) are shown in groups:
   mark the extra ones as *Duplicado*. Then `./videos.py move-dupes --live`
   moves them to `$VIDEOS_DIR/_duplicados/` (never deletes, never overwrites).
4. **Upload** — `./videos.py upload` (dry run) lists what would go up;
   `--live` uploads it with `immich upload --album-name $IMMICH_ALBUM` and also adds
   the hockey videos already on Immich to that album, then rescans.

Every step can be launched from the dashboard (*Herramientas*); its output is
shown live. The live actions ask for confirmation.

## Files

| File | Purpose |
|------|---------|
| `videos.py` | `scan`, `dupes`, `move-dupes [--live]`, `upload [--live]` |
| `dashboard/serve.py` | Serves the dashboard; `POST /api/mark` → `marks.json`, `POST /api/run` runs a `videos.py` job, `GET /api/job` its log |
| `dashboard/index.html`, `app.js`, `style.css` | The page (no build). `fileStatus()` in `app.js` mirrors `upload_plan()` in `videos.py` |
| `dashboard/status.json`, `cache.json`, `marks.json`, `thumbs/` | Generated, gitignored. `cache.json` keeps hashes by path+size+mtime, so rescans take seconds |

Marks are keyed by SHA-1, so they survive renames and moves.
