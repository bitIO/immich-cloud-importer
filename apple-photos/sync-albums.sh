#!/usr/bin/env bash
# sync-albums.sh — recreate the Apple Photos albums and favorites on Immich, using the photos
# already uploaded (nothing is downloaded or uploaded). Safe to rerun: existing
# albums are reused and photos already in them are skipped.
#   ./sync-albums.sh           # dry run: what would be created/added
#   ./sync-albums.sh --live    # create the albums and add the photos
# Folders become part of the name: "Hockey/2017 - Copa del Rey" -> "Hockey · 2017 - Copa del Rey".
set -euo pipefail

say() { printf '\033[1m[sync-albums]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
require() { command -v "$1" >/dev/null 2>&1 || die "missing '$1'. Install: $2"; }
# array keeps a path with spaces as one arg; ${LIB_ARGS[@]+...} is bash 3.2-safe under set -u
LIB_ARGS=(); [ -n "${LIBRARY:-}" ] && LIB_ARGS=(--library "$LIBRARY")

LIVE=0
case "${1:-}" in
  "") ;;
  --live) LIVE=1 ;;
  *) die "usage: sync-albums.sh [--live]" ;;
esac

require osxphotos "brew tap RhetTbull/osxphotos && brew install osxphotos"
require python3 "xcode-select --install"

AUTH="$HOME/.config/immich/auth.yml"
[ -f "$AUTH" ] || die "not logged in to Immich. Run: migrate.sh login <url> <api-key>"
URL="$(awk '/^url:/{print $2}' "$AUTH")"
KEY="$(awk '/^key:/{print $2}' "$AUTH")"
[ -n "$URL" ] && [ -n "$KEY" ] || die "could not read url/key from $AUTH"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say "loading Photos library (takes minutes)..."
osxphotos query --json ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} > "$TMP/photos.json" 2>/dev/null

[ "$LIVE" = 1 ] || say "DRY RUN — nothing changes. Add --live to apply."
python3 - "$URL" "$KEY" "$TMP/photos.json" "$LIVE" <<'PYEOF'
import base64, datetime, hashlib, json, os, re, sys, unicodedata, urllib.request
URL, KEY, photos_json, LIVE = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"

