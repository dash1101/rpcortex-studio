"""Building OS images for the Image tab: a small API on `rpc web`'s own server.

    rpc web --build-source ../RPCortex                     this computer only
    rpc web --dir web --build-source ../RPCortex --build-listen 0.0.0.0
                                                           a phone on the network too,
                                                           with the token printed at start

The page never names a folder or a command. The server is given the checkout when it
starts, and a job is only ever a board and two lists of feature names, each checked
against that checkout's own tools/features.py for that board before anything runs. The
build is `tools/release.py image <board> --with a,b --without c` run from an argv list
(never a shell), one at a time.

    GET  /api/build                   what can be built: the boards, each one's
                                      features, and the job running, if any
    POST /api/build                   {"board", "with": [], "without": []}  ->  {"id"}
                                      (409 while another build runs)
    GET  /api/build/<id>?from=N       the job: state, its log from line N, the image
    GET  /api/build/<id>/image        the finished .uf2 (or an ESP32 board's .bin)

Bound to localhost, a request is refused unless its Host is localhost (a page on another
site renamed to 127.0.0.1 by DNS cannot get in) and its Origin, when it has one, is this
server, localhost, the desktop app or the RPCortex site. Bound anywhere else, every
request also needs the token, in an X-RPC-Token header.
"""
import hmac
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time

from .errors import RpcError

# The feature table of a checkout, read by its own Python (isolated: no user site, no
# PYTHONPATH, no current directory on the path; tools/ is added by name). The desktop
# app runs the same line (desktop/src-tauri/src/imagebuild.rs, FEATURES_PY), and a test
# keeps the two the same.
FEATURES_PY = ('import json,sys;sys.path.insert(0,"tools");import features as F;'
               'print(json.dumps({"boards":list(F.ALL_BOARDS),"features":[{"name":f.name,'
               '"boards":list(f.boards),"aliases":list(f.aliases)} for f in F.FEATURES]}))')

NAME = re.compile(r"^[a-z0-9_-]{1,32}$")
MAX_NAMES = 32
MAX_BODY = 4096
MAX_LINES = 50000
KEEP_JOBS = 8
TOKEN_HEADER = "X-RPC-Token"

# Pages that may use the API from another origin: the RPCortex site's copy of the
# browser tool, and the desktop app's page.
SITE_ORIGINS = ("https://rpc.phylaxlabs.app", "https://rpc.novalabs.app", "tauri://localhost", "http://tauri.localhost",
                "https://tauri.localhost")
LOOPBACK_NAMES = ("localhost", "127.0.0.1", "[::1]", "::1")


class Refused(Exception):
    """A request the API answers with an error: (HTTP status, sentence)."""

    def __init__(self, status, text):
        Exception.__init__(self, text)
        self.status = status
        self.text = text


def is_loopback(host):
    return host in ("127.0.0.1", "::1", "localhost") or host.startswith("127.")


def python():
    """The Python that runs the checkout's tools: this one, or for a standalone RPC Studio
    program (which is not a Python), the system's."""
    if not getattr(sys, "frozen", False):
        return sys.executable
    exe = shutil.which("python3") or shutil.which("python")
    if not exe:
        raise RpcError("building needs Python 3 on this computer (the OS's tools are Python)")
    return exe


def check_source(src):
    """The checkout's absolute path, or RpcError when it is not one."""
    src = os.path.abspath(src or "")
    for f in ("release.py", "features.py"):
        if not os.path.isfile(os.path.join(src, "tools", f)):
            raise RpcError("{} is not a checkout of the RPCortex repository (it has no tools/{})"
                           .format(src, f))
    return src


def read_table(src, run=subprocess.run, py=None):
    """{"boards": [...], "features": {name: {"boards": [...], "aliases": [...]}}} from the
    checkout's tools/features.py."""
    p = run([py or python(), "-I", "-B", "-c", FEATURES_PY], cwd=src, capture_output=True,
            text=True, timeout=60)
    if p.returncode != 0:
        raise RpcError("could not read {}'s tools/features.py: {}".format(
            src, (p.stderr or p.stdout).strip()[-400:]))
    raw = json.loads(p.stdout)
    feats = {}
    for f in raw["features"]:
        feats[f["name"]] = {"boards": list(f["boards"]), "aliases": list(f["aliases"])}
    return {"boards": list(raw["boards"]), "features": feats}


