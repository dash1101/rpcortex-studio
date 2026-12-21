"""rpc devices and rpc connect: the networks looked at, the greeting read from a
real socket on this computer, the merged list, the remembered boards and the
question that picks one."""
import ipaddress
import json
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402
from support import mock, run_cli  # noqa: E402
from rpctool import boards, cli, scan, transport  # noqa: E402

IP_ADDR = """\
1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever
2: enp6s0    inet 192.168.1.10/24 brd 192.168.1.255 scope global enp6s0\\       valid_lft forever
3: wlp7s0    inet 192.168.1.21/24 brd 192.168.1.255 scope global dynamic wlp7s0\\       valid_lft 80000sec
4: tailscale0    inet 100.100.1.1/32 scope global tailscale0\\       valid_lft forever preferred_lft forever
5: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever
6: br-0c154004c168    inet 172.24.0.1/16 brd 172.24.255.255 scope global br-0c154004c168\\       valid_lft forever
7: eth1@if12    inet 10.20.0.5/16 brd 10.20.255.255 scope global eth1\\       valid_lft forever
8: eth2    inet 169.254.3.4/16 brd 169.254.255.255 scope link eth2\\       valid_lft forever
"""

IFCONFIG_MAC = """\
lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tether 3c:22:fb:00:00:01
\tinet6 fe80::1%en0 prefixlen 64 secured scopeid 0x4
\tinet 192.168.4.31 netmask 0xffffff00 broadcast 192.168.4.255
utun3: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380
\tinet 100.64.0.2 --> 100.64.0.2 netmask 0xffffffff
bridge100: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.64.1 netmask 0xffffff00 broadcast 192.168.64.255
"""

IFCONFIG_NETTOOLS_OLD = """\
eth0      Link encap:Ethernet  HWaddr 00:11:22:33:44:55
          inet addr:10.0.5.7  Bcast:10.0.5.255  Mask:255.255.255.0
"""


class TestNetworks(unittest.TestCase):
    def test_ip_addr_parsed(self):
        got = scan.parse_ip_addr(IP_ADDR)
        self.assertEqual([n for n, _ in got],
                         ["lo", "enp6s0", "wlp7s0", "tailscale0", "docker0", "br-0c154004c168",
                          "eth1", "eth2"])
        self.assertEqual(str(got[1][1]), "192.168.1.10/24")

    def test_which_networks(self):
        nets = scan.networks(scan.parse_ip_addr(IP_ADDR))
        # The LAN once although two interfaces are on it; the /16 narrowed to the
        # /24 around this computer; loopback, link-local, the /32, docker and the
        # bridges left out.
        self.assertEqual([str(n) for n, _own in nets], ["192.168.1.0/24", "10.20.0.0/24"])
        self.assertEqual(sorted(str(a) for a in nets[0][1]), ["192.168.1.10", "192.168.1.21"])

    def test_hosts_leave_out_this_computer(self):
        nets = scan.networks(scan.parse_ip_addr(IP_ADDR))
        hosts = scan.hosts_of(nets)
        self.assertEqual(len(hosts), 254 - 2 + 254 - 1)
        for own in ("192.168.1.10", "192.168.1.21", "10.20.0.5"):
            self.assertNotIn(own, hosts)
        self.assertIn("192.168.1.40", hosts)
        self.assertEqual(len(scan.hosts_of(nets, limit=10)), 10)

    def test_ifconfig_macos(self):
        got = scan.parse_ifconfig(IFCONFIG_MAC)
        self.assertIn(("en0", ipaddress.IPv4Interface("192.168.4.31/24")), got)
        nets = scan.networks(got)
        # utun (a VPN) and bridge100 (the VM network) are not where boards are.
        self.assertEqual([str(n) for n, _ in nets], ["192.168.4.0/24"])

    def test_ifconfig_old_net_tools(self):
        got = scan.parse_ifconfig(IFCONFIG_NETTOOLS_OLD)
        self.assertEqual(got, [("eth0", ipaddress.IPv4Interface("10.0.5.7/24"))])

    def test_route_address_alone(self):
        # Windows (no interface list): the routing table's address, as a /24.
        nets = scan.networks([], extra=["192.168.7.12", None, "127.0.1.1", "nonsense"])
        self.assertEqual([str(n) for n, _ in nets], ["192.168.7.0/24"])
        self.assertNotIn("192.168.7.12", scan.hosts_of(nets))

    def test_extra_inside_a_known_network_adds_nothing(self):
        nets = scan.networks(scan.parse_ip_addr(IP_ADDR), extra=["192.168.1.10", "172.17.0.1"])
        self.assertEqual([str(n) for n, _ in nets], ["192.168.1.0/24", "10.20.0.0/24"])

    def test_mask_bits(self):
        self.assertEqual(scan._mask_bits("0xffffff00"), 24)
        self.assertEqual(scan._mask_bits("255.255.240.0"), 20)
        self.assertIsNone(scan._mask_bits("255.0.255.0"))

    def test_parse_subnet(self):
        self.assertEqual(str(scan.parse_subnet("192.168.1.77/24")), "192.168.1.0/24")
        self.assertEqual(str(scan.parse_subnet("192.168.1.77")), "192.168.1.77/32")
        with self.assertRaises(ValueError):
            scan.parse_subnet("board.local")


