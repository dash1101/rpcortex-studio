"""rpc ssh: an SSH login to a board that follows it through a restart.

A board tells its SSH clients before it restarts (`reboot`, `update`): the session
ends with "the board is restarting". OpenSSH then exits, and the next login is the
person's to type once the board is back. This runs the system's `ssh` and, when a
session ends that way, waits for the board's SSH port to answer again and logs
straight back in. Any other ending (logout, a refused password, a lost network) ends
this too, with ssh's own exit status.

ssh does all of the SSH: keys, known_hosts, agent, its config. What it writes about
the connection (the reason it closed, "Permission denied") goes to a log file
(`ssh -E`), which is how the reason can be read; this prints that log afterwards,
so nothing it said is lost.
"""
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time

from .errors import RpcError

RESTARTING = "the board is restarting"
# What ssh says when it reaches a board that is up but whose SSH server is not
# ready yet (it starts after Wi-Fi, and a board turns quick reconnects away for a
# moment). Only retried in the minutes after a restart, never on a first login.
NOT_READY = ("kex_exchange_identification", "Connection reset", "Connection refused",
             "Connection closed by", "No route to host")


def _pause(seconds):
    time.sleep(seconds)                     # its own name, so a test can stand in for it


def resolve(ssh, target, ssh_args):
    """Host and port as ssh itself will use them (aliases and ~/.ssh/config included)."""
    try:
        out = subprocess.run([ssh, "-G"] + list(ssh_args) + [target], capture_output=True,
                             text=True, timeout=15).stdout
    except (OSError, subprocess.SubprocessError):
        out = ""
    host, port = None, 22
    for line in out.splitlines():
        k, _, v = line.partition(" ")
        if k == "hostname" and v:
            host = v.strip()
        elif k == "port" and v.strip().isdigit():
            port = int(v.strip())
    if not host:
        host = target.rsplit("@", 1)[-1]
    return host, port


def wait_for_port(host, port, seconds, out=sys.stderr):
    """True once host:port accepts a connection, False after `seconds`."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            with socket.create_connection((host, port), timeout=1.5):
                return True
        except OSError:
            _pause(1)
    return False


def run(target, ssh_args=(), wait=120, ssh=None, out=sys.stderr):
    ssh = ssh or shutil.which("ssh")
    if not ssh:
        raise RpcError("no ssh program found (OpenSSH comes with Linux, macOS and Windows 10 "
                       "and later)")
    host = port = None
    attempt = 0
    restarted_at = None
    while True:
        attempt += 1
        fd, log = tempfile.mkstemp(prefix="rpc-ssh-", suffix=".log")
        os.close(fd)
        try:
            rc = subprocess.call([ssh, "-E", log] + list(ssh_args) + [target])
            with open(log, "r", errors="replace") as f:
                said = f.read()
        finally:
            try:
                os.unlink(log)
            except OSError:
                pass
        if said:
            out.write(said if said.endswith("\n") else said + "\n")
            out.flush()
        if rc == 255 and restarted_at is not None and RESTARTING not in said and \
                any(m in said for m in NOT_READY) and time.monotonic() - restarted_at < wait:
            _pause(2)
            continue
        if rc != 255 or RESTARTING not in said:
            return rc
        restarted_at = time.monotonic()
        if host is None:
            host, port = resolve(ssh, target, ssh_args)
        out.write("rpc ssh: the board is restarting; logging back in when it is up "
                  "(Ctrl+C stops).\n")
        out.flush()
        # The old firmware may still be listening for a moment after it said goodbye:
        # a little first, so the reconnect is to the board that came back.
        _pause(3)
        if not wait_for_port(host, port, wait, out):
            raise RpcError("{}:{} did not come back within {} s".format(host, port, wait))
        _pause(1)                           # the listener is up a moment before the server
