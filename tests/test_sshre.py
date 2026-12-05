"""`rpc ssh`: back in after the board says it is restarting, and only then.

A stand-in for ssh, a script that writes what it is told to its -E log and exits with
a given status, plays each session; a local listener plays the board coming back."""
import io
import os
import socket
import stat
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402,F401
from rpctool import sshre  # noqa: E402
from rpctool.errors import RpcError  # noqa: E402

FAKE = r'''#!/usr/bin/env python3
import os, sys
d = os.path.dirname(os.path.abspath(__file__))
a = sys.argv[1:]
if a[0] == "-G":
    print("hostname 127.0.0.1"); print("port " + open(os.path.join(d, "port")).read()); sys.exit(0)
log = a[a.index("-E") + 1]
runs = os.path.join(d, "runs")
n = int(open(runs).read()) if os.path.exists(runs) else 0
open(runs, "w").write(str(n + 1))
plays = open(os.path.join(d, "plays")).read().split("|")
said, rc = plays[min(n, len(plays) - 1)].split("=")
open(log, "w").write(said)
sys.exit(int(rc))
'''


@unittest.skipIf(os.name == "nt", "the stand-in ssh is a Python script, which Windows cannot run as a program")
class Reconnect(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.ssh = os.path.join(self.dir.name, "ssh")
        with open(self.ssh, "w") as f:
            f.write(FAKE)
        os.chmod(self.ssh, os.stat(self.ssh).st_mode | stat.S_IEXEC)
        self.lsn = socket.socket()
        self.lsn.bind(("127.0.0.1", 0))
        self.lsn.listen(8)
        threading.Thread(target=self._accept, daemon=True).start()
        with open(os.path.join(self.dir.name, "port"), "w") as f:
            f.write(str(self.lsn.getsockname()[1]))
        self._pause = sshre._pause
        sshre._pause = lambda s: None              # no real waiting in a test
        self.err = io.StringIO()

    def _accept(self):
        while True:
            try:
                c, _ = self.lsn.accept()
                c.close()
            except OSError:
                return

    def tearDown(self):
        sshre._pause = self._pause
        self.lsn.close()
        self.dir.cleanup()

    def play(self, *sessions):
        with open(os.path.join(self.dir.name, "plays"), "w") as f:
            f.write("|".join(sessions))

    def runs(self):
        with open(os.path.join(self.dir.name, "runs")) as f:
            return int(f.read())

    def test_logs_back_in_after_a_restart(self):
        self.play("Received disconnect from 10.1.1.20 port 22:11: the board is restarting\n=255",
                  "=0")
        self.assertEqual(sshre.run("root@board", ssh=self.ssh, out=self.err), 0)
        self.assertEqual(self.runs(), 2)
        self.assertIn("logging back in", self.err.getvalue())
        self.assertIn("the board is restarting", self.err.getvalue())

    def test_a_server_not_ready_yet_after_a_restart_is_tried_again(self):
        self.play("Received disconnect from x port 22:11: the board is restarting\n=255",
                  "kex_exchange_identification: read: Connection reset by peer\n=255", "=0")
        self.assertEqual(sshre.run("root@board", ssh=self.ssh, out=self.err), 0)
        self.assertEqual(self.runs(), 3)

    def test_a_reset_on_a_first_login_is_not_retried(self):
        self.play("kex_exchange_identification: read: Connection reset by peer\n=255")
        self.assertEqual(sshre.run("root@board", ssh=self.ssh, out=self.err), 255)
        self.assertEqual(self.runs(), 1)

    def test_follows_more_than_one_restart(self):
        r = "Received disconnect from x port 22:11: the board is restarting\n=255"
        self.play(r, r, "=0")
        self.assertEqual(sshre.run("root@board", ssh=self.ssh, out=self.err), 0)
        self.assertEqual(self.runs(), 3)

    def test_a_logout_ends_it(self):
        self.play("=0")
        self.assertEqual(sshre.run("root@board", ssh=self.ssh, out=self.err), 0)
        self.assertEqual(self.runs(), 1)

    def test_a_lost_connection_is_not_a_restart(self):
        self.play("Connection to 10.1.1.20 closed by remote host.\n=255")
        self.assertEqual(sshre.run("root@board", ssh=self.ssh, out=self.err), 255)
        self.assertEqual(self.runs(), 1)
        self.assertIn("closed by remote host", self.err.getvalue())

    def test_a_refused_password_is_not_retried(self):
        self.play("root@board: Permission denied (password).\n=255")
        self.assertEqual(sshre.run("root@board", ssh=self.ssh, out=self.err), 255)
        self.assertEqual(self.runs(), 1)

    def test_a_board_that_never_comes_back_is_reported(self):
        self.play("Received disconnect from x port 22:11: the board is restarting\n=255")
        self.lsn.close()
        with self.assertRaises(RpcError) as c:
            sshre.run("root@board", ssh=self.ssh, wait=0.5, out=self.err)
        self.assertIn("did not come back", str(c.exception))


if __name__ == "__main__":
    unittest.main()