class TestGreeting(unittest.TestCase):
    def test_parse(self):
        g = scan.parse_greeting(b"SSH-2.0-RPCortex_2\r\n\x00\x00\x01\x2c\x0a\x14")
        self.assertEqual((g["proto"], g["software"], g["comment"]), ("2.0", "RPCortex_2", ""))
        self.assertTrue(scan.is_rpcortex(g))

    def test_lines_before_and_a_comment(self):
        g = scan.parse_greeting(b"Welcome\r\nno trespassing\r\nSSH-2.0-OpenSSH_9.6p1 Debian-4\r\n")
        self.assertEqual((g["software"], g["comment"]), ("OpenSSH_9.6p1", "Debian-4"))
        self.assertFalse(scan.is_rpcortex(g))

    def test_none(self):
        self.assertIsNone(scan.parse_greeting(b""))
        self.assertIsNone(scan.parse_greeting(b"HTTP/1.1 400 Bad Request\r\n"))
        self.assertFalse(scan.is_rpcortex(None))


class FakeServer(object):
    """A TCP server on 127.0.0.1 that greets as told (or closes at once, or says
    nothing), and keeps whatever a client sent it."""

    def __init__(self, greeting=None, close=False):
        self.greeting = greeting
        self.close = close
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.received = b""
        self.accepted = 0
        self.stop = False
        self.t = threading.Thread(target=self._serve)
        self.t.daemon = True
        self.t.start()

    def _serve(self):
        self.sock.settimeout(0.1)
        while not self.stop:
            try:
                c, _ = self.sock.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            self.accepted += 1
            if self.close:
                c.close()
                continue
            if self.greeting is not None:
                c.sendall(self.greeting)
            c.settimeout(2.0)
            try:
                while True:
                    d = c.recv(1024)
                    if not d:
                        break
                    self.received += d
            except OSError:
                pass
            c.close()

    def shutdown(self):
        self.stop = True
        self.sock.close()
        self.t.join(1.0)


class TestScanOnLocalhost(unittest.TestCase):
    def setUp(self):
        self.board = FakeServer(b"SSH-2.0-RPCortex_2\r\n\x00\x00\x02\x1c\x08\x14kexinit...")
        self.other = FakeServer(b"SSH-2.0-OpenSSH_9.6\r\n")
        self.full = FakeServer(close=True)
        self.mute = FakeServer()
        for s in (self.board, self.other, self.full, self.mute):
            self.addCleanup(s.shutdown)
        # Four "addresses", each really a port on 127.0.0.1, and one with nothing.
        free = socket.socket()
        free.bind(("127.0.0.1", 0))
        self.nothing = free.getsockname()[1]
        free.close()
        self.where = {"192.168.1.40": self.board.port, "192.168.1.41": self.other.port,
                      "192.168.1.42": self.full.port, "192.168.1.43": self.mute.port,
                      "192.168.1.44": self.nothing}

    def prober(self, host, port, timeout):
        return scan.probe("127.0.0.1", self.where.get(host, self.nothing), timeout, read_for=0.6)

    def test_probe(self):
        self.assertEqual(scan.probe("127.0.0.1", self.board.port, 1.0)[0], scan.OPEN)
        self.assertEqual(scan.probe("127.0.0.1", self.board.port, 1.0)[1]["software"], "RPCortex_2")
        self.assertEqual(scan.probe("127.0.0.1", self.other.port, 1.0)[1]["software"], "OpenSSH_9.6")
        self.assertEqual(scan.probe("127.0.0.1", self.full.port, 1.0), (scan.CLOSED, None))
        self.assertEqual(scan.probe("127.0.0.1", self.mute.port, 1.0, read_for=0.5), (scan.SILENT, None))
        self.assertEqual(scan.probe("127.0.0.1", self.nothing, 1.0), (scan.NOTHING, None))
        time.sleep(0.3)
        self.assertEqual(self.board.received, b"", "the probe must send nothing")

    def test_scan_and_the_list(self):
        found = scan.scan(sorted(self.where), timeout=1.0, prober=self.prober)
        self.assertEqual(sorted(found), ["192.168.1.40", "192.168.1.41", "192.168.1.42",
                                         "192.168.1.43"])
        nets = [(ipaddress.IPv4Network("192.168.1.32/28"), set())]
        rows = boards.discover(scan=True, data={"boards": []}, comports=[], nets=nets,
                               prober=self.prober)
        # The board, and the address that closed at once (a board with both
        # sessions in use); not the OpenSSH server, not the one that said nothing.
        self.assertEqual([b.host for b in rows], ["192.168.1.40", "192.168.1.42"])
        self.assertEqual(rows[0].what, "SSH-2.0-RPCortex_2")
        self.assertIn("both", rows[1].status())