def api(method, path, body=None):
    req = urllib.request.Request(f"{URL}{path}", method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"x-api-key": KEY, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            raw = r.read()
            return json.loads(raw) if raw else None  # PUT /assets answers 204, no body
    except OSError as e:
        sys.exit(f"error: {method} {path}: {getattr(e, 'reason', e)}")

def search(**filters):
    items, page = [], 1
    while True:
        res = api("POST", "/search/metadata", {"page": page, "size": 1000, **filters})["assets"]
        items += res["items"]
        if not res.get("nextPage"):
            return items
        page += 1

# same name rules as sync-check.sh: NFC, lower case, osxphotos " (N)" clash suffix,
# edited photos uploaded as "<base>_edited.<ext>"
def stem(name):
    name = unicodedata.normalize("NFC", name).strip().lower()
    name = re.sub(r" \(\d+\)(?=\.[^.]*$|$)", "", name)
    base = name.rsplit(".", 1)[0]
    return base[:-len("_edited")] if base.endswith("_edited") else base

assert stem("IMG_5266 (1).HEIC") == "img_5266"
assert stem("IMG_4383_edited.jpeg") == "img_4383"
assert stem("Héctor.JPG") == stem("Héctor.jpg")

def album_name(info):
    return " · ".join((info.get("folder_names") or []) + [info["title"]])

assert album_name({"folder_names": ["Hockey"], "title": "2018 - Benfica"}) == "Hockey · 2018 - Benfica"
assert album_name({"folder_names": [], "title": "WhatsApp"}) == "WhatsApp"

library = [p for p in json.load(open(photos_json)) if not p.get("intrash")]
photos = [p for p in library if p.get("album_info")]
favorites = [p for p in library if p.get("favorite")]
albums = {}  # name -> list of photos
for p in photos:
    for info in p["album_info"]:
        albums.setdefault(album_name(info), []).append(p)

# hidden = Live Photo motion parts: matched (so not reported) but never added to an album
immich = search()
by_stem = {}
for a in immich:
    by_stem.setdefault(stem(a.get("originalFileName") or ""), []).append(a)
by_sum = {a["checksum"]: a for a in immich if a.get("checksum")}
print(f"{len(immich)} Immich assets, {len(albums)} Photos albums", file=sys.stderr)

def sha1(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return base64.b64encode(h.digest()).decode()

def minutes(iso):
    return datetime.datetime.fromisoformat(iso[:16]).timestamp() / 60

assert minutes("2024-03-30T16:37:00+01:00") - minutes("2024-03-30T15:37:00.000Z") == 60

def find(p):
    """the Immich asset for a Photos asset: same name and wall-clock minute, else same file hash,
    else the only same-name asset within 14 h (Immich and Photos can disagree on the time zone)"""
    when = (p.get("date_original") or "")[:16]
    named = by_stem.get(stem(p.get("original_filename") or ""), [])
    cands = [a for a in named if (a.get("localDateTime") or "")[:16] == when]
    if cands:
        ext = (p.get("original_filename") or "").rsplit(".", 1)[-1].lower()
        # edited photo -> the _edited upload; else same extension (RAW+JPEG, phone backup copies)
        def rank(a):
            n = (a.get("originalFileName") or "").lower()
            return (a.get("visibility") == "hidden", ("_edited." in n) != bool(p.get("hasadjustments")),
                    not n.endswith("." + ext))
        return min(cands, key=rank)
    for k in ("path_edited", "path"):
        f = p.get(k)
        if f and os.path.isfile(f) and sha1(f) in by_sum:
            return by_sum[sha1(f)]
    near = [a for a in named if a.get("localDateTime") and when
            and abs(minutes(a["localDateTime"]) - minutes(when)) <= 14 * 60]
    return near[0] if len(near) == 1 else None

existing = {a["albumName"]: a["id"] for a in api("GET", "/albums")}
total_add = 0
unmatched = []
motion = 0
rows = []  # (album, in Photos, expected on Immich, to add)
for name in sorted(albums):
    ps = albums[name]
    ids, seen = [], set()
    for p in ps:
        a = find(p)
        if a is None:
            unmatched.append((name, p))
        elif a.get("visibility") == "hidden":
            motion += 1
        elif a["id"] not in seen:
            seen.add(a["id"]); ids.append(a["id"])
    have = {a["id"] for a in search(albumIds=[existing[name]])} if name in existing else set()
    add = [i for i in ids if i not in have]
    total_add += len(add)
    rows.append((name, len(ps), len(ids), len(add)))
    if not LIVE or not ids:
        continue
    if name not in existing:
        existing[name] = api("POST", "/albums", {"albumName": name})["id"]
    for i in range(0, len(add), 500):
        res = api("PUT", f"/albums/{existing[name]}/assets", {"ids": add[i:i + 500]})
        bad = [r for r in res if not r.get("success") and r.get("error") != "duplicate"]
        if bad:
            sys.exit(f"error adding to {name}: {bad[:3]}")

# report: re-read the albums from Immich so "now" is what the server really holds
now = {a["albumName"]: a.get("assetCount", 0) for a in api("GET", "/albums")}
w = max(len(r[0]) for r in rows)
print(f"{'album':<{w}}  {'Photos':>6}  {'expect':>6}  {'Immich':>6}  {'to add':>6}  status")
bad = 0
for name, n_photos, expected, n_add in rows:
    got = now.get(name)
    if got is None:
        status = "missing album" if expected else "empty, skipped"
    elif got == expected:
        status = "ok"
    elif got < expected:
        status = f"{expected - got} missing"
    else:
        status = f"{got - expected} extra (added on Immich?)"
    if LIVE and status not in ("ok", "empty, skipped") and not status.endswith("?)"):
        bad += 1
    print(f"{name:<{w}}  {n_photos:>6}  {expected:>6}  {'-' if got is None else got:>6}  {n_add:>6}  {status}")
print("Photos > expect: duplicates inside Photos (one Immich asset), Live Photo videos or not found")

print(f"\n{'added' if LIVE else 'would add'} {total_add} photos; {len(unmatched)} not found on Immich")
if motion:
    print(f"({motion} Live Photo videos skipped: Immich keeps them inside their still photo)")
for name, p in unmatched:
    print(f"    {name}: {p.get('original_filename')}  {(p.get('date_original') or '')[:16]}  {p.get('uuid')}")
# favorites: Photos "favorite" -> Immich isFavorite (Immich's Favorites page)
fav_ids, fav_unmatched = set(), []
for p in favorites:
    a = find(p)
    if a is None:
        fav_unmatched.append(p)
    elif a.get("visibility") != "hidden":
        fav_ids.add(a["id"])
already = {a["id"] for a in immich if a.get("isFavorite")}
to_fav = sorted(fav_ids - already)
if LIVE:
    for i in range(0, len(to_fav), 500):
        api("PUT", "/assets", {"ids": to_fav[i:i + 500], "isFavorite": True})
    already = {a["id"] for a in search(isFavorite=True)}
missing_fav = len(fav_ids - already)
print(f"\nFavorites: {len(favorites)} in Photos, {len(fav_ids)} expected, "
      f"{len(fav_ids & already)} favorite on Immich now, {len(to_fav)} {'set' if LIVE else 'to set'}"
      f" -> {'ok' if not missing_fav else f'{missing_fav} missing'}")
for p in fav_unmatched:
    print(f"    not found: {p.get('original_filename')}  {(p.get('date_original') or '')[:16]}  {p.get('uuid')}")
if LIVE and missing_fav:
    bad += 1
if bad:
    sys.exit(f"{bad} album(s) or the favorites on Immich do not match the expected count")
PYEOF
