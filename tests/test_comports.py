"""transport.comports while a USB device is half gone.

pyserial reads each port's USB details from sysfs one file at a time. A device
dropping off the bus part-way leaves a file missing and pyserial's whole list
fails (TypeError: int() of None). With several boards being flashed at once the
gap lasted longer than the quick retries, and an ESP32-S3's `rpc flash` stopped
with that TypeError while a Pico and a Pico 2 beside it went through BOOTSEL.
The list must come back without the broken device, not fail.
"""
import sys
import unittest
from unittest import mock

import support  # noqa: F401  (sets the import path)
from rpctool import transport

try:
    from serial.tools import list_ports, list_ports_linux
    HAVE = sys.platform.startswith("linux")
except ImportError:
    HAVE = False


class Info(object):
    def __init__(self, device):
        self.device = device
        self.subsystem = "usb"


@unittest.skipUnless(HAVE, "pyserial on Linux")
class TestHalfGone(unittest.TestCase):
    def test_a_broken_device_is_skipped_not_fatal(self):
        def broken_list(*a, **k):
            raise TypeError("int() can't convert non-string with explicit base")

        def sysfs(dev):
            if dev == "/dev/ttyACM1":
                raise TypeError("int() can't convert non-string with explicit base")
            return Info(dev)

        def glob(pat):
            return {"/dev/ttyACM*": ["/dev/ttyACM0", "/dev/ttyACM1", "/dev/ttyACM2"]}.get(pat, [])

        with mock.patch.object(list_ports, "comports", broken_list), \
                mock.patch.object(list_ports_linux, "SysFS", sysfs), \
                mock.patch("glob.glob", glob), \
                mock.patch("time.sleep", lambda s: None):
            ports = transport.comports()
        self.assertEqual([p.device for p in ports], ["/dev/ttyACM0", "/dev/ttyACM2"])

    def test_a_whole_list_is_used_when_it_reads(self):
        with mock.patch.object(list_ports, "comports", lambda *a, **k: [Info("/dev/ttyACM5")]):
            self.assertEqual([p.device for p in transport.comports()], ["/dev/ttyACM5"])


if __name__ == "__main__":
    unittest.main()
