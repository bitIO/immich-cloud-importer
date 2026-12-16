#!/usr/bin/env python3
"""Hockey videos -> Immich: local inventory, duplicate detection and upload.

    ./videos.py scan                  # hash + ffprobe + thumbnails + Immich check -> dashboard/status.json
    ./videos.py dupes                 # print duplicate groups (from status.json)
    ./videos.py move-dupes [--live]   # move extra copies + videos marked "dup" to $VIDEOS_DIR/_duplicados
    ./videos.py upload [--live]       # upload what is missing to Immich (album $IMMICH_ALBUM) and add the rest to it

Everything is a dry run unless --live. Nothing is ever deleted.
Config (env, see .envrc.example): VIDEOS_DIR, IMMICH_ALBUM. Immich url/key: ~/.config/immich/auth.yml.
"""
import concurrent.futures as cf, datetime, hashlib, json, os, re, shutil, subprocess, sys, time, unicodedata, urllib.error, urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
DASH = os.path.join(ROOT, "dashboard")
STATUS, CACHE, MARKS, THUMBS = (os.path.join(DASH, f) for f in ("status.json", "cache.json", "marks.json", "thumbs"))
VIDEOS_DIR = os.environ.get("VIDEOS_DIR", "/Volumes/T9/hockey-videos")
ALBUM = os.environ.get("IMMICH_ALBUM", "Hockey")
DUP_DIR = "_duplicados"
AUTH = os.path.expanduser("~/.config/immich/auth.yml")
VIDEO_EXT = {".mov", ".mp4", ".m4v", ".avi", ".mts", ".m2ts", ".3gp", ".mkv", ".wmv", ".mpg", ".mpeg", ".webm"}
IMAGE_EXT = {".jpg", ".jpeg", ".heic", ".png", ".gif", ".webp", ".tif", ".tiff", ".dng"}


def say(*a):
    print(*a, file=sys.stderr, flush=True)


def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(path, data):
    with open(path + ".tmp", "w") as f:
        json.dump(data, f, indent=1, ensure_ascii=False)
    os.replace(path + ".tmp", path)  # atomic: the dashboard never reads a half-written file


# ---- Immich API ---------------------------------------------------------------
def immich_conf():
    conf = dict(l.split(":", 1) for l in open(AUTH) if ":" in l)
    return conf["url"].strip().rstrip("/"), conf["key"].strip()


def api(method, path, body=None):
    url, key = immich_conf()
    req = urllib.request.Request(url + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={"x-api-key": key, "Content-Type": "application/json", "Accept": "application/json"})
    for attempt in range(1, 5):
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            sys.exit(f"error: Immich {method} {path}: HTTP {e.code} {e.read()[:300]!r}")
        except OSError as e:
            reason = getattr(e, "reason", e)
            # Immich busy ingesting a big upload (transcoding, thumbnails): wait and retry
            if isinstance(reason, TimeoutError) and attempt < 4:
                say(f"  Immich no responde ({method} {path}), reintento {attempt}/3 en 30 s…")
                time.sleep(30)
                continue
            sys.exit(f"error: no se puede conectar con Immich en {url}: {reason}\n"
                     "  ('No route to host' con ping funcionando = falta el permiso de Red local de macOS para esta app)")


def immich_videos():
    items, page = [], 1
    while True:
        res = api("POST", "/search/metadata", {"type": "VIDEO", "page": page, "size": 1000})["assets"]["items"]
        items += res
        if len(res) < 1000:
            return items
        page += 1


def immich_seconds(d):
    if isinstance(d, (int, float)):
        return d / 1000  # Immich 3.x: milliseconds
    h, m, s = (d or "0:0:0").split(":")  # older servers: "H:MM:SS.ffffff"
    return int(h) * 3600 + int(m) * 60 + float(s)


# ---- local files --------------------------------------------------------------
def base_name(name):
    """Name without copy markers, for matching: 'IMG_1 copia.MOV', 'IMG_1 (2).MOV' -> 'img_1.mov'."""
    stem, ext = os.path.splitext(unicodedata.normalize("NFC", name).strip().lower())
    return re.sub(r"( copia| copy| \(\d+\)| \d)+$", "", stem) + ext  # " 2": macOS Finder duplicate


