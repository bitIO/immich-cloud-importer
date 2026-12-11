#!/usr/bin/env bash
# list-years.sh — print every year in the Photos library with photo counts and
# migration status, so you know which years to run `migrate-year.sh` for.
# Status is read from $EXPORT_ROOT/year-YYYY/ (.state, missing.txt).
set -euo pipefail

LIBRARY="${LIBRARY:-}"                     # .photoslibrary path; empty = last opened
EXPORT_ROOT="${EXPORT_ROOT:-$HOME/immich-import}"

# array keeps a path with spaces as one arg; ${LIB_ARGS[@]+...} is bash 3.2-safe under set -u
LIB_ARGS=(); [ -n "$LIBRARY" ] && LIB_ARGS=(--library "$LIBRARY")

command -v osxphotos >/dev/null 2>&1 \
  || { printf 'error: missing osxphotos. Install: brew tap RhetTbull/osxphotos && brew install osxphotos\n' >&2; exit 1; }

raw="$(osxphotos query --print "{created.year}" --quiet ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} 2>/dev/null)"
counts="$(printf '%s\n' "$raw" | grep -E '^[0-9]{4}$' | sort | uniq -c)"
nodate="$(printf '%s\n' "$raw" | grep -vcE '^[0-9]{4}$' || true)"
CUR_YEAR="$(date +%Y)"

# days a year run would cover (Jan 1 .. Dec 31, or .. today for the current year)
expected_days() {
  local y="$1"
  if [ "$y" = "$CUR_YEAR" ]; then
    local a b
    a="$(date -j -f "%Y-%m-%d" "$y-01-01" +%s)"
    b="$(date -j -f "%Y-%m-%d" "$(date +%Y-%m-%d)" +%s)"
    echo $(( (b - a) / 86400 + 1 ))
  else
    date -j -f "%Y-%m-%d" "$y-12-31" +%j | sed 's/^0*//'
  fi
}

# prints "EMOJI|STATUS" for a year
year_status() {
  local y="$1" work="$EXPORT_ROOT/year-$y" state missing
  state="$work/.state"
  missing="$work/missing.txt"
  if [ ! -f "$state" ]; then
    printf '⬜|not migrated'
    return
  fi
  local done empty failed processed n_missing expected
  # a day's last line wins (as in migrate-year.sh), so a retried FAILED day stops counting
  read -r done empty failed < <(awk '{s[$2]=$1} END{for(d in s)c[s[d]]++; print c["DONE"]+0, c["EMPTY"]+0, c["FAILED"]+0}' "$state")
  processed=$((done + empty + failed))
  n_missing=0
  [ -f "$missing" ] && n_missing="$(grep -c . "$missing" || true)"
  expected="$(expected_days "$y")"
  if [ "$failed" -gt 0 ]; then
    printf '⚠️|%s failed day(s)' "$failed"
  elif [ "$n_missing" -gt 0 ]; then
    printf '⚠️|%s still missing' "$n_missing"
  elif [ "$processed" -ge "$expected" ]; then
    printf '✅|migrated'
  else
    printf '⏳|%s day(s) left' "$((expected - processed))"
  fi
}

printf '%-6s %8s  %-4s %s\n' "YEAR" "PHOTOS" "ST" "INFO"
printf '%-6s %8s  %-4s %s\n' "────" "──────" "──" "────"

if [ -z "$counts" ]; then
  echo "  no photos in the library"
  exit 0
fi

printf '%s\n' "$counts" | awk -v cur="$CUR_YEAR" '
  { n=$1; y=$2; flag="";
    if (y < 1975) flag="suspicious date — check";
    else if (y > cur) flag="future date — check";
    print y, n, flag }
' | while read -r y n flag; do
  emoji_status="$(year_status "$y")"
  emoji="${emoji_status%%|*}"
  status="${emoji_status#*|}"
  [ -n "$flag" ] && emoji="⚠️"
  info="$flag"
  if [ -n "$status" ]; then
    info="$([ -n "$info" ] && printf '%s · %s' "$info" "$status" || printf '%s' "$status")"
  fi
  printf '%-6s %8s  %-4s %s\n' "$y" "$n" "$emoji" "$info"
done

[ "$nodate" -gt 0 ] 2>/dev/null && printf '  (%s photos have no usable date)\n' "$nodate"
printf '\n'
printf '  %-18s %s\n' "✅ migrated" "all days exported + uploaded"
printf '  %-18s %s\n' "⚠️ needs attention" "failed days or still-missing photos (retry-missing)"
printf '  %-18s %s\n' "⏳ in progress" "some days left to process"
printf '  %-18s %s\n' "⬜ not migrated" "no export started (run migrate-year.sh)"
