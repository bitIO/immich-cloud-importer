#!/usr/bin/env bash
# fix-dates.sh — apply the dates picked in the dashboard (dashboard/dates.json) to
# photos with a placeholder date (1970): set the date in Photos (osxphotos timewarp),
# export only those photos, upload them to Immich and set the same date there.
#   ./fix-dates.sh           # dry run: list what would change
#   ./fix-dates.sh --live    # do it (Photos must be running)
# Applied photos are removed from dates.json; failed ones stay for a retry.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
DATES="$DIR/dashboard/dates.json"
LIBRARY="${LIBRARY:-}"
EXPORT_ROOT="${EXPORT_ROOT:-$HOME/immich-import}"
DOWNLOAD_MISSING="${DOWNLOAD_MISSING:-1}"
# array keeps a path with spaces as one arg; ${LIB_ARGS[@]+...} is bash 3.2-safe under set -u
LIB_ARGS=(); [ -n "$LIBRARY" ] && LIB_ARGS=(--library "$LIBRARY")

say() { printf '\033[1m[fix-dates]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
require() { command -v "$1" >/dev/null 2>&1 || die "missing '$1'. Install: $2"; }

LIVE=0
case "${1:-}" in
  "") ;;
  --live) LIVE=1 ;;
  *) die "usage: fix-dates.sh [--live]" ;;
esac

require osxphotos "brew tap RhetTbull/osxphotos && brew install osxphotos"
require immich "npm i -g @immich/cli"
require python3 "xcode-select --install"
[ -s "$DATES" ] || die "no dates saved yet: run 'python3 dashboard/serve.py' and pick dates in the dashboard"

AUTH="$HOME/.config/immich/auth.yml"
[ -f "$AUTH" ] || die "not logged in to Immich. Run: migrate.sh login <url> <api-key>"
URL="$(awk '/^url:/{print $2}' "$AUTH")"
KEY="$(awk '/^key:/{print $2}' "$AUTH")"
[ -n "$URL" ] && [ -n "$KEY" ] || die "could not read url/key from $AUTH"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# dates.json -> "uuid<TAB>YYYY-MM-DDTHH:MM:SS"; re-validated (the file can be edited by hand)
python3 - "$DATES" > "$TMP/list.tsv" <<'PYEOF'
import datetime, json, re, sys
for uuid, date in sorted(json.load(open(sys.argv[1])).items()):
    try:
        d = datetime.datetime.fromisoformat(date)
    except (TypeError, ValueError):
        d = None
    if not re.fullmatch(r"[0-9A-F-]{36}", uuid) or d is None or d.tzinfo or not 1900 <= d.year <= datetime.date.today().year:
        print(f"skipping invalid entry: {uuid} {date}", file=sys.stderr)
        continue
    print(f"{uuid}\t{d.isoformat(timespec='seconds')}")
PYEOF

n="$(grep -c . "$TMP/list.tsv" || true)"
[ "$n" -gt 0 ] || die "nothing valid to apply in $DATES"
[ "$LIVE" = 1 ] || say "DRY RUN — nothing changes. Add --live to apply."
say "$n photo(s) to fix"

ok=0; failed=0
while IFS=$'\t' read -r uuid date; do
  day="${date%T*}"; time="${date#*T}"
  if [ "$LIVE" = 0 ]; then
    say "would set $uuid -> $day $time in Photos and Immich, and upload it"
    continue
  fi
  work="${EXPORT_ROOT:?}/date-fixes/${uuid:?}"
  log="${EXPORT_ROOT:?}/date-fixes/$uuid.log"
  mkdir -p "$work"

  # 1. Photos: the real date, so the library and any later export agree
  if ! osxphotos timewarp --uuid "$uuid" --date "$day" --time "$time" --force \
      ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} >"$log" 2>&1; then
    say "$uuid: Photos date change failed (see $log)"; failed=$((failed + 1)); continue
  fi
  # 2. export just this photo (same flags as the migration)
  dm=(); [ "$DOWNLOAD_MISSING" = "1" ] && dm=(--download-missing)
  if ! osxphotos export "$work" --uuid "$uuid" --skip-original-if-edited --sidecar XMP --touch-file \
      ${dm[@]+"${dm[@]}"} ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} >>"$log" 2>&1; then
    say "$uuid: export failed (see $log)"; failed=$((failed + 1)); continue
  fi
  # 3. upload (a file already on Immich is skipped as a duplicate: same hash)
  if ! immich upload -r "$work" >>"$log" 2>&1; then
    say "$uuid: upload failed (see $log)"; failed=$((failed + 1)); continue
  fi
  # 4. Immich: find each exported file by checksum and set its date
  if ! python3 - "$URL" "$KEY" "$date" "$work" >>"$log" 2>&1 <<'PYEOF'
import base64, datetime, hashlib, json, os, sys, time, urllib.request
url, key, date, work = sys.argv[1:5]

def api(method, path, body=None):
    req = urllib.request.Request(f"{url}{path}", method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"x-api-key": key, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)

# wall-clock date -> ISO with this Mac's UTC offset for that day (DST-aware)
when = datetime.datetime.fromisoformat(date).astimezone().isoformat()
files = [os.path.join(work, f) for f in os.listdir(work)
         if not f.startswith(".") and not f.lower().endswith(".xmp")]
if not files:
    sys.exit("nothing exported")
for f in files:
    h = hashlib.sha1(open(f, "rb").read()).digest()
    items = api("POST", "/search/metadata", {"checksum": base64.b64encode(h).decode()})["assets"]["items"]
    if not items:
        sys.exit(f"{f}: not found on Immich after upload")
    aid = items[0]["id"]
    # let Immich finish reading the file's metadata first, so it cannot overwrite our date
    for _ in range(30):
        if (api("GET", f"/assets/{aid}").get("exifInfo") or {}).get("fileSizeInByte"):
            break
        time.sleep(2)
    for attempt in range(3):
        api("PUT", f"/assets/{aid}", {"dateTimeOriginal": when})
        time.sleep(3)
        got = api("GET", f"/assets/{aid}")["localDateTime"]
        if got[:16] == date[:16]:
            print(f"{os.path.basename(f)} -> {aid}: {got}")
            break
    else:
        sys.exit(f"{f}: Immich kept {got}, expected {date}")
PYEOF
  then
    say "$uuid: setting the date on Immich failed (see $log)"; failed=$((failed + 1)); continue
  fi

  # 5. done: drop it from dates.json (atomic) and clean the export
  python3 - "$DATES" "$uuid" <<'PYEOF'
import json, os, sys, tempfile
path, uuid = sys.argv[1:3]
dates = json.load(open(path))
dates.pop(uuid, None)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), suffix=".json")
with os.fdopen(fd, "w") as f:
    json.dump(dates, f, indent=1, sort_keys=True)
os.replace(tmp, path)
PYEOF
  /bin/rm -rf -- "${work:?}" "${log:?}"
  say "$uuid: $day $time set in Photos and Immich"
  ok=$((ok + 1))
done < "$TMP/list.tsv"

if [ "$LIVE" = 1 ]; then
  say "done: $ok fixed, $failed failed"
  say "refresh the dashboard: dashboard/build-status.sh"
  [ "$failed" = 0 ] || exit 1
fi