class Port(object):
    def __init__(self, device, vid, pid, serial, product="RPCortex", manufacturer="Nova Labs",
                 interface="RPCortex Console"):
        self.device, self.vid, self.pid, self.serial_number = device, vid, pid, serial
        self.product, self.manufacturer, self.interface = product, manufacturer, interface
        self.description = "{} - {}".format(product, interface)


COMPORTS = [
    Port("/dev/ttyACM3", 0x2E8A, 0x0011, "BFBD45F87576C0AD"),
    Port("/dev/ttyACM5", 0x2E8A, 0x0011, "BFBD45F87576C0AD", interface="RPCortex Network"),
    Port("/dev/ttyACM0", 0x2E8A, 0x0011, "E665983523988936"),
    Port("/dev/ttyACM4", 0x1A86, 0x55D3, "5A4B073339", product="USB Single Serial",
         manufacturer=None, interface=None),
    Port("/dev/ttyS0", None, None, None, product=None, manufacturer=None, interface=None),
]


class StoreCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="rpctest-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.path = os.path.join(self.tmp, "sub", "devices.json")


class TestRemembered(StoreCase):
    def test_remember_and_load(self):
        self.assertEqual(boards.load(self.path), {"boards": []})
        boards.remember(boards.net_key("192.168.1.40"), self.path, chosen=True, kind="ssh",
                        host="192.168.1.40", ssh_port=22, user="root")
        boards.remember(boards.usb_key("E665983523988936"), self.path, kind="usb",
                        serial="E665983523988936", board="pico2_w", user=None)
        data = boards.load(self.path)
        self.assertEqual(data["last"], "net:192.168.1.40:22")
        self.assertEqual([b["key"] for b in data["boards"]],
                         ["usb:E665983523988936", "net:192.168.1.40:22"])
        self.assertNotIn("user", data["boards"][0], "None leaves a field alone")
        # Again, with something new: merged into the same entry, moved to the front.
        boards.remember(boards.net_key("192.168.1.40"), self.path, user="dash")
        data = boards.load(self.path)
        self.assertEqual(data["boards"][0]["user"], "dash")
        self.assertEqual(data["boards"][0]["host"], "192.168.1.40")
        self.assertEqual(len(data["boards"]), 2)

    def test_remember_hello(self):
        boards.remember_hello("E665983523988936", {"board": "pico_w", "os": "v2.0.814",
                                                   "build": "814", "user": "root"}, self.path)
        e = boards.load(self.path)["boards"][0]
        self.assertEqual((e["board"], e["os"], e["user"]), ("pico_w", "v2.0.814", "root"))
        self.assertFalse(boards.remember_hello(None, {"board": "x"}, self.path))

    def test_kept_to_a_limit(self):
        for i in range(boards.KEEP + 5):
            boards.remember("net:10.0.0.{}:22".format(i), self.path, kind="ssh")
        self.assertEqual(len(boards.load(self.path)["boards"]), boards.KEEP)

    def test_a_damaged_file_is_an_empty_one(self):
        os.makedirs(os.path.dirname(self.path))
        for junk in ("{not json", "[1, 2]", '{"boards": [1, {"no": "key"}]}'):
            with open(self.path, "w") as f:
                f.write(junk)
            self.assertEqual(boards.load(self.path)["boards"], [])

    def test_where_it_lives(self):
        with mock.patch.dict(os.environ, {"RPC_DEVICES_FILE": self.path}):
            self.assertEqual(boards.store_path(), self.path)
        env = dict(os.environ)
        env.pop("RPC_DEVICES_FILE", None)
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertTrue(boards.store_path().endswith(os.path.join("rpc-tui", "devices.json")))


