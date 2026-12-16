#!/usr/bin/env python3
"""Serve the dashboard (like `python3 -m http.server -d dashboard`) plus:

  GET  /thumbs/<sha1>.jpg              -> thumbnail made on demand from the zip (sips / ffmpeg), cached
  GET  /immich-thumbs/<asset id>.webp  -> Immich's thumbnail of a "probable" match (API key stays here)
  GET  /media/<sha1>                   -> the Takeout file itself, for the viewer (HEIC etc. -> JPEG), with Range
  GET  /immich-media/<asset id>[?video=1] -> Immich preview (photo) or playable video, proxied with Range
  GET  /api/asset/<asset id>           -> a few fields of the Immich asset (size, resolution, camera, GPS, albums, people)
  GET  /api/media-info/<sha1>          -> camera, date and GPS embedded in the Takeout file (ImageIO / ffprobe)
  POST /api/decide {"id": sha1, "choice": ...} -> dashboard/decisions.json (google|immich|both|upload|discard|null)
  POST /api/decide-many {"ids": [sha1…], "choice": ...} -> that choice for those without a decision; if it uploads
                                       (google|both|upload), runs apply --live on them
  POST /api/run {"job": "scan"}        -> runs ../takeout.py scan, output in dashboard/job.log
  POST /api/run {"job": "apply-dry"|"apply", "ids": [sha1…]?} -> ../takeout.py apply [--live] (decisions -> Immich)
  GET  /api/job                        -> {job, running, rc, log}

    python3 dashboard/serve.py [port]      # default 8002, localhost only
"""
import functools, http.server, json, os, re, shutil, subprocess, sys, tempfile, threading, urllib.error, urllib.request, zipfile

DIR = os.path.dirname(os.path.abspath(__file__))
TAKEOUT_PY = os.path.join(DIR, "..", "takeout.py")
STATUS, LOG, THUMBS, MEDIA, DECISIONS = (os.path.join(DIR, f) for f in ("status.json", "job.log", "thumbs", "media", "decisions.json"))
THUMB = re.compile(r"^/thumbs/([0-9a-f]{40})\.jpg$")
ITHUMB = re.compile(r"^/immich-thumbs/([0-9a-f-]{36})\.webp$")
MEDIA_RE = re.compile(r"^/media/([0-9a-f]{40})$")
IMEDIA_RE = re.compile(r"^/immich-media/([0-9a-f-]{36})$")
ASSET_RE = re.compile(r"^/api/asset/([0-9a-f-]{36})$")
INFO_RE = re.compile(r"^/api/media-info/([0-9a-f]{40})$")
IMAGE_META_JS = os.path.join(DIR, "..", "image-meta.js")
CHOICES = ("google", "immich", "both", "upload", "discard", None)
BROWSER_IMG = {".jpg", ".jpeg", ".png", ".gif", ".webp"}  # anything else (HEIC, TIFF, BMP, no ext) -> JPEG
AUTH = os.path.expanduser("~/.config/immich/auth.yml")
JOBS = {"scan": ["scan"], "apply-dry": ["apply"], "apply": ["apply", "--live"]}  # the web can only run these
lock = threading.Lock()
job = {"job": None, "proc": None, "rc": None}
_src = {"mtime": None, "map": {}, "assets": set()}
_file_locks = {}


def sources():
    """sha1 -> zip path + member, only for items listed in status.json (trust boundary)."""
    with lock:
        try:
            mt = os.path.getmtime(STATUS)
            if mt != _src["mtime"]:
                with open(STATUS) as f:
                    st = json.load(f)
                zips = [os.path.join(st["takeout_dir"], z["name"]) for z in st["zips"]]
                _src.update(mtime=mt, map={i["id"]: (zips[i["src"][0]], i["src"][1], i["kind"]) for i in st["items"]},
                            assets={i["asset_id"] for i in st["items"] if i.get("asset_id")})
        except (OSError, ValueError, KeyError):
            _src.update(mtime=None, map={}, assets=set())
        return _src["map"]


def immich(path, headers=None):
    conf = dict(l.split(":", 1) for l in open(AUTH) if ":" in l)
    req = urllib.request.Request(conf["url"].strip().rstrip("/") + path, headers={"x-api-key": conf["key"].strip(), **(headers or {})})
    return urllib.request.urlopen(req, timeout=60)


def known_asset(asset_id):
    sources()
    return asset_id in _src["assets"]


