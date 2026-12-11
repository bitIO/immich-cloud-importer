#!/usr/bin/env bash
# migrate.sh — step-by-step Apple Photos (iCloud) -> Immich migration.
# Wraps osxphotos (export) and the Immich CLI (upload).
set -euo pipefail

# ---- config (edit here or override via env) -------------------------------
LIBRARY="${LIBRARY:-}"                 # .photoslibrary path; empty = last opened
EXPORT_ROOT="${EXPORT_ROOT:-$HOME/immich-import}"
DOWNLOAD_MISSING="${DOWNLOAD_MISSING:-1}"   # 1 = use --download-missing (needed if "Optimize Mac Storage")

# ---- tiny helpers ----------------------------------------------------------
say() { printf '\033[1m[migrate]\033[0m %s\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

require() {
  command -v "$1" >/dev/null 2>&1 || die "missing '$1'. Install: $2"
}

# array keeps a path with spaces as one arg; ${LIB_ARGS[@]+...} is bash 3.2-safe under set -u
LIB_ARGS=(); [ -n "$LIBRARY" ] && LIB_ARGS=(--library "$LIBRARY")

osxphotos_args() {
  # flags common to every export
  # $1 optional: "" = use $DOWNLOAD_MISSING, "1" = force --download-missing, "0" = skip it
  local dm="${1:-$DOWNLOAD_MISSING}"
  printf '%s ' \
    --update \
    --skip-original-if-edited \
    --sidecar XMP \
    --touch-file
  [ "$dm" = "1" ] && printf '%s ' --download-missing
}

# compute from/to from a --year/--month/--date value; prints "FROM TO LABEL".
# osxphotos --to-date is EXCLUSIVE, so TO = one day past the end of the range.
range() {
  case "$1" in
    [0-9][0-9][0-9][0-9])
      printf '%s-01-01 %s %s\n' "$1" "$(date -j -v+1y -f "%Y-%m-%d" "$1-01-01" +%Y-%m-%d)" "$1" ;;
    [0-9][0-9][0-9][0-9]-[0-9][0-9])
      printf '%s-01 %s %s\n' "$1" "$(date -j -v+1m -f "%Y-%m-%d" "$1-01" +%Y-%m-%d)" "$1" ;;
    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9])
      printf '%s %s %s\n' "$1" "$(date -j -v+1d -f "%Y-%m-%d" "$1" +%Y-%m-%d)" "$1" ;;
    *) die "--year YYYY | --month YYYY-MM | --date YYYY-MM-DD expected (got '$1')" ;;
  esac
}

# ---- commands --------------------------------------------------------------
cmd_help() {
  cat <<'EOF'
migrate.sh — migrate Apple Photos to Immich in date batches.

Commands:
  export --year YYYY | --month YYYY-MM | --date YYYY-MM-DD [--download-missing|--no-download-missing]
      Export one batch to $EXPORT_ROOT/<label>. --download-missing is on by
      default (Optimize Mac Storage); pass --no-download-missing to skip the
      iCloud download. Re-running the same batch only exports what's
      new/changed. Photos must be running for --download-missing.
      Export a day BEFORE any batch with `--date` to pre-fetch from iCloud.

  upload --path DIR [--live] [--albums] [--delete]
      Upload a batch folder to Immich. Defaults to a DRY RUN. Use --live to
      actually upload. --albums also creates Immich albums from subfolders
      (use later for the album-only pass). --delete removes local files after
      upload. Log in first: `migrate.sh login`.

  review
      Print a manual-review list of photos whose date is missing or suspicious
      (epoch/1970 placeholders, future dates). Also saved to a report file.

  status
      List exported batches under $EXPORT_ROOT with file counts.

  retry-missing --year YYYY [--dry-run]
      Retry photos that couldn't be downloaded from iCloud during a year run
      (recorded in $EXPORT_ROOT/year-YYYY/missing.txt). Re-attempts the iCloud
      download, uploads recovered ones to Immich, and prunes them from the
      list. Missing.txt is auto-created (backfilled) on first use if absent.
      Photos no longer in iCloud stay in the list — edit missing.txt to drop
      them when you've verified. Needs Photos running.

  login <server-url> <api-key>
      Store Immich credentials (immich login). API key from Immich web UI
      > User Settings > API Keys. URL like http://your-immich:2283/api

  doctor
      Check tools, library detection, and migration readiness.

Config: LIBRARY, EXPORT_ROOT, DOWNLOAD_MISSING env vars; defaults at the top
of this file.

Install tools:
  brew tap RhetTbull/osxphotos && brew install osxphotos
  npm i -g @immich/cli

Notes:
  - macOS 26/Tahoe is only partially supported by osxphotos; shared albums
    may not be readable. Verify with `doctor`.
  - The export DB in each batch folder makes re-runs incremental.
  - Album pass later: export with --directory "{folder_album}", then
    `immich upload --albums`; Immich dedups so photos aren't duplicated.
EOF
}

