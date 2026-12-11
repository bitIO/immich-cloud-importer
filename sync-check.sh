#!/usr/bin/env bash
# sync-check.sh — compare Apple Photos against Immich for one (or all) years and
# report discrepancies with suggested commands.
#   ./sync-check.sh --year 2025
#   ./sync-check.sh --all
#   ./sync-check.sh --year 2025 --out report.txt
set -euo pipefail

say() { printf '\033[1m[sync-check]\033[0m %s\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
require() { command -v "$1" >/dev/null 2>&1 || die "missing '$1'. Install: $2"; }
# array keeps a path with spaces as one arg; ${LIB_ARGS[@]+...} is bash 3.2-safe under set -u
LIB_ARGS=(); [ -n "${LIBRARY:-}" ] && LIB_ARGS=(--library "$LIBRARY")

YEAR=""; ALL=0; OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --year) [ $# -ge 2 ] || die "--year needs a value"; YEAR="$2"; shift 2 ;;
    --all) ALL=1; shift ;;
    --out) [ $# -ge 2 ] || die "--out needs a value"; OUT="$2"; shift 2 ;;
    *) die "unknown arg '$1' (use --year YYYY | --all | --out FILE)" ;;
  esac
done
[ "$ALL" = 1 ] || [ -n "$YEAR" ] || die "usage: sync-check.sh --year YYYY | --all"

require osxphotos "brew tap RhetTbull/osxphotos && brew install osxphotos"
command -v curl >/dev/null 2>&1 || die "missing curl"
command -v python3 >/dev/null 2>&1 || die "missing python3"

AUTH="$HOME/.config/immich/auth.yml"
[ -f "$AUTH" ] || die "not logged in to Immich. Run: migrate.sh login <url> <api-key>"
URL="$(awk '/^url:/{print $2}' "$AUTH")"
KEY="$(awk '/^key:/{print $2}' "$AUTH")"
[ -n "$URL" ] && [ -n "$KEY" ] || die "could not read url/key from $AUTH"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say "fetching Immich assets from $URL..."
python3 - "$URL" "$KEY" "$TMP/immich.json" <<'PYEOF'
import json, sys, urllib.request
URL, KEY, out = sys.argv[1], sys.argv[2], sys.argv[3]
def search(page, size):
    req = urllib.request.Request(
        f"{URL}/search/metadata",
        data=json.dumps({"page": page, "size": size}).encode(),
        headers={"x-api-key": KEY, "Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)["assets"]
items = []
page, size = 1, 500
while True:
    res = search(page, size)
    items += res["items"]
    if len(res["items"]) < size:
        break
    page += 1
json.dump(items, open(out, "w"))
print(f"fetched {len(items)} Immich assets", file=sys.stderr)
PYEOF

if [ "$ALL" = 1 ]; then
  photos_years="$(osxphotos query --print "{created.year}" --quiet ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} 2>/dev/null | grep -E '^[0-9]{4}$' || true)"
  immich_years="$(python3 - "$TMP/immich.json" <<'PYEOF'
import json, sys
items = json.load(open(sys.argv[1]))
print("\n".join(sorted({(a.get("localDateTime") or a.get("fileCreatedAt") or "")[:4] for a in items})))
PYEOF
)"
  YEARS="$(printf '%s\n%s\n' "$photos_years" "$immich_years" | grep -E '^[0-9]{4}$' | sort -un)"
else
  YEARS="$YEAR"
fi

REPORT=""
if [ "$ALL" = 1 ]; then
  say "loading full Photos library (one pass)..."
  osxphotos query --json ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} > "$TMP/photos-all.json" 2>/dev/null
fi
for y in $YEARS; do
  say "checking year $y..."
  if [ "$ALL" = 1 ]; then
    PHOTOS_JSON="$TMP/photos-all.json"
  else
    next="$(date -j -v+1y -f "%Y-%m-%d" "$y-01-01" +%Y-%m-%d)"
    osxphotos query --from-date "$y-01-01" --to-date "$next" --json ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} > "$TMP/photos-$y.json" 2>/dev/null
    PHOTOS_JSON="$TMP/photos-$y.json"
  fi
  REPORT+="$(python3 - "$PHOTOS_JSON" "$TMP/immich.json" "$y" <<'PYEOF'
