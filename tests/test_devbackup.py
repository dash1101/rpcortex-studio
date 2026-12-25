"""The whole-device backup: what is in it and what is not, putting it back whole or not at
all, and everything that can go wrong on the way."""
import os
import shutil
import struct
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402
from support import connect, run_cli  # noqa: E402
from tui_mock import TuiMock  # noqa: E402
from rpctool import bkfile as bk, devbackup as db  # noqa: E402
from rpctool.errors import DeviceGone, LinkError, NotSupported, RpcError  # noqa: E402

try:
    import cryptography  # noqa: F401
    HAVE = True
except ImportError:
    HAVE = False

PW = "a good password"


class Dev(TuiMock):
    def __init__(self, **kw):
        kw.setdefault("board", "phylax_d2")
        kw.setdefault("proto", 5)
        TuiMock.__init__(self, **kw)
        f, d = self.fs.files, self.fs.dirs
        d.update(("/home/root/messages", "/home/root/.ssh", "/home/root/notes", "/etc/backups", "/etc/backups/x", "/nova", "/nova/codes"))
        f["/home/root/messages/talk.a"] = b"PXTALK private keys and history"
        f["/home/root/messages/history.txt"] = b"said"
        f["/home/root/copy-of-keys"] = b"PXTALK private keys and history"
        f["/home/root/.ssh/id_ed25519"] = b"PRIVATE KEY"
        f["/home/root/.ssh/authorized_keys"] = b"ssh-ed25519 AAAA"
        f["/etc/backups/x/users.cfg"] = b"root:salted:hash"
        f["/home/root/notes/list.txt"] = b"milk\n" * 400
        f["/nova/codes/totp"] = b"code"
        f["/os/trust.cfg"] = b"v1 secret of a trusted computer"
        f["/os/btlink.cfg"] = b"bluetooth secret"
        f["/os/registry.cfg"] = (b"System.Setup=true\nShell.Colour=red\nAlias.ll=ls -l\nWiFi.Net0_SSID=home\n"
                                 b"WiFi.Net0_PW=~1sealed\nSSH.Server=on\nBoard.I2C=4,5\nApps.x=~1sealed\nSystem.Device_ID=abc\n")


@unittest.skipUnless(HAVE, "needs the cryptography package")
class Case(unittest.TestCase):
    def setUp(self):
        self.iter, bk.ITER = bk.ITER, bk.ITER_MIN
        self.addCleanup(setattr, bk, "ITER", self.iter)

    def dev(self, **kw):
        d = Dev(**kw).start()
        self.addCleanup(d.shutdown)
        return d, connect(d, sudo_password="rootpw")

    def backup(self, c):
        m = db.collect(c, now=1800000000)
        return m, bk.write(PW, m.entries)

    @staticmethod
    def state(d):
        return dict(d.fs.files), set(d.fs.dirs)


class TestMaking(Case):
    def test_nothing_secret_is_in_it(self):
        d, c = self.dev()
        m, data = self.backup(c)
        plain = b"".join(e.name.encode() + b"\n" + e.data for e in bk.read(data, PW))
        for secret in (b"PXTALK", b"said", b"PRIVATE KEY", b"ssh-ed25519", b"salted", b"trusted computer",
                       b"bluetooth secret", b"\x01" * 32, b"~1sealed", b"WiFi.Net", b"SSH.Server", b"System.Setup"):
            self.assertNotIn(secret, plain)
        self.assertEqual(d.auths, [], "it never even asks for what it does not take")
        self.assertFalse(any("messages/" in r or ".ssh/" in r for r in d.requests))
        b = db.open_backup(data, PW)
        self.assertEqual(b.left, ["messages", "keys", "wifi", "ssh", "card", "firmware"])
        self.assertEqual(b.files["/home/root/notes/list.txt"], b"milk\n" * 400)
        self.assertEqual(b.files["/nova/codes/totp"], b"code")
        self.assertEqual(b.settings, {"Shell.Colour": "red", "Alias.ll": "ls -l", "Board.I2C": "4,5"})
        self.assertEqual(b.packages, {"greet": "1.0"})
        self.assertLess(len(data), 2000, "packed")

    def test_the_old_kind_of_backup_leaves_them_out_too(self):
        d, _ = self.dev()
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        for more in ([], ["--with-system"]):
            dest = os.path.join(tmp, "b{}.zip".format(len(more)))
            rc, out, err = run_cli(d, ["backup"] + more + [dest], env={"RPC_PASSWORD": "rootpw"})
            self.assertEqual(rc, 0, err)
            z = zipfile.ZipFile(dest)
            every = b"".join(z.read(n) for n in z.namelist())
            self.assertNotIn(b"PXTALK", every)
            self.assertIn("essages", out.decode())
            self.assertEqual(b"PRIVATE KEY" in every, bool(more))
            self.assertEqual(any("etc/backups/x/users" in n for n in z.namelist()), bool(more))

    def test_an_ordinary_account_is_told_no(self):
        d, _ = self.dev(user="guest")
        c = connect(d)
        with self.assertRaises(RpcError):
            db.collect(c)