class TestList(StoreCase):
    def data(self):
        return {"last": "net:192.168.1.40:22", "boards": [
            {"key": "usb:E665983523988936", "kind": "usb", "serial": "E665983523988936",
             "board": "pico_w", "os": "v2.0.814-beta", "build": "814", "user": "root"},
            {"key": "net:192.168.1.40:22", "kind": "ssh", "host": "192.168.1.40",
             "ssh_port": 22, "user": "dash"},
            {"key": "usb:CA1AD872F9D9CC80", "kind": "usb", "serial": "CA1AD872F9D9CC80",
             "board": "pico2"},
            {"key": "net:192.168.1.77:22", "kind": "ssh", "host": "192.168.1.77", "user": "root"},
        ]}

    def rows(self, found=None):
        found = {"192.168.1.40": (scan.OPEN, scan.parse_greeting(b"SSH-2.0-RPCortex_2\r\n")),
                 "192.168.1.9": (scan.OPEN, scan.parse_greeting(b"SSH-2.0-RPCortex_2\r\n"))} \
            if found is None else found

        def prober(h, port, timeout):
            return found.get(h, (scan.NOTHING, None))
        nets = [(ipaddress.IPv4Network("192.168.1.0/26"), {ipaddress.IPv4Address("192.168.1.10")})]
        with mock.patch.object(boards, "port_users", lambda p: "esptool, pid 99" if p == "/dev/ttyACM4" else ""):
            return boards.discover(scan=True, data=self.data(), comports=COMPORTS, nets=nets,
                                   prober=prober)

    def test_order_and_merge(self):
        rows = self.rows()
        self.assertEqual([(b.kind, b.where) for b in rows], [
            ("usb", "/dev/ttyACM0"), ("usb", "/dev/ttyACM3"), ("esp", "/dev/ttyACM4"),
            ("ssh", "192.168.1.9"), ("ssh", "192.168.1.40"),
            ("usb", "-"), ("ssh", "192.168.1.77")])
        self.assertEqual((rows[0].board, rows[0].user), ("pico_w", "root"))
        self.assertEqual(rows[0].firmware, "v2.0.814-beta")      # the build is in it already
        self.assertEqual(rows[2].status(), "in use (esptool, pid 99)")
        self.assertEqual(rows[4].user, "dash")
        self.assertEqual(rows[5].status(), "not plugged in")
        self.assertEqual(rows[6].status(), "not found now")
        self.assertEqual(boards.default_index(rows, self.data()), 4)

    def test_esp_row_says_its_product(self):
        esp = [b for b in self.rows() if b.kind == "esp"][0]
        self.assertEqual(esp.what, "USB Single Serial (CH343, maybe an ESP32)")

    def test_remembered_elsewhere_still_asked(self):
        asked = []
        data = {"boards": [{"key": "net:10.9.9.9:22", "kind": "ssh", "host": "10.9.9.9"},
                           {"key": "net:10.9.9.10:2222", "kind": "ssh", "host": "10.9.9.10",
                            "ssh_port": 2222}]}

        def prober(h, port, timeout):
            asked.append((h, port))
            return scan.OPEN, scan.parse_greeting(b"SSH-2.0-RPCortex_2\r\n")
        rows = boards.discover(scan=True, data=data, comports=[], prober=prober,
                               nets=[(ipaddress.IPv4Network("192.168.1.0/30"), set())])
        self.assertEqual(sorted(asked), [("10.9.9.10", 2222), ("10.9.9.9", 22),
                                         ("192.168.1.1", 22), ("192.168.1.2", 22)])
        self.assertEqual([b.where for b in rows if b.found],
                         ["10.9.9.9", "10.9.9.10:2222", "192.168.1.1", "192.168.1.2"])

    def test_network_port_and_ttyS_left_out(self):
        self.assertNotIn("/dev/ttyACM5", [b.port for b in self.rows()])
        self.assertNotIn("/dev/ttyS0", [b.port for b in self.rows()])

    def test_no_scan(self):
        rows = boards.discover(scan=False, data=self.data(), comports=COMPORTS[:1])
        self.assertEqual([b.where for b in rows], ["/dev/ttyACM3", "-", "192.168.1.40", "-",
                                                   "192.168.1.77"])
        net = [b for b in rows if b.kind == "ssh"]
        self.assertEqual([b.status() for b in net], ["not looked for (--no-scan)"] * 2)
        # Not found is not the same as not looked for: still the default.
        self.assertEqual(rows[boards.default_index(rows, self.data())].host, "192.168.1.40")

    def test_table(self):
        rows = self.rows()
        lines = boards.table(rows, 4)
        self.assertTrue(lines[0].startswith("#"))
        self.assertEqual(len(lines), len(rows) + 1)
        self.assertTrue(lines[5].startswith("5*"))
        self.assertIn("serial E665983523988936", lines[1])
        self.assertIn("pico_w", lines[1])

    def test_match(self):
        rows = self.rows()
        self.assertEqual(boards.match(rows, "2"), [rows[1]])
        self.assertEqual(boards.match(rows, "192.168.1.40"), [rows[4]])
        self.assertEqual(boards.match(rows, "root@192.168.1.40:22"), [rows[4]])
        self.assertEqual(boards.match(rows, "/dev/ttyACM3"), [rows[1]])
        self.assertEqual(boards.match(rows, "e6659835"), [rows[0]])          # a piece of the serial
        self.assertEqual(boards.match(rows, "pico_w"), [rows[0]])
        self.assertEqual(boards.match(rows, "pico"), [rows[0], rows[5]])     # pico_w, pico2
        self.assertEqual(boards.match(rows, "nothing-like-it"), [])


