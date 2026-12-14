"""rpc image against the mock device: the live view, the plan, the build (a fake run), and
apply's order: both copies taken and read back before anything is written."""
import contextlib
import os
import shutil
import sys
import tempfile
import time
import unittest
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402
from support import mock  # noqa: E402
from tui_mock import TuiMock  # noqa: E402
from test_image import PICO_W, PICO2_W_OLD  # noqa: E402
from rpctool import backup, cli, esp, flash, imagecli, transport  # noqa: E402
from rpctool.util import quote  # noqa: E402

# A Pico 2 W's standard image, from firmware with the Firmware line.
PICO2_W = PICO2_W_OLD.replace(
    "  Image standard (pico2_w). Each feature's cost:\n",
    "  Image standard (pico2_w). Each feature's cost:\n"
    "  Firmware 1450 KB of a 1600 KB slot (150 KB free); files 1024 KB.\n").replace(
    "  The nobt image (v2.0.931) waits for 'sudo reboot'.\n", "")
PICO2_W_NODRV_AFTER = PICO2_W.replace("Image standard", "Image drv").replace(
    "drivers      out", "drivers      in ").replace("1450 KB of a 1600 KB slot (150 KB", "1458 KB of a 1600 KB slot (142 KB")


def make_uf2(board=None, family=0xE48BFF59):
    """A small UF2 image for the RP2350, carrying the board marker when given."""
    import struct
    payload = b"\0" * 64 + (("RPCORTEX-IMAGE board=%s " % board).encode() if board else b"") + b"\0" * 64
    blocks = []
    chunks = [payload[i:i + 256] for i in range(0, len(payload), 256)]
    for n, c in enumerate(chunks):
        b = struct.pack("<IIIIIIII", 0x0A324655, 0x9E5D5157, 0x2000, 0x10000000 + 256 * n, len(c), n,
                        len(chunks), family)
        b += c + b"\0" * (476 - len(c)) + struct.pack("<I", 0x0AB16F30)
        blocks.append(b)
    return b"".join(blocks)