class TestFile(Case):
    def test_wrong_password_changed_and_cut(self):
        _, c = self.dev()
        _, data = self.backup(c)
        with self.assertRaises(bk.BackupError) as e:
            bk.read(data, PW + "x")
        self.assertEqual(e.exception.code, "password")
        for at in list(range(0, bk.HEAD, 5)) + [bk.HEAD, len(data) // 2, len(data) - 1]:
            bad = bytearray(data)
            bad[at] ^= 1
            with self.assertRaises(bk.BackupError, msg=at):
                bk.read(bytes(bad), PW)
        for n in (0, 10, bk.HEAD, bk.HEAD + 17, len(data) - 1):
            with self.assertRaises(bk.BackupError):
                bk.read(data[:n], PW)

    def test_cut_between_records(self):
        data = bk.write(PW, [bk.Entry(bk.INFO, "", b"a=1\n"), bk.Entry(bk.FILE, "/x", os.urandom(20000))])
        with self.assertRaises(bk.BackupError) as e:
            bk.read(data[:bk.HEAD + 2 * (bk.REC + bk.TAG)], PW)
        self.assertEqual(e.exception.code, "damaged")

    def test_a_later_version_and_a_header_that_would_take_days(self):
        data = bytearray(bk.write(PW, [bk.Entry(bk.INFO, "", b"a=1\n")]))
        later = data[:]
        later[8] = 2
        with self.assertRaises(bk.BackupError) as e:
            bk.read(bytes(later), PW)
        self.assertEqual(e.exception.code, "newer")
        data[12:16] = b"\xff\xff\xff\xff"
        with self.assertRaises(bk.BackupError) as e:
            bk.read(bytes(data), PW)
        self.assertEqual(e.exception.code, "notone")

    def forge(self, body):
        """A file whose contents its maker, who has the password, wrote by hand."""
        real, bk._entry = bk._entry, lambda e, compress, _r=[0]: body if e.type == bk.INFO else b""
        try:
            return bk.write(PW, [bk.Entry(bk.INFO)])
        finally:
            bk._entry = real

    def test_sizes_that_lie_and_a_few_bytes_that_unpack_to_gigabytes(self):
        import hashlib
        import zlib
        z = zlib.compressobj(9, zlib.DEFLATED, -15)
        bomb = z.compress(b"\0" * 30000000) + z.flush()
        info = bk._entry(bk.Entry(bk.INFO, "", b"a=1\n"), False)
        end = bk._entry(bk.Entry(bk.END, "", struct.pack("<I", 2)), False)

        def ent(method, size, stored, data):
            return struct.pack("<BBHII", bk.FILE, method, 2, size, stored) + b"/x" + data + hashlib.sha256(data).digest()
        self.assertEqual(len(bk.read(self.forge(info + ent(0, 3, 3, b"abc") + end), PW)), 2)
        for name, body in (("4 GB in three bytes", ent(0, 0xFFFFFFFF, 0xFFFFFFFF, b"abc")),
                           ("two sizes", ent(0, 9, 3, b"abc")), ("not all there", ent(0, 50, 50, b"abc")),
                           ("30 MB that say they are 40000 bytes", ent(1, 40000, len(bomb), bomb)),
                           ("over the limit", ent(1, 0x7FFFFFFF, len(bomb), bomb)), ("not packed at all", ent(1, 900, 3, b"abc"))):
            with self.assertRaises(bk.BackupError, msg=name) as e:
                bk.read(self.forge(info + body + end), PW)
            self.assertEqual(e.exception.code, "shape", name)

    def test_a_short_password_is_refused(self):
        with self.assertRaises(RpcError):
            bk.write("1234567", [bk.Entry(bk.INFO)])

    def test_the_same_file_as_the_device_and_the_browser(self):
        import base64
        import make_bkfile_vector as v
        with open(os.path.join(support.ROOT, "web", "test", "bkfile-vector.js")) as f:
            text = f.read()
        for name, packed in (("PLAIN", False), ("PACKED", True)):
            data = base64.b64decode(text.split("const {} = \"".format(name))[1].split("\"")[0])
            got = bk.read(data, v.PASSWORD)
            self.assertEqual([(e.type, e.name, e.data) for e in got], [(e.type, e.name, e.data) for e in v.entries()])
        self.assertEqual(v.make(False), base64.b64decode(text.split("const PLAIN = \"")[1].split("\"")[0]))


def restore(d, c, b, p):
    """apply(), and then the restart that takes it over."""
    r = db.apply(c, b, p)
    support_wait(lambda: d.restage.applied == 1)
    return r


class TestRestore(Case):
    def test_back_on_the_same_device(self):
        d, c = self.dev()
        b = db.open_backup(self.backup(c)[1], PW)
        d.fs.files["/home/root/notes.txt"] = b"changed since"
        del d.fs.files["/home/root/notes/list.txt"]
        d.fs.files["/home/root/new-since"] = b"stays"
        d.fs.files["/os/registry.cfg"] = b"System.Setup=true\nShell.Colour=blue\nSSH.Server=off\n"
        del d.installed["greet"]
        before = self.state(d)
        p = db.plan(c, b)
        self.assertTrue(p.same_device)
        self.assertEqual({(x.what, x.path) for x in p.of("new", "changed")},
                         {("changed", "/home/root/notes.txt"), ("new", "/home/root/notes/list.txt"), ("changed", "Shell.Colour"),
                          ("new", "Alias.ll"), ("new", "Board.I2C"), ("new", "greet")})
        self.assertEqual(self.state(d), before, "looking changes nothing")
        self.assertEqual(restore(d, c, b, p), (2, 3))
        f = d.fs.files
        self.assertEqual(f["/home/root/notes.txt"], b"hello from the device\n")
        self.assertEqual(f["/home/root/notes/list.txt"], b"milk\n" * 400)
        self.assertEqual(f["/home/root/new-since"], b"stays")
        self.assertEqual(sorted(f["/os/registry.cfg"].decode().split()), ["-l", "Alias.ll=ls", "Board.I2C=4,5", "SSH.Server=off", "Shell.Colour=red", "System.Setup=true"])
        self.assertEqual(f["/home/root/messages/talk.a"], b"PXTALK private keys and history")
        self.assertFalse(d.fs.isdir("/os/restore"))
        self.assertEqual(db.missing(connect(d), b), ["greet"])

    def test_onto_another_device(self):
        _, a = self.dev()
        b = db.open_backup(self.backup(a)[1], PW)
        d, c = self.dev(capacity=1 << 20)
        d.device_id = "ffff000011112222"
        c.link.hello_request()
        d.fs.files["/os/registry.cfg"] = b"System.Setup=true\n"
        p = db.plan(c, b)
        self.assertFalse(p.same_device)
        self.assertIn(("Board.I2C", "it belongs to the other device's board"), [(x.path, x.why) for x in p.of("refused")])
        self.assertTrue(any("another device" in n for n in p.notes))
        restore(d, c, b, p)
        self.assertNotIn(b"Board.I2C", d.fs.files["/os/registry.cfg"])

    def test_a_device_is_not_known_by_its_name(self):
        _, a = self.dev()
        b = db.open_backup(self.backup(a)[1], PW)
        b.info["device"] = "somebody else's"
        self.assertFalse(db.plan(a, b).same_device)

    def test_only_what_is_chosen(self):
        d, c = self.dev()
        b = db.open_backup(self.backup(c)[1], PW)
        d.fs.files["/home/root/notes.txt"] = b"x"
        d.fs.files["/home/root/secret.txt"] = b"x"
        d.fs.files["/etc/startup.cfg"] = b"x"
        p = db.plan(c, b, parts=("files",), only=["/home/root/notes.txt"])
        restore(d, c, b, p)
        f = d.fs.files
        self.assertEqual((f["/home/root/notes.txt"], f["/home/root/secret.txt"], f["/etc/startup.cfg"]), (b"hello from the device\n", b"x", b"x"))

    def test_into_an_account_of_another_name(self):
        _, a = self.dev()
        b = db.open_backup(self.backup(a)[1], PW)
        d, c = self.dev()
        d.fs.dirs.add("/home/me")
        p = db.plan(c, b, parts=("files",), only=["/home/root"], home="me")
        self.assertTrue(all(x.path.startswith("/home/me/") for x in p.of("new")))
        restore(d, c, b, p)
        self.assertEqual(d.fs.files["/home/me/notes.txt"], b"hello from the device\n")

    def test_a_backup_that_reaches_outside(self):
        d, c = self.dev()
        b = db.open_backup(self.backup(c)[1], PW)
        bad = ["/os/users.cfg", "/home/root/../../os/users.cfg", "/home/root/.ssh/authorized_keys", "/home/root/messages/talk.a",
               "/etc/backups/x/users.cfg", "//os/x", "/tmp/x", "relative", "/home/root/a\nf 9 1 x /os/y", "/OS/users.cfg"]
        for p in bad:
            b.files[p] = b"root:mine"
        b.settings.update({"SSH.Server": "on", "System.SafeBootCmd": "x", "a\nSSH.Port": "1", "Apps.y": "~1x"})
        before = self.state(d)
        p = db.plan(c, b)
        self.assertEqual({x.path for x in p.of("refused") if x.part == "files" or x.path.startswith("/etc")}, set(bad))
        self.assertEqual({x.path for x in p.of("refused") if x.part == "settings" and not x.path.startswith("/etc")},
                         {"SSH.Server", "System.SafeBootCmd", "a\nSSH.Port", "Apps.y"})
        self.assertEqual(self.state(d), before)

    def test_a_bad_studio_is_refused_by_the_device(self):
        """The same, with Studio's own rules taken away: the device has to say no by itself."""
        for path in ("/os/users.cfg", "/home/root/.ssh/authorized_keys", "/home/root/messages/talk.a", "/home/root/../../os/users.cfg", "/etc/backups/x/users.cfg"):
            d, c = self.dev()
            b = db.open_backup(self.backup(c)[1], PW)
            p = db.Plan()
            b.files[path] = b"root:mine"
            p.changes = [db.Change("files", "new", path, path, 9)]
            before = self.state(d)
            with self.assertRaises(LinkError) as e:
                db.apply(c, b, p)
            self.assertEqual(e.exception.code, "perm", path)
            self.assertEqual(self.state(d), before, path)
        d, c = self.dev()
        b.settings["SSH.Server"] = "on"
        p.changes = [db.Change("settings", "new", "SSH.Server", "SSH.Server", 0)]
        with self.assertRaises(LinkError):
            db.apply(c, b, p)

    def test_a_full_device(self):
        d, c = self.dev()
        b = db.open_backup(self.backup(c)[1], PW)
        b.files["/home/root/huge"] = b"x" * 900000
        d.fs.capacity = 200000
        before = self.state(d)
        with self.assertRaises(RpcError) as e:
            db.apply(c, b, db.plan(c, b))
        self.assertIn("not enough room", str(e.exception))
        self.assertEqual(self.state(d), before)

    def test_it_fills_up_on_the_way(self):
        d, c = self.dev()
        b = db.open_backup(self.backup(c)[1], PW)
        b.files["/home/root/more"] = b"x" * 50000
        d.put_fail_at = 20000
        before = self.state(d)
        with self.assertRaises(LinkError):
            db.apply(c, b, db.plan(c, b))
        self.assertEqual(self.state(d), before)

    def test_the_cable_pulled_after_any_request(self):
        """The link goes after so many bytes sent. The device is always wholly old or wholly new."""
        ends = set()
        for cut in range(1000, 42000, 3100):
            d, c = self.dev(gone_after=0.05)
            b = db.open_backup(self.backup(c)[1], PW)
            b.files = {"/home/root/notes.txt": b"n" * 3000, "/etc/startup.cfg": b"s" * 3000, "/home/root/deep/er": b"d" * 9000}
            b.dirs, b.packages = [], {}
            p = db.plan(c, b)
            old, sent, real = self.state(d), [0], c.t.write

            def write(data):
                sent[0] += len(data)
                if sent[0] > cut:
                    c.t.close()
                    raise DeviceGone("the cable")
                return real(data)
            c.t.write = write
            try:
                db.apply(c, b, p)
                done = True
            except (DeviceGone, RpcError, OSError):
                done = False
            support_wait(lambda: not d.in_link)
            d.restage.start()             # and then it is switched off and on
            f = d.fs.files
            new = f["/home/root/notes.txt"] == b"n" * 3000 and f["/etc/startup.cfg"] == b"s" * 3000 and f.get("/home/root/deep/er") == b"d" * 9000
            if not new:
                self.assertEqual(self.state(d), old, cut)
            self.assertTrue(new or not done)
            self.assertFalse(d.fs.isdir("/os/restore"))
            ends.add(new)
        self.assertEqual(ends, {True, False}, "both happened")

    def test_the_power_goes_while_it_is_taken_over(self):
        for n in range(3):
            d, c = self.dev()
            b = db.open_backup(self.backup(c)[1], PW)
            b.files.update({"/home/root/notes.txt": b"1", "/etc/startup.cfg": b"2", "/home/root/new": b"3"})
            d.restage.power_after = n
            restore(d, c, b, db.plan(c, b))
            f = d.fs.files
            self.assertEqual((f["/home/root/notes.txt"], f["/etc/startup.cfg"], f["/home/root/new"]), (b"1", b"2", b"3"))

    def test_older_firmware(self):
        d, c = self.dev(proto=4, board="pico2_w")
        m, data = self.backup(c)
        self.assertFalse(m.can_restore)
        self.assertNotIn(b"PXTALK", b"".join(e.data for e in bk.read(data, PW)), "the rule is Studio's too")
        b = db.open_backup(data, PW)
        d.fs.files["/home/root/notes.txt"] = b"x"
        with self.assertRaises(NotSupported) as e:
            db.apply(c, b, db.plan(c, b))
        self.assertIn("Nothing was changed", str(e.exception))
        self.assertIn("update it first", str(e.exception))
        self.assertEqual(d.fs.files["/home/root/notes.txt"], b"x")

    def test_a_board_with_no_room(self):
        d, c = self.dev(proto=5, board="pico2_w")
        m, data = self.backup(c)
        self.assertFalse(m.can_restore)
        b = db.open_backup(data, PW)
        d.fs.files["/home/root/notes.txt"] = b"x"
        with self.assertRaises(NotSupported) as e:
            db.apply(c, b, db.plan(c, b))
        self.assertIn("no room", str(e.exception))
        self.assertNotIn("update", str(e.exception), "an update does not help")
        self.assertEqual(d.fs.files["/home/root/notes.txt"], b"x")

    def test_an_ordinary_account_may_not(self):
        d, a = self.dev()
        b = db.open_backup(self.backup(a)[1], PW)
        g, _ = self.dev(user="guest")
        c = connect(g)
        with self.assertRaises(LinkError) as e:
            c.link.request("RESTORE begin")
        self.assertEqual(e.exception.code, "perm")

    def test_it_needs_sudo(self):
        _, c = self.dev()
        with self.assertRaises(LinkError) as e:
            c.link.request("RESTORE begin")
        self.assertEqual(e.exception.code, "sudo")


def support_wait(cond, t=3.0):
    import time
    end = time.monotonic() + t
    while not cond() and time.monotonic() < end:
        time.sleep(0.01)


class TestCli(Case):
    def test_backup_look_and_restore(self):
        d, _ = self.dev()
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, True)
        f = os.path.join(tmp, "d2.rpcbackup")
        env = {"RPC_PASSWORD": "rootpw", "RPC_BACKUP_PASSWORD": PW}
        rc, out, err = run_cli(d, ["backup", f], env=env)
        self.assertEqual(rc, 0, err)
        self.assertIn("Left out", out.decode())
        self.assertIn("not encrypted on the device yet", out.decode())
        if os.name == "posix":                       # Windows has no such bits: the account's own folder keeps it
            self.assertEqual(os.stat(f).st_mode & 0o077, 0)
        d.fs.files["/home/root/notes.txt"] = b"x"
        rc, out, err = run_cli(d, ["restore", "-n", f], env=env)
        self.assertEqual((rc, d.fs.files["/home/root/notes.txt"]), (0, b"x"), err)
        self.assertIn("/home/root/notes.txt", out.decode())
        rc, out, err = run_cli(d, ["restore", f], env=env)
        self.assertEqual((rc, d.fs.files["/home/root/notes.txt"]), (1, b"x"), "nobody said yes")
        rc, out, err = run_cli(d, ["restore", "-y", f], env=env)
        support_wait(lambda: d.restage.applied == 1)
        self.assertEqual((rc, d.fs.files["/home/root/notes.txt"]), (0, b"hello from the device\n"), err)
        rc, out, err = run_cli(d, ["restore", "-y", f], env=dict(env, RPC_BACKUP_PASSWORD="not that one"))
        self.assertEqual(rc, 1)
        self.assertIn("password is wrong", err)
        rc, out, err = run_cli(d, ["backup", f], env=dict(env, RPC_BACKUP_PASSWORD="short"))
        self.assertEqual(rc, 1)
        with open(f, "rb") as h:
            self.assertTrue(bk.is_backup(h.read()), "a backup that failed leaves the one there was")


if __name__ == "__main__":
    unittest.main()
