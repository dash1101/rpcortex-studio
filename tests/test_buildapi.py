"""The build API on rpc web's server: what a page may ask for, who may ask, and one
build at a time. The build itself is a recorder; nothing here runs a toolchain."""
import http.client
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import unittest

import support  # noqa: F401
from support import need_os_repo
from rpctool import buildapi, web

TABLE = {"boards": ["pico2_w", "pico_w", "pico2", "pico", "esp32s3"],
         "features": {
             "wifi": {"boards": ["pico2_w", "pico_w", "esp32s3"], "aliases": ["wi-fi", "net"]},
             "bluetooth": {"boards": ["pico2_w", "pico_w"], "aliases": ["bt"]},
             "sd": {"boards": ["pico2_w", "pico_w", "pico2", "pico"], "aliases": ["microsd"]},
             "drivers": {"boards": ["pico2_w", "pico_w", "pico2", "pico"], "aliases": []},
         }}


def checkout():
    d = tempfile.mkdtemp(prefix="rpctest-checkout-")
    os.makedirs(os.path.join(d, "tools"))
    os.makedirs(os.path.join(d, "out"))
    for f in ("release.py", "features.py"):
        with open(os.path.join(d, "tools", f), "w") as fh:
            fh.write("# not run\n")
    return d


class Recorder:
    """Stands in for running release.py: records the argv and writes an image."""

    def __init__(self, src, image="out/rpcortex-v2-pico2-nosd.uf2", rc=0, gate=None):
        self.src, self.image, self.rc, self.gate = src, image, rc, gate
        self.calls = []

    def __call__(self, cmd, cwd, emit):
        self.calls.append((cmd, cwd))
        if self.gate:
            self.gate.wait(10)
        emit("Building: ./build.sh ...")
        if self.image:
            p = os.path.join(self.src, self.image)
            if os.path.isdir(os.path.dirname(p)):
                with open(p, "wb") as f:
                    f.write(b"UF2\n" * 256)
            emit("  {}   1 KB  sha256 0123".format(self.image))
        return self.rc


class Validate(unittest.TestCase):
    def test_names_from_the_table_only(self):
        self.assertEqual(buildapi.validate(TABLE, {"board": "pico2", "without": ["microsd"]}),
                         ("pico2", [], ["sd"]), "an alias becomes the feature's name")
        self.assertEqual(buildapi.validate(TABLE, {"board": "pico2_w", "with": ["drivers"],
                                                   "without": ["bt", "bluetooth"]}),
                         ("pico2_w", ["drivers"], ["bluetooth"]))

    def test_refused(self):
        bad = [
            "not a dict",
            {"board": "pico3"},
            {"board": "../pico2"},
            {"board": "pico2", "with": ["wifi"]},                        # not on that board
            {"board": "pico2", "without": ["sd; rm -rf ~"]},
            {"board": "pico2", "without": ["$(reboot)"]},
            {"board": "pico2", "without": ["--help"]},
            {"board": "pico2", "without": ["sd,drivers"]},
            {"board": "pico2", "without": ["SD"]},
            {"board": "pico2", "without": "sd"},
            {"board": "pico2", "without": [1]},
            {"board": "pico2", "without": [["sd"]]},
            {"board": "pico2", "with": ["sd"], "without": ["microsd"]},
            {"board": "pico2", "source": "/tmp/elsewhere"},
            {"board": "pico2", "without": ["sd"] * 40},
            {"board": ["pico2"]},
        ]
        for body in bad:
            with self.subTest(body=body):
                with self.assertRaises(buildapi.Refused) as c:
                    buildapi.validate(TABLE, body)
                self.assertEqual(c.exception.status, 400)


