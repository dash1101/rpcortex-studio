"""rpc image's logic (rpctool/image.py): reading `features` and `df`, and the planner."""
import hashlib
import importlib.util
import json
import os
import shutil
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402,F401
from rpctool import image  # noqa: E402

G, Y, C, R = "\x1b[32m", "\x1b[90m", "\x1b[36m", "\x1b[0m"

# A Pico W on a custom image, as firmware with the Firmware line prints it (colours on).
PICO_W = (
    "  Image " + C + "noble-bta-drv-big" + R + " (pico_w). Each feature's cost:\r\n"
    "  Firmware 867 KB of a 1664 KB slot (797 KB free); files 384 KB.\r\n"
    "                      flash    RAM\r\n"
    "  wifi         " + G + "in  " + R + "  451 KB  72 KB  Wi-Fi\r\n"
    "  bluetooth    " + G + "in  " + R + "  120 KB  14 KB  Bluetooth\r\n"
    "  blelink      " + Y + "out " + R + "   16 KB      -  Studio over Bluetooth\r\n"
    "  btclassic    " + G + "in  " + R + "   12 KB   5 KB  Bluetooth Classic\r\n"
    "  btaudio      " + G + "in  " + R + "   45 KB   3 KB  Bluetooth audio\r\n"
    "  ssh          " + G + "in  " + R + "   60 KB   8 KB  SSH\r\n"
    "  tunnel       " + Y + "out " + R + "    5 KB      -  Package networking\r\n"
    "  sd           " + G + "in  " + R + "   20 KB      -  microSD\r\n"
    "  peripherals  " + Y + "out " + R + "   14 KB      -  Add-on drivers (too big here)\r\n"
    "  tabs         " + Y + "out " + R + "   19 KB  -3 KB  Tabs\r\n"
    "  drivers      " + G + "in  " + R + "    8 KB      -  Drivers\r\n"
    "  bigslot      " + G + "in  " + R + "        -      -  Big firmware slot\r\n"
    "  devpkgs      " + Y + "out " + R + "        -      -  Development packages\r\n"
    "  top          " + Y + "out " + R + "        -      -  top (system) (module)\r\n"
    "  fetch        " + G + "in  " + R + "    9 KB   6 KB  fetch (system) (module)\r\n"
    "  " + Y + "Measured at build 931 (4ae6f8d4); a figure includes what needs it." + R + "\r\n")

# A Pico 2 W on its standard image, from firmware before the Firmware line.
PICO2_W_OLD = """  Image standard (pico2_w). Each feature's cost:
                      flash    RAM
  wifi         in    480 KB  80 KB  Wi-Fi
  bluetooth    in    140 KB  19 KB  Bluetooth
  blelink      in     16 KB      -  Studio over Bluetooth
  btclassic    in     50 KB   5 KB  Bluetooth Classic
  btaudio      in     40 KB      -  Bluetooth audio
  ssh          in     62 KB   9 KB  SSH
  tunnel       in      5 KB      -  Package networking
  sd           in     21 KB      -  microSD
  peripherals  in     30 KB      -  Add-on drivers
  tabs         in     19 KB   2 KB  Tabs
  drivers      out     8 KB      -  Drivers (too big here)
  devpkgs      out       -      -  Development packages
  Measured at no build; a figure includes what needs it.
  The nobt image (v2.0.931) waits for 'sudo reboot'.
"""

DF = "\x1b[36mFilesystem\x1b[0m\n  Total : 384 KB\n  Used  : 120 KB  (31%)\n  Free  : 264 KB\n"


