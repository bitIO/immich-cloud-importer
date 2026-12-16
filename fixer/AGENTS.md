# AGENTS.md

Fixes on assets already on Immich: Python (stdlib) + static dashboard. Repo-wide rules: `../AGENTS.md`.
User docs: `README.md`. Same conventions as `../google-takeout`. Paths below are relative to `fixer/`.

## Real data — be careful

- `./fixer.py scan` only reads Immich (safe to run). Writes happen only from the dashboard's
  `POST /api/apply` (`PUT /assets` latitude/longitude), after the user confirms. Never call it unless the user asks.
- `dashboard/applied.json` records every location applied: never edit or delete it.
- Immich cannot clear a location through the API: a wrong apply is only fixed by applying another.

## Conventions

- Writes accept only asset ids listed in `dashboard/status.json`; coordinates are range-checked.
- Thumbnails/previews/similar are proxied by `serve.py` (the API key stays server-side).
- Leaflet 1.9.4 and Lucide from unpkg (Leaflet with SRI); tiles from OSM, place search from Nominatim.
- Progress to stderr, JSON written atomically (tmp + `os.replace`). Spanish UI text; code/comments in English.

## Checks

```bash
python3 -c 'import runpy; runpy.run_path("fixer.py")'             # asserts
python3 -c 'import runpy; runpy.run_path("dashboard/serve.py")'   # asserts
node --check dashboard/app.js                                     # console.assert at load
```

Conventional commits, single subject line.
