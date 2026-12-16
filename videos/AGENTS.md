# AGENTS.md

Python (stdlib) + static dashboard to import `/Volumes/T9/hockey-videos` into Immich.
Repo-wide rules: `../AGENTS.md`. User docs: `README.md`. Sibling section with the same
conventions: `../apple-photos`. Paths below are relative to `videos/`.

## Real data — be careful

- The videos and the Immich server are real. Read-only, safe to run: `./videos.py scan`,
  `./videos.py dupes`, `./videos.py move-dupes`, `./videos.py upload` (no `--live`).
- Never run `move-dupes --live` or `upload --live` unless the user asks. Nothing deletes files;
  keep it that way (`_duplicados/` instead of `rm`).
- A job may be running from the dashboard (`dashboard/job.log`); don't rewrite generated JSON by hand.

## Conventions

- Progress to stderr, reports to stdout. JSON written atomically (tmp + `os.replace`).
- `fileStatus()` in `dashboard/app.js` mirrors `upload_plan()` in `videos.py`: change both together.
- Spanish UI text; code/comments in English. `ls`/`cat` may be aliased: use `/bin/ls`, `/bin/cat`.

## Checks

```bash
python3 -c 'import runpy; runpy.run_path("videos.py")'            # asserts
python3 -c 'import runpy; runpy.run_path("dashboard/serve.py")'   # asserts
node --check dashboard/app.js                                     # console.assert at load
```

Conventional commits, single subject line.