class Parse(unittest.TestCase):
    def test_new_firmware_with_colours(self):
        s = image.parse_features(PICO_W)
        self.assertEqual(s["board"], "pico_w")
        self.assertEqual(s["variant"], "noble-bta-drv-big")
        self.assertEqual((s["firmware_kb"], s["slot_kb"], s["slot_free_kb"], s["files_kb"]),
                         (867, 1664, 797, 384))
        self.assertEqual(s["measured"], "build 931 (4ae6f8d4)")
        self.assertIsNone(s["pending"])
        names = [r["name"] for r in s["features"]]
        self.assertEqual(names[:3], ["wifi", "bluetooth", "blelink"])
        self.assertEqual(len(s["features"]), 13)
        wifi = s["features"][0]
        self.assertEqual(wifi, {"name": "wifi", "in": True, "flash_kb": 451, "ram_kb": 72,
                                "title": "Wi-Fi", "too_big": False, "module": False})
        rows = {r["name"]: r for r in s["features"]}
        self.assertFalse(rows["blelink"]["in"])
        self.assertTrue(rows["peripherals"]["too_big"])
        self.assertEqual(rows["peripherals"]["title"], "Add-on drivers")
        self.assertEqual(rows["tabs"]["ram_kb"], -3)
        self.assertIsNone(rows["bigslot"]["flash_kb"])
        mods = {r["name"]: r for r in s["modules"]}
        self.assertEqual(set(mods), {"top", "fetch"})
        self.assertEqual(mods["top"]["title"], "top (system)")
        self.assertTrue(mods["top"]["module"])
        self.assertTrue(mods["fetch"]["in"])

    def test_old_firmware_without_the_firmware_line(self):
        s = image.parse_features(PICO2_W_OLD)
        self.assertEqual((s["board"], s["variant"]), ("pico2_w", "standard"))
        self.assertIsNone(s["firmware_kb"])
        self.assertIsNone(s["slot_kb"])
        self.assertIsNone(s["measured"])
        self.assertEqual(s["pending"], {"variant": "nobt", "version": "v2.0.931"})
        self.assertEqual(len(s["features"]), 12)
        self.assertEqual(s["modules"], [])

    def test_no_features_command(self):
        self.assertIsNone(image.parse_features("'features' is not a command or executable file.\n"))
        self.assertIsNone(image.parse_features(""))

    def test_df(self):
        self.assertEqual(image.parse_df(DF), {"total_kb": 384, "used_kb": 120, "free_kb": 264, "percent": 31})
        self.assertEqual(image.parse_df("Total : 100 KB\nFree : 40 KB\n"),
                         {"total_kb": 100, "used_kb": 60, "free_kb": 40, "percent": 60})
        self.assertIsNone(image.parse_df("nothing"))

    def test_snapshot_and_sorting(self):
        s = image.snapshot(PICO_W, DF)
        self.assertEqual(s["fs"]["used_kb"], 120)
        order = [r["name"] for r in image.by_size(s["features"])]
        self.assertEqual(order[:3], ["wifi", "bluetooth", "ssh"])
        self.assertEqual(order[-2:], ["bigslot", "devpkgs"])

    def test_diff(self):
        a = image.parse_features(PICO_W)
        b = image.parse_features(PICO_W.replace("blelink      " + Y + "out ", "blelink      " + G + "in  ")
                                 .replace("867 KB", "883 KB"))
        d = image.diff(a, b)
        self.assertEqual(d["changed"], [("blelink", False, True)])
        self.assertEqual(d["firmware"], (867, 883))


