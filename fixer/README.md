# Fixer: metadata fixes on Immich

Section 4 of the repo ([`../README.md`](../README.md)). Works on what is **already on Immich**,
whatever section uploaded it. First fix: **photos and videos without a location**. More fixes
will be added here.

```bash
./fixer.py scan               # read-only: Immich -> dashboard/status.json (about 20 s)
python3 dashboard/serve.py    # http://localhost:8003
```

## Locations

```mermaid
flowchart LR
  subgraph Lectura["Read-only"]
    I[(Immich)] -->|./fixer.py scan| S[status.json<br/>no GPS + proposals]
  end
  subgraph Panel["Dashboard :8003 (you decide)"]
    S --> L[Grouped list<br/>session · day · month · album · camera · proposal]
    L -->|click · ⇧ · drag · group| SEL[Selection]
    SEL --> M[OSM map<br/>proposals · similar photos]
    P[Pin: click · drag · paste coords/link · place search] --> M
    M --> C{Confirmation<br/>popup}
  end
  C -->|Apply| W[(Immich: PUT /assets lat/lon)]
  W --> A[applied.json → «Aplicadas»]
```

`scan` reads every asset not in the trash (`POST /search/metadata`) and keeps the ones with no
GPS. Live Photo videos (hidden) are left out: they get their photo's location when it is applied.
For each one it proposes a location, best first:

| Source | How | Confidence |
|--------|-----|------------|
| duplicado | another asset of the same Immich duplicate group has GPS | alta |
| entre dos | GPS photos before and after, ≤ 6 h away and ≤ 1 km from each other → midpoint | alta ≤ 1 h, media |
| foto cercana | the nearest GPS photo in time, from any camera (phone + camera on the same trip) | alta ≤ 10 min, media ≤ 1 h, baja ≤ 6 h |
| álbum | every GPS photo of one of its albums is within 5 km → their centre | baja |
| foto cercana | the nearest GPS photo up to 3 days away | remota |

Times are each camera's local clock: a camera with a wrong clock gets wrong proposals.

The dashboard (tabs **Ubicar**, **Resumen**, **Aplicadas**, **Herramientas**):

- Group the photos by session (shots less than 2 h apart), day, month, album, camera or
  confidence; filter by confidence; search by name or camera.
- Select with a click, <kbd>⇧</kbd>+click (range), dragging a rectangle (<kbd>⌥</kbd> removes),
  or a group's checkbox. The selection's proposals show on the map (OpenStreetMap, Leaflet),
  coloured by confidence and merged by place.
- **Pin**: click the map, drag the pin, search a place (Nominatim), or paste coordinates /
  a Google, Apple or OSM Maps link / `40°25'N 3°42'W` in the box. Pasting with a selection
  asks right away whether to apply it to the selected items.
- **Cercanas**: each group links to the GPS photos taken within 6 h of any of its photos (any camera).
  Opening it selects the group if none of it is selected. The popup shows the 48 closest in time; a click
  (or «Usar esta ubicación» on the map, where «Ver en el mapa» shows up to 300) puts the pin there and asks
  to apply it to the selection, naming the photo the location comes from.
  `scan` stores every GPS asset (time, place) in `status.json` for this, so it needs a scan after updating.
- **Buscar parecidas**: Immich's visual search (`/search/smart` with `queryAssetId`) shows
  similar photos that have GPS on the map; with several selected it uses the last one clicked.
  "Usar esta ubicación" asks to apply that location to the selection.
- **Poner el pin** with no pin yet says how to set one (click the map, search a place or paste coordinates).
- **Usar sus propuestas** applies each item's own proposal (selection or whole group); **Poner el pin**
  applies the pin's location to every selected item. They are different: the pin is never a proposal.
- **Fotos de la zona** (next to the pin): GPS photos inside the visible map, the 200 nearest to the
  pin (or the map centre) first. They follow the map while shown: zoom in to narrow, pan or zoom out
  to look around. Click one to see it or to use its location (asks first).
- **Ver en grande**: the magnifier on a photo (also double-click or Enter), on a nearby photo or in a
  similar photo's map popup opens a bigger preview with its details and "Abrir en Immich" (new tab).
  For a photo with GPS it also offers "Usar su ubicación", which asks before applying it to the selection.

Every change asks first in a popup that explains what will happen. Applying calls
`PUT /assets` with `latitude`/`longitude` (plus the Live Photo's video); Immich stores it in its
database and the `.xmp` sidecar, the original file is not touched. Each applied asset is recorded
in `dashboard/applied.json` and leaves the list; a new scan no longer finds it. Immich has no way
to clear a location through this API, so a wrong one is fixed by applying another.

Network: map tiles come from `tile.openstreetmap.org` and place searches go to
`nominatim.openstreetmap.org` (only what you type). Thumbnails and similarity go through the
local server, so the Immich API key never reaches the browser.

## Files

| File | What |
|------|------|
| `fixer.py` | `scan`: assets without GPS + proposals → `dashboard/status.json` (self-checks at import) |
| `dashboard/serve.py` | Static files + Immich proxy (thumbnails, previews, similar) + `POST /api/apply` |
| `dashboard/index.html`, `app.js`, `style.css` | The page (no build) |
| `dashboard/status.json`, `applied.json` | Generated, gitignored (personal filenames and places) |
