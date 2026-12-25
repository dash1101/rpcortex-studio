"""A computer a Phylax D2 trusts, against the pretend device: attacked."""
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from support import connect, run_cli  # noqa: E402
from tui_mock import TuiMock  # noqa: E402
from rpctool import trust  # noqa: E402
from rpctool.errors import LinkError, NotSupported, RpcError  # noqa: E402


class TestTrust(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        old = os.environ.get("RPC_DEVICES_FILE")
        os.environ["RPC_DEVICES_FILE"] = os.path.join(self.tmp, "devices.json")
        self.addCleanup(lambda: os.environ.pop("RPC_DEVICES_FILE") if old is None
                        else os.environ.__setitem__("RPC_DEVICES_FILE", old))
        self.d, self.c = self.dev()

    def dev(self, **kw):
        kw.setdefault("board", "phylax_d2")
        d = TuiMock(proto=5, **kw).start()
        self.addCleanup(d.shutdown)
        return d, connect(d, sudo_password="rootpw")

    def pair(self, yes=True):
        trust.pair(self.c, "Laptop", on_code=lambda c: self.assertEqual(self.d.trust.ask["code"], c) or
                   self.d.trust.press(yes), sleep=lambda s: None)

    def code(self, fn, *a):
        with self.assertRaises(LinkError) as e:
            fn(*a)
        return e.exception.code

    def test_the_vectors_the_firmware_has(self):
        secret, cid, hn, dn = (bytes(range(a, a + n)) for a, n in ((0, 32), (0x40, 16), (0x80, 16), (0xC0, 16)))
        self.assertEqual(trust.mac(secret, True, "a1b2c3d4e5f60718", cid, hn, dn).hex(),
                         "04d3efccbb7d9413aec3f5abf452da66fe7fe109ae43a81ec058cfbdccc97824")
        self.assertEqual(trust.mac(secret, False, "a1b2c3d4e5f60718", cid, hn, dn).hex(),
                         "4f5b6f8d5849bae43f7329deb99d901bf6776cfecdd3c03b00e2a85ceeaf593e")

    def test_paired_proved_allowed_and_over(self):
        self.assertIsNone(trust.sign_in(self.c))
        with self.assertRaises(RpcError):
            self.pair(False)
        self.pair()
        p = os.path.join(self.tmp, "trusted.json")
        if os.name == "posix":                       # Windows has no such bits: the account's own folder keeps it
            self.assertEqual(os.stat(p).st_mode & 0o077, 0)
        self.assertEqual(self.code(trust.radio, self.c, "ask 15"), "trust")
        self.assertEqual(trust.sign_in(self.c)["name"], "Laptop")
        self.assertEqual(trust.radio(self.c, "ask 15")["radio"], "asked")
        self.assertEqual(self.code(trust.radio, self.c, "send x"), "perm")
        self.d.trust.press()
        self.assertEqual(trust.radio(self.c)["radio"], "on")
        self.assertEqual(self.code(trust.radio, self.c, "send x"), "unsupported")
        self.d.trust.until = 0
        self.assertEqual(self.code(trust.radio, self.c, "send x"), "perm")
        self.assertEqual(trust.radio(self.c)["radio"], "time")
        self.c.link.bye()
        c = connect(self.d)
        self.assertEqual(self.code(trust.radio, c, "ask 15"), "trust")

    def test_a_replay(self):
        self.pair()
        trust.sign_in(self.c)
        said = [r for r in self.d.requests if r.startswith(("TRUST hello", "TRUST prove"))]
        c = connect_again(self)
        c.link.request(said[0])
        self.assertEqual(self.code(c.link.request, said[1]), "trust")
        self.assertEqual(self.code(c.link.request, said[1]), "trust")

    def test_a_second_computer_with_the_same_name(self):
        self.pair()
        c = connect_again(self)
        self.assertEqual(self.code(c.link.request, "TRUST hello {} {}".format("00" * 16, "11" * 16)), "trust")
        self.assertEqual(self.code(trust.radio, c, "ask 15"), "trust")

    def test_a_renamed_device_is_the_same_and_an_impostor_learns_nothing(self):
        self.pair()
        self.d.fs.files["/os/registry.cfg"] = b"System.Device_ID=another-name\n"
        self.assertTrue(trust.sign_in(self.c))
        self.d.trust.peers[0]["secret"] = b"\0" * 32          # it has the number, not the secret
        del self.d.requests[:]
        with self.assertRaises(RpcError):
            trust.sign_in(self.c)
        self.assertFalse(any(r.startswith("TRUST prove") for r in self.d.requests))

    def test_the_list_and_the_messages_are_not_given_out(self):
        self.d.fs.dirs.add("/home/root/messages")
        self.d.fs.files["/home/root/messages/base.a"] = b"PXTALK"
        self.d.fs.files["/os/trust.cfg"] = b"secret"
        self.c.authenticate()
        for p in ("/os/trust.cfg", "/home/root/messages/base.a"):
            self.assertEqual(self.code(self.c.get, p), "perm")
            self.assertEqual(self.code(self.c.put, b"mine", p), "perm")

    def lock(self, on=True):
        self.d.trust.locked, self.d.trust.outside = True, on

    def test_unlock(self):
        self.pair()
        self.assertFalse(trust.unlock(self.c, self.fail))
        self.lock()
        self.assertEqual(self.code(trust.unlock, self.c, lambda left: "2468"), "trust")   # paired just now
        self.c.link.bye()
        self.c = connect(self.d, sudo_password="rootpw")
        del self.d.requests[:]
        self.assertTrue(trust.unlock(self.c, lambda left: "2468"))
        self.assertEqual([r.split(" ")[0] for r in self.d.requests if r.split(" ")[0] in ("TRUST", "AUTH", "UNLOCK")],
                         ["UNLOCK", "TRUST", "TRUST", "AUTH", "UNLOCK"])
        self.assertEqual((self.d.trust.locked, self.d.trust.seen), (False, ["Laptop"]))
        for root, _, files in os.walk(self.tmp):
            for f in files:
                with open(os.path.join(root, f)) as h:
                    self.assertNotIn("2468", h.read())

    def test_unlock_refused(self):
        self.lock()
        with self.assertRaises(RpcError):                    # never paired: no code is asked for
            trust.unlock(self.c, self.fail)
        self.d.trust.locked = False
        self.pair()
        self.c.link.bye()
        self.c = connect(self.d, sudo_password="wrong")
        self.lock()
        with self.assertRaises(RpcError):                    # nor without the password
            trust.unlock(self.c, self.fail)
        self.assertEqual(self.d.trust.left, 5)
        self.c.sudo_password = "rootpw"
        for _ in range(5):
            self.assertEqual(self.code(trust.unlock, self.c, lambda left: "1111"), "auth")
        with self.assertRaises(RpcError):
            trust.unlock(self.c, self.fail)
        self.lock(False)
        self.d.trust.left = 5
        with self.assertRaises(RpcError):
            trust.unlock(self.c, self.fail)
        self.assertTrue(self.d.trust.locked)

    def test_unlock_the_command(self):
        self.pair()
        self.c.link.bye()
        self.lock()
        env = {"RPC_DEVICES_FILE": os.environ["RPC_DEVICES_FILE"], "RPC_PASSWORD": "rootpw"}
        self.addCleanup(os.environ.pop, "RPC_PASSWORD", None)
        self.assertNotEqual(run_cli(self.d, ["unlock"], env=env)[0], 0)      # no terminal: the code is not taken
        self.assertTrue(self.d.trust.locked)
        with mock.patch("sys.stdin.isatty", return_value=True), mock.patch("getpass.getpass", return_value="2468"):
            rc, out, err = run_cli(self.d, ["unlock"], env=env)
        self.assertEqual(rc, 0, err)
        self.assertFalse(self.d.trust.locked)
        self.assertNotIn("2468", out.decode() + err)
        with self.assertRaises(SystemExit):
            run_cli(self.d, ["unlock", "2468"], env=env)

    def test_other_devices_have_none(self):
        _, c = self.dev(board="pico2_w")
        with self.assertRaises(NotSupported):
            trust.pair(c, "x")

    def test_the_command(self):
        def finger():
            end = time.monotonic() + 5
            while time.monotonic() < end and not self.d.trust.press():
                time.sleep(0.05)
        self.c.link.bye()
        t = threading.Thread(target=finger)
        t.start()
        env = {"RPC_DEVICES_FILE": os.environ["RPC_DEVICES_FILE"]}
        rc, out, err = run_cli(self.d, ["trust", "pair", "--name", "Desk"], env=env)
        t.join()
        self.assertEqual(rc, 0, err)
        rc, out, err = run_cli(self.d, ["trust"], env=env)
        self.assertEqual(rc, 0, err)
        self.assertIn("Desk", out.decode())
        self.assertEqual(run_cli(self.d, ["trust", "forget"], env=env)[0], 0)
        self.assertEqual(run_cli(self.d, ["trust"], env=env)[0], 1)


def connect_again(case):
    case.c.link.bye()
    return connect(case.d)


if __name__ == "__main__":
    unittest.main()