class Plan(unittest.TestCase):
    def setUp(self):
        self.s = image.parse_features(PICO_W)

    def test_nothing_changes(self):
        p = image.plan(self.s)
        self.assertEqual((p["added"], p["removed"], p["delta_kb"], p["predicted_kb"]), ([], [], 0, 867))
        self.assertTrue(p["fits"])
        self.assertEqual(p["variant"], "noble-bta-drv-big", "the variant name is the board's own")
        self.assertIn("estimate", p["note"])

    def test_removing_wifi_counts_once_and_takes_what_needs_it(self):
        p = image.plan(self.s, without="wifi")
        self.assertEqual(p["removed"], ["wifi", "bluetooth", "btclassic", "btaudio", "ssh"])
        self.assertEqual(p["taken"], ["bluetooth", "btclassic", "btaudio", "ssh"])
        # wifi's figure holds Bluetooth, SSH and the Bluetooth link (standard on a Pico W),
        # but this image has no link already, so its 16 KB is not saved twice; Classic and
        # the audio are beyond the standard image, counted by the audio's figure.
        self.assertEqual(p["delta_kb"], -(451 - 16 + 45))
        self.assertEqual(p["predicted_kb"], 867 - 480)
        self.assertEqual(p["errors"], [])

    def test_a_change_to_an_image_that_is_not_the_standard_one(self):
        # The audio's figure holds Classic's; leaving out only the audio keeps Classic.
        p = image.plan(self.s, without="btaudio")
        self.assertEqual(p["removed"], ["btaudio"])
        self.assertEqual(p["delta_kb"], -(45 - 12))
        # A nobt Pico 2 W: Wi-Fi's figure holds Bluetooth's, which is already gone.
        nobt = PICO2_W_OLD
        for n in ("bluetooth", "blelink", "btclassic", "btaudio"):
            nobt = nobt.replace("  {:<12} in ".format(n), "  {:<12} out".format(n))
        s = image.parse_features(nobt)
        self.assertEqual(image.variant("pico2_w", [r["name"] for r in s["features"] if r["in"]]), "nobt")
        p = image.plan(s, without="wifi")
        self.assertEqual(p["delta_kb"], -(480 - 140))

    def test_adding_brings_what_it_needs(self):
        p = image.plan(image.parse_features(PICO2_W_OLD), without="btclassic")
        self.assertEqual(p["removed"], ["btclassic", "btaudio"])
        self.assertEqual(p["delta_kb"], -50, "the audio goes inside Classic's figure")
        self.assertIsNone(p["predicted_kb"])
        self.assertIsNone(p["fits"])
        self.assertTrue(any("only the change" in w for w in p["warnings"]))
        s = image.parse_features(PICO_W.replace("btclassic    " + G + "in  ", "btclassic    " + Y + "out ")
                                 .replace("btaudio      " + G + "in  ", "btaudio      " + Y + "out "))
        p = image.plan(s, with_="audio")
        self.assertEqual(p["added"], ["btclassic", "btaudio"])
        self.assertEqual(p["brought"], ["btclassic"])
        self.assertEqual(p["delta_kb"], 45, "Classic is inside the audio's figure")

    def test_bigslot_moves_the_slot(self):
        p = image.plan(self.s, without="big")
        self.assertEqual(p["predicted_slot_kb"], 832)
        self.assertEqual(p["predicted_kb"], 867, "no figure for bigslot: the firmware is the same")
        self.assertFalse(p["fits"])
        self.assertTrue(any("would not fit the 832 KB slot (35 KB over)" in e for e in p["errors"]))
        self.assertTrue(any("No figure for bigslot" in w for w in p["warnings"]))

    def test_too_big_and_unknown_and_impossible(self):
        p = image.plan(self.s, with_="peripherals")
        self.assertEqual(p["predicted_kb"], 881)
        self.assertTrue(any("too big" in w for w in p["warnings"]))
        p = image.plan(self.s, with_="warp")
        self.assertTrue(any("no feature called 'warp'" in e for e in p["errors"]))
        p = image.plan(image.parse_features(PICO_W.replace("(pico_w)", "(pico)")), with_="ssh")
        self.assertTrue(any("cannot be built for the pico" in e for e in p["errors"]))
        p = image.plan(self.s, with_="ssh", without="ssh")
        self.assertTrue(any("both" in e for e in p["errors"]))
        p = image.plan(self.s, with_="blelink", without="bluetooth")
        self.assertTrue(any("blelink needs bluetooth" in e for e in p["errors"]))

    def test_modules_are_not_firmware(self):
        p = image.plan(self.s, with_="top")
        self.assertEqual(p["modules"], [("top", "add")])
        self.assertEqual(p["delta_kb"], 0)
        p = image.plan(self.s, with_="scan", without="drivers")
        self.assertTrue(any("scan module runs on drivers" in e for e in p["errors"]))

    def test_build_arguments_are_against_the_standard_image(self):
        p = image.plan(self.s)
        self.assertEqual((p["with_args"], p["without_args"]), (["btaudio", "drivers", "bigslot"], ["blelink"]))
        p = image.plan(self.s, without="wifi")
        self.assertEqual(p["without_args"], ["wifi"])
        self.assertEqual(p["variant"], "nowifi-drv-big")
        self.assertEqual(image.build_command("pico_w", ["drivers"], ["sd"], "src"),
                         "rpc image build --source src --board pico_w --with drivers --without sd")


class Built(unittest.TestCase):
    def test_finds_the_image(self):
        lines = ["Building: ./build.sh pico_w --with drivers",
                 "  out/rpcortex-v2-pico_w-drv.uf2                     820 KB  sha256 0123...",
                 "  out/rpcortex-v2-pico_w-drv.bin                     800 KB  sha256 4567...",
                 "", "Not published. Put it on a board with:  rpc flash x"]
        self.assertEqual(image.built_image(lines), "out/rpcortex-v2-pico_w-drv.uf2")
        self.assertEqual(image.built_image(["  out/rpcortex-v2-esp32s3-notabs.bin  1 KB"]),
                         "out/rpcortex-v2-esp32s3-notabs.bin")
        self.assertIsNone(image.built_image(["release.py image: the build failed"]))


