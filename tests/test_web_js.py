"""The browser tool's own tests (web/test/*.test.js), run under Deno or Node.

The tool's protocol client, version comparison, update and package flows, and the
network bridge are JavaScript, so they are tested where they run. A machine with
neither runtime skips them and says so: a skipped test is not a passed one.
"""
import os
import shutil
import subprocess
import unittest

WEB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web")


def runtime():
    if shutil.which("deno"):
        return ["deno", "run", "--allow-net=127.0.0.1"]
    if shutil.which("node"):
        return ["node"]
    return None


class WebTools(unittest.TestCase):
    def test_every_file(self):
        run = runtime()
        if not run:
            self.skipTest("no deno or node on PATH")
        tests = sorted(f for f in os.listdir(os.path.join(WEB, "test")) if f.endswith(".test.js"))
        self.assertTrue(tests, "no web tests found")
        for t in tests:
            with self.subTest(file=t):
                p = subprocess.run(run + [os.path.join("test", t)], cwd=WEB, capture_output=True,
                                   text=True, timeout=300)
                self.assertEqual(p.returncode, 0, "%s failed:\n%s%s" % (t, p.stdout[-2000:], p.stderr[-2000:]))


if __name__ == "__main__":
    unittest.main()
