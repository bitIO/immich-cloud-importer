#!/usr/bin/env bash
# build-status.sh — write dashboard/status.json (read by dashboard/index.html).
#   dashboard/build-status.sh          # local state only (fast)
#   dashboard/build-status.sh --sync   # also refresh Immich comparison (sync-check --all, slow)
# Reads $EXPORT_ROOT/year-YYYY/ (.state, missing.txt, progress.log), photo counts
# from osxphotos and, if present, dashboard/sync.json from sync-check.sh --json.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
LIBRARY="${LIBRARY:-}"
EXPORT_ROOT="${EXPORT_ROOT:-$HOME/immich-import}"
LIB_ARGS=(); [ -n "$LIBRARY" ] && LIB_ARGS=(--library "$LIBRARY")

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

command -v osxphotos >/dev/null 2>&1 \
  || { printf 'error: missing osxphotos. Install: brew tap RhetTbull/osxphotos && brew install osxphotos\n' >&2; exit 1; }

case "${1:-}" in
  "") ;;
  --sync) "$DIR/../sync-check.sh" --all --json "$DIR/sync.json" >/dev/null ;;
  *) printf 'usage: build-status.sh [--sync]\n' >&2; exit 1 ;;
esac

YEARS_TXT="$(mktemp)"; trap 'rm -f "$YEARS_TXT"' EXIT
spin "counting photos per year" osxphotos query --print "{created.year}" --quiet ${LIB_ARGS[@]+"${LIB_ARGS[@]}"} > "$YEARS_TXT" 2>/dev/null

# python reads its script from the heredoc (stdin), so year data goes via a file
python3 - "$EXPORT_ROOT" "$DIR/sync.json" "$DIR/status.json" "$LIBRARY" "$YEARS_TXT" <<'PYEOF'
import collections, datetime, json, os, re, shutil, subprocess, sys, urllib.request
root, sync_path, out, library, years_txt = sys.argv[1:6]
today = datetime.date.today()

raw = [l.strip() for l in open(years_txt)]
counts = collections.Counter(l for l in raw if len(l) == 4 and l.isdigit())
nodate = sum(1 for l in raw if not (len(l) == 4 and l.isdigit()))

running = set()
ps = subprocess.run(["pgrep", "-fl", "migrate-year.sh"], capture_output=True, text=True).stdout
for line in ps.splitlines():
    toks = line.split()
    # the year right after the script name: a "for y in 2021 2022 ...; do migrate-year.sh $y" wrapper doesn't count
    for prev, tok in zip(toks, toks[1:]):
        if prev.endswith("migrate-year.sh") and len(tok) == 4 and tok.isdigit():
            running.add(int(tok))

sync = json.load(open(sync_path)) if os.path.exists(sync_path) else None
sync_by_year = {y["year"]: y for y in sync["years"]} if sync else {}

def expected_days(y):
    end = today if y == today.year else datetime.date(y, 12, 31)
    return (end - datetime.date(y, 1, 1)).days + 1

def mtime(p):
    return datetime.datetime.fromtimestamp(os.path.getmtime(p)).isoformat(timespec="seconds") if os.path.exists(p) else None

years = []
for y in sorted(set(counts) | {d[5:] for d in os.listdir(root) if d.startswith("year-")} if os.path.isdir(root) else counts):
    y = int(y)
    work = os.path.join(root, f"year-{y}")
    state = {}
    if os.path.exists(os.path.join(work, ".state")):
        for line in open(os.path.join(work, ".state")):
            parts = line.split()
            if len(parts) == 2:
                state[parts[1]] = parts[0]  # a day's last line wins, as in migrate-year.sh
    missing = []
    mp = os.path.join(work, "missing.txt")
    if os.path.exists(mp):
        for line in open(mp):
            f = line.rstrip("\n").split("\t")
            if len(f) >= 3 and f[0] != "uuid":
                missing.append({"uuid": f[0], "filename": f[1], "date": f[2][:10]})
    years.append({
        "year": y,
        "photos": counts.get(str(y), 0),
        "started": os.path.exists(os.path.join(work, ".state")),
        "running": y in running,
        "days": {
            "expected": expected_days(y) if y <= today.year else 0,
            "done": sum(v == "DONE" for v in state.values()),
            "empty": sum(v == "EMPTY" for v in state.values()),
            "failed": sorted(d for d, v in state.items() if v == "FAILED"),
        },
        "missing": missing,
        "last_activity": mtime(os.path.join(work, "progress.log")) if state else None,
        "sync": sync_by_year.get(y),
    })

# thumbnails for the dashboard viewer, cached in thumbs/ (gitignored):
# missing-from-Immich -> Photos library derivative; extra-on-Immich -> Immich API
thumbs = os.path.join(os.path.dirname(out), "thumbs")
os.makedirs(thumbs, exist_ok=True)
immich_web, url, key = None, None, None
auth = os.path.expanduser("~/.config/immich/auth.yml")
if os.path.exists(auth):
    conf = dict(l.split(":", 1) for l in open(auth) if ":" in l)
    url, key = conf.get("url", "").strip(), conf.get("key", "").strip()
    immich_web = url.removesuffix("/").removesuffix("/api")
for yr in years:
    if yr["sync"] and not yr["started"]:
        yr["sync"]["missing"] = []  # not migrated yet: missing from Immich is expected, not a problem
todo = sum(len((yr["sync"] or {}).get(k, [])) for yr in years for k in ("missing", "extra"))
done_n = 0
def tick():
    global done_n
    done_n += 1
    if sys.stderr.isatty():
        print(f"\r\033[K  thumbnails {done_n}/{todo}", end="", file=sys.stderr, flush=True)
