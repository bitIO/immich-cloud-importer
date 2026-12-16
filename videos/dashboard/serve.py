#!/usr/bin/env python3
"""Serve the dashboard (like `python3 -m http.server -d dashboard`) plus:

  POST /api/mark {"sha1": "...", "mark": "not-hockey" | "dup" | null}   -> dashboard/marks.json
  POST /api/run  {"job": "scan" | "dupes" | "move-dupes" | "move-dupes-live" | "upload" | "upload-live"}
  GET  /api/job                                                          -> {job, running, rc, log}

Jobs run ../videos.py one at a time; their output goes to dashboard/job.log.

    python3 dashboard/serve.py [port]      # default 8001, localhost only
"""
import functools, http.server, json, os, re, subprocess, sys, threading

DIR = os.path.dirname(os.path.abspath(__file__))
VIDEOS_PY = os.path.join(DIR, "..", "videos.py")
MARKS, LOG = os.path.join(DIR, "marks.json"), os.path.join(DIR, "job.log")
SHA1 = re.compile(r"^[0-9a-f]{40}$")
JOBS = {  # job name -> videos.py args; the web can only run these
    "scan": ["scan"], "dupes": ["dupes"],
    "move-dupes": ["move-dupes"], "move-dupes-live": ["move-dupes", "--live"],
    "upload": ["upload"], "upload-live": ["upload", "--live"],
}
lock = threading.Lock()
job = {"job": None, "proc": None, "rc": None}


def known_sha1s():
    # only files listed in status.json can be marked (trust boundary)
    try:
        with open(os.path.join(DIR, "status.json")) as f:
            return {x["sha1"] for x in json.load(f)["files"]}
    except (OSError, ValueError, KeyError):
        return set()


def set_mark(sha1, mark):
    with lock:
        try:
            with open(MARKS) as f:
                marks = json.load(f)
        except (OSError, ValueError):
            marks = {}
        if mark:
            marks[sha1] = mark
        else:
            marks.pop(sha1, None)
        with open(MARKS + ".tmp", "w") as f:
            json.dump(marks, f, indent=1, sort_keys=True)
        os.replace(MARKS + ".tmp", MARKS)  # atomic: videos.py never reads a half-written file


def start(name):
    with lock:
        if job["proc"] and job["proc"].poll() is None:
            return False
        log = open(LOG, "w")
        job.update(job=name, rc=None, proc=subprocess.Popen(
            [sys.executable, "-u", VIDEOS_PY, *JOBS[name]], stdout=log, stderr=subprocess.STDOUT, cwd=os.path.dirname(VIDEOS_PY)))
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
        self.send_header("Cache-Control", "no-cache")  # status.json and thumbs change under the page
        super().end_headers()

    def do_GET(self):
        if self.path == "/api/job":
            return self.reply(200, "ok", **job_state())
        if self.path.split("?")[0] in ("/cache.json", "/job.log"):
            return self.send_error(404)  # internal files: the page only needs status.json, marks.json and thumbs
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
        if self.path == "/api/mark":
            sha1, mark = body.get("sha1"), body.get("mark")
            if not isinstance(sha1, str) or not SHA1.match(sha1) or sha1 not in known_sha1s():
                return self.reply(400, "vídeo desconocido")
            if mark not in ("not-hockey", "dup", None):
                return self.reply(400, "marca inválida")
            set_mark(sha1, mark)
            return self.reply(200, "guardado", mark=mark)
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


assert SHA1.match("a" * 40) and not SHA1.match("../status.json")
assert all(a[0] in ("scan", "dupes", "move-dupes", "upload") for a in JOBS.values())

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8001
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=DIR))
    print(f"dashboard: http://localhost:{port}  (Ctrl-C para parar)", file=sys.stderr)
    server.serve_forever()
