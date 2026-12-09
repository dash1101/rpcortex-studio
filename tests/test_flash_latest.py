"""`rpc flash latest`: the board's image from the latest release, checked against the
release's SHA-256 before anything is written. An ESP32-S3 gets the whole-flash
.factory.bin through esptool (backed up first), a Pico the .uf2 through BOOTSEL. The
release is a folder made here; esptool and the ports are replaced, so no board and no
network are needed."""
import hashlib
import json
import os
import shutil
import struct
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402
from support import mock  # noqa: E402
from rpctool import cli, esp, flash, transport  # noqa: E402
from rpctool.errors import DigestMismatch, RpcError  # noqa: E402
from rpctool.tui import firmware as fw  # noqa: E402
from test_esp import verb  # noqa: E402

CHIP_ID = """Chip type:          ESP32-S3 (QFN56) (revision v0.2)
MAC:                94:a9:90:31:0f:d0
"""
FLASH_ID = "Detected flash size: 16MB\n"
RAW = "https://raw.githubusercontent.com/dash1101/RPCortex/main/releases/"


def esp_image(chip=0x0009, full=True, size=0x9000):
    b = bytearray(size)
    b[0] = esp.IMAGE_MAGIC
    struct.pack_into("<H", b, 12, chip)
    if full:
        b[esp.PTABLE_AT:esp.PTABLE_AT + 2] = esp.PTABLE_MAGIC
    return bytes(b)


def uf2(family=0xE48BFF59):
    blocks = []
    for i in range(4):
        blk = struct.pack("<8I", 0x0A324655, 0x9E5D5157, 0x2000, 0x10000000 + i * 256, 256, i, 4, family)
        blocks.append(blk + b"\0" * 476 + struct.pack("<I", 0x0AB16F30))
    return b"".join(blocks)


def make_release(folder, factory, uf2_data, factory_sha=None, build=980):
    """latest.json, releases.json and the images, as tools/release.py writes them."""
    app = b"\xe9app"
    pk = [{"name": "esp32s3", "ver": "2.0.%d" % build, "arch": "xtensa",
           "desc": "RPCortex v2.0.%d-rc Vela II for esp32s3" % build,
           "url": RAW + "rpcortex-v2-esp32s3.bin", "size": len(app),
           "sha256": hashlib.sha256(app).hexdigest()},
          {"name": "pico2", "ver": "2.0.%d" % build, "arch": "armv8m",
           "desc": "RPCortex v2.0.%d-rc Vela II for pico2" % build,
           "url": RAW + "rpcortex-v2-pico2.bin", "size": 4, "sha256": "0" * 64}]
    assets = [{"board": "esp32s3", "kind": "bin", "file": "rpcortex-v2.0.%d-rc-esp32s3.bin" % build,
               "sha256": hashlib.sha256(app).hexdigest()},
              {"board": "esp32s3", "kind": "factory",
               "file": "rpcortex-v2.0.%d-rc-esp32s3.factory.bin" % build,
               "sha256": factory_sha or hashlib.sha256(factory).hexdigest(), "size": len(factory)},
              {"board": "pico2", "kind": "uf2", "file": "rpcortex-v2.0.%d-rc-pico2.uf2" % build,
               "sha256": hashlib.sha256(uf2_data).hexdigest()}]
    with open(os.path.join(folder, "latest.json"), "w") as f:
        json.dump({"packages": pk}, f)
    with open(os.path.join(folder, "releases.json"), "w") as f:
        json.dump({"releases": [{"build": build, "display": "v2.0.%d-rc" % build, "assets": assets}]}, f)
    for name, data in (("rpcortex-v2-esp32s3.bin", app), ("rpcortex-v2-esp32s3.factory.bin", factory),
                       ("rpcortex-v2-pico2.uf2", uf2_data)):
        with open(os.path.join(folder, name), "wb") as f:
            f.write(data)
    return pk