class Jobs(unittest.TestCase):
    def setUp(self):
        self.src = checkout()
        self.addCleanup(shutil.rmtree, self.src, True)

    def builder(self, rec):
        return buildapi.Builder(self.src, run_cmd=rec, table=TABLE, py="/usr/bin/python3")

    def test_a_build_runs_release_py_as_an_argv_list(self):
        rec = Recorder(self.src)
        b = self.builder(rec)
        job = b.start({"board": "pico2", "without": ["microsd"]}, wait=True)
        cmd, cwd = rec.calls[0]
        self.assertEqual(cmd, ["/usr/bin/python3", os.path.join(self.src, "tools", "release.py"),
                               "image", "pico2", "--without", "sd"])
        self.assertEqual(cwd, self.src)
        v = job.view()
        self.assertEqual(v["state"], "done")
        self.assertEqual(v["image"], {"name": "rpcortex-v2-pico2-nosd.uf2", "size": 1024})
        self.assertIn("Building: ./build.sh ...", v["lines"])
        self.assertEqual(job.view(v["next"])["lines"], [], "from= gives only what is new")

    def test_an_image_outside_out_is_not_served(self):
        with open(os.path.join(self.src, "secret.uf2"), "wb") as f:
            f.write(b"x")
        rec = Recorder(self.src, image="out/../secret.uf2")
        job = self.builder(rec).start({"board": "pico2"}, wait=True)
        self.assertEqual(job.state, "failed")
        self.assertIsNone(job.image)

    def test_a_failed_build(self):
        job = self.builder(Recorder(self.src, image=None, rc=2)).start({"board": "pico2"}, wait=True)
        self.assertEqual(job.state, "failed")
        self.assertIn("exit status 2", job.lines[-1])

    def test_one_at_a_time(self):
        go = threading.Event()
        b = self.builder(Recorder(self.src, gate=go))
        first = b.start({"board": "pico2"})
        with self.assertRaises(buildapi.Refused) as c:
            b.start({"board": "pico"})
        self.assertEqual(c.exception.status, 409)
        self.assertEqual(b.info()["running"], first.id)
        go.set()
        for _ in range(200):
            if first.state != "running":
                break
            threading.Event().wait(0.01)
        self.assertEqual(first.state, "done")
        self.assertEqual(b.start({"board": "pico"}, wait=True).state, "done", "free again")

    def test_not_a_checkout(self):
        with self.assertRaises(buildapi.RpcError):
            buildapi.Builder(os.path.join(self.src, "out"), table=TABLE)


class TheGate(unittest.TestCase):
    def test_localhost(self):
        g = buildapi.Gate("127.0.0.1", 8765)
        self.assertIsNone(g.token)
        g.check({"Host": "localhost:8765"})
        g.check({"Host": "127.0.0.1:8765", "Origin": "https://rpc.novalabs.app"})
        g.check({"Host": "localhost:8765", "Origin": "http://localhost:8765"})
        for h in ({"Host": "evil.example:8765"},                           # DNS rebinding
                  {"Host": "localhost:8765", "Origin": "https://evil.example"},
                  {"Host": "localhost:8765", "Origin": "null"},
                  {"Host": "localhost:8765", "Origin": "http://localhost.evil.example"}):
            with self.subTest(h=h):
                with self.assertRaises(buildapi.Refused) as c:
                    g.check(h)
                self.assertEqual(c.exception.status, 403)

    def test_off_localhost_needs_the_token(self):
        g = buildapi.Gate("0.0.0.0", 8765)
        self.assertTrue(g.token and len(g.token) >= 20)
        h = {"Host": "192.168.1.5:8765", "Origin": "http://192.168.1.5:8765"}
        with self.assertRaises(buildapi.Refused) as c:
            g.check(h)
        self.assertEqual(c.exception.status, 401)
        with self.assertRaises(buildapi.Refused):
            g.check(dict(h, **{"X-RPC-Token": g.token[:-1] + ("x" if g.token[-1] != "x" else "y")}))
        g.check(dict(h, **{"X-RPC-Token": g.token}))
        with self.assertRaises(buildapi.Refused):
            g.check({"Host": "192.168.1.5:8765", "Origin": "http://evil.example", "X-RPC-Token": g.token})


