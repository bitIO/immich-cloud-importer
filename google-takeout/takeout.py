#!/usr/bin/env python3
"""Google Photos Takeout -> Immich: inventory of the zips, duplicates, and what Immich already has.

    ./takeout.py scan                   # read every zip in $TAKEOUT_DIR (no extraction) -> dashboard/status.json
    ./takeout.py apply [--live] [sha1…] # carry out dashboard/decisions.json (all pending, or only these); dry run without --live

scan is read-only: it never writes to the zips or to Immich. apply uploads to Immich only with --live. Hashing ~250 GB takes a while the first time;
hashes are cached in dashboard/cache.json, so a re-run (e.g. once Immich is reachable) is quick.
Config (env, see .envrc.example): TAKEOUT_DIR. Immich url/key: ~/.config/immich/auth.yml.

How a Takeout is split: one export = several zips (`takeout-<time>-<n>-<part>.zip`). They are NOT
incremental: each file is in exactly one zip, a folder is spread across all of them, and a photo's
JSON sidecar can be in a different zip than the photo. All parts are needed together. Photos in
albums appear twice (in "Fotos del AAAA" and in the album folder), same bytes.
"""
import concurrent.futures as cf, datetime, glob, hashlib, json, os, re, shutil, subprocess, sys, tempfile, time, unicodedata, urllib.error, urllib.request, zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
DASH = os.path.join(ROOT, "dashboard")
STATUS, CACHE = os.path.join(DASH, "status.json"), os.path.join(DASH, "cache.json")
DECISIONS, APPLIED = os.path.join(DASH, "decisions.json"), os.path.join(DASH, "applied.json")
TAKEOUT_DIR = os.environ.get("TAKEOUT_DIR", "/Volumes/T9/google-takeout")
AUTH = os.path.expanduser("~/.config/immich/auth.yml")
VIDEO_EXT = {".mov", ".mp4", ".m4v", ".avi", ".mts", ".m2ts", ".3gp", ".mkv", ".wmv", ".mpg", ".mpeg", ".webm"}
IMAGE_EXT = {".jpg", ".jpeg", ".heic", ".png", ".gif", ".webp", ".tif", ".tiff", ".dng", ".bmp"}
YEAR_DIR = re.compile(r"^Fotos del (\d{4})$|^Photos from (\d{4})$")
SUPPLEMENTAL = "supplemental-metadata"


def say(*a):
    print(*a, file=sys.stderr, flush=True)


def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(path, data, indent=None):
    with open(path + ".tmp", "w") as f:
        json.dump(data, f, indent=indent, ensure_ascii=False)
    os.replace(path + ".tmp", path)  # atomic: the dashboard never reads a half-written file


# ---- Immich API ---------------------------------------------------------------
def immich_conf():
    conf = dict(l.split(":", 1) for l in open(AUTH) if ":" in l)
    return conf["url"].strip().rstrip("/"), conf["key"].strip()