class TestChooser(TestList):
    def ask(self, *answers):
        it = iter(answers)
        self.asked = []

        def ask(prompt):
            self.asked.append(prompt)
            return next(it, None)
        return ask

    def choose(self, default, *answers):
        out = support._Out()
        b = boards.choose(self.rows(), default, ask=self.ask(*answers), out=out)
        return b, out.text()

    def test_enter_takes_the_default(self):
        b, _ = self.choose(4, "\n")
        self.assertEqual(b.host, "192.168.1.40")
        self.assertIn("Enter for 5", self.asked[0])

    def test_enter_without_a_default_asks_again(self):
        b, _ = self.choose(None, "", "3")
        self.assertEqual(b.port, "/dev/ttyACM4")
        self.assertEqual(len(self.asked), 2)

    def test_a_name_or_a_wrong_one(self):
        b, said = self.choose(None, "zzz", "pico", "pico_w")
        self.assertEqual(b.serial, "E665983523988936")
        self.assertIn("Nothing here is called 'zzz'", said)
        self.assertIn("could be any of 1, 6", said)

    def test_quit_and_end_of_input(self):
        self.assertIsNone(self.choose(4, "q")[0])
        self.assertIsNone(self.choose(4)[0])


class TestWatch(unittest.TestCase):
    class T(object):
        name = "t"

        def __init__(self, chunks):
            self.chunks = list(chunks)

        def read(self, timeout):
            return self.chunks.pop(0) if self.chunks else b""

    def test_prompt_seen_in_passing(self):
        w = cli._Watch(self.T([b"Welcome, dash.\r\n\x1b[1;32mdash@pico2w\x1b[0m:/home/da",
                               b"sh> ls\r\nfoo\r\ndash@pico2w:/home/dash> "]), status=support._Out())
        while w.read(0):
            pass
        self.assertEqual((w.user, w.hostname), ("dash", "pico2w"))

    def test_ver_seen_in_passing(self):
        w = cli._Watch(self.T([b"RPCortex v2.0.823-beta  (Vela II)\r\nCommit: 578a2a0a+  (dev)\r\n"
                               b"GCC 14.2.1 20241119   Platform: pico2 (RP2350)\r\n"]),
                       status=support._Out())
        while w.read(0):
            pass
        self.assertEqual((w.os, w.board), ("v2.0.823-beta", "pico2"))

    def test_esp_restart_said_once(self):
        status = support._Out()
        w = cli._Watch(self.T([b"[:] Rebooting...\r\n\xff ESP-R", b"OM:esp32s3-20210327\r\n",
                               b"Build:Mar 27 2021\r\n"]), status=status, esp=True)
        while w.read(0):
            pass
        self.assertEqual(status.text().count("the board restarted"), 1)