class OverHttp(unittest.TestCase):
    """The real server, on a port of its own, with the recorder for a build."""

    def serve(self, host, rec=None):
        self.src = checkout()
        self.addCleanup(shutil.rmtree, self.src, True)
        rec = rec or Recorder(self.src)
        b = buildapi.Builder(self.src, run_cmd=rec, table=TABLE, py="/usr/bin/python3")
        gate = buildapi.Gate(host, 0)
        srv = web.make_server(None, 0, host=host, build=(b, gate))
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.port = srv.server_address[1]
        return b, gate, rec

    def req(self, method, path, body=None, headers=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        h = {"Host": "localhost:{}".format(self.port)}
        h.update(headers or {})
        data = json.dumps(body).encode() if body is not None and not isinstance(body, bytes) else body
        if data is not None and "Content-Type" not in h:
            h["Content-Type"] = "application/json"
        c.request(method, path, body=data, headers=h)
        r = c.getresponse()
        out = (r.status, dict(r.getheaders()), r.read())
        c.close()
        return out

    def test_build_poll_and_download(self):
        self.serve("127.0.0.1")
        st, _, body = self.req("GET", "/api/build")
        info = json.loads(body)
        self.assertEqual((st, info["token"], info["running"]), (200, False, None))
        self.assertEqual(info["boards"]["pico2"], ["sd", "drivers"])
        st, h, body = self.req("POST", "/api/build", {"board": "pico2", "without": ["sd"]},
                               {"Origin": "https://rpc.novalabs.app"})
        self.assertEqual(st, 202, body)
        self.assertEqual(h["Access-Control-Allow-Origin"], "https://rpc.novalabs.app")
        jid = json.loads(body)["id"]
        self.assertTrue(re.match(r"^[0-9a-f]{12}$", jid))
        for _ in range(200):
            v = json.loads(self.req("GET", "/api/build/{}?from=0".format(jid))[2])
            if v["state"] != "running":
                break
            threading.Event().wait(0.01)
        self.assertEqual(v["state"], "done")
        st, h, data = self.req("GET", "/api/build/{}/image".format(jid))
        self.assertEqual((st, len(data)), (200, 1024))
        self.assertIn("rpcortex-v2-pico2-nosd.uf2", h["Content-Disposition"])
        self.assertEqual(self.req("GET", "/api/build/nope")[0], 404)
        self.assertEqual(self.req("GET", "/index.html")[0], 404, "no --dir: nothing else is served")

    def test_refusals(self):
        self.serve("127.0.0.1")
        st, _, body = self.req("POST", "/api/build", {"board": "pico2", "without": ["sd && reboot"]})
        self.assertEqual(st, 400)
        self.assertIn("not a feature", json.loads(body)["error"])
        st, _, _ = self.req("POST", "/api/build", b'{"board":"pico2"}', {"Content-Type": "text/plain"})
        self.assertEqual(st, 415, "a form or no-cors post from another site cannot start a build")
        st, _, _ = self.req("POST", "/api/build", {"board": "pico2"}, {"Origin": "https://evil.example"})
        self.assertEqual(st, 403)
        st, _, _ = self.req("GET", "/api/build", headers={"Host": "rebound.example:80"})
        self.assertEqual(st, 403)
        st, _, _ = self.req("POST", "/api/build", b"x" * 5000)
        self.assertEqual(st, 413)

    def test_preflight(self):
        self.serve("127.0.0.1")
        st, h, _ = self.req("OPTIONS", "/api/build", headers={
            "Origin": "https://rpc.novalabs.app", "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Private-Network": "true"})
        self.assertEqual(st, 204)
        self.assertEqual(h["Access-Control-Allow-Private-Network"], "true")
        self.assertIn("X-RPC-Token", h["Access-Control-Allow-Headers"])
        st, h, _ = self.req("OPTIONS", "/api/build", headers={"Origin": "https://evil.example"})
        self.assertEqual(st, 403)
        self.assertNotIn("Access-Control-Allow-Origin", h)

    def test_on_the_network_the_token_is_needed(self):
        _, gate, rec = self.serve("0.0.0.0")
        hh = {"Host": "192.168.1.5:{}".format(self.port)}
        self.assertEqual(self.req("GET", "/api/build", headers=hh)[0], 401)
        self.assertEqual(self.req("POST", "/api/build", {"board": "pico2"}, hh)[0], 401)
        self.assertEqual(rec.calls, [])
        hh["X-RPC-Token"] = gate.token
        self.assertEqual(self.req("GET", "/api/build", headers=hh)[0], 200)
        st, _, body = self.req("POST", "/api/build", {"board": "pico2"}, hh)
        self.assertEqual(st, 202, body)
        jid = json.loads(body)["id"]
        del hh["X-RPC-Token"]
        self.assertEqual(self.req("GET", "/api/build/{}/image".format(jid), headers=hh)[0], 401,
                         "nor can an image be read without it")

    def test_busy_over_http(self):
        go = threading.Event()
        self.addCleanup(go.set)
        b, _, rec = self.serve("127.0.0.1")
        rec.gate = go
        self.assertEqual(self.req("POST", "/api/build", {"board": "pico2"})[0], 202)
        st, _, body = self.req("POST", "/api/build", {"board": "pico"})
        self.assertEqual(st, 409)
        self.assertIn("one at a time", json.loads(body)["error"])


class TheRealTable(unittest.TestCase):
    def test_read_from_a_checkout(self):
        repo = need_os_repo(self)
        t = buildapi.read_table(repo, py=sys.executable)
        self.assertIn("pico2", t["boards"])
        self.assertIn("sd", t["features"])
        self.assertIn("pico2", t["features"]["sd"]["boards"])
        self.assertEqual(buildapi.validate(t, {"board": "pico2", "without": ["sd"]}), ("pico2", [], ["sd"]))

    def test_the_desktop_app_reads_it_the_same_way(self):
        rs = os.path.join(support.ROOT, "desktop", "src-tauri", "src", "imagebuild.rs")
        with open(rs) as f:
            text = f.read()
        m = re.search(r'const FEATURES_PY: &str = r#"(.*?)"#;', text, re.S)
        self.assertTrue(m, "imagebuild.rs has FEATURES_PY")
        self.assertEqual(m.group(1), buildapi.FEATURES_PY)


if __name__ == "__main__":
    unittest.main()
