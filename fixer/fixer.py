#!/usr/bin/env python3
"""Fixer: find Immich photos and videos without GPS and propose a location for each.

    ./fixer.py scan      # read-only: Immich -> dashboard/status.json (then: python3 dashboard/serve.py)

Not in the trash, not hidden (a Live Photo's video follows its photo). Proposals, best first:
  dup     another asset of the same Immich duplicate group has GPS
  interp  GPS photos shortly before and after, close to each other -> midpoint
  time    the nearest GPS photo in time (any camera: phone + camera on the same trip)
  album   the album's GPS photos are all within a few km -> their centre
Confidence: alta / media / baja / remota (see confidence()). Nothing is written to Immich here;
the dashboard applies locations (PUT /assets) after asking.

Immich url/key: ~/.config/immich/auth.yml (same as the other sections, written by `immich login`).
"""
import bisect, datetime, json, math, os, sys, time, urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
STATUS = os.path.join(ROOT, "dashboard", "status.json")
AUTH = os.path.expanduser("~/.config/immich/auth.yml")
SESSION_GAP = 2 * 3600       # no-GPS shots further apart than this start a new "sesión"
WINDOW = 3 * 86400           # never propose from a GPS photo further away in time
ALBUM_SPREAD_KM = 5


def say(*a, **kw):
    print(*a, file=sys.stderr, flush=True, **kw)


def immich_conf():
    conf = dict(l.split(":", 1) for l in open(AUTH) if ":" in l)
    return conf["url"].strip().rstrip("/"), conf["key"].strip()