def asset_info(asset_id):
    with immich(f"/assets/{asset_id}") as r:
        a = json.load(r)
    e = a.get("exifInfo") or {}
    return {"type": a.get("type"), "name": a.get("originalFileName"), "date": a.get("fileCreatedAt"),
            "size": e.get("fileSizeInByte"), "width": e.get("exifImageWidth"), "height": e.get("exifImageHeight"),
            "camera": " ".join(x for x in (e.get("make"), e.get("model")) if x) or None,
            "lat": e.get("latitude"), "lon": e.get("longitude"), "place": ", ".join(x for x in (e.get("city"), e.get("country")) if x) or None,
            "description": e.get("description") or None, "favorite": a.get("isFavorite"), "rating": e.get("rating"),
            "people": [p["name"] for p in a.get("people") or [] if p.get("name")], "tags": [t.get("value") for t in a.get("tags") or []],
            "live_video": a.get("livePhotoVideoId"), "path": a.get("originalPath")}


def asset_albums(asset_id):
    with immich(f"/albums?assetId={asset_id}") as r:
        return [x["albumName"] for x in json.load(r)]


def file_meta(sha1):
    """Camera, date and GPS embedded in the Takeout file itself (Google may have stripped them)."""
    src = sources().get(sha1)
    if not src or not media_file(sha1):
        return None
    zpath, member, kind = src
    ext = os.path.splitext(member)[1].lower()
    path = os.path.join(MEDIA, sha1 + (ext if kind == "video" or ext in BROWSER_IMG else ".jpg"))  # sips keeps EXIF
    if kind == "video":
        out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format_tags", "-of", "json", path],
                             capture_output=True, text=True, timeout=60).stdout
        tags = {k.lower(): v for k, v in (json.loads(out or "{}").get("format", {}).get("tags") or {}).items()}
        loc = re.match(r"([+-][\d.]+)([+-][\d.]+)", tags.get("com.apple.quicktime.location.iso6709") or tags.get("location") or "")
        camera = " ".join(x for x in (tags.get("com.apple.quicktime.make"), tags.get("com.apple.quicktime.model")) if x)
        return {"camera": camera or None, "date": tags.get("com.apple.quicktime.creationdate") or tags.get("creation_time"),
                "lat": float(loc[1]) if loc else None, "lon": float(loc[2]) if loc else None}
    out = subprocess.run(["osascript", "-l", "JavaScript", IMAGE_META_JS, os.path.abspath(path)],
                         capture_output=True, text=True, timeout=60).stdout
    d = json.loads(out or "{}")
    tiff, exif, gps = d.get("{TIFF}", {}), d.get("{Exif}", {}), d.get("{GPS}", {})
    lat, lon = gps.get("Latitude"), gps.get("Longitude")
    return {"camera": " ".join(x for x in (tiff.get("Make"), tiff.get("Model")) if x) or None,
            "date": exif.get("DateTimeOriginal") or tiff.get("DateTime"),
            "lat": -lat if lat is not None and gps.get("LatitudeRef") == "S" else lat,
            "lon": -lon if lon is not None and gps.get("LongitudeRef") == "W" else lon}


def file_lock(key):
    with lock:
        return _file_locks.setdefault(key, threading.Lock())


