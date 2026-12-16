#!/usr/bin/env bash
# sync-check.sh — compare Apple Photos against Immich for one (or all) years and
# report discrepancies with suggested commands.
#   ./sync-check.sh --year 2025
#   ./sync-check.sh --all
#   ./sync-check.sh --year 2025 --out report.txt
#   ./sync-check.sh --all --json sync.json     # machine-readable (dashboard/)
set -euo pipefail

say() { printf '\033[1m[sync-check]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
require() { command -v "$1" >/dev/null 2>&1 || die "missing '$1'. Install: $2"; }
# array keeps a path with spaces as one arg; ${LIB_ARGS[@]+...} is bash 3.2-safe under set -u
LIB_ARGS=(); [ -n "${LIBRARY:-}" ] && LIB_ARGS=(--library "$LIBRARY")

# spinner on stderr while a slow command runs (plain run when stderr is not a terminal)
spin() {
  local msg="$1" pid rc=0 i=0 start=$SECONDS
  local frames=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
  shift
  if [ ! -t 2 ]; then "$@"; return; fi
  "$@" & pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    printf '\r\033[K  \033[36m%s\033[0m %s \033[2m%ss\033[0m' "${frames[i]}" "$msg" $((SECONDS - start)) >&2
    i=$(( (i + 1) % 10 ))  # not ${frames[i++]}: bash 3.2 drops the side effect
    sleep 0.1
  done
  wait "$pid" || rc=$?
  printf '\r\033[K' >&2
  return "$rc"
}

YEAR=""; ALL=0; OUT=""; JSON=""
while [ $# -gt 0 ]; do
  case "$1" in
    --year) [ $# -ge 2 ] || die "--year needs a value"; YEAR="$2"; shift 2 ;;
    --all) ALL=1; shift ;;
    --out) [ $# -ge 2 ] || die "--out needs a value"; OUT="$2"; shift 2 ;;
    --json) [ $# -ge 2 ] || die "--json needs a value"; JSON="$2"; shift 2 ;;
    *) die "unknown arg '$1' (use --year YYYY | --all | --out FILE | --json FILE)" ;;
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
    try:
        res = search(page, size)
    except OSError as e:  # URLError included
        sys.exit(f"error: cannot reach Immich at {URL}: {getattr(e, 'reason', e)}\n"
                 "  (macOS 'No route to host' with ping working = this terminal app lacks\n"
                 "   System Settings > Privacy & Security > Local Network permission)")
    items += res["items"]
    if sys.stderr.isatty():
        print(f"\r\033[K  {len(items)} assets...", end="", file=sys.stderr, flush=True)
    if len(res["items"]) < size:
        break
    page += 1
json.dump(items, open(out, "w"))
if sys.stderr.isatty():
    print("\r\033[K", end="", file=sys.stderr)
print(f"fetched {len(items)} Immich assets", file=sys.stderr)
PYEOF

if [ "$ALL" = 1 ]; then
  photos_years="$(spin "listing Photos years" osxphotos query --print "{created.year}" --quiet ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} 2>/dev/null | grep -E '^[0-9]{4}$' || true)"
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
  spin "loading Photos library (slow)" osxphotos query --json ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} > "$TMP/photos-all.json" 2>/dev/null
fi
n_years="$(printf '%s\n' $YEARS | grep -c .)"; i_year=0
for y in $YEARS; do
  i_year=$((i_year + 1))
  say "checking year $y ($i_year/$n_years)..."
  if [ "$ALL" = 1 ]; then
    PHOTOS_JSON="$TMP/photos-all.json"
  else
    next="$(date -j -v+1y -f "%Y-%m-%d" "$y-01-01" +%Y-%m-%d)"
    spin "loading $y from Photos" osxphotos query --from-date "$y-01-01" --to-date "$next" --json ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} > "$TMP/photos-$y.json" 2>/dev/null
    PHOTOS_JSON="$TMP/photos-$y.json"
  fi
  REPORT+="$(python3 - "$PHOTOS_JSON" "$TMP/immich.json" "$y" "$TMP/sync-$y.json" <<'PYEOF'
import base64, hashlib, json, os, re, sys, unicodedata
photos = json.load(open(sys.argv[1]))
immich = json.load(open(sys.argv[2]))
year = int(sys.argv[3])

photos = [p for p in photos if (p.get("date_original") or "").startswith(str(year))]

year_immich = [a for a in immich
               if (a.get("localDateTime") or a.get("fileCreatedAt") or "").startswith(str(year))]

# expected Immich filenames per Photos asset. Immich lowercases extensions, and
# edited photos upload as "<base>_edited.<any-ext>" (e.g. _edited.heic from phone
# backup or _edited.jpeg from osxphotos) — match on the base name.
# Names are NFC-normalized: Photos and Immich store accents differently (NFC vs NFD).
def clean(name):
    return unicodedata.normalize("NFC", name).strip().lower()