class Sources(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="rpctest-rel-")
        self.addCleanup(shutil.rmtree, self.d, True)
        self.factory = esp_image()
        self.pk = make_release(self.d, self.factory, uf2())
        with open(os.path.join(self.d, "releases.json")) as f:
            self.hist = json.load(f)

    def test_the_factory_image_sits_beside_the_app(self):
        url, sha = fw.factory_source(self.pk[0], self.hist)
        self.assertEqual(url, RAW + "rpcortex-v2-esp32s3.factory.bin")
        self.assertEqual(sha, hashlib.sha256(self.factory).hexdigest())

    def test_image_source_by_board(self):
        self.assertEqual(fw.image_source(self.pk[0], self.hist)[2], "factory")
        url, sha, kind = fw.image_source(self.pk[1], self.hist)
        self.assertEqual((url, kind), (RAW + "rpcortex-v2-pico2.uf2", "uf2"))
        self.assertEqual(sha, hashlib.sha256(uf2()).hexdigest())

    def test_a_checksum_from_another_build_is_not_used(self):
        e = dict(self.pk[0], ver="2.0.999")
        self.assertIsNone(fw.factory_source(e, self.hist)[1])

    def test_esp_boards(self):
        self.assertTrue(fw.is_esp("esp32s3"))
        self.assertFalse(fw.is_esp("pico2_w"))
        self.assertFalse(fw.is_esp(None))

    def test_download_checks_the_digest_and_the_image(self):
        path = os.path.join(self.d, "rpcortex-v2-esp32s3.factory.bin")
        good = hashlib.sha256(self.factory).hexdigest()
        self.assertEqual(fw.download_factory(path, good), (self.factory, True))
        self.assertEqual(fw.download_factory(path, None), (self.factory, False))
        with self.assertRaises(DigestMismatch):
            fw.download_factory(path, "1" * 64)
        app = os.path.join(self.d, "app.bin")
        with open(app, "wb") as f:
            f.write(esp_image(full=False))
        with self.assertRaises(RpcError):
            fw.download_factory(app, None)


class EspTool(object):
    """esp.run's stand-in: answers chip-id and flash-id, keeps what write-flash was given."""

    def __init__(self):
        self.calls = []
        self.written = None

    def __call__(self, args, port, runner=None, quiet=False):
        self.calls.append((port, list(args)))
        v = verb(args)
        if v == "chip-id":
            return CHIP_ID
        if v == "flash-id":
            return FLASH_ID
        if "read-flash" in args:
            open(args[-1], "wb").close()
        if "write-flash" in args:
            with open(args[-1], "rb") as f:
                self.written = (args[-2], f.read())
        return ""

    def verbs(self):
        return [verb(a) for _p, a in self.calls]


class FlashLatestEsp(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="rpctest-rel-")
        self.addCleanup(shutil.rmtree, self.d, True)
        self.backups = tempfile.mkdtemp(prefix="rpctest-bk-")
        self.addCleanup(shutil.rmtree, self.backups, True)
        self.factory = esp_image()

    def run_rpc(self, argv, esp_ports=(), picos=()):
        out, err = support._Out(), support._Out()
        tool = EspTool()
        with support.no_real_ports(), \
                mock.patch.object(esp, "run", tool), \
                mock.patch.object(esp, "backup_dir", lambda: self.backups), \
                mock.patch.object(esp, "list_ports", lambda: list(esp_ports)), \
                mock.patch.object(transport, "list_candidates", lambda **kw: list(picos)), \
                mock.patch.object(sys, "stdout", out), mock.patch.object(sys, "stderr", err):
            rc = cli.main(argv)
        return rc, out.text(), err.text(), tool

    def test_writes_the_checked_image_at_zero_after_a_backup(self):
        make_release(self.d, self.factory, uf2())
        rc, out, err, tool = self.run_rpc(
            ["flash", "latest", "--releases", self.d, "--no-wait-port"],
            esp_ports=[("/dev/ttyESP", "esp32", "ESP32 (Espressif USB)")])
        self.assertEqual(rc, 0, err)
        self.assertEqual(tool.verbs(), ["chip-id", "flash-id", "read-flash", "write-flash"])
        self.assertEqual(tool.written, ("0x0", self.factory))
        self.assertTrue(all(p == "/dev/ttyESP" for p, _a in tool.calls))
        self.assertIn("matches the release's SHA-256", err)
        self.assertIn("v2.0.980-rc", out)
        self.assertIn("files are kept", out)

    def test_a_named_port_and_board(self):
        make_release(self.d, self.factory, uf2())
        rc, out, err, tool = self.run_rpc(
            ["-p", "/dev/ttyESP", "flash", "latest", "--board", "esp32s3", "--releases", self.d,
             "--no-wait-port", "--no-backup"])
        self.assertEqual(rc, 0, err)
        self.assertEqual(tool.verbs(), ["chip-id", "flash-id", "write-flash"])

    def test_a_named_esp_port_is_known_without_board(self):
        make_release(self.d, self.factory, uf2())
        rc, out, err, tool = self.run_rpc(
            ["-p", "/dev/ttyESP", "flash", "latest", "--releases", self.d, "--no-wait-port"],
            esp_ports=[("/dev/ttyESP", "maybe", "USB serial, CH343")])
        self.assertEqual(rc, 0, err)
        self.assertEqual(tool.written[0], "0x0")

    def test_a_wrong_checksum_writes_nothing(self):
        make_release(self.d, self.factory, uf2(), factory_sha="1" * 64)
        rc, out, err, tool = self.run_rpc(
            ["flash", "latest", "--releases", self.d, "--no-wait-port"],
            esp_ports=[("/dev/ttyESP", "esp32", "ESP32 (Espressif USB)")])
        self.assertEqual(rc, 1)
        self.assertIn("does not match", err)
        self.assertEqual(tool.calls, [], "esptool was not even started")

    def test_an_image_for_another_chip_writes_nothing(self):
        other = esp_image(chip=0x0005)                    # an ESP32-C3's
        make_release(self.d, other, uf2())
        rc, out, err, tool = self.run_rpc(
            ["flash", "latest", "--releases", self.d, "--no-wait-port"],
            esp_ports=[("/dev/ttyESP", "esp32", "ESP32 (Espressif USB)")])
        self.assertEqual(rc, 1)
        self.assertIn("ESP32-C3", err)
        self.assertIsNone(tool.written)

    def test_no_published_checksum_is_said_plainly(self):
        make_release(self.d, self.factory, uf2())
        with open(os.path.join(self.d, "releases.json"), "w") as f:
            json.dump({"releases": []}, f)
        rc, out, err, tool = self.run_rpc(
            ["flash", "latest", "--releases", self.d, "--no-wait-port"],
            esp_ports=[("/dev/ttyESP", "esp32", "ESP32 (Espressif USB)")])
        self.assertEqual(rc, 0, err)
        self.assertIn("publishes no SHA-256", err)

    def test_a_pico_and_an_esp32_together_need_a_choice(self):
        make_release(self.d, self.factory, uf2())
        pico = transport.PortInfo("/dev/ttyACM9", "", 0x2E8A, 0x0011, "Nova Labs", "RPCortex", "")
        rc, out, err, tool = self.run_rpc(
            ["flash", "latest", "--releases", self.d, "--no-wait-port"],
            esp_ports=[("/dev/ttyESP", "esp32", "x")], picos=[pico])
        self.assertEqual(rc, 1)
        self.assertIn("--board", err)
        self.assertEqual(tool.calls, [])

    def test_no_release_for_the_board(self):
        make_release(self.d, self.factory, uf2())
        with open(os.path.join(self.d, "latest.json"), "w") as f:
            json.dump({"packages": []}, f)
        rc, out, err, tool = self.run_rpc(
            ["flash", "latest", "--releases", self.d, "--no-wait-port"],
            esp_ports=[("/dev/ttyESP", "esp32", "x")])
        self.assertEqual(rc, 1)
        self.assertIn("no image for the esp32s3", err)

    def test_esp_flash_with_no_file_is_the_latest(self):
        make_release(self.d, self.factory, uf2())
        rc, out, err, tool = self.run_rpc(
            ["esp", "flash", "--releases", self.d, "--no-wait-port"],
            esp_ports=[("/dev/ttyESP", "esp32", "x")])
        self.assertEqual(tool.written, ("0x0", self.factory), err)


