#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "opencv-python-headless"]
# ///
"""collage-dates.py — find the probable date of placeholder-date collages.

The 1970 photos are collages (Instagram Layout): pieces of other library photos,
cropped, rotated or filtered, separated by white lines. For each collage listed in
dashboard/status.json (date_fixes), this script:
  1. splits it into pieces along the white lines;
  2. looks for each piece among library photos taken around the date hints
     (photos with a nearby camera number: the collage was saved right after them);
  3. confirms a match with SIFT features + a RANSAC homography, which tolerates
     crop, rotation and colour filters.
The collage date is the newest matched source photo. Results go to
dashboard/collage.json; build-status.sh turns them into hints in the dashboard.
Read-only: it never changes the library or Immich.

    ./collage-dates.py               # +-10 days around each hint
    ./collage-dates.py --days 30     # wider window if a collage finds nothing
    ./collage-dates.py --days 30 --only IMG_6857.JPG   # redo one collage, keep the others
"""
import argparse, datetime, json, os, subprocess, sys

import cv2
import numpy as np

DIR = os.path.dirname(os.path.abspath(__file__))
STATUS = os.path.join(DIR, "dashboard", "status.json")
OUT = os.path.join(DIR, "dashboard", "collage.json")
MIN_INLIERS = 30   # RANSAC inliers for a piece to count as found (false matches seen at 15-26)
MAYBE_INLIERS = 15 # weaker matches are kept as "possible", for the user to judge by eye
SIDE = 1024        # images are compared at most this big (speed)

sift = cv2.SIFT_create(nfeatures=1500)
matcher = cv2.BFMatcher()


def say(msg):
    print(f"\033[1m[collage-dates]\033[0m {msg}", file=sys.stderr, flush=True)


def osxphotos_json(*args):
    lib = ["--library", os.environ["LIBRARY"]] if os.environ.get("LIBRARY") else []
    r = subprocess.run(["osxphotos", "query", "--json", *lib, *args], capture_output=True, text=True)
    return json.loads(r.stdout or "[]")


def shrink(im):
    s = SIDE / max(im.shape[:2])
    return cv2.resize(im, None, fx=s, fy=s, interpolation=cv2.INTER_AREA) if s < 1 else im


def pieces(path):
    """[(mask-limited keypoints, descriptors)] for each region between white lines."""
    img = shrink(cv2.imread(path))
    h, w = img.shape[:2]
    # near-white pixels, thickened so thin antialiased separators still cut
    white = cv2.dilate((img.min(axis=2) > 215).astype(np.uint8), np.ones((5, 5), np.uint8))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(1 - white, connectivity=4)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    out = []
    for i in range(1, n):
        x, y, bw, bh, area = stats[i]
        if area < 0.02 * h * w:
            continue  # specks, text, borders
        # mask: pieces are often rotated, so the bounding box overlaps its neighbours
        mask = (lab[y:y + bh, x:x + bw] == i).astype(np.uint8) * 255
        kp, des = sift.detectAndCompute(gray[y:y + bh, x:x + bw], mask)
        if des is not None and len(kp) >= 10:
            out.append((kp, des))
    return out


def inliers(piece, cand):
    (kp, des), (kc, dc) = piece, cand
    good = [m for m, n in (p for p in matcher.knnMatch(des, dc, k=2) if len(p) == 2) if m.distance < 0.75 * n.distance]
    if len(good) < MAYBE_INLIERS:
        return 0
    src = np.float32([kp[m.queryIdx].pt for m in good])
    dst = np.float32([kc[m.trainIdx].pt for m in good])
    H, mask = cv2.findHomography(src, dst, cv2.RANSAC, 5.0)
    return int(mask.sum()) if H is not None else 0


def windows(hints, days):
    """merged (from, to) date ranges around each hint date."""
    spans = sorted((d - datetime.timedelta(days=days), d + datetime.timedelta(days=days + 1))
                   for d in {datetime.date.fromisoformat(h["date"][:10]) for h in hints})
    merged = []
    for a, b in spans:
        if merged and a <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(b, merged[-1][1]))
        else:
            merged.append((a, b))
    return merged