cmd_doctor() {
  require osxphotos "brew tap RhetTbull/osxphotos && brew install osxphotos"
  require immich "npm i -g @immich/cli"
  say "osxphotos:  $(osxphotos version)"
  say "immich CLI: $(immich --version 2>/dev/null || echo '?')"
  echo "--- libraries ---"
  osxphotos list || true
  echo "--- note ---"
  say "macOS $(sw_vers -productVersion). osxphotos support on 26.x is limited."
  say "If 'Optimize Mac Storage' is on (it is), export needs Photos running to download missing originals."
  if [ -f "$HOME/.config/immich/auth.yml" ]; then
    say "Immich credentials found."
  else
    say "Immich not logged in yet: migrate.sh login <url> <api-key>"
  fi
}

cmd_export() {
  require osxphotos "brew tap RhetTbull/osxphotos && brew install osxphotos"
  local flag="" val="" dm=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --year|--month|--date)
        [ $# -ge 2 ] || die "flag '$1' needs a value"
        flag="$1"; val="$2"; shift 2 ;;
      --download-missing) dm=1; shift ;;
      --no-download-missing) dm=0; shift ;;
      *) die "unknown export flag '$1' (use --year/--month/--date, --download-missing/--no-download-missing)" ;;
    esac
  done
  [ -n "$flag" ] || die "export needs one of --year/--month/--date"
  local from to label
  read -r from to label < <(range "$val")
  local batch="$EXPORT_ROOT/$label"
  mkdir -p "$batch"
  say "Exporting $flag $val ($from .. $to, to-date exclusive) -> $batch"
  # shellcheck disable=SC2046
  osxphotos export "$batch" $(osxphotos_args "$dm") ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} --from-date "$from" --to-date "$to"
  say "Done. Upload with: migrate.sh upload --path '$batch' --live"
}

cmd_upload() {
  require immich "npm i -g @immich/cli"
  [ $# -ge 1 ] || die "upload needs --path DIR"
  [ "$1" = "--path" ] || die "usage: upload --path DIR [--live] [--albums] [--delete]"
  local dir="$2"; shift 2
  [ -d "$dir" ] || die "not a directory: $dir"
  local opts=(-r) live=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --live) live=1 ;;
      --albums) opts+=(-a) ;;
      --delete) opts+=(--delete) ;;
      *) die "unknown upload flag '$1'" ;;
    esac
    shift
  done
  if ! [ -f "$HOME/.config/immich/auth.yml" ]; then
    die "not logged in to Immich. Run: migrate.sh login <url> <api-key>"
  fi
  if [ "$live" = 0 ]; then
    opts+=(-n)
    say "DRY RUN (no changes). Add --live to actually upload."
  fi
  say "immich upload ${opts[*]} $dir"
  immich upload "${opts[@]}" "$dir"
}

