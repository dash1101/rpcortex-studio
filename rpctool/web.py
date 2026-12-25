"""Serving a local copy of the browser tool on localhost.

Web Serial is only offered to secure pages, and http://localhost counts as
one, so a plain local server is all the browser tool needs.
"""
import functools
import os
import sys
import threading
import webbrowser

try:
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
except ImportError:  # pragma: no cover
    raise

from .errors import RpcError

# Set explicitly: Python takes these from the system, and on Windows the
# registry can map .js to text/plain, which a browser refuses to run as a
# module.
TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".md": "text/plain; charset=utf-8",
    "": "application/octet-stream",
}


HOSTED_URL = "https://rpc.phylaxlabs.app/studio/"


def find_web_dir(explicit=None):
    """--dir, then RPC_WEB_DIR. None when neither is given: `rpc web` then opens
    the hosted copy (HOSTED_URL)."""
    for cand in (explicit, os.environ.get("RPC_WEB_DIR")):
        if cand:
            if os.path.isfile(os.path.join(cand, "index.html")):
                return os.path.abspath(cand)
            raise RpcError("{} has no index.html".format(cand))
    return None


class _Handler(SimpleHTTPRequestHandler):
    extensions_map = TYPES
    build = None            # (buildapi.Builder, buildapi.Gate) when --build-source is given
    api_only = False        # no --dir: the build API and nothing else

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        SimpleHTTPRequestHandler.end_headers(self)

    def log_message(self, fmt, *args):
        pass

    def _api(self, method):
        from . import buildapi
        if not self.build:
            self.send_error(404, "building is not switched on here (rpc web --build-source)")
            return
        n = int(self.headers.get("Content-Length") or 0)
        if n > buildapi.MAX_BODY:
            body = b"x" * (buildapi.MAX_BODY + 1)
        else:
            body = self.rfile.read(n) if n > 0 else b""
        status, headers, data = buildapi.handle(self.build[0], self.build[1], method, self.path,
                                                self.headers, body)
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if method != "HEAD":
            self.wfile.write(data)

    def _is_api(self):
        return self.path == "/api" or self.path.startswith("/api/")

    def do_GET(self):
        if self._is_api():
            return self._api("GET")
        if self.api_only:
            self.send_error(404, "this server only builds images (no --dir)")
            return
        return SimpleHTTPRequestHandler.do_GET(self)

    def do_HEAD(self):
        if self._is_api() or self.api_only:
            self.send_error(405)
            return
        return SimpleHTTPRequestHandler.do_HEAD(self)

    def do_POST(self):
        if self._is_api():
            return self._api("POST")
        self.send_error(405)

    def do_OPTIONS(self):
        if self._is_api():
            return self._api("OPTIONS")
        self.send_error(405)


def make_server(directory, port=8765, host="127.0.0.1", build=None):
    """`build`: (buildapi.Builder, buildapi.Gate), which switches the build API on.
    `directory` None serves the API alone."""
    cls = type("Handler", (_Handler,), {"build": build, "api_only": directory is None})
    # With no folder to serve, no file is ever served (api_only); the handler still wants one.
    handler = functools.partial(cls, directory=directory or os.path.dirname(os.path.abspath(__file__)))
    try:
        return ThreadingHTTPServer((host, port), handler)
    except OSError as e:
        raise RpcError("cannot listen on {}:{}: {}  (try --port)".format(host, port, e))


def serve(directory, port=8765, open_browser=True, stream=None, ready=None, host="127.0.0.1",
          build=None):
    stream = stream or sys.stderr
    srv = make_server(directory, port, host=host, build=build)
    shown = "localhost" if host in ("127.0.0.1", "localhost", "::1") else host
    url = "http://{}:{}/".format(shown, srv.server_address[1])
    if directory is not None:
        stream.write("Serving {} at {}\nOpen it in Chrome or Edge. Ctrl+C to stop.\n"
                     .format(directory, url))
    if build:
        b, gate = build
        stream.write("Building images from {} for pages that ask: {}api/build\n".format(b.source, url))
        if gate.token:
            stream.write("Listening on {}: a page needs this token (Settings, Building images): {}\n"
                         .format(host, gate.token))
        if directory is None:
            stream.write("In the browser tool's Settings, the build server is http://localhost:{}/ "
                         "(Ctrl+C to stop).\n".format(srv.server_address[1]))
    stream.flush()
    page = url if directory is not None else (HOSTED_URL if open_browser else None)
    if open_browser and page:
        threading.Timer(0.3, webbrowser.open, args=(page,)).start()
    if ready:
        ready(srv, url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0