def api(method, path, body=None):
    url, key = immich_conf()
    req = urllib.request.Request(url + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={"x-api-key": key, "Content-Type": "application/json", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        raw = r.read()
        return json.loads(raw) if raw else None  # 204 No Content


def immich_assets():
    items, page = [], 1
    while True:
        res = api("POST", "/search/metadata", {"page": page, "size": 1000})["assets"]["items"]
        items += res
        if len(res) < 1000:
            return items
        page += 1


# ---- sidecars -----------------------------------------------------------------
def sidecar_key(json_name):
    """'IMG.jpg.supplemental-metadata(1).json' -> 'IMG.jpg(1)'. Google truncates long names, also the suffix."""
    base = json_name[:-5]
    m = re.match(r"^(.*?)(\(\d+\))?$", base)
    rest, counter = m[1], m[2] or ""
    i = rest.rfind(".")
    if i > 0 and rest[i + 1:] and SUPPLEMENTAL.startswith(rest[i + 1:]):
        rest = rest[:i]
    return rest + counter


def media_key(name):
    """'IMG(1).jpg' -> 'IMG.jpg(1)': the duplicate counter goes after the extension, like in the sidecar."""
    stem, ext = os.path.splitext(name)
    m = re.match(r"^(.*?)(\(\d+\))$", stem)
    return m[1] + ext + m[2] if m else name


def find_sidecar(name, keys):
    k = media_key(name)
    for cand in (k, name):  # "20070209 (1).JPG" is a real name, not Google's duplicate counter
        if cand in keys:
            return keys[cand]
    stem, ext = os.path.splitext(name)
    plain = re.sub(r"-(editad[oa]|edited)$", "", stem, flags=re.I)  # edited copy shares the original's sidecar
    for cand in (plain + ext, k.replace(ext, "", 1) if ext else None, plain):  # some sidecars drop the extension
        if cand in keys:
            return keys[cand]
    # truncated sidecar name: the longest key that is a prefix of the media name
    cands = [key for key in keys if len(key) >= 15 and k.startswith(key)]
    return keys[max(cands, key=len)] if cands else None


assert sidecar_key("IMG_1.jpg.supplemental-metadata.json") == "IMG_1.jpg"
assert sidecar_key("IMG_1.jpg.supplemental-metadata(1).json") == "IMG_1.jpg(1)"
assert sidecar_key("a_very_long_name_from_whatsapp.jpg.suppl.json") == "a_very_long_name_from_whatsapp.jpg"
assert sidecar_key("2016-12-27 20.19.30.supplemental-metadata.json") == "2016-12-27 20.19.30"
assert media_key("IMG_1(1).jpg") == "IMG_1.jpg(1)" and media_key("2016-12-27 20.19.30") == "2016-12-27 20.19.30"
assert find_sidecar("IMG_1-editado.jpg", {"IMG_1.jpg": 1}) == 1
assert find_sidecar("IMG_1-editada.jpg", {"IMG_1": 1}) == 1 and find_sidecar("IMG_1(1).jpg", {"IMG_1(1)": 3}) == 3
assert find_sidecar("a_very_long_name_from_whatsapp_2019.jpg", {"a_very_long_name_from_whatsa": 2}) == 2
assert find_sidecar("IMG_2.jpg", {"IMG_1.jpg": 1}) is None
assert find_sidecar("20070209 (1).JPG", {"20070209 (1).JPG": 4}) == 4


def kind_of(name, head):
    ext = os.path.splitext(name)[1].lower()
    if ext in VIDEO_EXT:
        return "video"
    if ext in IMAGE_EXT:
        return "image"
    # no or odd extension ("2016-12-27 20.19.30"): look at the magic bytes
    if head[:2] == b"\xff\xd8" or head[:4] in (b"GIF8", b"\x89PNG"):
        return "image"
    if head[4:8] == b"ftyp":
        return "image" if head[8:12] in (b"heic", b"heix", b"mif1") else "video"
    return "other"


assert kind_of("x.30", b"\xff\xd8\xff\xe0") == "image" and kind_of("x", b"\0\0\0\x18ftypqt  ") == "video"


# ---- hashing (one process per chunk; each opens its own zip handle) -----------
def hash_chunk(zpath, names):
    out = {}
    with zipfile.ZipFile(zpath) as zf:
        for n in names:
            h = hashlib.sha1()
            with zf.open(n) as f:
                head = f.read(1 << 20)
                h.update(head)
                while chunk := f.read(8 << 20):
                    h.update(chunk)
            out[n] = (h.hexdigest(), head[:12].hex())
    return zpath, out


def stem_key(name):
    stem = os.path.splitext(unicodedata.normalize("NFC", name).lower())[0]
    return re.sub(r"(\(\d+\)|-editado|-edited)+$", "", stem)


# ---- scan ---------------------------------------------------------------------
def scan():
    zips = sorted(glob.glob(os.path.join(TAKEOUT_DIR, "*.zip")))
    if not zips:
        sys.exit(f"error: no hay .zip en {TAKEOUT_DIR} (¿está conectado el disco?)")
    os.makedirs(DASH, exist_ok=True)

    say(f"leyendo el índice de {len(zips)} zips…")
    media, sidecars, zinfo = [], {}, []  # sidecars: folder -> {key: (zip, name)}
    for zi, z in enumerate(zips):
        with zipfile.ZipFile(z) as zf:
            infos = [i for i in zf.infolist() if not i.is_dir()]
        n_media = n_json = 0
        for i in infos:
            folder, _, name = i.filename.rpartition("/")
            if name.endswith(".json"):
                n_json += 1
                if SUPPLEMENTAL[:5] in name or name.count(".") >= 2:
                    sidecars.setdefault(folder, {})[sidecar_key(name)] = (zi, i.filename)
            elif not name.endswith(".html"):
                n_media += 1
                media.append({"zi": zi, "path": i.filename, "folder": folder, "name": name, "size": i.file_size,
                              "key": f"{i.CRC:08x}:{i.file_size}"})
        zinfo.append({"name": os.path.basename(z), "bytes": os.path.getsize(z), "entries": len(infos),
                      "media": n_media, "json": n_json})
    say(f"  {len(media)} ficheros multimedia, {sum(len(v) for v in sidecars.values())} JSON de metadatos")

    # hash one copy per (crc, size): album copies have the same bytes as the "Fotos del AAAA" one
    cache = load(CACHE, {})
    todo = {}
    for m in media:
        if m["key"] not in cache and m["key"] not in todo:
            todo[m["key"]] = m
    if todo:
        gb = sum(m["size"] for m in todo.values()) / 1e9
        say(f"calculando SHA-1 de {len(todo)} ficheros ({gb:.0f} GB); se guarda el progreso en cache.json…")
        by_zip = {}
        for m in todo.values():
            by_zip.setdefault(zips[m["zi"]], []).append(m)
        chunks = [(z, [m["path"] for m in ms[i:i + 200]]) for z, ms in by_zip.items() for i in range(0, len(ms), 200)]
        done_b, t0, key_of = 0, time.time(), {(zips[m["zi"]], m["path"]): m for m in todo.values()}
        with cf.ProcessPoolExecutor(min(6, os.cpu_count() or 4)) as ex:
            for zpath, out in (f.result() for f in cf.as_completed([ex.submit(hash_chunk, z, ns) for z, ns in chunks])):
                for n, (sha, head) in out.items():
                    m = key_of[(zpath, n)]
                    cache[m["key"]] = [sha, head]
                    done_b += m["size"]
                save(CACHE, cache)  # an interrupted scan keeps its hashes
                rate = done_b / max(time.time() - t0, 1) / 1e6
                say(f"  {done_b / 1e9:.1f}/{gb:.0f} GB · {rate:.0f} MB/s · quedan ~{(gb * 1e3 - done_b / 1e6) / max(rate, 1) / 60:.0f} min")

    # read the sidecars of the media we have (one zip handle each, reads in file order)
    say("leyendo los JSON de metadatos…")
    # Google often puts the sidecar in another folder (photo only in the album, JSON in "Fotos del AAAA"):
    # fall back to a name match across folders, only when it is unambiguous
    everywhere = {}
    for f in sidecars.values():
        for key, sc in f.items():
            everywhere.setdefault(key, []).append(sc)
    unique = {key: v[0] for key, v in everywhere.items() if len(v) == 1}
    wanted = {}
    for m in media:
        sc = find_sidecar(m["name"], sidecars.get(m["folder"], {})) or find_sidecar(m["name"], unique)
        m["sidecar"] = sc
        if sc:
            wanted.setdefault(sc[0], set()).add(sc[1])
    meta = {}
    for zi, names in wanted.items():
        with zipfile.ZipFile(zips[zi]) as zf:
            for n in sorted(names, key=lambda n: zf.getinfo(n).header_offset):
                try:
                    meta[(zi, n)] = json.loads(zf.read(n))
                except ValueError:
                    pass
    # a sidecar is only "orphan" if no media anywhere has its name (album + year copies share one photo)
    used = {m["sidecar"] for m in media if m["sidecar"]}
    names = {k for m in media for k in (m["name"], media_key(m["name"]), os.path.splitext(m["name"])[0])}
    orphans = [p for f in sidecars.values() for key, (zi, p) in f.items() if (zi, p) not in used and key not in names]

    # one item per distinct content (sha1)
    items = {}
    for m in media:
        sha, head = cache[m["key"]]
        it = items.get(sha)
        year = YEAR_DIR.match(m["folder"].rpartition("/")[2])
        if not it:
            it = items[sha] = {"id": sha, "name": m["name"], "kind": kind_of(m["name"], bytes.fromhex(head)),
                               "size": m["size"], "src": [m["zi"], m["path"]], "copies": 0, "albums": [], "year": None}
        else:
            it["copies"] += 1
        if year:
            it["year"] = int(year[1] or year[2])
            it["src"], it["name"] = [m["zi"], m["path"]], m["name"]  # prefer the year folder copy
        else:
            it["albums"].append(m["folder"].rpartition("/")[2])
        j = meta.get(m["sidecar"]) if m["sidecar"] else None
        if j and "taken" not in it:
            t = int((j.get("photoTakenTime") or {}).get("timestamp", 0)) or None
            geo = j.get("geoData") or {}
            it.update(taken=t, fav=bool(j.get("favorited")), arch=bool(j.get("archived")), trash=bool(j.get("trashed")),
                      geo=bool(geo.get("latitude") or geo.get("longitude")), desc=(j.get("description") or "")[:200],
                      origin=next(iter(j.get("googlePhotosOrigin") or {}), None))
    for it in items.values():
        it["albums"] = sorted(set(it["albums"]))
        it.setdefault("taken", None)
        if it["taken"]:
            it["year"] = datetime.datetime.fromtimestamp(it["taken"], datetime.UTC).year

    # Live Photos: a video with the same name as a photo in the same folder is its motion part
    photo_by_stem = {}
    for m in media:
        if kind_of(m["name"], bytes.fromhex(cache[m["key"]][1])) == "image":
            photo_by_stem[(m["folder"], stem_key(m["name"]))] = cache[m["key"]][0]
    for m in media:
        it = items[cache[m["key"]][0]]
        if it["kind"] == "video" and (p := photo_by_stem.get((m["folder"], stem_key(m["name"])))):
            it["live_of"] = p
    META = ("taken", "fav", "arch", "trash", "geo", "desc", "origin")
    for it in items.values():  # the motion part has no sidecar of its own: use its photo's
        if it.get("live_of") and "fav" not in it and "fav" in (p := items[it["live_of"]]):
            it.update({k: p[k] for k in META}, year=p["year"])

    immich_error, immich_web = None, None
    try:
        url, _ = immich_conf()
        immich_web = url.removesuffix("/api")
        check_immich(list(items.values()))
        compare_probables(list(items.values()), zips, cache)
    except (OSError, KeyError, urllib.error.URLError) as e:
        immich_error = f"{type(e).__name__}: {getattr(e, 'reason', e)}"
        say(f"aviso: Immich no disponible ({immich_error}); el inventario se guarda sin comprobar Immich")
        for it in items.values():
            it["immich"] = None

    save(STATUS, {"generated_at": datetime.datetime.now().isoformat(timespec="seconds"), "takeout_dir": TAKEOUT_DIR,
                  "immich_web": immich_web, "immich_error": immich_error, "zips": zinfo,
                  "media_entries": len(media), "orphan_sidecars": sorted(orphans),
                  "items": sorted(items.values(), key=lambda i: (i["taken"] or 0, i["name"]))})
    n = {k: sum(i.get("immich") == k for i in items.values()) for k in ("yes", "probable", "no")}
    say(f"listo: {len(items)} distintos de {len(media)} ficheros · en Immich {n['yes']} · probables {n['probable']} "
        f"· no están {n['no']} · {len(orphans)} JSON sin foto → dashboard/status.json")


def check_immich(items):
    say("comprobando en Immich por checksum…")
    found, sums = {}, [i["id"] for i in items]
    for i in range(0, len(sums), 500):
        res = api("POST", "/assets/bulk-upload-check", {"assets": [{"id": s, "checksum": s} for s in sums[i:i + 500]]})
        found.update({r["id"]: r for r in res["results"] if r.get("reason") == "duplicate"})
    say("buscando por nombre y fecha los que no coinciden por checksum (otra copia, p. ej. la de Fotos de Apple)…")
    by_stem, by_sec = {}, {}
    for a in immich_assets():
        try:
            sec = int(datetime.datetime.fromisoformat(a["fileCreatedAt"].replace("Z", "+00:00")).timestamp())
        except (KeyError, ValueError, AttributeError):
            continue
        by_stem.setdefault(stem_key(a.get("originalFileName") or ""), []).append((sec, a["id"]))
        by_sec.setdefault((sec, a.get("type")), []).append(a["id"])
    for it in items:
        hit = found.get(it["id"])
        it.update(immich="no", asset_id=None, why=None, trashed=False)
        if hit:
            it.update(immich="yes", asset_id=hit.get("assetId"), trashed=bool(hit.get("isTrashed")))
            continue
        t = it["taken"]
        if not t:
            continue
        # same name within ±26 h (timezone slop) or a different name at the very same second
        near = [aid for sec, aid in sorted(by_stem.get(stem_key(it["name"]), []), key=lambda x: abs(x[0] - t))
                if abs(sec - t) <= 26 * 3600]
        if near:
            it.update(immich="probable", asset_id=near[0], why="mismo nombre y fecha")
        elif same := by_sec.get((t, it["kind"].upper())):
            it.update(immich="probable", asset_id=same[0], why="misma fecha exacta")
    # a Live Photo's video follows its photo (Immich stores it hidden inside the photo)
    by_id = {i["id"]: i for i in items}
    for it in items:
        p = by_id.get(it.get("live_of"))
        if it["immich"] == "no" and p and p["immich"] in ("yes", "probable"):
            it.update(immich="probable", asset_id=p["asset_id"], why="vídeo de una Live Photo ya en Immich")



# ---- visual similarity of "probable" pairs (Google file vs Immich thumbnail) ---
def gray_grid(path, tmp):
    """9x9 grayscale grid of an image, via sips (reads JPEG/HEIC/PNG/WebP) to an uncompressed BMP."""
    out = os.path.join(tmp, "g.bmp")
    subprocess.run(["sips", "-s", "format", "bmp", "-z", "9", "9", path, "--out", out], capture_output=True, timeout=120, check=True)
    b = open(out, "rb").read()
    off, w, h, bpp = (int.from_bytes(b[i:j], "little", signed=True) for i, j in ((10, 14), (18, 22), (22, 26), (28, 30)))
    step, stride = bpp // 8, (w * bpp // 8 + 3) & ~3
    rows = [[0.299 * b[off + r * stride + c * step + 2] + 0.587 * b[off + r * stride + c * step + 1] + 0.114 * b[off + r * stride + c * step]
             for c in range(w)] for r in range(abs(h))]
    return rows[::-1] if h > 0 else rows  # positive height = bottom-up rows


def similarity(g1, g2):
    """% of equal bits in a 64-bit difference hash; best of the 4 rotations (raw files may ignore EXIF orientation)."""
    def bits(g):
        return [g[r][c] > g[r][c + 1] for r in range(8) for c in range(8)]
    b2, best = bits(g2), 0
    for _ in range(4):
        best = max(best, sum(x == y for x, y in zip(bits(g1), b2)))
        g1 = [list(r) for r in zip(*g1[::-1])]
    return round(best / 64 * 100)


_g = [[(r * 7 + c * 13) % 10 for c in range(9)] for r in range(9)]
assert similarity(_g, _g) == 100 and similarity([list(r) for r in zip(*_g[::-1])], _g) == 100


def compare_probables(items, zips, cache):
    todo = [it for it in items if it["immich"] == "probable" and it["kind"] == "image"]
    url, key = immich_conf()

    def one(it):
        ck = f"sim:{it['id']}:{it['asset_id']}"
        if ck in cache:
            return it, cache[ck]
        with tempfile.TemporaryDirectory() as tmp:  # extracted files are untrusted: own empty dir, fixed names
            raw, thumb = os.path.join(tmp, "g" + os.path.splitext(it["src"][1])[1][:8]), os.path.join(tmp, "i.img")
            try:
                with zipfile.ZipFile(zips[it["src"][0]]) as zf, zf.open(it["src"][1]) as f, open(raw, "wb") as o:
                    shutil.copyfileobj(f, o)
                for kind in ("thumbnail?size=thumbnail", "original"):  # a few assets never got thumbnails on Immich
                    req = urllib.request.Request(f"{url}/assets/{it['asset_id']}/{kind}", headers={"x-api-key": key})
                    try:
                        with urllib.request.urlopen(req, timeout=120) as r, open(thumb, "wb") as o:
                            shutil.copyfileobj(r, o)
                        break
                    except urllib.error.HTTPError as e:
                        if e.code != 404 or kind == "original":
                            raise
                return it, similarity(gray_grid(raw, tmp), gray_grid(thumb, tmp))
            except (OSError, subprocess.SubprocessError, ValueError, IndexError):
                return it, None

    if todo:
        say(f"comparando visualmente {len(todo)} pares probables (Google vs miniatura de Immich)…")
    with cf.ThreadPoolExecutor(6) as ex:
        for i, (it, sim) in enumerate(ex.map(one, todo), 1):
            it["sim"] = sim
            if sim is not None:
                cache[f"sim:{it['id']}:{it['asset_id']}"] = sim
            if i % 200 == 0 or i == len(todo):
                say(f"  {i}/{len(todo)} comparados")
                save(CACHE, cache)
    by_id = {i["id"]: i for i in items}
    for it in items:  # a Live Photo's video gets its photo's score
        if it["immich"] == "probable" and it["kind"] == "video" and (p := by_id.get(it.get("live_of"))):
            it["sim"] = p.get("sim")


# ---- apply the dashboard's decisions ------------------------------------------
UPLOADS = {"google", "both", "upload"}  # "immich" and "discard" mean: leave the Google file out, nothing to do


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def upload(zpath, it, live_video=None):
    """Stream one Takeout file into POST /assets (multipart built in a temp file, never fully in memory)."""
    url, key = immich_conf()
    boundary = "takeout" + it["id"]
    with zipfile.ZipFile(zpath) as zf, tempfile.TemporaryDirectory() as tmp:
        info = zf.getinfo(it["src"][1])
        when = iso(it["taken"]) if it.get("taken") else datetime.datetime(*info.date_time).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        fields = {"fileCreatedAt": when, "fileModifiedAt": when, "filename": it["name"], "isFavorite": str(bool(it.get("fav"))).lower()}
        if live_video:
            fields["livePhotoVideoId"] = live_video
        body = os.path.join(tmp, "body")
        name = it["name"].replace('"', "_").replace("\r", "_").replace("\n", "_")
        with open(body, "wb") as o:
            for k, v in fields.items():
                o.write(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
            o.write(f'--{boundary}\r\nContent-Disposition: form-data; name="assetData"; filename="{name}"\r\n'
                    f"Content-Type: application/octet-stream\r\n\r\n".encode())
            with zf.open(info) as f:
                shutil.copyfileobj(f, o, 1 << 20)
            o.write(f"\r\n--{boundary}--\r\n".encode())
        with open(body, "rb") as data:
            req = urllib.request.Request(url + "/assets", data=data, method="POST", headers={
                "x-api-key": key, "Accept": "application/json", "Content-Length": str(os.path.getsize(body)),
                "Content-Type": f"multipart/form-data; boundary={boundary}"})
            with urllib.request.urlopen(req, timeout=3600) as r:
                return json.load(r)  # {"id", "status": "created" | "duplicate"}


def carry_over(old_id, new_id):
    """Google copy wins: keep what only Immich had (README «Keeping Immich's metadata»), old copy -> Immich trash."""
    old = api("GET", f"/assets/{old_id}")
    api("PUT", "/assets/copy", {"sourceId": old_id, "targetId": new_id, "albums": True, "favorite": True,
                                "sharedLinks": True, "stack": True, "sidecar": True})
    e = old.get("exifInfo") or {}
    for _ in range(30):  # date/GPS only if the Google file has none: wait for Immich to read its metadata
        new_e = api("GET", f"/assets/{new_id}").get("exifInfo") or {}
        if new_e.get("fileSizeInByte"):
            break
        time.sleep(2)
    else:
        say("    aviso: Immich aún no ha leído los metadatos de la nueva; fecha/GPS no se rellenan")
        new_e = None
    patch = {k: v for k, v in (("description", e.get("description")), ("rating", e.get("rating"))) if v}
    if new_e is not None:
        if not new_e.get("dateTimeOriginal") and e.get("dateTimeOriginal"):
            patch["dateTimeOriginal"] = e["dateTimeOriginal"]
        if new_e.get("latitude") is None and e.get("latitude") is not None:
            patch.update(latitude=e["latitude"], longitude=e["longitude"])
    if patch:
        api("PUT", f"/assets/{new_id}", patch)
    if tags := [t["id"] for t in old.get("tags") or []]:
        api("PUT", "/tags/assets", {"tagIds": tags, "assetIds": [new_id]})
    api("DELETE", "/assets", {"ids": [old_id], "force": False})  # trash, restorable from Immich
    return {"copied": sorted(patch) + (["tags"] if tags else []),
            "people": [p["name"] for p in old.get("people") or [] if p.get("name")]}  # shortcut: people are re-detected by Immich, not checked yet


def apply(live, only):
    st = load(STATUS, None)
    if not st:
        sys.exit("no hay dashboard/status.json: ejecuta ./takeout.py scan")
    items = {i["id"]: i for i in st["items"]}
    zips = [os.path.join(st["takeout_dir"], z["name"]) for z in st["zips"]]
    decisions, applied = load(DECISIONS, {}), load(APPLIED, {})
    live_of = {i["live_of"]: i for i in st["items"] if i.get("live_of")}
    todo = [(s, c) for s, c in decisions.items() if c in UPLOADS and s not in applied and s in items and (not only or s in only)]
    say(f"{len(todo)} decisiones por aplicar{'' if live else ' (simulación: añade --live para subir)'}")
    errors, done = 0, 0
    for sha, choice in todo:
        it = items[sha]
        if it.get("live_of") in items and decisions.get(it["live_of"]) in UPLOADS:
            continue  # the motion part goes up with its photo
        old = it["asset_id"] if choice == "google" and it["immich"] == "probable" else None
        video = live_of.get(sha) if it["kind"] == "image" else None
        if video and video["immich"] == "yes":
            video = None
        say(f"· {it['name']} ({choice}): subir{' + su vídeo Live' if video else ''}"
            f"{f', copiar álbumes/favorita/descripción de {old} y mandar esa a la papelera' if old else ''}")
        if not live:
            continue
        try:
            vid = upload(zips[video["src"][0]], video)["id"] if video else None
            res = upload(zips[it["src"][0]], it, vid)
            rec = {"choice": choice, "id": res["id"], "status": res["status"], "at": datetime.datetime.now().isoformat(timespec="seconds")}
            if old:
                rec.update(old=old, **carry_over(old, res["id"]))
            say(f"    {res['status']} → {res['id']}" + (f" · copiado: {', '.join(rec['copied']) or 'nada'}" if old else "")
                + (f" · personas a revisar: {', '.join(rec['people'])}" if rec.get("people") else ""))
            for x, aid in ((it, res["id"]), (video, vid)):
                if x:
                    x.update(immich="yes", asset_id=aid, trashed=False, why=None)
                    applied[x["id"]] = rec if x is it else {"choice": choice, "id": vid, "live_of": sha, "at": rec["at"]}
            save(APPLIED, applied, indent=1)
            done += 1
            if done % 25 == 0:
                save(STATUS, st)  # the dashboard shows them as on Immich without a rescan (big file: not after each one)
        except (OSError, KeyError, ValueError, urllib.error.URLError, zipfile.BadZipFile) as e:
            errors += 1
            body = e.read().decode(errors="replace")[:300] if isinstance(e, urllib.error.HTTPError) else ""
            say(f"    ERROR: {e} {body}")
    if done:
        save(STATUS, st)
    say(f"listo: {done} subidas, {errors} con error" if live else "simulación terminada")
    return errors


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "scan":
        scan()
    elif cmd == "apply":
        args = sys.argv[2:]
        sys.exit(1 if apply("--live" in args, {a for a in args if re.fullmatch(r"[0-9a-f]{40}", a)}) else 0)
    else:
        sys.exit(__doc__)
