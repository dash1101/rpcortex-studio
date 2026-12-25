"""ESP32 support (rpctool/esp.py): what an image is, where it goes, and the order of
things when one is written: identify, refuse a mismatch, back up, then write. esptool
is replaced by a recorder, so no board is needed."""
import io
import os
import struct
import sys
import tempfile
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402,F401
from rpctool import esp  # noqa: E402
from rpctool.errors import RpcError  # noqa: E402

CHIP_ID = """Chip type:          ESP32-S3 (QFN56) (revision v0.2)
Features:           Wi-Fi, BT 5 (LE), Dual Core + LP Core, 240MHz, Embedded PSRAM 8MB (AP_3v3)
Crystal frequency:  40MHz
MAC:                94:a9:90:31:0f:d0
"""
FLASH_ID = "Manufacturer: 5e\nDevice: 4018\nDetected flash size: 16MB\n"


def image(chip=0x0009, full=True, size=0x9000):
    b = bytearray(size)
    b[0] = esp.IMAGE_MAGIC
    struct.pack_into("<H", b, 12, chip)
    if full:
        b[esp.PTABLE_AT:esp.PTABLE_AT + 2] = esp.PTABLE_MAGIC
    return bytes(b)


def verb(args):
    """The esptool command in a list of arguments, past the options before it."""
    i = 0
    while i < len(args) and args[i].startswith("--"):
        i += 2
    return args[i] if i < len(args) else None


class Recorder:
    def __init__(self):
        self.calls = []

    def __call__(self, cmd, **kw):
        args = cmd[cmd.index("--port") + 2:]
        self.calls.append(args)
        text = CHIP_ID if verb(args) == "chip-id" else FLASH_ID if verb(args) == "flash-id" else ""
        if "read-flash" in args:
            open(args[-1], "wb").close()
        return SimpleNamespace(returncode=0, stdout=text, stderr="")


class Images(unittest.TestCase):
    def test_a_merged_image_goes_at_zero(self):
        info = esp.image_info(image())
        self.assertEqual(info, {"chip": "ESP32-S3", "full": True})
        self.assertEqual(esp.default_offset(info), 0)

    def test_an_app_alone_is_not_given_a_guessed_offset(self):
        self.assertIsNone(esp.default_offset(esp.image_info(image(full=False))))

    def test_a_uf2_is_not_an_esp_image(self):
        self.assertIsNone(esp.image_info(b"UF2\n" + b"\0" * 600))

    def test_usb_ids(self):
        self.assertEqual(esp.classify(0x303A, 0x1001), "esp32")
        self.assertEqual(esp.classify(0x1A86, 0x55D3), "maybe")
        self.assertIsNone(esp.classify(0x2E8A, 0x0011))

    def test_identity_and_sizes(self):
        info = esp.parse_identity(CHIP_ID + FLASH_ID)
        self.assertTrue(info["chip"].startswith("ESP32-S3"))
        self.assertEqual(esp.flash_bytes(info["flash"]), 16 << 20)
        self.assertIn("94a990310fd0", esp.backup_name(info))


class Finding(unittest.TestCase):
    def test_a_standalone_program_runs_its_own_esptool(self):
        from unittest import mock
        fake = SimpleNamespace(calls=[])
        fake._main = lambda: fake.calls.append(list(sys.argv))
        with mock.patch("shutil.which", lambda n: None), \
                mock.patch.dict(sys.modules, {"esptool": fake}), \
                mock.patch.object(sys, "frozen", True, create=True), \
                mock.patch.object(sys, "argv", list(sys.argv)):
            self.assertEqual(esp.esptool_cmd(), [sys.executable, "--run-esptool"])
            import studio
            self.assertEqual(studio.run(["--run-esptool", "--port", "/dev/x", "chip-id"]), 0)
        self.assertEqual(fake.calls, [["esptool", "--port", "/dev/x", "chip-id"]])

    def test_otherwise_the_module(self):
        from unittest import mock
        with mock.patch("shutil.which", lambda n: None), \
                mock.patch.dict(sys.modules, {"esptool": SimpleNamespace()}):
            self.assertEqual(esp.esptool_cmd(), [sys.executable, "-m", "esptool"])


