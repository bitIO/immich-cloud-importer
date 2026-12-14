#!/usr/bin/env python3
"""Serve the dashboard (like `python3 -m http.server -d dashboard`) plus one write
endpoint: POST /api/dates {"uuid": "...", "date": "YYYY-MM-DDTHH:MM[:SS]" | null}
stores the new date for a photo in dashboard/dates.json, which ../fix-dates.sh applies.

    python3 dashboard/serve.py [port]      # default 8000, localhost only
"""
import datetime, functools, http.server, json, os, re, sys, tempfile

DIR = os.path.dirname(os.path.abspath(__file__))
DATES = os.path.join(DIR, "dates.json")
UUID = re.compile(r"^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$")


def parse_date(s):
    """Wall-clock date from <input type=datetime-local>; None if invalid."""
    try:
        d = datetime.datetime.fromisoformat(s)
    except (TypeError, ValueError):
        return None
    if d.tzinfo or not 1900 <= d.year <= datetime.date.today().year:
        return None
    return d.isoformat(timespec="seconds")


def fixable_uuids():
    # only photos the dashboard listed as needing a date (trust boundary)
    try:
        return {f["uuid"] for f in json.load(open(os.path.join(DIR, "status.json"))).get("date_fixes", [])}
    except (OSError, ValueError):
        return set()


def save(uuid, date):
    dates = json.load(open(DATES)) if os.path.exists(DATES) else {}
    if date:
        dates[uuid] = date
    else:
        dates.pop(uuid, None)
    fd, tmp = tempfile.mkstemp(dir=DIR, suffix=".json")
    with os.fdopen(fd, "w") as f:
        json.dump(dates, f, indent=1, sort_keys=True)
    os.replace(tmp, DATES)  # atomic: fix-dates.sh never reads a half-written file


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        # files change under the page (build-status.sh, edits): always revalidate
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_POST(self):
        if self.path != "/api/dates":
            return self.send_error(404)
        # JSON content type is not a "simple" request: other sites cannot post here without CORS
        if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
            return self.send_error(415)
        try:
            body = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length", 0)), 4096)))
            uuid, raw = body["uuid"], body.get("date")
        except (ValueError, KeyError, TypeError):
            return self.reply(400, "petición inválida")
        if not isinstance(uuid, str) or not UUID.match(uuid) or uuid not in fixable_uuids():
            return self.reply(400, "foto desconocida")
        date = parse_date(raw) if raw else None
        if raw and not date:
            return self.reply(400, f"fecha inválida (1900–{datetime.date.today().year}, sin zona horaria)")
        save(uuid, date)
        self.reply(200, "guardada" if date else "borrada", date=date)

    def reply(self, code, msg, **extra):
        data = json.dumps({"ok": code == 200, "message": msg, **extra}).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


assert parse_date("2015-06-01T12:30") == "2015-06-01T12:30:00"
assert parse_date("2015-06-01T12:30+02:00") is None
assert parse_date("1850-01-01T00:00") is None and parse_date("nope") is None
assert UUID.match("28349A68-B4BF-4B2B-8DBD-2380303D67B4") and not UUID.match("../status")

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=DIR))
    print(f"dashboard: http://localhost:{port}  (Ctrl-C para parar)", file=sys.stderr)
    server.serve_forever()