cmd_review() {
  require osxphotos "brew tap RhetTbull/osxphotos && brew install osxphotos"
  local json jsonfile
  json="$(osxphotos query --json ${LIB_ARGS[@]+"${LIB_ARGS[@]}"})"
  jsonfile="$(mktemp)"
  echo "$json" > "$jsonfile"
  python3 - "$EXPORT_ROOT" "$jsonfile" <<'EOF'
import json, sys
from datetime import datetime

root = sys.argv[1]
with open(sys.argv[2]) as f:
    data = json.load(f)

photos = data if isinstance(data, list) else data.get("photos", [])
now = datetime.now().year
bad = []
for p in photos:
    uuid = p.get("uuid", "?")
    name = p.get("original_filename") or p.get("filename") or p.get("original_name") or "?"
    created = p.get("date_original") or p.get("date_created") or p.get("date_added") or p.get("created") or ""
    reason = ""
    if not created:
        reason = "no date"
    else:
        try:
            dt = datetime.fromisoformat(created.replace("Z", "+00:00"))
            if dt.year < 1975:
                reason = f"suspicious epoch date {dt.date()}"
            elif dt.year > now + 1:
                reason = f"future date {dt.date()}"
        except ValueError:
            reason = f"unparseable date {created}"
    if reason:
        bad.append((uuid, name, created or "MISSING", reason))

if not bad:
    print("No photos with missing/suspicious dates. Good to go.")
    sys.exit(0)

out = []
out.append(f"Found {len(bad)} photos with missing/suspicious dates:")
for uuid, name, created, reason in sorted(bad, key=lambda r: r[3]):
    out.append(f"  {uuid}  {name}  created={created}  ({reason})")
out.append("")
out.append("These are NOT exported by any --year/--month/--date batch. Handle")
out.append("them manually, or export them all with a date-less run if you can")
out.append("assign dates. Report saved to:")
out.append(f"  {root}/review-report.txt")
print("\n".join(out))
with open(f"{root}/review-report.txt", "w") as f:
    f.write("\n".join(out))
EOF
  rm -f "$jsonfile"
}

