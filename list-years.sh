#!/usr/bin/env bash
# list-years.sh — print every year in the Photos library with a photo count,
# so you know which years to run `migrate-year.sh` for.
set -euo pipefail

LIBRARY="${LIBRARY:-}"   # .photoslibrary path; empty = last opened

lib_args() { [ -n "$LIBRARY" ] && printf -- '--library %q ' "$LIBRARY"; }

command -v osxphotos >/dev/null 2>&1 \
  || { printf 'error: missing osxphotos. Install: brew tap RhetTbull/osxphotos && brew install osxphotos\n' >&2; exit 1; }

raw="$(osxphotos query --print "{created.year}" --quiet $(lib_args) 2>/dev/null)"

# years with counts
counts="$(printf '%s\n' "$raw" | grep -E '^[0-9]{4}$' | sort | uniq -c)"

# photos whose date rendered to something else (missing date)
nodate="$(printf '%s\n' "$raw" | grep -vcE '^[0-9]{4}$' || true)"

CUR_YEAR="$(date +%Y)"
printf '%6s  %8s  %s\n' "year" "photos" "note"
printf '%6s  %8s  %s\n' "────" "──────" "────"
printf '%s\n' "$counts" | awk -v cur="$CUR_YEAR" '
  { n=$1; y=$2; flag="";
    if (y < 1975) flag="suspicious date — check";
    else if (y > cur) flag="future date — check";
    printf "%6d  %8d  %s\n", y, n, flag; total += n }
  END { printf "%6s  %8d\n", "TOTAL", total }
'
if [ "$nodate" -gt 0 ] 2>/dev/null; then
  printf '  (%s photos have no usable date)\n' "$nodate"
fi
