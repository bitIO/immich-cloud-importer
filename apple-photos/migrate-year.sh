#!/usr/bin/env bash
# migrate-year.sh — fire-and-forget full-year migration: Apple Photos -> Immich,
# one day at a time, backward from the newest day to Jan 1.
#   ./migrate-year.sh 2024            # Dec 31 2024 .. Jan 1 2024
#   ./migrate-year.sh 2026            # today .. Jan 1 2026
#   nohup ./migrate-year.sh 2026 > run.log 2>&1 &
# Resumable: re-running skips days already done (state in <work>/.state).
set -euo pipefail

# ---- config (env overrides) -------------------------------------------------
EXPORT_ROOT="${EXPORT_ROOT:-$HOME/immich-import}"
LIBRARY="${LIBRARY:-}"                     # .photoslibrary; empty = last opened
DOWNLOAD_MISSING="${DOWNLOAD_MISSING:-1}"  # 1 = download originals from iCloud
EMPTY_TRASH="${EMPTY_TRASH:-1}"            # 1 = empty ~/.Trash after each day
RETRIES="${RETRIES:-3}"                    # attempts per day
ABORT_AFTER="${ABORT_AFTER:-10}"           # consecutive failed days to abort
CAFFEINATE="${CAFFEINATE:-1}"              # 1 = prevent system sleep during run

# ---- helpers ----------------------------------------------------------------
say() { printf '\033[1m[migrate-year]\033[0m %s\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

require() { command -v "$1" >/dev/null 2>&1 || die "missing '$1'. Install: $2"; }

now() { date '+%Y-%m-%d %H:%M:%S'; }
log() { printf '[%s] %s\n' "$(now)" "$*" | tee -a "$PROGRESS"; }
state() { printf '%s %s\n' "$1" "$2" >> "$STATE"; }
day_state() { [ -f "$STATE" ] || return 0; awk -v d="$1" '$2==d{s=$1} END{if(s)print s}' "$STATE"; }

# array keeps a path with spaces as one arg; ${LIB_ARGS[@]+...} is bash 3.2-safe under set -u
LIB_ARGS=(); [ -n "$LIBRARY" ] && LIB_ARGS=(--library "$LIBRARY")

osxphotos_args() {
  printf '%s ' --update --skip-original-if-edited --sidecar XMP --touch-file
  [ "$DOWNLOAD_MISSING" = "1" ] && printf '%s ' --download-missing
}

# count media files (skip .osxphotos db, XMP sidecars, .DS_Store)
# osxphotos found photos for the day but could not download them from iCloud
had_missing() { grep -qE 'missing: [1-9]' "$WORK/$1.export.log" 2>/dev/null; }

count_media() { find "$1" -type f ! -name '.*' ! -iname '*.xmp' 2>/dev/null | wc -l | tr -d ' '; }

# empty the Trash with a real rm (aliased/trash-aware shells won't free space)
empty_trash() {
  [ "$EMPTY_TRASH" = "1" ] || return 0
  [ -d "$HOME/.Trash" ] || return 0
  /bin/rm -rf "$HOME/.Trash/"* 2>/dev/null || true
}

rmrf() { /bin/rm -rf -- "$1"; }

# ---- main -------------------------------------------------------------------
YEAR=""; DRY=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --no-trash) EMPTY_TRASH=0 ;;
    *) [ -z "$YEAR" ] && YEAR="$a" || die "unexpected argument '$a'" ;;
  esac
done
[[ "$YEAR" =~ ^[0-9]{4}$ ]] || die "usage: migrate-year.sh YYYY [--dry-run] [--no-trash]"
CUR_YEAR="$(date +%Y)"
[ "$YEAR" -le "$CUR_YEAR" ] || die "year $YEAR is in the future (max $CUR_YEAR)"

require osxphotos "brew tap RhetTbull/osxphotos && brew install osxphotos"
require immich "npm i -g @immich/cli"
if ! [ -f "$HOME/.config/immich/auth.yml" ]; then
  die "not logged in to Immich. Run: migrate.sh login <url> <api-key>"