import json, re, sys
photos = json.load(open(sys.argv[1]))
immich = json.load(open(sys.argv[2]))
year = int(sys.argv[3])

photos = [p for p in photos if (p.get("date_original") or "").startswith(str(year))]

year_immich = [a for a in immich
               if (a.get("localDateTime") or a.get("fileCreatedAt") or "").startswith(str(year))]

# expected Immich filenames per Photos asset. Immich lowercases extensions, and
# edited photos upload as "<base>_edited.<any-ext>" (e.g. _edited.heic from phone
# backup or _edited.jpeg from osxphotos) — match on the base name.
# osxphotos renames name clashes to "<base> (N).<ext>": strip that suffix.
def norm(name):
    return re.sub(r" \(\d+\)(?=\.[^.]*$|$)", "", name.strip().lower())

assert norm("IMG_5266 (1).HEIC") == "img_5266.heic"
assert norm("IMG_4383_edited (1).mov") == "img_4383_edited.mov"
assert norm("Foto (copia).jpg") == "foto (copia).jpg"

# several Photos assets can share a filename: keep them all, one asset each
expected_exact = {}
expected_bases = {}
for p in photos:
    name = norm(p.get("original_filename") or "")
    if not name:
        continue
    expected_exact.setdefault(name, []).append(p)
    expected_bases.setdefault(name.rsplit(".", 1)[0], []).append(p)

matched_photos = set()
matched_asset_ids = set()
for a in year_immich:
    key = norm(a.get("originalFileName") or "")
    cands = expected_exact.get(key)
    if not cands and "_edited." in key:
        cands = expected_bases.get(key.split("_edited.", 1)[0])
    if cands:
        # first still-unmatched namesake; extra copies still count as matched
        p = next((c for c in cands if id(c) not in matched_photos), cands[0])
        matched_photos.add(id(p))
        matched_asset_ids.add(id(a))

missing = [p for p in photos if id(p) not in matched_photos]
# hidden = Live Photo motion parts: they can match (e.g. *_Lively.mov) but are never "extra"
visible = [a for a in year_immich if a.get("visibility") != "hidden"]
extra = [a for a in visible if id(a) not in matched_asset_ids]

out = []
out.append(f"=== Year {year} ===")
out.append(f"  Apple Photos assets:  {len(photos)}")
out.append(f"  Immich assets:        {len(visible)}")
out.append(f"  Matched:              {len(matched_photos)}")
out.append(f"  Missing from Immich:  {len(missing)}")
out.append(f"  Extra on Immich:      {len(extra)}")
if missing:
    out.append("")
    out.append(f"  Missing from Immich ({len(missing)}):")
    for p in sorted(missing, key=lambda p: p.get("date_original") or ""):
        d = (p.get("date_original") or "")[:10]
        cloud = "  [cloud-only — retry-missing]" if p.get("ismissing") else ""
        out.append(f"    {p.get('original_filename')}  {d}  {p.get('uuid')}{cloud}")
    dates = sorted({(p.get("date_original") or "")[:10] for p in missing})
    out.append("")
    out.append("  Suggested:")
    for d in dates:
        out.append(f"    migrate.sh export --date {d}  &&  migrate.sh upload --path $EXPORT_ROOT/{d} --live")
    if any(p.get("ismissing") for p in missing):
        out.append("    migrate.sh retry-missing --year %d   # for cloud-only items" % year)
if extra:
    out.append("")
    out.append(f"  Extra on Immich ({len(extra)}) — not in Apple Photos (phone backup / duplicate?):")
    for a in extra[:15]:
        out.append(f"    {a.get('originalFileName')}  {(a.get('localDateTime') or '')[:10]}  {a.get('id')}")
    if len(extra) > 15:
        out.append(f"    ... and {len(extra) - 15} more")
out.append("")
print("\n".join(out))
PYEOF
)"
done

if [ -n "$OUT" ]; then
  printf '%s' "$REPORT" > "$OUT"
  say "report written to $OUT"
else
  printf '%s' "$REPORT"
fi