def validate(table, body):
    """(board, with, without) from a job's JSON body, canonical names only, or Refused."""
    if not isinstance(body, dict) or set(body) - {"board", "with", "without"}:
        raise Refused(400, "A build is {\"board\": ..., \"with\": [...], \"without\": [...]} and nothing else.")
    board = body.get("board")
    if not isinstance(board, str) or board not in table["boards"]:
        raise Refused(400, "board: one of {}.".format(", ".join(table["boards"])))
    names = {}
    for f, d in table["features"].items():
        if board in d["boards"]:
            for n in [f] + d["aliases"]:
                names[n] = f
    out = {}
    for key in ("with", "without"):
        lst = body.get(key, [])
        if not isinstance(lst, list) or len(lst) > MAX_NAMES:
            raise Refused(400, "{}: a list of at most {} feature names.".format(key, MAX_NAMES))
        got = []
        for n in lst:
            if not isinstance(n, str) or not NAME.match(n) or n not in names:
                raise Refused(400, "{}: {} is not a feature a {} can be built with. Its features: {}."
                              .format(key, json.dumps(n)[:40], board,
                                      ", ".join(f for f, d in table["features"].items() if board in d["boards"])))
            if names[n] not in got:
                got.append(names[n])
        out[key] = got
    both = [n for n in out["with"] if n in out["without"]]
    if both:
        raise Refused(400, "{} is asked for both with and without.".format(", ".join(both)))
    return board, out["with"], out["without"]


def built_image(lines):
    """The image the build made, from its output (out/....uf2, else out/....bin)."""
    found = []
    for ln in lines:
        m = re.match(r"^(out[/\\]\S+\.(?:uf2|bin))\b", ln.strip())
        if m:
            found.append(m.group(1))
    for f in found:
        if f.endswith(".uf2"):
            return f
    return found[0] if found else None


def run_streaming(cmd, cwd, emit):
    p = subprocess.Popen(cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         stdin=subprocess.DEVNULL, universal_newlines=True, errors="replace", bufsize=1)
    try:
        for line in p.stdout:
            emit(line.rstrip("\r\n"))
    finally:
        p.stdout.close()
    return p.wait()


class Job:
    def __init__(self, jid, board, w, wo):
        self.id, self.board, self.with_, self.without = jid, board, w, wo
        self.state = "running"
        self.lines = []
        self.dropped = 0
        self.image = None           # the absolute path, once built
        self.started = time.time()
        self.ended = None

    def view(self, start=0):
        start = max(0, start - self.dropped)
        img = None
        if self.image:
            img = {"name": os.path.basename(self.image), "size": os.path.getsize(self.image)
                   if os.path.isfile(self.image) else None}
        return {"id": self.id, "board": self.board, "with": self.with_, "without": self.without,
                "state": self.state, "lines": self.lines[start:],
                "next": self.dropped + len(self.lines), "image": img,
                "seconds": round((self.ended or time.time()) - self.started, 1)}


class Builder:
    """The checkout, its table, and the jobs: one running at a time."""

    def __init__(self, source, run_cmd=None, table=None, py=None):
        self.source = check_source(source)
        self.py = py
        self.table = table if table is not None else read_table(self.source, py=py)
        self.run_cmd = run_cmd or run_streaming
        self.jobs = {}
        self.order = []
        self.current = None
        self.lock = threading.Lock()

    def info(self):
        with self.lock:
            cur = self.current.id if self.current and self.current.state == "running" else None
        boards = {}
        for b in self.table["boards"]:
            boards[b] = [f for f, d in self.table["features"].items() if b in d["boards"]]
        return {"api": 1, "boards": boards, "running": cur}

    def command(self, board, w, wo):
        cmd = [self.py or python(), os.path.join(self.source, "tools", "release.py"), "image", board]
        if w:
            cmd += ["--with", ",".join(w)]
        if wo:
            cmd += ["--without", ",".join(wo)]
        return cmd

    def start(self, body, wait=False):
        board, w, wo = validate(self.table, body)
        with self.lock:
            if self.current and self.current.state == "running":
                raise Refused(409, "Another build is running (job {}); one at a time.".format(self.current.id))
            job = Job(secrets.token_hex(6), board, w, wo)
            self.current = job
            self.jobs[job.id] = job
            self.order.append(job.id)
            while len(self.order) > KEEP_JOBS:
                self.jobs.pop(self.order.pop(0), None)
        t = threading.Thread(target=self._run, args=(job,), daemon=True)
        t.start()
        if wait:
            t.join()
        return job

    def _emit(self, job, line):
        with self.lock:
            job.lines.append(line)
            if len(job.lines) > MAX_LINES:
                cut = len(job.lines) - MAX_LINES
                del job.lines[:cut]
                job.dropped += cut

    def _run(self, job):
        lines = []

        def emit(line):
            lines.append(line)
            self._emit(job, line)
        try:
            cmd = self.command(job.board, job.with_, job.without)
            self._emit(job, "$ " + " ".join(["tools/release.py"] + cmd[2:]))
            rc = self.run_cmd(cmd, self.source, emit)
            rel = built_image(lines)
            path = os.path.realpath(os.path.join(self.source, rel)) if rel else None
            out = os.path.realpath(os.path.join(self.source, "out")) + os.sep
            if rc == 0 and path and path.startswith(out) and os.path.isfile(path):
                job.image = path
                job.state = "done"
                self._emit(job, "Built {} ({} bytes).".format(os.path.basename(path), os.path.getsize(path)))
            else:
                job.state = "failed"
                self._emit(job, "The build did not make an image (exit status {}).".format(rc))
        except Exception as e:  # the job says so; the server goes on
            job.state = "failed"
            self._emit(job, "The build could not run: {}".format(e))
        finally:
            job.ended = time.time()

    def job(self, jid):
        with self.lock:
            j = self.jobs.get(jid)
        if not j:
            raise Refused(404, "No build {}.".format(jid))
        return j