fi

# prevent macOS sleep for the whole run (fire and forget)
if [ "$CAFFEINATE" = "1" ] && [ -z "${CAFFEINATED:-}" ] && command -v caffeinate >/dev/null; then
  say "wrapping run in caffeinate (system won't sleep)"
  exec env CAFFEINATED=1 caffeinate -dim "$0" "$@"
fi

JAN1="$YEAR-01-01"
NEXT_JAN1="$(date -j -v+1y -f "%Y-%m-%d" "$JAN1" +%Y-%m-%d)"
if [ "$YEAR" = "$CUR_YEAR" ]; then START="$(date +%Y-%m-%d)"; else START="$YEAR-12-31"; fi

WORK="$EXPORT_ROOT/year-$YEAR"
mkdir -p "$WORK"
STATE="$WORK/.state"
PROGRESS="$WORK/progress.log"
REPORT="$WORK/report.txt"

say "Migrating year $YEAR: $START .. $JAN1 (backward, day by day)"
[ "$DRY" = 1 ] && say "DRY RUN — no export/upload/delete will happen"
say "work dir: $WORK"

STARTED="$(now)"
consec=0
days_done=0; days_empty=0; days_failed=0
photos_total=0
failed_days=""

DAY="$START"
while [[ "$DAY" > "$JAN1" || "$DAY" == "$JAN1" ]]; do
  st="$(day_state "$DAY")"
  # a day whose last export hit iCloud misses is incomplete: redo it (upload dedups by hash)
  if { [ "$st" = "DONE" ] || [ "$st" = "EMPTY" ]; } && ! had_missing "$DAY"; then
    log "$DAY already done ($st), skipping"
    DAY="$(date -j -v-1d -f "%Y-%m-%d" "$DAY" +%Y-%m-%d)"
    continue
  fi

  if [ "$DRY" = 1 ]; then
    log "$DAY would export + upload + delete"
    DAY="$(date -j -v-1d -f "%Y-%m-%d" "$DAY" +%Y-%m-%d)"
    continue
  fi

  daydir="$WORK/$DAY"
  nextday="$(date -j -v+1d -f "%Y-%m-%d" "$DAY" +%Y-%m-%d)"
  ok=0
  for attempt in $(seq 1 "$RETRIES"); do
    mkdir -p "$daydir"
    exlog="$WORK/$DAY.export.log"

    if ! osxphotos export "$daydir" $(osxphotos_args) ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} \
        --from-date "$DAY" --to-date "$nextday" >"$exlog" 2>&1; then
      log "$DAY attempt $attempt/$RETRIES: export failed"
      continue
    fi

    n="$(count_media "$daydir")"
    if [ "$n" -eq 0 ] && had_missing "$DAY"; then
      log "$DAY attempt $attempt/$RETRIES: photos found but none downloaded from iCloud"
      continue
    fi
    if [ "$n" -eq 0 ]; then
      log "$DAY no photos"
      rmrf "$daydir"
      state EMPTY "$DAY"
      days_empty=$((days_empty + 1)); ok=1; break
    fi

    uplog="$WORK/$DAY.upload.log"
    if immich upload -r "$daydir" --delete --delete-duplicates >"$uplog" 2>&1; then
      rem="$(count_media "$daydir")"
      if [ "$rem" -eq 0 ]; then
        rmrf "$daydir"
        state DONE "$DAY"
        empty_trash
        log "$DAY exported=$n uploaded OK"
        days_done=$((days_done + 1)); photos_total=$((photos_total + n)); ok=1; break
      else
        log "$DAY upload partial: $rem files remain (kept for retry)"
        continue
      fi
    else
      log "$DAY attempt $attempt/$RETRIES: upload failed"
      continue
    fi
  done

  if [ "$ok" = 0 ]; then
    log "$DAY FAILED after $RETRIES attempts"
    state FAILED "$DAY"
    days_failed=$((days_failed + 1))
    failed_days="$failed_days $DAY"
    consec=$((consec + 1))
    if [ "$consec" -ge "$ABORT_AFTER" ]; then
      log "ABORTING: $consec consecutive failed days (server/network down?)"
      break
    fi
  else
    consec=0
  fi

  DAY="$(date -j -v-1d -f "%Y-%m-%d" "$DAY" +%Y-%m-%d)"