class ImageCase(unittest.TestCase):
    env = {"RPC_PASSWORD": "rootpw"}

    def setUp(self):
        self.dev = TuiMock().start()
        self.addCleanup(self.dev.shutdown)
        self.dev.features_text = PICO2_W
        self.tmp = tempfile.mkdtemp(prefix="rpctest-image-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.events = []

    def rpc(self, *argv, **kw):
        """`rpc <argv>` on the mock, with the patches in kw["patches"] applied over the
        ones that keep a test away from real hardware."""
        out, errs = support._Out(), support._Out()
        with support.no_real_ports():
            os.environ.update(self.env)
            with contextlib.ExitStack() as st:
                st.enter_context(mock.patch.object(sys, "stdout", out))
                st.enter_context(mock.patch.object(sys, "stderr", errs))
                st.enter_context(mock.patch.object(transport, "open_serial",
                                                   lambda path, baud=115200: self.dev.open()))
                for p in kw.get("patches", []):
                    st.enter_context(p)
                rc = cli.main(["--port", "mock"] + list(argv), timing=support.fast())
        time.sleep(0.05)
        return rc, out.text(), errs.text()


class Show(ImageCase):
    def test_the_live_view(self):
        self.dev.features_text = PICO_W
        rc, out, err = self.rpc("image", "show")
        self.assertEqual(rc, 0, err)
        self.assertIn("Image noble-bta-drv-big on the pico_w", out)
        self.assertIn("firmware  [################..............]  867 KB of a 1664 KB slot, 797 KB free", out)
        self.assertIn("files     [", out)
        rows = [ln.split()[0] for ln in out.splitlines() if ln.startswith("  ") and len(ln.split()) > 2
                and ln.split()[1] in ("in", "out")]
        self.assertEqual(rows[:3], ["wifi", "bluetooth", "ssh"], "largest first")
        self.assertIn("Add-on drivers (too big here)", out)
        self.assertIn("Modules", out)
        self.assertIn("measured at build 931 (4ae6f8d4)", out)
        self.assertNotIn("\x1b[", out)

    def test_older_firmware_and_none(self):
        self.dev.features_text = PICO2_W_OLD
        rc, out, err = self.rpc("image", "show")
        self.assertEqual(rc, 0, err)
        self.assertIn("does not say how big it is", out)
        self.assertIn("The nobt image (v2.0.931) is waiting for a restart", out)
        self.dev.features_text = None
        rc, out, err = self.rpc("image", "show")
        self.assertEqual(rc, 1)
        self.assertIn("no 'features' command", err)

    def test_watch_and_json(self):
        rc, out, err = self.rpc("image", "show", "--watch", "0.01", "--count", "2")
        self.assertEqual(rc, 0, err)
        self.assertEqual(out.count("Image standard on the pico2_w"), 2)
        rc, out, err = self.rpc("image", "show", "--json")
        self.assertIn('"firmware_kb": 1450', out)


class Plan(ImageCase):
    def test_plan(self):
        rc, out, err = self.rpc("image", "plan", "--without", "bluetooth", "--with", "drivers")
        self.assertEqual(rc, 0, err)
        self.assertIn("adds      drivers", out)
        self.assertIn("removes   bluetooth (and what needs it: blelink, btclassic, btaudio)", out)
        self.assertIn("about 1318 KB of a 1600 KB slot (now 1450 KB, -132 KB)", out)
        self.assertIn("rpc image build --source path/to/RPCortex --board pico2_w --with drivers "
                      "--without bluetooth", out)
        self.assertIn("estimate", out)

    def test_over_the_slot_fails(self):
        self.dev.features_text = PICO_W
        rc, out, err = self.rpc("image", "plan", "--without", "bigslot")
        self.assertEqual(rc, 1)
        self.assertIn("DOES NOT FIT", out)


class Build(ImageCase):
    def source(self):
        src = os.path.join(self.tmp, "RPCortex")
        os.makedirs(os.path.join(src, "tools"))
        open(os.path.join(src, "tools", "release.py"), "w").close()
        return src

    def test_runs_release_py_and_finds_the_image(self):
        src = self.source()
        ran = []

        def fake(cmd, cwd, emit):
            ran.append((cmd, cwd))
            lines = ["Building: ./build.sh pico2_w --with drivers",
                     "  out/rpcortex-v2-pico2_w-drv.uf2       1460 KB  sha256 0123...",
                     "", "Not published."]
            for ln in lines:
                emit(ln)
            return 0, lines
        rc, out, err = self.rpc("image", "build", "--source", src, "--with", "drivers",
                                patches=[mock.patch.object(imagecli, "run_streaming", fake)])
        self.assertEqual(rc, 0, err)
        cmd, cwd = ran[0]
        self.assertEqual(cwd, src)
        self.assertEqual(cmd[1:], [os.path.join(src, "tools", "release.py"), "image", "pico2_w", "--with", "drivers"],
                         "the board is the one plugged in")
        want = os.path.join(src, "out", "rpcortex-v2-pico2_w-drv.uf2")
        self.assertIn("Built " + want, out)
        self.assertIn("rpc image apply " + quote(want), out)

    def test_a_failed_build_and_bad_arguments(self):
        src = self.source()
        rc, out, err = self.rpc("image", "build", "--source", src, "--board", "pico", "--with", "x",
                                patches=[mock.patch.object(imagecli, "run_streaming",
                                                           lambda c, d, e: (1, ["release.py image: no feature"]))])
        self.assertEqual(rc, 1)
        self.assertIn("did not make an image", err)
        rc, out, err = self.rpc("image", "build", "--source", self.tmp, "--board", "pico")
        self.assertEqual(rc, 1)
        self.assertIn("tools/release.py", err)
        rc, out, err = self.rpc("image", "build", "--source", src, "--board", "pico", "--with", "a;rm")
        self.assertEqual(rc, 1)
        self.assertIn("not a board or feature name", err)

    def test_run_streaming_for_real(self):
        got = []
        rc, lines = imagecli.run_streaming([sys.executable, "-c", "print('one'); print('two')"],
                                           self.tmp, got.append)
        self.assertEqual((rc, lines, got), (0, ["one", "two"], ["one", "two"]))


class Apply(ImageCase):
    """The order apply works in, with picotool and the BOOTSEL reset recorded, not run."""

    def setUp(self):
        super(Apply, self).setUp()
        self.uf2 = os.path.join(self.tmp, "rpcortex-v2-pico2_w-drv.uf2")
        with open(self.uf2, "wb") as f:
            f.write(make_uf2("pico2_w"))
        self.backups = os.path.join(self.tmp, "backups")

    def patches(self, backup_fails=False, save_fails=False, picotool=True, lose_package=False):
        ev = self.events
        real_backup = backup.backup

        def bk(dev, dest, *a, **k):
            ev.append("backup")
            if backup_fails:
                raise backup.RpcError("the link dropped")
            return real_backup(dev, dest, *a, **k)

        def save(path, serial=None, **k):
            ev.append(("save", serial))
            if save_fails == "short":
                with open(path, "wb") as f:
                    f.write(b"\xff" * 4096)
                return True
            if save_fails:
                raise flash.RpcError("picotool save failed (see above)")
            with open(path, "wb") as f:
                f.truncate(imagecli.MIN_FLASH)
            return True

        def load(path, serial=None, **k):
            ev.append(("load", serial))
            self.dev.features_text = PICO2_W_NODRV_AFTER
            if lose_package:
                self.dev.fs.files.pop("/os/pkg/greet.app", None)
                self.dev.installed.pop("greet", None)
            return True

        return [
            mock.patch.object(backup, "backup", bk),
            mock.patch.object(cli, "_usb_serial", lambda port: "E6625C05E7"),
            mock.patch.object(transport, "touch_1200", lambda port: ev.append("touch")),
            mock.patch.object(imagecli, "wait_bootsel", lambda t: ev.append("bootsel") or True),
            mock.patch.object(imagecli, "have_picotool", lambda: picotool),
            mock.patch.object(flash, "picotool_save", save),
            mock.patch.object(flash, "picotool_load", load),
            mock.patch.object(flash, "picotool_reboot", lambda serial=None, **k: ev.append("reboot") or True),
            mock.patch.object(cli, "_after_flash", lambda ctx, a, serial=None: ev.append("after_flash")),
            mock.patch.object(imagecli, "_find_console", lambda serial: "mock"),
        ]

    def apply(self, *extra, **kw):
        return self.rpc("image", "apply", self.uf2, "--backup-dir", self.backups, *extra,
                        patches=self.patches(**kw))

    def test_backup_and_dump_come_before_any_write(self):
        rc, out, err = self.apply()
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.events, ["backup", "touch", "bootsel", ("save", "E6625C05E7"),
                                       ("load", "E6625C05E7"), "after_flash"])
        names = sorted(os.listdir(self.backups))
        self.assertEqual(len(names), 3, names)
        zipname = [n for n in names if n.endswith(".zip")][0]
        self.assertTrue(zipname.startswith("E6625C05E7-") and zipname.endswith("Z.zip"), zipname)
        z = zipfile.ZipFile(os.path.join(self.backups, zipname))
        self.assertIn("packages/greet.app", z.namelist())
        self.assertIn("system/os/registry.cfg", z.namelist())
        self.assertIn("files/home/root/notes.txt", z.namelist())
        self.assertIn("read back, every one matches its SHA-256", out)
        self.assertIn("sha256 ", out)
        sha = [n for n in names if n.endswith(".sha256")][0]
        with open(os.path.join(self.backups, sha)) as f:
            self.assertTrue(f.read().strip().endswith(sha[:-len(".sha256")]))
        # Afterwards: what changed, and the packages.
        self.assertIn("Now running the drv image (was standard)", out)
        self.assertIn("firmware  1450 KB -> 1458 KB (+8 KB)", out)
        self.assertIn("drivers      out -> in", out)
        self.assertIn("All 1 package from before are installed", out)
        self.assertIn("rpc restore " + quote(os.path.join(self.backups, zipname)), out)
        self.assertIn("picotool load " + quote(os.path.join(self.backups, zipname[:-4] + ".bin")) +
                      " --ser E6625C05E7  then  picotool reboot --ser E6625C05E7", out)

    def test_a_failed_backup_stops_it(self):
        rc, out, err = self.apply(backup_fails=True)
        self.assertEqual(rc, 1)
        self.assertEqual(self.events, ["backup"], "no reset, no copy, no write")
        self.assertIn("Nothing was written", err)

    def test_an_unreadable_file_is_a_failed_backup(self):
        self.env = {}                      # no password: the system files cannot be read
        rc, out, err = self.apply()
        self.assertEqual(rc, 1)
        self.assertEqual(self.events, ["backup"])
        self.assertIn("The backup failed", err)

    def test_force_goes_on_without_the_backup(self):
        rc, out, err = self.apply("--force", backup_fails=True)
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.events[0], "backup")
        self.assertIn(("load", "E6625C05E7"), self.events)

    def test_a_failed_dump_stops_it_and_restarts_the_board(self):
        rc, out, err = self.apply(save_fails=True)
        self.assertEqual(rc, 1)
        self.assertEqual(self.events, ["backup", "touch", "bootsel", ("save", "E6625C05E7"), "reboot"])
        self.assertIn("Nothing was written", err)

    def test_a_short_dump_counts_as_failed(self):
        rc, out, err = self.apply(save_fails="short")
        self.assertEqual(rc, 1)
        self.assertEqual(self.events, ["backup", "touch", "bootsel", ("save", "E6625C05E7"), "reboot"])
        self.assertIn("not a whole flash", err)

    def test_no_picotool_stops_before_the_reset(self):
        rc, out, err = self.apply(picotool=False)
        self.assertEqual(rc, 1)
        self.assertEqual(self.events, ["backup"])
        self.assertIn("--no-flash-dump", err)

    def test_a_missing_package_is_installed_again(self):
        rc, out, err = self.apply(lose_package=True)
        self.assertEqual(rc, 0, err)
        self.assertIn("Not installed any more: greet.app", out)
        self.assertIn("installed greet.app again from the backup", out)
        self.assertIn("greet", self.dev.installed)

    def test_another_boards_image_is_refused(self):
        with open(self.uf2, "wb") as f:
            f.write(make_uf2("pico2"))
        rc, out, err = self.apply()
        self.assertEqual(rc, 1)
        self.assertEqual(self.events, [])
        self.assertIn("is for a pico2, but the board on mock is a pico2_w", err)

    def test_a_waiting_switch_is_forgotten_first(self):
        self.dev.features_text = PICO2_W_OLD
        rc, out, err = self.apply()
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.dev.feature_cancels, 1)

    def test_no_flash_dump_uses_the_ordinary_flash(self):
        calls = []

        def flash_uf2(ctx, a, path, data, again=None):
            calls.append((path, a.no_reset, a.drive))
            self.events.append("flash_uf2")
            return 0
        rc, out, err = self.rpc("image", "apply", self.uf2, "--backup-dir", self.backups, "--no-flash-dump",
                                patches=self.patches() + [mock.patch.object(cli, "_flash_uf2", flash_uf2)])
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.events, ["backup", "flash_uf2"])
        self.assertIn("no copy of the whole flash was taken", out)