assert windows([{"date": "2016-02-21T11:27"}, {"date": "2016-02-20T17:52"}], 10) == \
    [(datetime.date(2016, 2, 10), datetime.date(2016, 3, 3))]


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--days", type=int, default=10, help="search window around each hint (default 10)")
    ap.add_argument("--only", action="append", metavar="FILENAME", help="only this collage (repeatable); other results are kept")
    args = ap.parse_args()

    fixes = json.load(open(STATUS)).get("date_fixes", []) if os.path.exists(STATUS) else []
    if not fixes:
        sys.exit("no placeholder-date photos in dashboard/status.json (run dashboard/build-status.sh)")
    if args.only:
        fixes = [f for f in fixes if f["filename"] in args.only]
        if not fixes:
            sys.exit(f"--only: none of {args.only} is a placeholder-date photo")
    originals = {p["uuid"]: p for p in osxphotos_json(*[a for f in fixes for a in ("--uuid", f["uuid"])])}
    cache = {}  # candidate uuid -> features, shared by collages with overlapping windows
    # with --only, keep what earlier runs found for the other collages
    results = json.load(open(OUT)) if args.only and os.path.exists(OUT) else {}
    for f in fixes:
        src = originals.get(f["uuid"], {})
        path = src.get("path_edited") or src.get("path")
        if not path or not os.path.exists(path) or not f["hints"]:
            say(f"{f['filename']}: skipped ({'no local original' if f['hints'] else 'no date hints'})")
            continue
        parts = pieces(path)
        found = [[] for _ in parts]  # (inliers, candidate) per piece, best first
        for a, b in windows(f["hints"], args.days):
            for c in osxphotos_json("--from-date", a.isoformat(), "--to-date", b.isoformat(), "--only-photos"):
                if c["uuid"] == f["uuid"] or (c.get("date") or "")[:4] < "1975":
                    continue
                if c["uuid"] not in cache:
                    cpath = next((d for d in c.get("path_derivatives") or [] if os.path.exists(d)), c.get("path"))
                    im = cv2.imread(cpath, cv2.IMREAD_GRAYSCALE) if cpath and os.path.exists(cpath) else None
                    cache[c["uuid"]] = sift.detectAndCompute(shrink(im), None) if im is not None else (None, None)
                kc, dc = cache[c["uuid"]]
                if dc is None or len(kc) < 10:
                    continue
                for i, part in enumerate(parts):
                    n = inliers(part, (kc, dc))
                    if n >= MAYBE_INLIERS:
                        found[i] = sorted(found[i] + [(n, c)], key=lambda x: -x[0])[:3]
        item = lambda n, c: {"filename": c["original_filename"], "uuid": c["uuid"], "date": c["date"][:19], "inliers": n}
        # confirmed: each piece's best candidate if strong enough
        matches = [item(*best[0]) for best in found if best and best[0][0] >= MIN_INLIERS]
        # possible: the other candidates, strongest first, one entry per photo
        seen = {m["uuid"] for m in matches}
        maybe = []
        for n, c in sorted((x for best in found for x in best), key=lambda x: -x[0]):
            if c["uuid"] not in seen:
                seen.add(c["uuid"])
                maybe.append(item(n, c))
        maybe = maybe[:8]
        if matches or maybe:
            # the collage was made after every photo in it
            date = max(m["date"] for m in matches) if matches else None
            results[f["uuid"]] = {"date": date, "pieces": len(parts), "matches": matches, "maybe": maybe}
            say(f"{f['filename']}: {len(matches)}/{len(parts)} pieces found"
                + (f" -> {date[:16]}" if date else "") + (f", {len(maybe)} possible" if maybe else ""))
        else:
            results.pop(f["uuid"], None)
            say(f"{f['filename']}: {len(parts)} pieces, no match (try --days 30)")
    with open(OUT + ".tmp", "w") as fh:
        json.dump(results, fh, indent=1)
    os.replace(OUT + ".tmp", OUT)
    say(f"wrote {OUT}; refresh the dashboard: dashboard/build-status.sh")


if __name__ == "__main__":
    main()
