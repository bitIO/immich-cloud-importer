# AGENTS.md

Guidance for coding agents working in `apple-photos/` (repo-wide rules:
`../AGENTS.md`). Paths below are relative to this folder. User-facing docs live
in `README.md` and `dashboard/README.md`.

## What this is

Bash tooling (with inline Python) to migrate an Apple Photos / iCloud library to
a self-hosted Immich server, on macOS: `osxphotos` exports, `@immich/cli`
uploads. Scripts: `migrate.sh`, `migrate-year.sh`, `list-years.sh`,
`sync-check.sh`, `fix-dates.sh`, `sync-albums.sh`, plus a static web dashboard in `dashboard/`.

## Real data — be careful

- The library and the export root are real (`LIBRARY`, `EXPORT_ROOT` in
  `.envrc`, gitignored). Never modify the Photos library. `migrate-year.sh`
  deletes local export folders and empties `~/.Trash` with real `rm`; do not run
  it (or `migrate.sh upload --live`) unless the user asks. The one exception to
  "never modify the library" is `fix-dates.sh --live`, which the user runs to
  set real dates on placeholder-date photos (`osxphotos timewarp`): never run it
  yourself.
- Migrations may be running while you work (`pgrep -fl migrate-year.sh`). Bash
  reads a script while executing it, so **editing a running script in place
  breaks the run**. Write to a temp file and `mv`/`os.replace` it over the
  original (new inode), or wait until the run ends.
- Read-only commands are safe: `list-years.sh`, `sync-check.sh`,
  `dashboard/build-status.sh`, `migrate.sh status|review|doctor`.
- Load config before running anything: `source <(grep ^export .envrc)`.

## Conventions

- **bash 3.2** (macOS `/bin/bash`): `set -euo pipefail`; arrays for paths with
  spaces (`LIB_ARGS=(--library "$LIBRARY")`) expanded as
  `${LIB_ARGS[@]+"${LIB_ARGS[@]}"}`; no side effects in array subscripts
  (`${a[i++]}` does not increment); BSD `date -j -f`.
- Inline Python via `python3 - args <<'PYEOF'`: the heredoc *is* stdin, so pass
  data through files or argv, never a pipe.
- Progress/status messages go to **stderr** (`say`, `spin`); stdout is for the
  report or data.
- Keep `README.md`, the `.envrc.example` usage banner and `migrate.sh help` in
  sync when commands or flags change.
- Data formats: `.state` lines are `STATUS YYYY-MM-DD` (`DONE|EMPTY|FAILED`, a
  day's last line wins); `missing.txt` is TSV `uuid filename date` with a
  header line.
- Generated or personal files stay out of git: `.envrc`, `immich-import/`,
  `*.log`, `dashboard/status.json`, `dashboard/sync.json`, `dashboard/thumbs/`,
  `dashboard/dates.json`, `dashboard/collage.json`.
- Dashboard: no framework, no build. Status rules in `app.js` mirror
  `list-years.sh`; change both together.

## Checks

No test suite. Before committing:

```bash
bash -n migrate.sh migrate-year.sh list-years.sh sync-check.sh fix-dates.sh sync-albums.sh dashboard/build-status.sh
node --check dashboard/app.js
python3 -c 'import runpy; runpy.run_path("dashboard/serve.py")'   # runs its asserts
python3 -c 'import ast; ast.parse(open("collage-dates.py").read())'   # numpy/opencv come from uv: syntax only
```

Self-checks: `assert`s inside `sync-check.sh`'s Python, `console.assert` in
`dashboard/app.js` (open the browser console). To view the dashboard:
`python3 dashboard/serve.py 8765` (it cannot be opened via `file://`).

`osxphotos query --json` over the whole library takes minutes; run it in the
background.

## Gotchas

- `No route to host` to the Immich LAN IP while `ping` works means the terminal
  app lacks macOS *Local Network* permission (System Settings → Privacy &
  Security → Local Network).
- `osxphotos --to-date` is exclusive; use the next day as the upper bound.
- `ls` may be aliased to `eza` and `cat` to `bat` in the user's shell; use
  `/bin/ls` and `/bin/cat` in scripts and commands.

## Git

Conventional commits, a single subject line, no body or trailers.