class VerifyBackup(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="rpctest-img-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def make(self, tamper=False, missing=False):
        p = os.path.join(self.tmp, "b.zip")
        data = b"hello"
        man = {"format": 1, "files": [{"path": "/home/a.txt", "size": 5,
                                       "sha256": hashlib.sha256(data).hexdigest()}],
               "packages": [{"name": "greet.app", "size": 3, "sha256": hashlib.sha256(b"app").hexdigest()}]}
        with zipfile.ZipFile(p, "w") as z:
            z.writestr("rpc-backup.json", json.dumps(man))
            z.writestr("files/home/a.txt", b"HELLO" if tamper else data)
            if not missing:
                z.writestr("packages/greet.app", b"app")
        return p

    def test_good(self):
        self.assertEqual(image.verify_backup(self.make()), (2, []))
        self.assertEqual(image.backup_packages(self.make()), ["greet.app"])

    def test_tampered_and_missing(self):
        n, problems = image.verify_backup(self.make(tamper=True))
        self.assertIn("files/home/a.txt does not match its SHA-256", problems)
        n, problems = image.verify_backup(self.make(missing=True))
        self.assertIn("packages/greet.app is in the manifest but not in the zip", problems)

    def test_not_a_zip(self):
        p = os.path.join(self.tmp, "x.zip")
        with open(p, "wb") as f:
            f.write(b"nope")
        n, problems = image.verify_backup(p)
        self.assertEqual(n, 0)
        self.assertTrue(problems)


class PhylaxD2(unittest.TestCase):
    """The D2 has a Pico 2 W's features and three of its own, which no other board hears of."""
    OWN = ["phylaxui", "maps", "messages"]

    def snap(self, board):
        std = image.standard(board)
        return {"board": board, "firmware_kb": 1000, "slot_kb": 4096,
                "features": [{"name": n, "in": n in std, "flash_kb": 10, "ram_kb": 1, "title": n,
                              "too_big": False, "module": False}
                             for n in image.ORDER if board in image.CAN[n]]}

    def test_its_standard_image(self):
        # Its pins are not the add-on drivers', and Bluetooth input is not in its image yet.
        shared = [n for n in image.standard("pico2_w") if n != "peripherals"]
        self.assertEqual(image.standard("phylax_d2"), shared + self.OWN)
        p = image.plan(self.snap("phylax_d2"), without=("ui",))
        self.assertEqual((p["errors"], p["taken"], p["variant"]), ([], ["maps", "messages"], "noui"))
        self.assertEqual(p["without_args"], ["phylaxui"])

    def test_the_other_boards(self):
        for b in image.ALL_BOARDS:
            if b == "phylax_d2":
                continue
            self.assertFalse(set(self.OWN) & set(image.standard(b)))
            for name in self.OWN + ["ui", "map", "talk"]:
                with self.subTest(board=b, name=name):
                    e = image.plan(self.snap(b), with_=(name,))["errors"]
                    self.assertEqual(len(e), 1)
                    self.assertTrue(e[0].startswith("There is no feature called '{}'.".format(name)), e)
                    self.assertNotIn("phylaxui,", e[0])
                    self.assertTrue(e[0].endswith("devpkgs."), e)


class TheOsTable(unittest.TestCase):
    """The copy of the feature table here against the OS's own tools/features.py."""

    def load(self):
        repo = support.need_os_repo(self)
        path = os.path.join(repo, "tools", "features.py")
        was = sys.dont_write_bytecode
        sys.dont_write_bytecode = True     # nothing written into the OS checkout
        try:
            spec = importlib.util.spec_from_file_location("rpc_os_features", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
        finally:
            sys.dont_write_bytecode = was
        return mod

    def test_features_match(self):
        F = self.load()
        # Studio may know a board before the firmware it is tested against does: only that
        # board, and what no other board has, is left out of the comparison.
        known = set(F.ALL_BOARDS)
        self.assertEqual([n for n in image.ORDER if known & set(image.CAN[n])], [f.name for f in F.FEATURES])
        for f in F.FEATURES:
            with self.subTest(feature=f.name):
                self.assertEqual(image.TAG[f.name], f.tag)
                self.assertEqual(tuple(image.REQUIRES[f.name]), tuple(f.requires))
                self.assertEqual(set(image.CAN[f.name]) & known, set(f.boards))
                for a in f.aliases:
                    self.assertEqual(image.canonical(a), f.name)
        for b in F.ALL_BOARDS:
            with self.subTest(board=b):
                self.assertEqual(image.standard(b), F.standard(b))
        self.assertEqual([(m[0], m[1], tuple(m[2]), set(m[3]) & known, m[4]) for m in image.MODULES
                          if known & set(m[3])],
                         [(m.name, m.package, tuple(m.requires), set(m.boards), m.system) for m in F.MODULES])

    def test_variant_names_and_build_args_match(self):
        F = self.load()
        for b in F.ALL_BOARDS:
            can = [f.name for f in F.FEATURES if b in f.boards]
            for bits in range(1 << len(can)):
                chosen = [n for k, n in enumerate(can) if bits & (1 << k)]
                if any(r not in chosen for n in chosen for r in F.feature(n).requires):
                    continue
                self.assertEqual(image.variant(b, chosen), F.variant(b, chosen), (b, chosen))
                w, wo = image.build_args(b, chosen)
                self.assertEqual(F.resolve(b, w, wo)[0], [n for n in image.ORDER if n in chosen], (b, w, wo))


if __name__ == "__main__":
    unittest.main()