class ApplyEsp(ImageCase):
    """An ESP32-S3: the same copies first, the flash read with esptool, then the write."""

    def test_order(self):
        self.dev.board = "esp32s3"
        img = os.path.join(self.tmp, "rpcortex-v2-esp32s3.bin")
        with open(img, "wb") as f:
            f.write(b"\xe9" + b"\0" * 11 + b"\x09\x00" + b"\0" * 64)
        ev = self.events
        real_backup = backup.backup

        def esp_backup(port, dest=None, **k):
            ev.append(("esp backup", port))
            with open(dest, "wb") as f:
                f.write(b"\x00" * 1024)
            return dest
        patches = [
            mock.patch.object(backup, "backup", lambda *a, **k: ev.append("backup") or real_backup(*a, **k)),
            mock.patch.object(cli, "_esp_port", lambda a: "mock"),
            mock.patch.object(cli, "_stable_port", lambda p: p),
            mock.patch.object(esp, "backup", esp_backup),
            mock.patch.object(esp, "flash", lambda port, path, offset=None, no_backup=False, **k:
                              ev.append(("esp flash", no_backup))),
            mock.patch.object(cli, "_after_esp_flash", lambda ctx, a, port: ev.append("after")),
        ]
        rc, out, err = self.rpc("image", "apply", img, "--backup-dir", os.path.join(self.tmp, "b"),
                                patches=patches)
        self.assertEqual(rc, 0, err)
        self.assertEqual(ev, ["backup", ("esp backup", "mock"), ("esp flash", True), "after"])
        self.assertIn("rpc esp flash ", out)
        self.assertTrue(any(n.startswith("esp32s3-") for n in os.listdir(os.path.join(self.tmp, "b"))))


class Picotool(unittest.TestCase):
    def test_save_and_reboot_name_the_board(self):
        calls = []
        run = lambda c: calls.append(c) or 0  # noqa: E731
        which = lambda n: "/usr/bin/picotool"  # noqa: E731
        self.assertTrue(flash.picotool_save("x.bin", runner=run, which=which, serial="E66"))
        self.assertTrue(flash.picotool_reboot(runner=run, which=which, serial="E66"))
        self.assertEqual(calls, [["/usr/bin/picotool", "save", "--all", "--ser", "E66", "x.bin"],
                                 ["/usr/bin/picotool", "reboot", "--ser", "E66"]])
        self.assertFalse(flash.picotool_save("x.bin", which=lambda n: None))
        with self.assertRaises(flash.RpcError):
            flash.picotool_save("x.bin", runner=lambda c: 1, which=which)


if __name__ == "__main__":
    unittest.main()