class TestCli(unittest.TestCase):
    """The commands, through the real parser; nothing real is reached."""

    def run_rpc(self, argv, files=None, tty=False, stdin_text="", comports=(), found=None):
        found = found or {}
        calls = {}

        def fake_ssh(target, ssh_args=(), wait=120, **kw):
            calls["ssh"] = (target, list(ssh_args), wait)
            return 0

        def prober(h, port, timeout):
            return found.get(h, (scan.NOTHING, None))

        class Stdin(object):
            def __init__(self, text):
                self.lines = text.splitlines(True)

            def isatty(self):
                return tty

            def readline(self):
                return self.lines.pop(0) if self.lines else ""

            def fileno(self):
                return 0

        out_holder = {}
        real_discover = boards.discover

        def discover(**kw):
            kw.setdefault("comports", list(comports))
            kw["prober"] = prober
            if kw.get("scan") and not kw.get("subnets"):
                kw["nets"] = [(ipaddress.IPv4Network("192.168.1.32/28"), set())]
            return real_discover(**kw)

        env = {"RPC_DEVICES_FILE": self.store}
        with mock.patch.object(cli._sshre, "run", fake_ssh), \
                mock.patch.object(boards, "discover", lambda **kw: discover(**kw)), \
                mock.patch.object(boards, "port_users", lambda p: ""), \
                mock.patch.object(sys, "stdin", Stdin(stdin_text)), \
                mock.patch.object(cli, "_open_console", lambda ctx, a, b: calls.setdefault("console", b) and 0), \
                mock.patch("getpass.getuser", lambda: "localperson"):
            stdout_tty = mock.patch.object(support._Out, "isatty", lambda self: tty)
            with stdout_tty:
                rc, out, err = run_cli(None, argv, env=env)
        out_holder.update(calls)
        return rc, out.decode("utf-8", "replace"), err, out_holder

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="rpctest-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.store = os.path.join(self.tmp, "devices.json")

    BOARD = {"192.168.1.40": (scan.OPEN, scan.parse_greeting(b"SSH-2.0-RPCortex_2\r\n"))}

    def test_devices_lists_and_json(self):
        rc, out, err, _ = self.run_rpc(["devices"], comports=COMPORTS[:1], found=self.BOARD)
        self.assertEqual(rc, 0, err)
        self.assertIn("/dev/ttyACM3", out)
        self.assertIn("192.168.1.40", out)
        self.assertIn("SSH-2.0-RPCortex_2", out)
        self.assertIn("Looking for boards on 192.168.1.32/28", err)
        rc, out, err, _ = self.run_rpc(["list", "--json"], comports=COMPORTS[:1], found=self.BOARD)
        got = json.loads(out)
        self.assertEqual([b["where"] for b in got["boards"]], ["/dev/ttyACM3", "192.168.1.40"])
        self.assertEqual(err, "", "--json says nothing else")

    def test_devices_none(self):
        rc, out, err, _ = self.run_rpc(["devices", "--no-scan"])
        self.assertEqual(rc, 1)
        self.assertIn("No board found", err)

    def test_subnet_option(self):
        seen = []
        real_scan = scan.scan

        def spy(hosts, *a, **k):
            seen.extend(hosts)
            return real_scan(hosts, *a, **k)
        with mock.patch.object(scan, "scan", spy):
            rc, out, err, _ = self.run_rpc(["devices", "--subnet", "192.168.9.0/30,192.168.9.8"])
        # --subnet replaces this computer's networks (the test's /28 is not used),
        # and a single address is looked at too.
        self.assertIn("192.168.9.0/30, 192.168.9.8/32", err)
        self.assertEqual(sorted(seen), ["192.168.9.1", "192.168.9.2", "192.168.9.8"])
        rc, out, err, _ = self.run_rpc(["devices", "--subnet", "nonsense"])
        self.assertEqual(rc, 1)
        self.assertIn("not an IPv4 network", err)

    def test_connect_by_address_remembers(self):
        rc, out, err, calls = self.run_rpc(["connect", "root@192.168.1.40"])
        self.assertEqual(rc, 0, err)
        self.assertEqual(calls["ssh"][0], "root@192.168.1.40")
        data = boards.load(self.store)
        self.assertEqual(data["last"], "net:192.168.1.40:22")
        self.assertEqual(data["boards"][0]["user"], "root")
        # Next time, with no account named and nobody to ask: the one from last time.
        rc, out, err, calls = self.run_rpc(["connect", "192.168.1.40"])
        self.assertEqual(calls["ssh"][0], "root@192.168.1.40")
        rc, out, err, calls = self.run_rpc(["connect", "192.168.1.41:2222", "-u", "dash",
                                            "-o", "StrictHostKeyChecking=accept-new"])
        self.assertEqual(calls["ssh"][:2], ("dash@192.168.1.41",
                                            ["-p", "2222", "-o", "StrictHostKeyChecking=accept-new"]))

    def test_connect_asks_which_and_whom(self):
        boards.remember(boards.net_key("192.168.1.40"), self.store, chosen=True, kind="ssh",
                        host="192.168.1.40", user="dash")
        # Enter for the board chosen last time, Enter for its account.
        rc, out, err, calls = self.run_rpc(["connect"], tty=True, stdin_text="\n\n",
                                           comports=COMPORTS[:1], found=self.BOARD)
        self.assertEqual(rc, 0, err)
        self.assertIn("Which one? [1-2, Enter for 2", err)
        self.assertIn("Account on 192.168.1.40 [dash]", err)
        self.assertEqual(calls["ssh"][0], "dash@192.168.1.40")
        # A number, then another account.
        rc, out, err, calls = self.run_rpc(["connect"], tty=True, stdin_text="2\nroot\n",
                                           comports=COMPORTS[:1], found=self.BOARD)
        self.assertEqual(calls["ssh"][0], "root@192.168.1.40")
        self.assertEqual(boards.load(self.store)["boards"][0]["user"], "root")
        # A USB board by number: the console.
        rc, out, err, calls = self.run_rpc(["connect", "1"], comports=COMPORTS[:1], found=self.BOARD)
        self.assertEqual(calls["console"].port, "/dev/ttyACM3")

    def test_connect_without_a_terminal_does_not_guess(self):
        rc, out, err, calls = self.run_rpc(["connect"], comports=COMPORTS[:1], found=self.BOARD)
        self.assertEqual(rc, 1)
        self.assertIn("which board?", err)
        self.assertNotIn("ssh", calls)

    def test_plain_rpc(self):
        # Not a terminal: the help, as it always was.
        rc, out, err, calls = self.run_rpc([])
        self.assertEqual(rc, 2)
        self.assertIn("usage: rpc", out)
        # A terminal: the list and the question.
        rc, out, err, calls = self.run_rpc([], tty=True, stdin_text="1\n\n",
                                           comports=COMPORTS[:1], found=self.BOARD)
        self.assertEqual(rc, 0, err)
        self.assertIn("Which one?", err)
        self.assertEqual(calls["console"].serial, "BFBD45F87576C0AD")

    def test_busy_port_is_not_opened(self):
        b = boards.Board(boards.ESP, "usb:5A4B073339", port="/dev/ttyACM4", serial="5A4B073339")
        b.found = True
        opened = []
        with mock.patch.object(boards, "port_users", lambda p: "python, pid 104572"), \
                mock.patch.object(transport, "open_serial", lambda *a, **k: opened.append(a)):
            with self.assertRaises(cli.RpcError) as cm:
                cli._open_console(None, None, b)
        self.assertIn("in use (python, pid 104572)", str(cm.exception))
        self.assertEqual(opened, [])