done

# a dry run must not overwrite the last real report or missing.txt
[ "$DRY" = 1 ] && { say "dry run: report.txt and missing.txt left untouched"; exit 0; }

# ---- report -----------------------------------------------------------------
FINISHED="$(now)"
MISSING_JSON="$(mktemp)"
osxphotos query --from-date "$JAN1" --to-date "$NEXT_JAN1" --missing --json \
  ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} > "$MISSING_JSON" 2>/dev/null || true
MISSING_SECTION="$(mktemp)"
MISSING_TXT="$WORK/missing.txt"
MISSING_DETAIL="$WORK/missing-detail.txt"
missing_count="$(python3 - "$YEAR" "$MISSING_JSON" "$MISSING_SECTION" "$MISSING_TXT" "$MISSING_DETAIL" <<'EOF'
import json, sys
try:
    with open(sys.argv[2]) as f:
        data = json.load(f)
except Exception as e:
    print("could not query", file=sys.stderr)
    sys.exit(1)
photos = data if isinstance(data, list) else data.get("photos", [])
with open(sys.argv[3], "w") as out:
    if not photos:
        out.write("  none\n")
    else:
        for p in photos[:200]:
            out.write(f"  {p.get('original_filename','?')}  {p.get('date_original','')}  {p.get('uuid','')}\n")
        if len(photos) > 200:
            out.write(f"  ...and {len(photos) - 200} more\n")
with open(sys.argv[4], "w") as out:
    for p in photos:
        if p.get("uuid"):
            out.write(p["uuid"] + "\n")
with open(sys.argv[5], "w") as out:
    out.write("uuid\tfilename\tdate\n")
    for p in photos:
        out.write(f"{p.get('uuid','?')}\t{p.get('original_filename','?')}\t{p.get('date_original','')}\n")
print(len(photos))
EOF
)"
rm -f "$MISSING_JSON"
ABORTED=no
[ "$consec" -ge "$ABORT_AFTER" ] && ABORTED=yes
{
  echo "Immich Photos migration report — year $YEAR"
  echo "Run: $STARTED .. $FINISHED"
  echo "Window: $START .. $JAN1 (backward, day by day)"
  echo ""
  echo "Days processed: $((days_done + days_empty + days_failed))"
  echo "  days with photos: $days_done"
  echo "  empty days:       $days_empty"
  echo "  failed days:      $days_failed"
  echo "Photos migrated:    $photos_total"
  echo ""
  if [ -n "$failed_days" ]; then
    echo "Failed days (re-run the script to retry them):"
    for d in $failed_days; do echo "  $d"; done
    echo ""
  fi
  echo "Photos still missing from disk (could not download from iCloud):"
  cat "$MISSING_SECTION"
  echo "  (persistent list: $MISSING_TXT — use 'migrate.sh retry-missing --year $YEAR')"
  echo ""
  echo "────────────────────────── SUMMARY ──────────────────────────"
  echo "Year:              $YEAR"
  echo "Days with photos:  $days_done"
  echo "Empty days:        $days_empty"
  echo "Failed days:       $days_failed"
  echo "Photos migrated:   $photos_total"
  echo "Still missing:     $missing_count"
  echo "Aborted early:     $ABORTED"
  echo "Duration:          $STARTED -> $FINISHED"
  echo "Progress log:      $PROGRESS"
  echo "──────────────────────────────────────────────────────────────"
} > "$REPORT"
rm -f "$MISSING_SECTION"
say "done. Report: $REPORT"
