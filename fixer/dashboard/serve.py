#!/usr/bin/env python3
"""Serve the fixer dashboard (static files) plus:

  GET  /thumb/<asset id>       -> Immich thumbnail, proxied (the API key stays here)
  GET  /preview/<asset id>     -> Immich preview (bigger), proxied
  GET  /api/similar/<asset id> -> visually similar assets WITH GPS (Immich smart search, queryAssetId)
  POST /api/apply {"items": [{"id", "lat", "lon"}…], "src": "pin"|"propuesta"}
                               -> PUT /assets latitude/longitude (with each Live Photo's video),
                                  recorded in dashboard/applied.json. Only ids in status.json.
  POST /api/run {"job": "scan"} -> ../fixer.py scan, output in dashboard/job.log
  GET  /api/job                -> {job, running, rc, log}

    python3 dashboard/serve.py [port]      # default 8003, localhost only
"""
import datetime, functools, http.server, json, os, re, shutil, subprocess, sys, threading, urllib.error, urllib.request

DIR = os.path.dirname(os.path.abspath(__file__))
FIXER_PY = os.path.join(DIR, "..", "fixer.py")
STATUS, APPLIED, LOG = (os.path.join(DIR, f) for f in ("status.json", "applied.json", "job.log"))
AUTH = os.path.expanduser("~/.config/immich/auth.yml")
UUID = r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"
THUMB_RE = re.compile(rf"^/(thumb|preview)/{UUID}$")
SIMILAR_RE = re.compile(rf"^/api/similar/{UUID}$")
JOBS = {"scan": ["scan"]}  # the web can only run these
lock = threading.Lock()
job = {"job": None, "proc": None, "rc": None}
_items = {"mtime": None, "map": {}}


def items():
    """asset id -> item, only for assets listed in status.json (trust boundary for writes)."""
    with lock:
        try:
            mt = os.path.getmtime(STATUS)
            if mt != _items["mtime"]:
                with open(STATUS) as f:
                    _items.update(mtime=mt, map={i["id"]: i for i in json.load(f)["items"]})
        except (OSError, ValueError, KeyError):
            _items.update(mtime=None, map={})
        return _items["map"]


def immich(path, method="GET", body=None, headers=None):
    conf = dict(l.split(":", 1) for l in open(AUTH) if ":" in l)
    req = urllib.request.Request(conf["url"].strip().rstrip("/") + path, method=method,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"x-api-key": conf["key"].strip(), "Content-Type": "application/json", **(headers or {})})
    return urllib.request.urlopen(req, timeout=120)


def similar(asset_id):
    with immich("/search/smart", "POST", {"queryAssetId": asset_id, "size": 60, "withExif": True}) as r:
        found = json.load(r)["assets"]["items"]
    out = []
    for a in found:
        e = a.get("exifInfo") or {}
        if a["id"] != asset_id and e.get("latitude") is not None:
            out.append({"id": a["id"], "name": a["originalFileName"], "t": a["localDateTime"][:19], "lat": e["latitude"], "lon": e["longitude"],
                        "place": ", ".join(x for x in (e.get("city"), e.get("country")) if x) or None})
    return out[:24]


def valid_point(lat, lon):
    return all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in (lat, lon)) and -90 <= lat <= 90 and -180 <= lon <= 180


def apply(req_items, src):
    """Group by coordinates, one PUT /assets per group, record each asset in applied.json."""
    known = items()
    req_items = {i["id"]: i for i in req_items}.values()  # a photo in two albums can be sent twice
    groups = {}
    for it in req_items:
        groups.setdefault((round(it["lat"], 6), round(it["lon"], 6)), []).append(it["id"])
    with lock:
        try:
            with open(APPLIED) as f:
                applied = json.load(f)
        except (OSError, ValueError):
            applied = {}
    done, errors = 0, []
    for (lat, lon), ids in groups.items():
        live = [known[i]["live"] for i in ids if known[i].get("live")]
        try:
            immich("/assets", "PUT", {"ids": ids + live, "latitude": lat, "longitude": lon}).close()
        except (OSError, urllib.error.HTTPError) as e:
            errors.append(f"{len(ids)} fotos en {lat},{lon}: {e}")
            continue
        at = datetime.datetime.now().isoformat(timespec="seconds")
        for i in ids:
            it = known[i]
            applied[i] = {"lat": lat, "lon": lon, "at": at, "src": src, "name": it["name"], "t": it["t"], "type": it["type"]}
        done += len(ids)
    with lock:
        tmp = APPLIED + ".tmp"
        with open(tmp, "w") as f:
            json.dump(applied, f, separators=(",", ":"))
        os.replace(tmp, APPLIED)
    return done, errors