def playable(path):
    """Browsers play H.264 in MP4/MOV; anything else (HEVC, AVI, MPEG-2...) is converted once to H.264 next to it."""
    probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name",
                            "-of", "csv=p=0", path], capture_output=True, text=True, timeout=60)
    if probe.stdout.strip() == "h264" and path.lower().endswith((".mp4", ".mov", ".m4v")):
        return path
    out = os.path.splitext(path)[0] + ".h264.mp4"
    with file_lock(out):
        if not os.path.exists(out):
            tmp = out + ".tmp.mp4"
            base = ["ffmpeg", "-v", "error", "-y", "-i", path, "-map", "0:v:0", "-map", "0:a:0?", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-movflags", "+faststart"]
            # hardware encoder first (fast on Apple silicon), software x264 if it refuses the input
            if subprocess.run(base + ["-c:v", "h264_videotoolbox", "-b:v", "8M", tmp], capture_output=True, timeout=1800).returncode:
                subprocess.run(base + ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", tmp],
                               capture_output=True, timeout=1800, check=True)
            os.replace(tmp, out)
    return out


def immich_video_file(asset_id):
    """Download Immich's playable video once (a photo's Live Photo part is its own hidden video asset)."""
    info = asset_info(asset_id)
    vid = asset_id if info["type"] == "VIDEO" else info["live_video"]
    if not vid:
        return None
    dst = os.path.join(MEDIA, f"immich-{vid}.mov")
    with file_lock(dst):
        if not os.path.exists(dst):
            os.makedirs(MEDIA, exist_ok=True)
            with immich(f"/assets/{vid}/video/playback") as r, open(dst + ".tmp", "wb") as o:
                shutil.copyfileobj(r, o, 1 << 20)
            os.replace(dst + ".tmp", dst)
    if os.path.getsize(dst) < 4096:
        raise ValueError(f"roto en Immich ({os.path.getsize(dst)} bytes)")
    return playable(dst)


def media_file(sha1):
    """Extract a Takeout file once into dashboard/media/ (fixed name), converting photos browsers can't show."""
    src = sources().get(sha1)
    if not src or src[2] == "other":
        return None
    zpath, member, kind = src
    ext = os.path.splitext(member)[1].lower()
    ext = ext if kind == "video" or ext in BROWSER_IMG else ".jpg"
    dst = os.path.join(MEDIA, sha1 + ext)
    with file_lock(sha1):  # a video player sends several Range requests at once
        if os.path.exists(dst):
            return playable(dst) if kind == "video" else dst
        os.makedirs(MEDIA, exist_ok=True)
        # extracted file is untrusted: own empty dir, fixed name; inside MEDIA so os.replace is atomic
        with tempfile.TemporaryDirectory(dir=MEDIA, prefix=".tmp-") as tmp:
            raw = os.path.join(tmp, "in" + os.path.splitext(member)[1][:8])
            with zipfile.ZipFile(zpath) as zf, zf.open(member) as f, open(raw, "wb") as o:
                shutil.copyfileobj(f, o)
            if kind == "image" and os.path.splitext(member)[1].lower() not in BROWSER_IMG:
                out = os.path.join(tmp, "out.jpg")
                subprocess.run(["sips", "-s", "format", "jpeg", raw, "--out", out], capture_output=True, timeout=120, check=True)
                raw = out
            os.replace(raw, dst)
    return playable(dst) if kind == "video" else dst


def parse_range(header, size):
    """'bytes=a-b' -> (start, end) inclusive, None for no/invalid range."""
    m = re.fullmatch(r"bytes=(\d*)-(\d*)", header or "")
    if not m or not (m[1] or m[2]):
        return None
    start, end = (int(m[1]), int(m[2]) if m[2] else size - 1) if m[1] else (max(size - int(m[2]), 0), size - 1)
    return (start, min(end, size - 1)) if start <= end and start < size else None


assert parse_range("bytes=0-", 10) == (0, 9) and parse_range("bytes=2-4", 10) == (2, 4)
assert parse_range("bytes=-3", 10) == (7, 9) and parse_range("bytes=20-", 10) is None and parse_range(None, 10) is None


def set_decision(sha1, choice, only_new=()):
    """One choice, or with only_new: `choice` for each of these ids that has no decision yet (manual ones win)."""
    with lock:
        try:
            with open(DECISIONS) as f:
                d = json.load(f)
        except (OSError, ValueError):
            d = {}
        for i in only_new:
            d.setdefault(i, choice)
        if sha1 and choice:
            d[sha1] = choice
        elif sha1:
            d.pop(sha1, None)
        with open(DECISIONS + ".tmp", "w") as f:
            json.dump(d, f, indent=1, sort_keys=True)
        os.replace(DECISIONS + ".tmp", DECISIONS)  # atomic: takeout.py never reads a half-written file
        return [i for i in only_new if d[i] == choice]


def immich_original_image(asset_id):
    """Immich's original photo as a browser-viewable file, for assets whose thumbnails Immich never generated."""
    dst = os.path.join(MEDIA, f"immich-{asset_id}.jpg")
    with file_lock(dst):
        if not os.path.exists(dst):
            os.makedirs(MEDIA, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=MEDIA, prefix=".tmp-") as tmp:
                raw, out = os.path.join(tmp, "in.img"), os.path.join(tmp, "out.jpg")
                with immich(f"/assets/{asset_id}/original") as r, open(raw, "wb") as o:
                    shutil.copyfileobj(r, o, 1 << 20)
                subprocess.run(["sips", "-s", "format", "jpeg", raw, "--out", out], capture_output=True, timeout=120, check=True)
                os.replace(out, dst)
    return dst


def immich_thumb(asset_id):
    sources()
    if asset_id not in _src["assets"]:
        return None
    dst = os.path.join(THUMBS, "immich-" + asset_id + ".webp")
    if not os.path.exists(dst):
        os.makedirs(THUMBS, exist_ok=True)
        try:
            with immich(f"/assets/{asset_id}/thumbnail?size=thumbnail") as r, open(dst + ".tmp", "wb") as o:
                shutil.copyfileobj(r, o)
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
            # no thumbnail on Immich (job never ran for it): make one from the original (JPEG data, .webp name is fine for browsers)
            subprocess.run(["sips", "-Z", "360", "-s", "format", "jpeg", immich_original_image(asset_id), "--out", dst + ".tmp"],
                           capture_output=True, timeout=120, check=True)
        os.replace(dst + ".tmp", dst)
    return dst


def make_thumb(sha1):
    dst = os.path.join(THUMBS, sha1 + ".jpg")
    if os.path.exists(dst):
        return dst
    src = sources().get(sha1)
    if not src or src[2] == "other":
        return None
    zpath, member, kind = src
    os.makedirs(THUMBS, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:  # extracted file is untrusted: own empty dir, fixed name
        raw, out = os.path.join(tmp, "in" + os.path.splitext(member)[1][:8]), os.path.join(tmp, "out.jpg")
        with zipfile.ZipFile(zpath) as zf, zf.open(member) as f, open(raw, "wb") as o:
            shutil.copyfileobj(f, o)
        cmd = (["ffmpeg", "-v", "error", "-ss", "1", "-i", raw, "-frames:v", "1", "-vf", "scale=360:-2", "-y", out]
               if kind == "video" else ["sips", "-Z", "360", "-s", "format", "jpeg", raw, "--out", out])
        r = subprocess.run(cmd, capture_output=True, timeout=120)
        if kind == "video" and not os.path.exists(out):  # clip shorter than 1 s
            r = subprocess.run([c for c in cmd if c not in ("-ss", "1")], capture_output=True, timeout=120)
        if r.returncode or not os.path.exists(out):
            return None
        os.replace(out, dst)
    return dst


def start(name, ids=()):
    with lock:
        if job["proc"] and job["proc"].poll() is None:
            return False
        log = open(LOG, "w")
        job.update(job=name, rc=None, proc=subprocess.Popen(
            [sys.executable, "-u", TAKEOUT_PY, *JOBS[name], *ids], stdout=log, stderr=subprocess.STDOUT, cwd=os.path.dirname(TAKEOUT_PY)))
        log.close()  # the child keeps its own handle
        return True


def job_state():
    p = job["proc"]
    running = bool(p and p.poll() is None)
    try:
        with open(LOG, errors="replace") as f:
            log = f.read()[-20000:]
    except OSError:
        log = ""
    return {"job": job["job"], "running": running, "rc": None if running or not p else p.returncode, "log": log}


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        if not self.path.startswith(("/thumbs/", "/immich-thumbs/", "/media/", "/immich-media/")):
            self.send_header("Cache-Control", "no-cache")  # status.json changes under the page
        super().end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/job":
            return self.reply(200, "ok", **job_state())
        if path in ("/cache.json", "/job.log", "/applied.json") or path.startswith("/media/") and not MEDIA_RE.match(path):
            return self.send_error(404)  # internal files
        if m := MEDIA_RE.match(path):
            try:
                f = media_file(m[1])
            except (OSError, zipfile.BadZipFile, subprocess.SubprocessError):
                f = None
            return self.send_file(f) if f else self.send_error(404)
        if (m := IMEDIA_RE.match(path)) or (m := ASSET_RE.match(path)):
            if not known_asset(m[1]):
                return self.send_error(404)
            try:
                if path.startswith("/api/"):
                    return self.reply(200, "ok", **asset_info(m[1]), albums=asset_albums(m[1]))
                return self.proxy_immich(m[1], "video=1" in self.path)
            except (OSError, ValueError, KeyError, subprocess.SubprocessError) as e:
                return self.send_error(502, f"Immich: {e}")
        if m := INFO_RE.match(path):
            try:
                info = file_meta(m[1])
            except (OSError, ValueError, zipfile.BadZipFile, subprocess.SubprocessError):
                info = None
            return self.reply(200, "ok", **info) if info else self.send_error(404)
        if m := ITHUMB.match(path):
            try:
                dst = immich_thumb(m[1])
            except (OSError, KeyError, subprocess.SubprocessError):
                dst = None
            if not dst:
                return self.send_error(404)
            self.path = "/thumbs/immich-" + m[1] + ".webp"
        if m := THUMB.match(path):
            try:
                ok = make_thumb(m[1])
            except (OSError, zipfile.BadZipFile, subprocess.TimeoutExpired):
                ok = None
            if not ok:
                return self.send_error(404)
        super().do_GET()

    def do_POST(self):
        # JSON content type is not a "simple" request: other sites cannot post here without CORS
        if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
            return self.send_error(415)
        try:
            body = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length", 0)), 1 << 20)))
            assert isinstance(body, dict)
        except (ValueError, AssertionError):
            return self.reply(400, "petición inválida")
        if self.path == "/api/decide":
            sha1, choice = body.get("id"), body.get("choice")
            if not isinstance(sha1, str) or sha1 not in sources():
                return self.reply(400, "foto desconocida")
            if choice not in CHOICES:
                return self.reply(400, "decisión inválida")
            set_decision(sha1, choice)
            return self.reply(200, "guardado", choice=choice)
        if self.path == "/api/decide-many":  # bulk buttons of a list: decide all undecided, then apply if it uploads
            ids, choice = body.get("ids"), body.get("choice")
            if not isinstance(ids, list) or not ids or not all(isinstance(i, str) and i in sources() for i in ids):
                return self.reply(400, "foto desconocida")
            if choice not in ("google", "immich", "both", "upload"):
                return self.reply(400, "decisión inválida")
            uploads = choice != "immich"
            if uploads and job["proc"] and job["proc"].poll() is None:
                return self.reply(409, f"ya hay una tarea en marcha: {job['job']}")
            todo = set_decision(None, choice, only_new=ids)
            if not uploads:
                return self.reply(200, "guardado", count=len(todo))
            if not todo or not start("apply", todo):
                return self.reply(409, "nada que subir" if not todo else f"ya hay una tarea en marcha: {job['job']}")
            return self.reply(200, "lanzada", count=len(todo), **job_state())
        if self.path == "/api/run":
            ids = body.get("ids") or []
            if body.get("job") not in JOBS:
                return self.reply(400, "tarea desconocida")
            if not isinstance(ids, list) or not all(isinstance(i, str) and i in sources() for i in ids):
                return self.reply(400, "foto desconocida")
            if not start(body["job"], ids):
                return self.reply(409, f"ya hay una tarea en marcha: {job['job']}")
            return self.reply(200, "lanzada", **job_state())
        self.send_error(404)

    def send_file(self, path):
        size = os.path.getsize(path)
        rng = parse_range(self.headers.get("Range"), size)
        start, end = rng or (0, size - 1)
        ctype = "video/mp4" if path.endswith((".mov", ".m4v")) else self.guess_type(path)  # Chrome plays H.264 .mov as mp4
        self.send_response(206 if rng else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if rng:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        try:
            with open(path, "rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0 and (chunk := f.read(min(1 << 20, left))):
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass  # the player moved on to another range

    def proxy_immich(self, asset_id, video):
        if video:
            f = immich_video_file(asset_id)
            return self.send_file(f) if f else self.send_error(404)
        try:
            r = immich(f"/assets/{asset_id}/thumbnail?size=preview", {"Range": self.headers["Range"]} if self.headers.get("Range") else None)
        except urllib.error.HTTPError as e:
            return self.send_file(immich_original_image(asset_id)) if e.code == 404 else self.send_error(e.code)
        with r:
            self.send_response(r.status)
            for h in ("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"):
                if v := r.headers.get(h):
                    self.send_header(h, v)
            self.end_headers()
            try:
                shutil.copyfileobj(r, self.wfile, 1 << 20)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def reply(self, code, msg, **extra):
        data = json.dumps({"ok": code == 200, "message": msg, **extra}).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


assert THUMB.match("/thumbs/" + "a" * 40 + ".jpg") and not THUMB.match("/thumbs/../status.json")
assert ITHUMB.match("/immich-thumbs/0b6e1f9c-1d2a-4c3b-9e8f-123456789abc.webp") and not ITHUMB.match("/immich-thumbs/../x.webp")

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8002
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=DIR))
    print(f"dashboard: http://localhost:{port}  (Ctrl-C para parar)", file=sys.stderr)
    server.serve_forever()
