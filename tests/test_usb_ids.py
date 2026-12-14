"""The Install screen (web/js/install.js) and the command line tool tell a Pico, an ESP32 and the
adapters ESP32 boards use apart by the same USB ids. Two lists of numbers drift; this keeps them equal."""
import re
import unittest
from pathlib import Path

from rpctool import esp, transport

JS = (Path(__file__).resolve().parent.parent / "web" / "js" / "install.js").read_text()


def js_hex(name):
    m = re.search(r"const " + name + r" = (0x[0-9a-fA-F]+);", JS) or re.search(r"export const " + name + r" = (0x[0-9a-fA-F]+);", JS)
    assert m, name
    return int(m.group(1), 16)


class UsbIds(unittest.TestCase):
    def test_vendors(self):
        self.assertEqual(js_hex("RPI_VID"), transport.RPI_VID)
        self.assertEqual(js_hex("ESPRESSIF_VID"), esp.ESPRESSIF_VID)

    def test_bootsel_products(self):
        m = re.search(r"const BOOTSEL_PIDS = \{([^}]*)\}", JS)
        got = {int(k, 16): v.strip().strip('"') for k, v in re.findall(r"(0x[0-9a-fA-F]+):\s*([^,}]+)", m.group(1))}
        self.assertEqual(got, dict(transport.BOOTSEL_PIDS))

    def test_bridges(self):
        m = re.search(r"export const BRIDGES = \[(.*?)\];", JS, re.S)
        got = {(int(v, 16), int(p, 16)): n for v, p, n in re.findall(r'\[(0x[0-9a-fA-F]+),\s*(0x[0-9a-fA-F]+),\s*"([^"]+)"\]', m.group(1))}
        self.assertEqual(got, dict(esp.BRIDGES))

    def test_the_rpcortex_console_product(self):
        self.assertEqual(js_hex("RPCORTEX_PID"), transport.RPC_PID)


if __name__ == "__main__":
    unittest.main()