class TestTermSaysWhyItEnded(unittest.TestCase):
    """rpc connect follows a Pico through a restart only when the terminal ended
    because the board went away, not because the person left."""

    @unittest.skipIf(os.name == "nt", "a pipe is not select()able on Windows")
    def test_gone_or_left(self):
        from rpctool import term
        from rpctool.errors import DeviceGone

        class T(object):
            name = "t"

            def __init__(self, gone):
                self.gone = gone

            def read(self, timeout):
                time.sleep(0.05)
                if self.gone:
                    raise DeviceGone("restarted")
                return b""

            def write(self, data):
                pass

        for gone in (True, False):
            r, w = os.pipe()
            if not gone:
                os.write(w, b"\x1d")          # Ctrl+]
            out = support._Out()
            try:
                got = term.run(T(gone), stdin_fd=r, out=out.buffer, status=support._Out())
            finally:
                os.close(r)
                os.close(w)
            self.assertIs(got, gone)


class TestBackOn(unittest.TestCase):
    def test_found_by_serial_on_another_port(self):
        b = boards.Board(boards.USB, "usb:CA1AD872F9D9CC80", port="/dev/ttyACM7",
                         serial="CA1AD872F9D9CC80")
        answers = [[], [transport.PortInfo("/dev/ttyACM0", serial_number="E665983523988936")],
                   [transport.PortInfo("/dev/ttyACM9", serial_number="CA1AD872F9D9CC80")]]
        with mock.patch.object(transport, "list_candidates", lambda: answers.pop(0)), \
                mock.patch.object(cli.time, "sleep", lambda s: None):
            self.assertEqual(cli._back_on(b, 30), "/dev/ttyACM9")

    def test_gives_up(self):
        b = boards.Board(boards.USB, "usb:X", port="/dev/ttyACM7", serial="X")
        clock = [0.0]

        def sleep(s):
            clock[0] += s
        with mock.patch.object(transport, "list_candidates", lambda: []), \
                mock.patch.object(cli.time, "sleep", sleep), \
                mock.patch.object(cli.time, "monotonic", lambda: clock[0]):
            self.assertIsNone(cli._back_on(b, 5))