class Gate:
    """Who may use the API: the Host and Origin checks, and the token off localhost."""

    def __init__(self, host, port, token=None):
        self.loopback = is_loopback(host)
        self.port = port
        self.token = token if token is not None else (None if self.loopback else secrets.token_urlsafe(18))

    def origin_ok(self, origin, host_header):
        if not origin:
            return True
        if origin in SITE_ORIGINS:
            return True
        m = re.match(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$", origin)
        if m:
            return True
        # This server itself, as the page reached it (a phone on the network).
        return bool(host_header) and origin in ("http://" + host_header, "https://" + host_header)

    def check(self, headers, token=True):
        host = (headers.get("Host") or "").strip()
        name = re.sub(r":\d+$", "", host)
        if self.loopback and name not in LOOPBACK_NAMES:
            raise Refused(403, "This server answers only as localhost.")
        if not self.origin_ok(headers.get("Origin"), host):
            raise Refused(403, "Pages from {} may not use this server.".format(headers.get("Origin")))
        if token and self.token is not None:
            got = headers.get(TOKEN_HEADER) or ""
            if not hmac.compare_digest(got.encode("utf-8", "replace"), self.token.encode()):
                raise Refused(401, "This build server needs its token (printed where it was started).")


def handle(builder, gate, method, path, headers, body_bytes):
    """One API request: (status, headers dict, body bytes). `path` includes the query."""
    from urllib.parse import urlsplit, parse_qs
    u = urlsplit(path)
    parts = [p for p in u.path.split("/") if p]
    origin = headers.get("Origin")
    cors = {}
    if origin and gate.origin_ok(origin, headers.get("Host")):
        cors = {"Access-Control-Allow-Origin": origin, "Vary": "Origin",
                "Access-Control-Allow-Headers": "Content-Type, " + TOKEN_HEADER,
                "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                "Access-Control-Allow-Private-Network": "true",
                "Access-Control-Expose-Headers": "Content-Disposition"}

    def answer(status, obj):
        h = dict(cors)
        h["Content-Type"] = "application/json"
        return status, h, json.dumps(obj).encode()

    if method == "OPTIONS":
        try:
            gate.check(headers, token=False)        # a preflight carries no token
        except Refused as e:
            return answer(e.status, {"error": e.text})
        return 204, cors, b""
    try:
        gate.check(headers)
        if parts[:2] != ["api", "build"] or len(parts) > 4:
            raise Refused(404, "No such API.")
        if len(parts) == 2:
            if method == "GET":
                return answer(200, dict(builder.info(), token=gate.token is not None))
            if method == "POST":
                if (headers.get("Content-Type") or "").split(";")[0].strip() != "application/json":
                    raise Refused(415, "A build is sent as application/json.")
                if len(body_bytes) > MAX_BODY:
                    raise Refused(413, "Too long for a build.")
                try:
                    body = json.loads(body_bytes.decode("utf-8"))
                except ValueError:
                    raise Refused(400, "That is not JSON.")
                job = builder.start(body)
                return answer(202, {"id": job.id})
            raise Refused(405, "GET or POST.")
        if method != "GET":
            raise Refused(405, "GET.")
        job = builder.job(parts[2])
        if len(parts) == 3:
            try:
                start = int(parse_qs(u.query).get("from", ["0"])[0])
            except ValueError:
                start = 0
            return answer(200, job.view(start))
        if parts[3] != "image":
            raise Refused(404, "No such API.")
        if job.state != "done" or not job.image or not os.path.isfile(job.image):
            raise Refused(409, "Build {} has no image ({}).".format(job.id, job.state))
        with open(job.image, "rb") as f:
            data = f.read()
        h = dict(cors)
        h["Content-Type"] = "application/octet-stream"
        h["Content-Disposition"] = 'attachment; filename="{}"'.format(os.path.basename(job.image))
        return 200, h, data
    except Refused as e:
        return answer(e.status, {"error": e.text})
