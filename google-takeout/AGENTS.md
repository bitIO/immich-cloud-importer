# AGENTS.md

Python (stdlib) + static dashboard to bring a Google Photos Takeout (`$TAKEOUT_DIR/*.zip`)
into Immich. Repo-wide rules: `../AGENTS.md`. User docs: `README.md`. Sibling sections with
the same conventions: `../videos`, `../apple-photos`. Paths below are relative to `google-takeout/`.

## Real data — be careful

- The zips and the Immich server are real. `./takeout.py scan` is read-only (safe to run);
  `./takeout.py apply` is a dry run; only `--live` (or the dashboard's Aplicar / Subir ahora) uploads and
  sends replaced Immich copies to Immich's trash. Never run `--live` unless the user asks. Never modify or delete the zips.
- `dashboard/applied.json` records what was uploaded (never applied twice): never edit or delete it.
- A scan may be running from the dashboard (`dashboard/job.log`); don't rewrite generated JSON by hand.

## Conventions

- Progress to stderr. JSON written atomically (tmp + `os.replace`).
- `fileStatus()` in `dashboard/app.js` mirrors `immich` / `trashed` set by `check_immich()` in `takeout.py`.
- Thumbnails: `serve.py` extracts the member to a temp dir and runs `sips`/`ffmpeg`; only sha1s listed in status.json.
- Viewer: `/media/<sha1>` (extracted once to `dashboard/media/`, Range support) and `/immich-media/<asset id>`
  (proxied, API key stays server-side); only ids listed in status.json. Non-H.264 videos (both sides) are
  converted once by `playable()` to `<name>.h264.mp4` in the cache. `dashboard/thumbs/` and `dashboard/media/` are
  disposable caches (rebuilt on demand).
- `/api/media-info/<sha1>`: camera/date/GPS embedded in the Takeout file (`image-meta.js` via `osascript`,
  `ffprobe` for videos). `image-meta.js` drops binary values (Apple maker notes) so JSON never fails. `dashboard/decisions.json` holds the
  user's choices (`google|immich|both|upload|discard`): never overwrite it, it is manual work.
- Spanish UI text; code/comments in English. `ls`/`cat` may be aliased: use `/bin/ls`, `/bin/cat`.

## Checks

```bash
python3 -c 'import runpy; runpy.run_path("takeout.py")'           # asserts
python3 -c 'import runpy; runpy.run_path("dashboard/serve.py")'   # asserts
node --check dashboard/app.js                                     # console.assert at load
```

Conventional commits, single subject line.