def list_files():
    out = []
    for dp, dns, fns in os.walk(VIDEOS_DIR):
        dns[:] = [d for d in dns if d != DUP_DIR and not d.startswith(".")]
        out += [os.path.relpath(os.path.join(dp, f), VIDEOS_DIR) for f in fns if not f.startswith(".")]
    return sorted(out)


def sha1(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        while chunk := f.read(8 << 20):
            h.update(chunk)
    return h.hexdigest()


def probe(path):
    r = subprocess.run(["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", path],
                       capture_output=True, text=True)
    d = json.loads(r.stdout or "{}")
    fmt = d.get("format", {})
    v = next((s for s in d.get("streams", []) if s.get("codec_type") == "video"), {})
    tags = {k.lower(): t for k, t in (fmt.get("tags") or {}).items()}
    created = tags.get("com.apple.quicktime.creationdate") or tags.get("creation_time")
    return {"duration": round(float(fmt.get("duration") or 0), 2), "width": v.get("width"), "height": v.get("height"),
            "created": created[:19] if created else None}


def make_thumb(path, c):
    dst = os.path.join(THUMBS, c["sha1"] + ".jpg")
    if not os.path.exists(dst):
        if c["kind"] == "image":
            cmd = ["sips", "-s", "format", "jpeg", "-Z", "480", path, "--out", dst]
        else:  # a frame from the middle: the start is often the floor or a pocket
            cmd = ["ffmpeg", "-v", "error", "-y", "-ss", str(c.get("duration", 0) * 0.4), "-i", path,
                   "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "5", dst]
        subprocess.run(cmd, capture_output=True)
    return os.path.exists(dst)


def near_groups(files):
    """Different files that are probably the same clip (re-encodes, WhatsApp copies): same
    duration (±1 s) and either the same name without copy markers or the same creation second.
    A 'copia' with another duration is a trim made on the phone, not a duplicate. One file per hash."""
    seen, reps = set(), []
    for f in files:
        if f["kind"] == "video" and f["sha1"] not in seen:
            seen.add(f["sha1"])
            reps.append(f)
    parent = {f["rel"]: f["rel"] for f in reps}

    def root(x):
        while parent[x] != x:
            x = parent[x]
        return x
    buckets = {}
    for f in reps:
        buckets.setdefault(("name", base_name(os.path.basename(f["rel"]))), []).append(f)
        if f.get("created"):
            buckets.setdefault(("time", f["created"]), []).append(f)
    for b in buckets.values():
        for i, a in enumerate(b):
            for c in b[i + 1:]:
                if abs((a.get("duration") or 0) - (c.get("duration") or 0)) < 1:
                    parent[root(c["rel"])] = root(a["rel"])
    groups = {}
    for f in reps:
        groups.setdefault(root(f["rel"]), []).append(f["rel"])
    return sorted(sorted(g) for g in groups.values() if len(g) > 1)


_v = lambda rel, sha, **kw: {"rel": rel, "sha1": sha, "kind": "video", **kw}
assert base_name("IMG_1234 copia.MOV") == "img_1234.mov" and base_name("x (2).mp4") == "x.mp4"
assert base_name("IMG_1234.TRIM.MOV") == "img_1234.trim.mov" and base_name("IMG_3894 2.MOV") == "img_3894.mov"
assert base_name("2014-10-22 17.57.06.mp4") == "2014-10-22 17.57.06.mp4"
assert immich_seconds(20743) == 20.743 and immich_seconds("0:01:02.500000") == 62.5
assert near_groups([_v("a.mov", "1", duration=5), _v("a copia.mov", "2", duration=5.4), _v("a (1).mov", "1"),
                    _v("b.mov", "3", duration=5)]) == [["a copia.mov", "a.mov"]]
assert near_groups([_v("a.mov", "1", duration=60), _v("a copia.mov", "2", duration=10)]) == []  # a trim
assert near_groups([_v("x.mp4", "1", created="2020-01-01T10:00:00", duration=9.9),
                    _v("y.mp4", "2", created="2020-01-01T10:00:00", duration=10.1)]) == [["x.mp4", "y.mp4"]]


# ---- commands -----------------------------------------------------------------
def scan():
    if not os.path.isdir(VIDEOS_DIR):
        sys.exit(f"error: no existe {VIDEOS_DIR} (¿está conectado el disco?)")
    os.makedirs(THUMBS, exist_ok=True)
    cache, files = load(CACHE, {}), list_files()
    say(f"{len(files)} ficheros en {VIDEOS_DIR}")

    def one(rel):
        p = os.path.join(VIDEOS_DIR, rel)
        st, c = os.stat(p), cache.get(rel)
        if not c or c["size"] != st.st_size or c["mtime"] != int(st.st_mtime):
            ext = os.path.splitext(rel)[1].lower()
            kind = "video" if ext in VIDEO_EXT else "image" if ext in IMAGE_EXT else "other"
            c = {"size": st.st_size, "mtime": int(st.st_mtime), "kind": kind, "sha1": sha1(p),
                 **(probe(p) if kind == "video" else {})}
        c["thumb"] = c["kind"] != "other" and make_thumb(p, c)
        return rel, c

    entries = {}
    with cf.ThreadPoolExecutor(4) as ex:
        for i, (rel, c) in enumerate(ex.map(one, files), 1):
            entries[rel] = c
            if i % 25 == 0 or i == len(files):
                say(f"  {i}/{len(files)} analizados (hash, ffprobe, miniatura)")
            if i % 100 == 0:
                save(CACHE, {**cache, **entries})  # an interrupted scan keeps its hashes
    save(CACHE, entries)

    say("comprobando en Immich por checksum…")
    sums, found = sorted({c["sha1"] for c in entries.values()}), {}
    for i in range(0, len(sums), 500):
        res = api("POST", "/assets/bulk-upload-check", {"assets": [{"id": s, "checksum": s} for s in sums[i:i + 500]]})
        found.update({r["id"]: r for r in res["results"] if r.get("reason") == "duplicate"})
    say("buscando por nombre y duración los que no coinciden por checksum…")
    by_name = {}
    for a in immich_videos():
        by_name.setdefault(base_name(a.get("originalFileName") or ""), []).append(a)

    url, _ = immich_conf()
    groups = {}
    for rel, c in entries.items():
        groups.setdefault(c["sha1"], []).append(rel)
    # exact copies: keep the cleanest name (no "copia"/"(1)", shortest), the rest are extra copies
    keep = {s: min(rels, key=lambda r: (base_name(os.path.basename(r)) != os.path.basename(r).lower(), len(r), r))
            for s, rels in groups.items()}
    out = []
    for rel, c in sorted(entries.items()):
        hit, asset = found.get(c["sha1"]), None
        if not hit and c["kind"] == "video":
            asset = next((a for a in by_name.get(base_name(os.path.basename(rel)), [])
                          if abs(immich_seconds(a.get("duration")) - c.get("duration", 0)) < 1), None)
        out.append({"rel": rel, "name": os.path.basename(rel), "kind": c["kind"], "size": c["size"], "sha1": c["sha1"],
                    "duration": c.get("duration"), "width": c.get("width"), "height": c.get("height"),
                    "created": c.get("created"), "thumb": f"thumbs/{c['sha1']}.jpg" if c["thumb"] else None,
                    "immich": "yes" if hit else "probable" if asset else "no",
                    "asset_id": hit["assetId"] if hit else asset["id"] if asset else None,
                    "trashed": bool(hit and hit.get("isTrashed")),
                    "copy_of": keep[c["sha1"]] if keep[c["sha1"]] != rel else None})
    used = {f["sha1"] + ".jpg" for f in out}
    for t in os.listdir(THUMBS):
        if t not in used:
            os.remove(os.path.join(THUMBS, t))
    save(STATUS, {"generated_at": datetime.datetime.now().isoformat(timespec="seconds"), "videos_dir": VIDEOS_DIR,
                  "album": ALBUM, "immich_web": url.removesuffix("/api"), "files": out, "near_dupes": near_groups(out)})
    n = {k: sum(f["immich"] == k for f in out if f["kind"] == "video") for k in ("yes", "probable", "no")}
    say(f"listo: {n['yes']} en Immich, {n['probable']} probables, {n['no']} no están → dashboard/status.json")


def status_and_marks():
    st = load(STATUS, None) or sys.exit("error: no hay dashboard/status.json; ejecuta antes ./videos.py scan")
    return st, load(MARKS, {})


def gb(files):
    return f"{sum(f['size'] for f in files) / 1e9:.1f} GB"


def dupes():
    st, marks = status_and_marks()
    copies = [f for f in st["files"] if f["copy_of"]]
    print(f"Copias exactas (mismo hash): {len(copies)}, {gb(copies)}")
    for f in copies:
        print(f"  {f['rel']}  =  {f['copy_of']}")
    print(f"\nPosibles duplicados (misma duración y mismo nombre o misma fecha): {len(st['near_dupes'])} grupos")
    by_rel = {f["rel"]: f for f in st["files"]}
    for g in st["near_dupes"]:
        print("  " + "  |  ".join(f"{r} ({by_rel[r]['duration']}s, {by_rel[r]['width']}x{by_rel[r]['height']}"
                                  f"{', marcado dup' if marks.get(by_rel[r]['sha1']) == 'dup' else ''})" for r in g))
    print("\nMarca los sobrantes como «Duplicado» en el dashboard y luego: ./videos.py move-dupes --live")


def to_move(st, marks):
    return [f for f in st["files"] if f["copy_of"] or marks.get(f["sha1"]) == "dup"]


def move_dupes(live):
    st, marks = status_and_marks()
    moves = to_move(st, marks)
    print(f"{'Moviendo' if live else '[simulación] Se moverían'} {len(moves)} ficheros ({gb(moves)}) a {VIDEOS_DIR}/{DUP_DIR}/")
    for f in moves:
        src = os.path.join(VIDEOS_DIR, f["rel"])
        dst = os.path.join(VIDEOS_DIR, DUP_DIR, f["rel"])
        why = f"copia de {f['copy_of']}" if f["copy_of"] else "marcado duplicado"
        print(f"  {f['rel']}  ({why})")
        if not live:
            continue
        if not os.path.exists(src):
            print("    ya no está, se omite")
            continue
        stem, ext = os.path.splitext(dst)
        n = 1
        while os.path.exists(dst):  # never overwrite something already in _duplicados
            dst, n = f"{stem} (dup{n}){ext}", n + 1
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.move(src, dst)
    if live and moves:
        scan()
    elif moves:
        print("\nPara moverlos de verdad: ./videos.py move-dupes --live")


def upload_plan(st, marks):
    """Mirrors app.js: a video is uploaded when it is not on Immich, not an extra copy and not marked."""
    keep = [f for f in st["files"] if f["kind"] == "video" and not f["copy_of"] and f["sha1"] not in marks]
    return [f for f in keep if f["immich"] == "no"], [f for f in keep if f["immich"] != "no" and not f["trashed"]]


def upload(live):
    st, marks = status_and_marks()
    todo, there = upload_plan(st, marks)
    print(f"{'Subiendo' if live else '[simulación] Se subirían'} {len(todo)} vídeos ({gb(todo)}) a Immich, álbum «{ALBUM}»;"
          f" {len(there)} que ya están en Immich se añaden al álbum")
    for f in todo:
        print(f"  {f['rel']}  {f['created'] or ''}  {f['size'] / 1e6:.0f} MB")
    if not live:
        print("\nPara subir de verdad: ./videos.py upload --live")
        return
    if shutil.which("immich") is None:
        sys.exit("error: falta la CLI de Immich: npm i -g @immich/cli")
    paths = [p for p in (os.path.join(VIDEOS_DIR, f["rel"]) for f in todo) if os.path.exists(p)]
    for i in range(0, len(paths), 50):
        say(f"immich upload {i + 1}-{min(i + 50, len(paths))} de {len(paths)}")
        if subprocess.run(["immich", "upload", "--album-name", ALBUM, "--no-progress", *paths[i:i + 50]]).returncode:
            sys.exit("error: immich upload falló; vuelve a lanzarlo (lo ya subido se detecta como duplicado)")
    ids = [f["asset_id"] for f in there]
    if ids:
        album = next((a for a in api("GET", "/albums") if a["albumName"] == ALBUM), None) \
            or api("POST", "/albums", {"albumName": ALBUM})
        for i in range(0, len(ids), 500):
            api("PUT", f"/albums/{album['id']}/assets", {"ids": ids[i:i + 500]})
        say(f"{len(ids)} vídeos ya existentes añadidos al álbum «{ALBUM}»")
    scan()


if __name__ == "__main__":
    cmd, live = (sys.argv[1] if len(sys.argv) > 1 else ""), "--live" in sys.argv[2:]
    if cmd == "scan":
        scan()
    elif cmd == "dupes":
        dupes()
    elif cmd == "move-dupes":
        move_dupes(live)
    elif cmd == "upload":
        upload(live)
    else:
        sys.exit(__doc__)
