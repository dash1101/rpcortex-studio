"""The browser tool's copy of the image logic (web/js/image.js) against rpctool/image.py:
the same feature table, the same plans, and a backup zip the command-line tool restores."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402
from support import run_cli  # noqa: E402
from mockdev import MockDevice  # noqa: E402
from test_image import PICO_W, PICO2_W_OLD  # noqa: E402
from rpctool import backup, image  # noqa: E402

WEB = os.path.join(support.ROOT, "web")


def deno_eval(code):
    deno = shutil.which("deno")
    if not deno:
        raise unittest.SkipTest("no deno on PATH")
    p = subprocess.run([deno, "eval", "--ext=js", code], cwd=WEB, capture_output=True, text=True, timeout=120)
    if p.returncode != 0:
        raise AssertionError("deno failed:\n" + p.stdout[-2000:] + p.stderr[-2000:])
    return p.stdout


CASES = [((), ()), (("drivers",), ()), ((), ("wifi",)), (("audio",), ("blelink",)), ((), ("big",)),
         (("peripherals", "top"), ()), (("warp",), ()), (("blelink",), ("bluetooth",)), (("ssh",), ("ssh",)),
         (("scan",), ("drivers",)), ((), ("btaudio",)), ((), ("bluetooth",)), (("bluetooth",), ("ssh",)),
         (("ui",), ()), ((), ("phylaxui",)), (("maps",), ("phylaxui",)), ((), ("talk",))]


class SameAsPython(unittest.TestCase):
    def test_tables(self):
        got = json.loads(deno_eval("import * as I from './js/image.js'; console.log(JSON.stringify("
                                   "{f: I.FEATURES, m: I.MODULES}))"))
        self.assertEqual(got["f"], json.loads(json.dumps(image.FEATURES)))
        self.assertEqual(got["m"], json.loads(json.dumps(image.MODULES)))

    def test_plans(self):
        nobt = PICO2_W_OLD
        for n in ("bluetooth", "blelink", "btclassic", "btaudio"):
            nobt = nobt.replace("  {:<12} in ".format(n), "  {:<12} out".format(n))
        # The D2's `features`: a Pico 2 W's rows and its own three.
        row = "  {:<12} in    100 KB   5 KB  {}\n"
        d2 = PICO2_W_OLD.replace("(pico2_w)", "(phylax_d2)").rstrip("\n") + "\n" + "".join(
            row.format(n, n) for n in ("phylaxui", "maps", "messages"))
        for text in (PICO_W, PICO2_W_OLD, nobt, d2):
            code = ("import * as I from './js/image.js'; const s = I.parseFeatures({}); "
                    "console.log(JSON.stringify({{snap: s, plans: {}.map(([w, wo]) => I.plan(s, w, wo))}}))"
                    .format(json.dumps(text), json.dumps([list(map(list, c)) for c in CASES])))
            got = json.loads(deno_eval(code))
            snap = image.parse_features(text)
            self.assertEqual(got["snap"], json.loads(json.dumps(snap)))
            for (w, wo), js in zip(CASES, got["plans"]):
                with self.subTest(board=snap["board"], w=w, wo=wo):
                    self.assertEqual(js, json.loads(json.dumps(image.plan(snap, w, wo))))


class BackupFromTheBrowser(unittest.TestCase):
    def test_rpc_restore_takes_it(self):
        tmp = tempfile.mkdtemp(prefix="rpctest-jszip-")
        self.addCleanup(shutil.rmtree, tmp, True)
        dest = os.path.join(tmp, "from-browser.zip")
        deno_eval(
            "import { enterLink } from './js/link.js'; import { backupBoard } from './js/image.js';"
            "import { MockDevice } from './js/mockdev.js';"
            "const dev = new MockDevice().start();"
            "const { link } = await enterLink(dev.stream(), { timing: { settle: 40, enter: 1500, request: 2000,"
            " transfer: 2000, abort: 2000, bye: 400 } });"
            "link.sudoPassword = () => Promise.resolve('rootpw');"
            "const b = await backupBoard(link); await Deno.writeFile(" + json.dumps(dest) + ", b.data);"
            "await link.bye(); dev.stop(); Deno.exit(0);")
        n, problems = image.verify_backup(dest)
        self.assertEqual(problems, [])
        self.assertGreater(n, 3)
        self.assertEqual(image.backup_packages(dest), ["greet.app"])
        self.assertIn("/os/users.cfg", backup.system_paths(dest))
        fresh = MockDevice().start()
        self.addCleanup(fresh.shutdown)
        rc, out, err = run_cli(fresh, ["restore", "--dry-run", dest], env={"RPC_PASSWORD": "rootpw"})
        self.assertEqual(rc, 0, err)
        self.assertIn("would put /home/root/notes.txt", err)
        self.assertIn("would install greet.app", err)
        self.assertIn("would replace /os/registry.cfg", err)


if __name__ == "__main__":
    unittest.main()