def api(method, path, body=None):
    url, key = immich_conf()
    req = urllib.request.Request(url + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={"x-api-key": key, "Content-Type": "application/json", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        raw = r.read()
        return json.loads(raw) if raw else None


def search(filters, label):
    """Every non-trashed asset matching the filters, page by page."""
    items, page = [], 1
    while page:
        res = api("POST", "/search/metadata", {**filters, "page": page, "size": 1000})["assets"]
        items += res["items"]
        page = res["nextPage"] and int(res["nextPage"])
        say(f"\r\033[K  {label}: {len(items)} elementos", end="")
    return items


def km(a, b):
    """Haversine distance between (lat, lon) pairs."""
    la1, lo1, la2, lo2 = map(math.radians, (*a, *b))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6371 * math.asin(math.sqrt(h))


def ts(a):
    # localDateTime is the wall-clock time with a fake "Z": compare it as is, across cameras
    return datetime.datetime.fromisoformat(a["localDateTime"][:19] + "+00:00").timestamp()


def confidence(gap):
    return "alta" if gap <= 600 else "media" if gap <= 3600 else "baja" if gap <= 6 * 3600 else "remota"


def place(e):
    return ", ".join(x for x in (e.get("city"), e.get("country")) if x) or None


def propose(t, gps, times, dups, album_centres, item):
    """Best location proposal for one asset, or None."""
    if item.get("duplicateId") in dups:
        g = dups[item["duplicateId"]]
        return {"lat": g["lat"], "lon": g["lon"], "src": "dup", "conf": "alta", "gap": abs(g["t"] - t), "ref": g["id"], "place": g["place"]}
    i = bisect.bisect(times, t)
    before = gps[i - 1] if i > 0 and t - times[i - 1] <= WINDOW else None
    after = gps[i] if i < len(gps) and times[i] - t <= WINDOW else None
    if before and after and max(t - before["t"], after["t"] - t) <= 6 * 3600 and km((before["lat"], before["lon"]), (after["lat"], after["lon"])) <= 1:
        gap = max(t - before["t"], after["t"] - t)
        near = before if t - before["t"] <= after["t"] - t else after
        return {"lat": round((before["lat"] + after["lat"]) / 2, 6), "lon": round((before["lon"] + after["lon"]) / 2, 6), "src": "interp",
                "conf": "alta" if gap <= 3600 else "media", "gap": gap, "ref": near["id"], "ref2": (after if near is before else before)["id"], "place": near["place"]}
    near = min((g for g in (before, after) if g), key=lambda g: abs(g["t"] - t), default=None)
    if near and abs(near["t"] - t) <= 6 * 3600:
        gap = abs(near["t"] - t)
        return {"lat": near["lat"], "lon": near["lon"], "src": "time", "conf": confidence(gap), "gap": gap, "ref": near["id"], "place": near["place"]}
    for a in item["_albums"]:
        if a in album_centres:
            c = album_centres[a]
            return {"lat": c["lat"], "lon": c["lon"], "src": "album", "conf": "baja", "gap": None, "ref": None, "place": c["place"], "album": a}
    if near:  # same trip, maybe
        return {"lat": near["lat"], "lon": near["lon"], "src": "time", "conf": "remota", "gap": abs(near["t"] - t), "ref": near["id"], "place": near["place"]}
    return None


def scan():
    t0 = time.time()
    url, _ = immich_conf()
    assets = search({"withExif": True}, "Immich")
    say()
    albums = api("GET", "/albums")
    names, member = [], {}
    for n, al in enumerate(sorted(albums, key=lambda a: a["albumName"].lower())):
        names.append(al["albumName"])
        for a in search({"albumIds": [al["id"]]}, f"álbum {n + 1}/{len(albums)}"):
            member.setdefault(a["id"], []).append(n)
    say()

    gps, todo = [], []
    for a in assets:
        e = a.get("exifInfo") or {}
        a["_albums"] = member.get(a["id"], [])
        if a.get("visibility") == "hidden":
            continue  # a Live Photo's video: same place as its photo, and Immich has no thumbnail for it
        if e.get("latitude") is not None and e.get("longitude") is not None:
            gps.append({"id": a["id"], "t": ts(a), "lat": e["latitude"], "lon": e["longitude"], "place": place(e), "dup": a.get("duplicateId"), "albums": a["_albums"],
                        "name": a["originalFileName"]})
        else:
            todo.append(a)
    gps.sort(key=lambda g: g["t"])
    times = [g["t"] for g in gps]
    dups = {g["dup"]: g for g in gps if g["dup"]}
    by_album = {}
    for g in gps:
        for n in g["albums"]:
            by_album.setdefault(n, []).append(g)
    album_centres = {}
    for n, gs in by_album.items():
        if len(gs) >= 3:
            c = (sum(g["lat"] for g in gs) / len(gs), sum(g["lon"] for g in gs) / len(gs))
            if max(km(c, (g["lat"], g["lon"])) for g in gs) <= ALBUM_SPREAD_KM:
                album_centres[n] = {"lat": round(c[0], 6), "lon": round(c[1], 6), "place": gs[0]["place"]}

    todo.sort(key=ts)
    items, session, last = [], -1, None
    for a in todo:
        t, e = ts(a), a.get("exifInfo") or {}
        if last is None or t - last > SESSION_GAP:
            session += 1
        last = t
        items.append({"id": a["id"], "name": a["originalFileName"], "type": a["type"], "t": a["localDateTime"][:19],
                      "model": e.get("model"), "make": e.get("make"), "albums": a["_albums"], "live": a.get("livePhotoVideoId"),
                      "fav": a.get("isFavorite"), "s": session, "p": propose(t, gps, times, dups, album_centres, a)})
    places = sorted({g["place"] or "" for g in gps})
    pidx = {p: n for n, p in enumerate(places)}
    out = {"generated_at": datetime.datetime.now().isoformat(timespec="seconds"), "immich_url": url.removesuffix("/api"),
           "total": len(assets), "with_gps": len(gps), "albums": names, "items": items, "places": places,
           # every GPS asset, by time: [epoch (local wall clock), lat, lon, id, name, place index] for "cercanas"
           "gps": [[int(g["t"]), round(g["lat"], 6), round(g["lon"], 6), g["id"], g["name"], pidx[g["place"] or ""]] for g in gps]}
    tmp = STATUS + ".tmp"
    with open(tmp, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    os.replace(tmp, STATUS)
    conf = {}
    for i in items:
        k = i["p"]["conf"] if i["p"] else "sin propuesta"
        conf[k] = conf.get(k, 0) + 1
    say(f"listo en {time.time() - t0:.0f}s: {len(items)} sin GPS de {len(assets)} · " + ", ".join(f"{k} {v}" for k, v in conf.items()))


# self-checks
assert round(km((40.4168, -3.7038), (41.3874, 2.1686))) == 505  # Madrid - Barcelona
assert confidence(60) == "alta" and confidence(1800) == "media" and confidence(7200) == "baja" and confidence(86400) == "remota"
_g = [{"id": "a", "t": 0, "lat": 1.0, "lon": 1.0, "place": None}, {"id": "b", "t": 1000, "lat": 1.001, "lon": 1.001, "place": None}]
assert propose(400, _g, [0, 1000], {}, {}, {"_albums": []})["src"] == "interp"
assert propose(3000, _g, [0, 1000], {}, {}, {"_albums": []})["conf"] == "media"
assert propose(10 * 86400, _g, [0, 1000], {}, {}, {"_albums": []}) is None

if __name__ == "__main__":
    if sys.argv[1:] != ["scan"]:
        sys.exit(__doc__)
    scan()