def start(name):
    with lock:
        if job["proc"] and job["proc"].poll() is None:
            return False
        log = open(LOG, "w")
        job.update(job=name, rc=None, proc=subprocess.Popen(
            [sys.executable, "-u", FIXER_PY, *JOBS[name]], stdout=log, stderr=subprocess.STDOUT, cwd=os.path.dirname(FIXER_PY)))
        log.close()  # the child keeps its own handle
        return True


def job_state():
    p = job["proc"]
    running = bool(p and p.poll() is None)
    try:
        with open(LOG, errors="replace") as f:
            log = f.read()[-20000:].replace("\r", "\n")
    except OSError:
        log = ""
    return {"job": job["job"], "running": running, "rc": None if running or not p else p.returncode, "log": log}


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        if not THUMB_RE.match(self.path):
            self.send_header("Cache-Control", "no-cache")  # status.json / applied.json change under the page
        super().end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/job":
            return self.reply(200, "ok", **job_state())
        if path == "/job.log":
            return self.send_error(404)
        if path == "/applied.json" and not os.path.exists(APPLIED):
            return self.send_json({})  # nothing applied yet
        if m := SIMILAR_RE.match(path):
            if m[1] not in items():
                return self.send_error(404)
            try:
                return self.reply(200, "ok", items=similar(m[1]))
            except (OSError, ValueError, KeyError) as e:
                return self.reply(502, f"Immich: {e}")
        if m := THUMB_RE.match(path):
            return self.proxy(f"/assets/{m[2]}/thumbnail?size={'thumbnail' if m[1] == 'thumb' else 'preview'}")
        super().do_GET()

    def do_POST(self):
        # JSON content type is not a "simple" request: other sites cannot post here without CORS
        if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
            return self.send_error(415)
        try:
            body = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length", 0)), 8 << 20)))
            assert isinstance(body, dict)
        except (ValueError, AssertionError):
            return self.reply(400, "petición inválida")
        if self.path == "/api/apply":
            req, known = body.get("items"), items()
            if not isinstance(req, list) or not req or not all(
                    isinstance(i, dict) and isinstance(i.get("id"), str) and i["id"] in known and valid_point(i.get("lat"), i.get("lon")) for i in req):
                return self.reply(400, "foto desconocida o coordenadas inválidas")
            if body.get("src") not in ("pin", "propuesta", "parecida", "cercana", "zona"):
                return self.reply(400, "origen inválido")
            done, errors = apply(req, body["src"])
            return self.reply(200 if not errors else 502, f"{done} ubicadas" + (f", {len(errors)} grupos con error" if errors else ""),
                              done=done, errors=errors[:20])
        if self.path == "/api/run":
            if body.get("job") not in JOBS:
                return self.reply(400, "tarea desconocida")
            if not start(body["job"]):
                return self.reply(409, f"ya hay una tarea en marcha: {job['job']}")
            return self.reply(200, "lanzada", **job_state())
        self.send_error(404)

    def proxy(self, path):
        try:
            r = immich(path)
        except urllib.error.HTTPError as e:
            return self.send_error(e.code)
        except OSError:
            return self.send_error(502)
        with r:
            self.send_response(200)
            self.send_header("Content-Type", r.headers.get("Content-Type", "image/jpeg"))
            if v := r.headers.get("Content-Length"):
                self.send_header("Content-Length", v)
            self.send_header("Cache-Control", "private, max-age=604800")
            self.end_headers()
            try:
                shutil.copyfileobj(r, self.wfile, 1 << 16)
            except (BrokenPipeError, ConnectionResetError):
                pass  # the browser scrolled past it

    def reply(self, code, msg, **extra):
        self.send_json({"ok": code == 200, "message": msg, **extra}, code)

    def send_json(self, obj, code=200):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        if not THUMB_RE.match(self.path):  # thousands of thumbnails would drown the useful lines
            super().log_message(fmt, *args)


assert THUMB_RE.match("/thumb/0b6e1f9c-1d2a-4c3b-9e8f-123456789abc") and not THUMB_RE.match("/thumb/../status.json")
assert valid_point(40.4, -3.7) and not valid_point(91, 0) and not valid_point("1", 2) and not valid_point(True, 2)

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8003
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=DIR))
    print(f"dashboard: http://localhost:{port}  (Ctrl-C para parar)", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