class AfterEspFlash(unittest.TestCase):
    def test_waits_for_the_port_to_come_back(self):
        seen = []
        exists = iter([False, False, True])

        class A(object):
            no_wait_port = False
        out = support._Out()
        with mock.patch.object(os.path, "exists", lambda p: next(exists)), \
                mock.patch.object(sys, "stdout", out):
            rc = cli._after_esp_flash(None, A(), "/dev/ttyACM4", sleep=seen.append)
        self.assertEqual(rc, 0)
        self.assertIn("Back on /dev/ttyACM4", out.text())
        self.assertEqual(seen[0], 1.0)


class FlashLatestPico(unittest.TestCase):
    def test_the_uf2_goes_through_bootsel(self):
        d = tempfile.mkdtemp(prefix="rpctest-rel-")
        self.addCleanup(shutil.rmtree, d, True)
        data = uf2()
        make_release(d, esp_image(), data)
        drive = os.path.join(d, "RP2350")
        os.makedirs(drive)
        with open(os.path.join(drive, "INFO_UF2.TXT"), "w") as f:
            f.write("UF2 Bootloader v1.0\nModel: Raspberry Pi RP2350\nBoard-ID: RP2350\n")
        out, err = support._Out(), support._Out()
        with support.no_real_ports(), \
                mock.patch.object(flash, "find_drives", lambda: [drive]), \
                mock.patch.object(sys, "stdout", out), mock.patch.object(sys, "stderr", err):
            rc = cli.main(["flash", "latest", "--board", "pico2", "--releases", d,
                           "--no-wait-port", "--wait", "1"])
        self.assertEqual(rc, 0, err.text())
        with open(os.path.join(drive, "rpcortex-v2-pico2.uf2"), "rb") as f:
            self.assertEqual(f.read(), data)
        self.assertIn("matches the release's SHA-256", err.text())


if __name__ == "__main__":
    unittest.main()
