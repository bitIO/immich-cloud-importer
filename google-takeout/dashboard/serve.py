#!/usr/bin/env python3
"""Serve the dashboard (like `python3 -m http.server -d dashboard`) plus:

  GET  /thumbs/<sha1>.jpg              -> thumbnail made on demand from the zip (sips / ffmpeg), cached
  GET  /immich-thumbs/<asset id>.webp  -> Immich's thumbnail of a "probable" match (API key stays here)
  POST /api/run {"job": "scan"}        -> runs ../takeout.py scan, output in dashboard/job.log
  GET  /api/job                        -> {job, running, rc, log}

    python3 dashboard/serve.py [port]      # default 8002, localhost only
"""
import functools, http.server, json, os, re, shutil, subprocess, sys, tempfile, threading, urllib.request, zipfile

DIR = os.path.dirname(os.path.abspath(__file__))
TAKEOUT_PY = os.path.join(DIR, "..", "takeout.py")
STATUS, LOG, THUMBS = (os.path.join(DIR, f) for f in ("status.json", "job.log", "thumbs"))
THUMB = re.compile(r"^/thumbs/([0-9a-f]{40})\.jpg$")
ITHUMB = re.compile(r"^/immich-thumbs/([0-9a-f-]{36})\.webp$")
AUTH = os.path.expanduser("~/.config/immich/auth.yml")
JOBS = {"scan": ["scan"]}  # the web can only run these
lock = threading.Lock()
job = {"job": None, "proc": None, "rc": None}
_src = {"mtime": None, "map": {}, "assets": set()}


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


def immich_thumb(asset_id):
    sources()
    if asset_id not in _src["assets"]:
        return None
    dst = os.path.join(THUMBS, "immich-" + asset_id + ".webp")
    if not os.path.exists(dst):
        conf = dict(l.split(":", 1) for l in open(AUTH) if ":" in l)
        req = urllib.request.Request(f"{conf['url'].strip().rstrip('/')}/assets/{asset_id}/thumbnail?size=thumbnail",
                                     headers={"x-api-key": conf["key"].strip()})
        os.makedirs(THUMBS, exist_ok=True)
        with urllib.request.urlopen(req, timeout=60) as r, open(dst + ".tmp", "wb") as o:
            shutil.copyfileobj(r, o)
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


def start(name):
    with lock:
        if job["proc"] and job["proc"].poll() is None:
            return False
        log = open(LOG, "w")
        job.update(job=name, rc=None, proc=subprocess.Popen(
            [sys.executable, "-u", TAKEOUT_PY, *JOBS[name]], stdout=log, stderr=subprocess.STDOUT, cwd=os.path.dirname(TAKEOUT_PY)))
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
        if not self.path.startswith(("/thumbs/", "/immich-thumbs/")):
            self.send_header("Cache-Control", "no-cache")  # status.json changes under the page
        super().end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/job":
            return self.reply(200, "ok", **job_state())
        if path in ("/cache.json", "/job.log"):
            return self.send_error(404)  # internal files
        if m := ITHUMB.match(path):
            try:
                dst = immich_thumb(m[1])
            except (OSError, KeyError):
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
            body = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length", 0)), 4096)))
            assert isinstance(body, dict)
        except (ValueError, AssertionError):
            return self.reply(400, "petición inválida")
        if self.path == "/api/run":
            if body.get("job") not in JOBS:
                return self.reply(400, "tarea desconocida")
            if not start(body["job"]):
                return self.reply(409, f"ya hay una tarea en marcha: {job['job']}")
            return self.reply(200, "lanzada", **job_state())
        self.send_error(404)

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