cmd_status() {
  [ -d "$EXPORT_ROOT" ] || die "no export root yet: $EXPORT_ROOT"
  local total=0
  for d in "$EXPORT_ROOT"/*/; do
    [ -d "$d" ] || continue
    local n
    n="$(find "$d" -type f ! -name '*.xmp' ! -name '.osxphotos_export.db*' ! -name '.DS_Store' | wc -l | tr -d ' ')"
    printf '%-14s %8s files\n' "$(basename "$d")" "$n"
    total=$((total + n))
  done
  printf '%-14s %8s files (total)\n' "TOTAL" "$total"
  du -sh "$EXPORT_ROOT" 2>/dev/null | sed 's/^/  size: /'
}

cmd_login() {
  [ $# -eq 2 ] || die "usage: login <server-url> <api-key>"
  immich login "$1" "$2"
}

# build missing.txt / missing-detail.txt from the current library state
# (for years migrated before the missing-list feature existed)
backfill_missing() {  # $1 year, $2 work dir
  local year="$1" work="$2"
  local jan1="$year-01-01" next_jan1 jqfile
  next_jan1="$(date -j -v+1y -f "%Y-%m-%d" "$jan1" +%Y-%m-%d)"
  jqfile="$(mktemp)"
  osxphotos query --from-date "$jan1" --to-date "$next_jan1" --missing --json \
    ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} > "$jqfile" 2>/dev/null || true
  python3 - "$jqfile" "$work" <<'EOF'
import json, sys
jpath, work = sys.argv[1], sys.argv[2]
try:
    with open(jpath) as f:
        data = json.load(f)
except Exception:
    data = []
photos = data if isinstance(data, list) else data.get("photos", [])
with open(f"{work}/missing.txt", "w") as out:
    for p in photos:
        if p.get("uuid"):
            out.write(p["uuid"] + "\n")
with open(f"{work}/missing-detail.txt", "w") as out:
    out.write("uuid\tfilename\tdate\n")
    for p in photos:
        out.write(f"{p.get('uuid','?')}\t{p.get('original_filename','?')}\t{p.get('date_original','')}\n")
print(len(photos))
EOF
  rm -f "$jqfile"
}

# prune missing.txt = old list minus photos that the retry actually exported
# and uploaded (authoritative: from the osxphotos export report). Photos whose
# originals are still cloud-only leave the list if an edited version made it
# to Immich.
prune_recovered() {  # $1 report.json, $2 work dir
  local report="$1" work="$2"
  python3 - "$report" "$work/missing.txt" "$work/missing-detail.txt" <<'EOF'
import json, sys
report, mpath, dpath = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(report) as f:
        rows = json.load(f)
except Exception:
    rows = []
recovered = {r.get("uuid") for r in rows if r.get("uuid") and not r.get("missing", False)}
try:
    with open(mpath) as f:
        old = [line.strip() for line in f if line.strip()]
except FileNotFoundError:
    old = []
keep = [u for u in old if u not in recovered]
with open(mpath, "w") as out:
    for u in keep:
        out.write(u + "\n")
kept = set(keep)
try:
    with open(dpath) as f:
        dlines = f.read().splitlines()
except FileNotFoundError:
    dlines = ["uuid\tfilename\tdate"]
with open(dpath, "w") as out:
    for line in dlines:
        if line.startswith("uuid\t") or line.split("\t", 1)[0] in kept:
            out.write(line + "\n")
print(len(keep))
EOF
}

cmd_retry_missing() {
  require osxphotos "brew tap RhetTbull/osxphotos && brew install osxphotos"
  require immich "npm i -g @immich/cli"
  local year="" dry=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --year) [ $# -ge 2 ] || die "--year needs a value"; year="$2"; shift 2 ;;
      --dry-run) dry=1; shift ;;
      *) die "unknown retry-missing flag '$1' (--year YYYY, --dry-run)" ;;
    esac
  done
  [[ "$year" =~ ^[0-9]{4}$ ]] || die "usage: retry-missing --year YYYY [--dry-run]"

  local work="$EXPORT_ROOT/year-$year"
  local missing="$work/missing.txt"
  if [ ! -f "$missing" ]; then
    say "no missing list for $year — backfilling from current library state"
    mkdir -p "$work"
    backfill_missing "$year" "$work"
  fi
  local total
  total="$(grep -c . "$missing" || true)"
  if [ "$total" -eq 0 ]; then say "no missing photos recorded for $year"; return; fi

  say "$total missing photos in $missing"
  if [ "$dry" = 1 ]; then
    say "dry-run — would retry:"
    cat "$work/missing-detail.txt" 2>/dev/null || cat "$missing"
    return
  fi

  local retrydir="$work/retry-missing"
  local report="$work/retry-missing.report.json"
  mkdir -p "$retrydir"
  say "re-downloading from iCloud (needs Photos running) + exporting..."
  # shellcheck disable=SC2046
  if ! osxphotos export "$retrydir" --uuid-from-file "$missing" --report "$report" \
      $(osxphotos_args 1) ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} >"$work/retry-missing.export.log" 2>&1; then
    die "export failed (see $work/retry-missing.export.log)"
  fi
  local n
  n="$(find "$retrydir" -type f ! -name '.*' ! -iname '*.xmp' | wc -l | tr -d ' ')"
  if [ "$n" -eq 0 ]; then
    say "0 of $total recovered — still not downloadable from iCloud. Review $work/missing-detail.txt"
    return 0
  fi
  say "$n of $total downloaded. uploading to Immich..."
  if ! [ -f "$HOME/.config/immich/auth.yml" ]; then
    die "not logged in to Immich. Run: migrate.sh login <url> <api-key>"
  fi
  if ! immich upload -r "$retrydir" --delete --delete-duplicates \
      >"$work/retry-missing.upload.log" 2>&1; then
    die "upload failed (see $work/retry-missing.upload.log); downloaded files kept in $retrydir"
  fi
  /bin/rm -rf -- "$retrydir"
  local left
  left="$(prune_recovered "$report" "$work")"
  say "recovered and uploaded: $n. still missing: $left (see $work/missing-detail.txt)"
}

# ---- dispatch --------------------------------------------------------------
cmd="${1:-help}"; shift || true
case "$cmd" in
  export)  cmd_export "$@" ;;
  upload)  cmd_upload "$@" ;;
  review)  cmd_review ;;
  status)  cmd_status ;;
  login)   cmd_login "$@" ;;
  retry-missing) cmd_retry_missing "$@" ;;
  doctor)  cmd_doctor ;;
  help|--help|-h) cmd_help ;;
  *) die "unknown command '$cmd' (try 'migrate.sh help')" ;;
esac