# osxphotos renames export clashes to "<base> (N).<ext>": strip that suffix, but
# only as a fallback, since originals like "20070217 (59).JPG" carry one too.
def strip_clash(name):
    return re.sub(r" \(\d+\)(?=\.[^.]*$|$)", "", name)

assert strip_clash("img_5266 (1).heic") == "img_5266.heic"
assert strip_clash("img_4383_edited (1).mov") == "img_4383_edited.mov"
assert strip_clash("foto (copia).jpg") == "foto (copia).jpg"
assert clean("He\u0301ctor.JPG") == clean("H\u00e9ctor.jpg")

# several Photos assets can share a filename: keep them all, one asset each
expected_exact = {}
expected_bases = {}
for p in photos:
    name = clean(p.get("original_filename") or "")
    if not name:
        continue
    expected_exact.setdefault(name, []).append(p)
    expected_bases.setdefault(name.rsplit(".", 1)[0], []).append(p)

def candidates(key):
    for k in (key, strip_clash(key)):
        if k in expected_exact:
            return expected_exact[k]
        if "_edited." in k and k.split("_edited.", 1)[0] in expected_bases:
            return expected_bases[k.split("_edited.", 1)[0]]
    return None

matched_photos = set()
matched_asset_ids = set()
for a in year_immich:
    cands = candidates(clean(a.get("originalFileName") or ""))
    if cands:
        # first still-unmatched namesake; extra copies still count as matched
        p = next((c for c in cands if id(c) not in matched_photos), cands[0])
        matched_photos.add(id(p))
        matched_asset_ids.add(id(a))

# duplicates inside Apple Photos (same name, same second) upload as one file:
# Immich dedups by hash, so a matched twin covers them
def twin_key(p):
    return (clean(p.get("original_filename") or ""), (p.get("date_original") or "")[:19])
matched_twins = {twin_key(p) for p in photos if id(p) in matched_photos}
photo_dups = [p for p in photos if id(p) not in matched_photos and twin_key(p) in matched_twins]
matched_photos.update(id(p) for p in photo_dups)

# still unmatched: maybe in Immich under another date/name (e.g. Photos shows a
# 2001-01-01 placeholder, Immich the EXIF date). Confirm by file hash, not by name.
immich_sums = {a.get("checksum") for a in immich if a.get("checksum")}
def in_immich_by_hash(p):
    for k in ("path_edited", "path"):
        f = p.get(k)
        if f and os.path.isfile(f):
            h = hashlib.sha1()
            with open(f, "rb") as fh:
                for chunk in iter(lambda: fh.read(1 << 20), b""):
                    h.update(chunk)
            if base64.b64encode(h.digest()).decode() in immich_sums:
                return True
    return False
elsewhere = [p for p in photos if id(p) not in matched_photos and in_immich_by_hash(p)]
matched_photos.update(id(p) for p in elsewhere)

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
if photo_dups:
    out.append(f"  (incl. {len(photo_dups)} duplicates inside Apple Photos, stored once in Immich)")
if elsewhere:
    out.append(f"  (incl. {len(elsewhere)} found in Immich by file hash under another date/name)")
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

json.dump({
    "year": year, "photos": len(photos), "immich": len(visible), "matched": len(matched_photos),
    "missing": [{"filename": p.get("original_filename"), "date": (p.get("date_original") or "")[:10],
                 "uuid": p.get("uuid"), "cloud_only": bool(p.get("ismissing")),
                 # smallest derivative: the first one is often a full-size render
                 "thumb": min((x for x in p.get("path_derivatives") or [] if os.path.exists(x)),
                              key=os.path.getsize, default=None)}
                for p in sorted(missing, key=lambda p: p.get("date_original") or "")],
    "extra": [{"filename": a.get("originalFileName"), "date": (a.get("localDateTime") or "")[:10],
               "id": a.get("id")} for a in extra],
}, open(sys.argv[4], "w"))
PYEOF
)"
done

if [ -n "$JSON" ]; then
  python3 - "$JSON" "$TMP"/sync-*.json <<'PYEOF'
import json, sys, datetime
years = [json.load(open(f)) for f in sys.argv[2:]]
json.dump({"generated_at": datetime.datetime.now().isoformat(timespec="seconds"),
           "years": sorted(years, key=lambda y: y["year"])}, open(sys.argv[1], "w"), indent=1)
PYEOF
  say "json written to $JSON"
fi

if [ -n "$OUT" ]; then
  printf '%s' "$REPORT" > "$OUT"
  say "report written to $OUT"
else
  printf '%s' "$REPORT"
fi