class Writing(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.old = esp.backup_dir
        esp.backup_dir = lambda: self.home.name
        self.cmd = esp.esptool_cmd
        esp.esptool_cmd = lambda: ["esptool"]
        self.img = os.path.join(self.home.name, "fw.img")

    def tearDown(self):
        esp.backup_dir = self.old
        esp.esptool_cmd = self.cmd
        self.home.cleanup()

    def test_the_board_is_backed_up_before_anything_is_written(self):
        open(self.img, "wb").write(image())
        rec = Recorder()
        esp.flash("/dev/x", self.img, runner=rec, out=io.StringIO())
        verbs = [verb(c) for c in rec.calls]
        self.assertEqual(verbs, ["chip-id", "flash-id", "read-flash", "write-flash"])
        self.assertEqual(rec.calls[2][-2], hex(16 << 20))
        self.assertEqual(rec.calls[3][-2:], ["0x0", self.img])

    def test_an_s3_is_left_running_not_in_download_mode(self):
        # Over its own USB port, esptool's hard reset leaves an S3 waiting in the
        # boot ROM; every run after the chip is known ends in a watchdog reset.
        open(self.img, "wb").write(image())
        rec = Recorder()
        esp.flash("/dev/x", self.img, runner=rec, out=io.StringIO())
        self.assertEqual(rec.calls[0], ["chip-id"])
        for c in rec.calls[1:]:
            self.assertEqual(c[:2], ["--after", "watchdog-reset"], c)
        self.assertEqual(esp.after_args({"chip": "ESP32-C3 (QFN32)"}), [])

    def test_an_existing_backup_is_not_taken_again(self):
        open(os.path.join(self.home.name, "esp32-s3-94a990310fd0-x.bin"), "wb").close()
        open(self.img, "wb").write(image())
        rec = Recorder()
        esp.flash("/dev/x", self.img, runner=rec, out=io.StringIO())
        self.assertNotIn("read-flash", sum(rec.calls, []))

    def test_an_image_for_another_chip_is_refused_before_writing(self):
        open(self.img, "wb").write(image(chip=0x0005))          # ESP32-C3
        rec = Recorder()
        with self.assertRaises(RpcError) as c:
            esp.flash("/dev/x", self.img, runner=rec, out=io.StringIO())
        self.assertIn("ESP32-C3", str(c.exception))
        self.assertFalse(any("write-flash" in x for x in rec.calls))

    def test_an_app_image_needs_an_offset(self):
        open(self.img, "wb").write(image(full=False))
        with self.assertRaises(RpcError):
            esp.flash("/dev/x", self.img, runner=Recorder(), out=io.StringIO())
        rec = Recorder()
        esp.flash("/dev/x", self.img, offset=0x10000, no_backup=True, runner=rec, out=io.StringIO())
        self.assertEqual(rec.calls[-1][-2], "0x10000")


class PortComingBack(unittest.TestCase):
    """esptool resets an ESP32-S3 and its USB port drops off for a moment: the next run
    must not give up on a port that is about to be there."""

    def setUp(self):
        self.cmd = esp.esptool_cmd
        esp.esptool_cmd = lambda: ["esptool"]

    def tearDown(self):
        esp.esptool_cmd = self.cmd

    def runner(self, results):
        calls = []

        def run(cmd, **kw):
            calls.append(cmd)
            rc, text = results[min(len(calls), len(results)) - 1]
            return SimpleNamespace(returncode=rc, stdout=text, stderr="")
        run.calls = calls
        return run

    def test_a_port_that_was_not_there_is_tried_again(self):
        r = self.runner([(2, "A fatal error occurred: Could not open /dev/x, the port is busy or doesn't exist."),
                         (0, "ok")])
        waits = []
        out = esp.run(["flash-id"], "/dev/x", runner=r, sleep=waits.append)
        self.assertEqual(out, "ok")
        self.assertEqual(len(r.calls), 2)
        self.assertTrue(waits)

    def test_it_does_not_try_forever(self):
        r = self.runner([(2, "Could not open /dev/x")])
        with self.assertRaises(RpcError):
            esp.run(["flash-id"], "/dev/x", runner=r, sleep=lambda s: None)
        self.assertEqual(len(r.calls), 4)

    def test_other_failures_are_not_retried(self):
        r = self.runner([(2, "A fatal error occurred: Failed to connect to ESP32-S3")])
        with self.assertRaises(RpcError):
            esp.run(["chip-id"], "/dev/x", runner=r, sleep=lambda s: None)
        self.assertEqual(len(r.calls), 1)

    @unittest.skipIf(os.name == "nt", "a COM port is not a file to look for")
    def test_a_real_run_waits_for_the_port(self):
        with tempfile.TemporaryDirectory() as d:
            port = os.path.join(d, "ttyACM9")
            slept = []

            def sleep(s):
                slept.append(s)
                if len(slept) == 3:
                    open(port, "w").close()          # it comes back after three polls
            self.assertTrue(esp.wait_for_port(port, seconds=30, sleep=sleep))
            self.assertEqual(len(slept), 3)
            self.assertFalse(esp.wait_for_port(os.path.join(d, "never"), seconds=0.0, sleep=lambda s: None))
        self.assertTrue(esp.wait_for_port("COM3"))     # not a /dev path: nothing to wait for


if __name__ == "__main__":
    unittest.main()