for yr in years:
    for m in (yr["sync"] or {}).get("missing", []):
        tick()
        src, dst = m.pop("thumb", None), os.path.join(thumbs, f"{m['uuid']}.jpeg")
        if src and os.path.exists(src) and (not os.path.exists(dst) or os.path.getsize(dst) != os.path.getsize(src)):
            shutil.copyfile(src, dst)
        if os.path.exists(dst):
            m["thumb"] = f"thumbs/{m['uuid']}.jpeg"
    for a in (yr["sync"] or {}).get("extra", []):
        tick()
        dst = os.path.join(thumbs, f"{a['id']}.webp")
        if not os.path.exists(dst) and key:
            try:
                req = urllib.request.Request(f"{url}/assets/{a['id']}/thumbnail?size=thumbnail", headers={"x-api-key": key})
                with urllib.request.urlopen(req, timeout=15) as r:
                    data = r.read()
                open(dst, "wb").write(data)
            except OSError:
                pass  # Immich unreachable: viewer shows a placeholder
        if os.path.exists(dst):
            a["thumb"] = f"thumbs/{a['id']}.webp"

# photos with a placeholder date (before 1975, e.g. 1970-01-01): the dashboard lets
# the user pick a real date (saved by serve.py in dates.json, applied by fix-dates.sh)
lib = ["--library", library] if library else []
def oxp_json(*args):
    r = subprocess.run(["osxphotos", "query", "--json", *lib, *args], capture_output=True, text=True)
    return json.loads(r.stdout or "[]")
odd = oxp_json("--to-date", "1975-01-01")
# dates found by ../collage-dates.py (source photos recognised inside each collage)
cpath = os.path.join(os.path.dirname(out), "collage.json")
collage = json.load(open(cpath)) if os.path.exists(cpath) else {}
# hint: camera counters run in sequence, so IMG_4293/IMG_4295 date IMG_4294
SEQ = re.compile(r"^(.*?)(\d{4})\.\w+$")
assert SEQ.match("IMG_4294.JPG").groups() == ("IMG_", "4294")
prefixes = sorted({m[1] + m[2][:3] for p in odd if (m := SEQ.match(p["original_filename"]))})
near = [n for n in oxp_json(*[a for x in prefixes for a in ("--name", x)])
        if (n.get("date") or "")[:4] >= "1975"] if prefixes else []
date_fixes = []
for p in sorted(odd, key=lambda p: p["original_filename"]):
    hints, m = [], SEQ.match(p["original_filename"])
    if m:
        cands = []
        for n in near:
            k = SEQ.match(n["original_filename"])
            same_ext = n["original_filename"].rsplit(".", 1)[-1].lower() == p["original_filename"].rsplit(".", 1)[-1].lower()
            if k and k[1] == m[1] and same_ext and abs(int(k[2]) - int(m[2])) <= 30:
                cands.append((abs(int(k[2]) - int(m[2])), n["date"][:16], n["original_filename"]))
        for _, d, f in sorted(cands):
            if d[:10] not in {h["date"][:10] for h in hints}:
                hints.append({"filename": f, "date": d})
            if len(hints) == 3:
                break
    src = next((x for x in p.get("path_derivatives") or [] if os.path.exists(x)), None)
    dst = os.path.join(thumbs, f"{p['uuid']}.jpeg")
    if src and not os.path.exists(dst):
        shutil.copyfile(src, dst)
    date_fixes.append({"uuid": p["uuid"], "filename": p["original_filename"], "date": p["date"][:19],
                       "thumb": f"thumbs/{p['uuid']}.jpeg" if os.path.exists(dst) else None,
                       "hints": hints, "collage": collage.get(p["uuid"])})

# thumbnails of the photos recognised inside each collage (confirmed and possible)
srcs = [m for f in date_fixes if f["collage"] for k in ("matches", "maybe") for m in f["collage"].get(k, [])]
if srcs:
    deriv = {p["uuid"]: p.get("path_derivatives") or []
             for p in oxp_json(*[a for u in {m["uuid"] for m in srcs} for a in ("--uuid", u)])}
    for m in srcs:
        src = next((x for x in deriv.get(m["uuid"], []) if os.path.exists(x)), None)
        dst = os.path.join(thumbs, f"{m['uuid']}.jpeg")
        if src and not os.path.exists(dst):
            shutil.copyfile(src, dst)
        m["thumb"] = f"thumbs/{m['uuid']}.jpeg" if os.path.exists(dst) else None

if todo and sys.stderr.isatty():
    print(file=sys.stderr)
used = {os.path.basename(x["thumb"]) for yr in years for k in ("missing", "extra")
        for x in (yr["sync"] or {}).get(k, []) if x.get("thumb")}
used |= {os.path.basename(f["thumb"]) for f in date_fixes if f["thumb"]}
used |= {os.path.basename(m["thumb"]) for m in srcs if m.get("thumb")}
for f in os.listdir(thumbs):
    if f not in used:
        os.remove(os.path.join(thumbs, f))
json.dump({
    "immich_web": immich_web,
    "generated_at": datetime.datetime.now().isoformat(timespec="seconds"),
    "library": library or "(last opened)",
    "export_root": root,
    "current_year": today.year,
    "nodate": nodate,
    "sync_generated_at": sync["generated_at"] if sync else None,
    "years": years,
    "date_fixes": date_fixes,
}, open(out, "w"), indent=1)
print(f"wrote {out}", file=sys.stderr)
PYEOF