class TestPortUsers(unittest.TestCase):
    @unittest.skipUnless(sys.platform.startswith("linux"), "/proc is Linux's")
    def test_sees_another_process(self):
        import subprocess
        fd, path = tempfile.mkstemp(prefix="rpctest-port-")
        os.close(fd)
        self.addCleanup(os.unlink, path)
        self.assertEqual(boards.port_users(path), "")
        p = subprocess.Popen([sys.executable, "-c", "import sys,time; f=open(sys.argv[1]); "
                              "print('ok', flush=True); time.sleep(30)", path],
                             stdout=subprocess.PIPE)
        self.addCleanup(p.stdout.close)
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        p.stdout.readline()
        self.assertIn("pid {}".format(p.pid), boards.port_users(path))



try:
    import serial.tools.list_ports  # noqa: F401
    HAVE_SERIAL = True
except ImportError:
    HAVE_SERIAL = False


@unittest.skipUnless(HAVE_SERIAL, "needs pyserial's port list to stand in for")
class PortListWhileABoardRestarts(unittest.TestCase):
    """pyserial's list fails outright if a board leaves the bus while it is read
    (seen as a TypeError over idVendor while a Pico beside the board being
    flashed restarted). It is read again rather than failing the flash."""

    def test_a_list_that_fails_while_a_board_goes_is_read_again(self):
        from serial.tools import list_ports
        calls = []

        def flaky():
            calls.append(1)
            if len(calls) < 3:
                raise TypeError("int() can't convert non-string with explicit base")
            return ["port"]

        with mock.patch.object(list_ports, "comports", flaky), \
                mock.patch("time.sleep", lambda s: None):
            self.assertEqual(transport.comports(), ["port"])
        self.assertEqual(len(calls), 3)

    def test_one_that_keeps_failing_says_so(self):
        # Elsewhere than Linux, where there is no per-port reading to fall back on.
        from serial.tools import list_ports

        def broken():
            raise TypeError("gone")

        with mock.patch.object(list_ports, "comports", broken), \
                mock.patch.object(transport.sys, "platform", "darwin"), \
                mock.patch("time.sleep", lambda s: None):
            self.assertRaises(TypeError, transport.comports)

    def test_on_linux_it_reads_port_by_port_instead(self):
        # test_comports.py has the broken device left out of the list.
        from serial.tools import list_ports

        def broken():
            raise TypeError("gone")

        with mock.patch.object(list_ports, "comports", broken), \
                mock.patch.object(transport.sys, "platform", "linux"), \
                mock.patch("glob.glob", lambda pat: []), \
                mock.patch("time.sleep", lambda s: None):
            self.assertEqual(transport.comports(), [])


class TestManufacturerNames(unittest.TestCase):
    """A board is RPCortex by its product ID, or by either maker name: firmware
    built before the Phylax rename says "Nova Labs", later firmware "Phylax"."""

    def test_either_maker_name(self):
        for maker in ("Nova Labs", "Phylax", "Phylax LLC"):
            p = transport.PortInfo("/dev/x", vid=0x2E8A, pid=0x000A, manufacturer=maker)
            self.assertTrue(p.rpcortex, maker)

    def test_other_maker_is_not_rpcortex(self):
        p = transport.PortInfo("/dev/x", vid=0x2E8A, pid=0x000A, manufacturer="Raspberry Pi")
        self.assertFalse(p.rpcortex)

if __name__ == "__main__":
    unittest.main()
