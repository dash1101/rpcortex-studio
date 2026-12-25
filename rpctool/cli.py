"""rpc: drive an RPCortex v2 device from a computer, over its USB serial console.

Exit status: 0 success; 1 failure (for exec, the command's own status);
2 a usage mistake; 124 an exec that ran past --timeout; 130 Ctrl+C.
"""
import argparse
import getpass
import glob
import os
import platform
import posixpath
import re
import shutil
import sys
import tempfile
import time

from . import __version__
from . import backup as _backup, bkfile as _bkfile, devbackup as _devbackup
from . import boards as _boards
from . import bridge as _bridge
from . import flash as _flash
from . import gateway as _gateway
from . import sshre as _sshre
from . import esp as _esp
from . import repo as _repo
from . import scan as _scan
from . import term as _term
from . import transport
from . import trust as _trust
from . import web as _web
from .device import Device
from .errors import DeviceGone, LinkError, NotSupported, RpcError
from .link import Timing
from .pkg import install_bytes, needs_arch, thin_for
from .progress import Progress
from .util import human, quote, rate

EXIT_TIMEOUT = 124
EXIT_INTERRUPTED = 130


# --- output -----------------------------------------------------------------

def out(text=""):
    sys.stdout.write(text + "\n")
    sys.stdout.flush()


def out_bytes(data):
    buf = getattr(sys.stdout, "buffer", None)
    if buf is not None:
        sys.stdout.flush()
        buf.write(data)
        buf.flush()
    else:
        sys.stdout.write(data.decode("utf-8", "replace"))
        sys.stdout.flush()


def err(text):
    sys.stderr.write(text + "\n")
    sys.stderr.flush()


class Ctx(object):
    """The connection, opened the first time a command needs it."""

    def __init__(self, args, timing=None):
        self.args = args
        self.timing = timing or Timing()
        self.dev = None

    def note(self, text):
        if not getattr(self.args, "quiet", False):
            err(text)

    def _noise(self, line):
        if line.strip() and not getattr(self.args, "quiet", False):
            err("[device] " + line)

    def _password(self):
        env = os.environ.get("RPC_PASSWORD")
        if env:
            return env
        if sys.stdin.isatty():
            return getpass.getpass("Password for {} on the device: ".format(self.args.user))
        return None

    def _sudo_password(self):
        """The signed-in account's password, for sudo, asked for at the
        terminal. ($RPC_PASSWORD, when it is set, is used instead; it is the
        same account's.)"""
        if sys.stdin.isatty():
            who = self.dev.hello.get("user", "this account") if self.dev else "this account"
            if self.dev is not None and getattr(self.dev, "sudo_attempt", 0):
                err("That password was refused ({} of 3).".format(self.dev.sudo_attempt + 1))
            return getpass.getpass("Password for {} on the device (sudo): ".format(who))
        return None

    def port(self):
        return transport.choose_port(getattr(self.args, "port", None))

    def bridge(self, term=False):
        """The network bridge this host offers (link protocol 3), or None with
        --no-bridge. Each request it serves is logged on stderr."""
        a = self.args
        if getattr(a, "no_bridge", False):
            return None
        allow = []
        for item in getattr(a, "bridge_allow", None) or []:
            allow.extend(x for x in item.split(",") if x.strip())
        try:
            cap = _bridge.parse_size(getattr(a, "bridge_max", None) or _bridge.DEFAULT_MAX)
        except ValueError:
            raise RpcError("--bridge-max takes a size such as 8M or 512K")
        quiet = getattr(a, "quiet", False)
        if term:
            def log(text):
                if not quiet:
                    sys.stderr.write("\r\n[rpc] {}\r\n".format(text))
                    sys.stderr.flush()
            progress = None
        else:
            log = (lambda text: None) if quiet else (lambda text: err("[rpc] " + text))
            progress = (lambda name: self.progress("bridge " + name))
        return _bridge.Bridge(_bridge.Policy(allow, cap), log=log, progress=progress)

    def device(self):
        if self.dev is None:
            path = self.port()
            ser = transport.open_serial(path)
            # A password from the environment is a string, tried once; one
            # typed is asked for again if the device refuses it.
            dev = Device(transport.Transport(ser, path), user=getattr(self.args, "user", None),
                         password=self._password, timing=self.timing, on_noise=self._noise,
                         sudo_password=os.environ.get("RPC_PASSWORD") or self._sudo_password,
                         bridge=self.bridge())
            try:
                dev.connect()
            except BaseException:
                dev.close()
                raise
            self.dev = dev
            if dev.mode == "link":
                _remember_hello(path, dev.hello)
            if dev.mode == "legacy":
                self.note("note: this firmware has no link mode; working through the prompt "
                          "(legacy: no exit status from files, no get, ls or stat)")
            if getattr(self.args, "sudo", False):
                # Up front, so a long job is not stopped half way to ask.
                if dev.has_sudo:
                    dev.authenticate()
                else:
                    self.note("note: this firmware has no sudo; --sudo does nothing")
        return self.dev

    def progress(self, label):
        quiet = getattr(self.args, "quiet", False)
        return Progress(label, enabled=False if quiet else None)

    def close(self):
        if self.dev is not None:
            self.dev.close()
            self.dev = None


# --- helpers ----------------------------------------------------------------

def _read_local(path):
    with open(path, "rb") as f:
        return f.read()


def _put_one(ctx, dev, data, remote, label):
    p = ctx.progress(label)
    t0 = time.monotonic()
    try:
        digest = dev.put(data, remote, p)
    finally:
        p.done()
    secs = time.monotonic() - t0
    ctx.note("{} -> {}  {}  sha256 verified  ({:.1f} s, {})".format(
        label, remote, human(len(data)), secs, rate(len(data), secs)))
    return digest


def _get_one(ctx, dev, remote, size=None):
    p = ctx.progress(posixpath.basename(remote) or remote)
    t0 = time.monotonic()
    try:
        data = dev.get(remote, p)
    finally:
        p.done()
    secs = time.monotonic() - t0
    return data, secs


def _remote_target(dev, remote, name):
    """Where `name` lands when sent to `remote` (a directory or a file path)."""
    if remote is None:
        return "/" + name
    if remote.endswith("/"):
        return dev.abspath(remote + name)
    path = dev.abspath(remote)
    if dev.mode == "link" and dev.is_dir(path):
        return posixpath.join(path, name)
    return path


def _print_exec(r):
    out_bytes(r.output)


# --- commands ---------------------------------------------------------------

def cmd_ports(ctx, a):
    try:
        cands = transport.list_candidates(include_network=True)
    except RpcError as e:
        err("error: {}".format(e))
        cands = []
    for p in cands:
        out(p.label())
    drives = _flash.find_drives()
    for d in drives:
        out("{:<16} BOOTSEL drive ({})".format(d, _flash.drive_chip(d) or "unknown chip"))
    esps = _esp.list_ports()
    for dev, _kind, what in esps:
        out("{:<16} {}".format(dev, what))
    if not cands and not drives and not esps:
        err("No RPCortex device found. Is it plugged in with a data cable?")
        return 1
    return 0


_KB = r"\s*:?\s*(\d+)\s*KB"


def _num(pattern, text):
    m = re.search(pattern, text)
    return int(m.group(1)) if m else None


def cmd_info(ctx, a):
    dev = ctx.device()
    out("{:<10}{}".format("port", dev.t.name))
    out("{:<10}{}".format("mode", "link (protocol {})".format(dev.hello.get("proto", "?"))
                          if dev.mode == "link" else "legacy (firmware without link mode)"))
    if dev.mode == "link":
        order = ["os", "build", "board", "user", "cwd", "chunk", "exec_max"]
        for k in order + sorted(k for k in dev.hello if k not in order and k != "proto"):
            if k in dev.hello:
                out("{:<10}{}".format(k, dev.hello[k]))
    else:
        ver = dev.exec("ver").text.strip().splitlines()
        if ver:
            out("{:<10}{}".format("version", ver[0]))
    mem = dev.exec("meminfo").text
    total, free, big = _num("Total" + _KB, mem), _num("Free" + _KB, mem), _num("Largest block" + _KB, mem)
    if free is not None and total is not None:
        out("{:<10}{} KB free of {} KB{}".format("memory", free, total,
            ", largest block {} KB".format(big) if big is not None else ""))
    df = dev.exec("df").text
    total, used, free = _num("Total" + _KB, df), _num(r"\((\d+)%\)", df), _num("Free" + _KB, df)
    if free is not None and total is not None:
        out("{:<10}{} KB free of {} KB{}".format("storage", free, total,
            " ({}% used)".format(used) if used is not None else ""))
    return 0


def cmd_ssh(ctx, a):
    """An SSH login that follows the board through a restart (sshre.py)."""
    return _sshre.run(a.target, a.ssh_args, wait=a.wait)


def cmd_gateway(ctx, a):
    """A board's console as an SSH login on this computer (gateway.py)."""
    return _gateway.run(a.board, bridge=ctx.bridge(term=True))


def cmd_term(ctx, a):
    path = ctx.port()
    ser = transport.open_serial(path)
    t = transport.Transport(ser, path)
    try:
        _term.run(t, bridge=ctx.bridge(term=True))
    finally:
        t.close()
    return 0


# --- every board, and opening one (boards.py, scan.py) ------------------------

def _remember_hello(path, hello):
    """Keep what a link connection said about a USB board, for `rpc devices`,
    which never asks a board itself. Never in the way of the command."""
    try:
        _boards.remember_hello(_usb_serial(path), hello)
    except Exception:
        pass


def _subnets(a):
    nets = []
    for item in getattr(a, "subnet", None) or []:
        for part in item.split(","):
            if part.strip():
                try:
                    nets.append(_scan.parse_subnet(part.strip()))
                except ValueError as e:
                    raise RpcError(str(e))
    return nets or None


def _discover(ctx, a, scan=None):
    scan = (not a.no_scan) if scan is None else scan
    quiet = getattr(a, "quiet", False) or getattr(a, "json", False)
    log = None if quiet else ctx.note
    t0 = time.monotonic()
    data = _boards.load()
    rows = _boards.discover(scan=scan, timeout=a.timeout, subnets=_subnets(a), data=data, log=log)
    if scan and log:
        log("(looked for {:.1f} s)".format(time.monotonic() - t0))
    return rows, data


def cmd_devices(ctx, a):
    rows, data = _discover(ctx, a)
    default = _boards.default_index(rows, data)
    if a.json:
        import json
        out(json.dumps({"boards": [b.as_json() for b in rows],
                        "default": rows[default].key if default is not None else None},
                       indent=2))
        return 0 if rows else 1
    if not rows:
        err("No board found: none on USB, none answering on the network"
            "{}.".format("" if not a.no_scan else " (not looked for, --no-scan)"))
        return 1
    for line in _boards.table(rows, default):
        out(line)
    if default is not None:
        ctx.note("* the board chosen last time. 'rpc connect N' opens one.")
    return 0


def _direct_target(text):
    """A board named by where it is, opened without looking for the others:
    a serial port, user@host, or an IP address (with :port)."""
    if _boards.looks_like_port(text):
        return "port"
    user, host, _port = _boards.split_target(text)
    if user is not None:
        return "net"
    if re.match(r"^\d+\.\d+\.\d+\.\d+$", host or ""):
        return "net"
    return None


def _board_for_port(path):
    for b in _boards.usb_boards():
        if b.port == path or os.path.realpath(b.port) == os.path.realpath(path):
            return b
    b = _boards.Board(_boards.USB, "port:" + path, port=path)
    b.found = True
    b.busy = _boards.port_users(path) or None
    return b


def _board_for_host(text, data):
    user, host, port = _boards.split_target(text)
    port = port or _scan.SSH_PORT
    b = _boards.Board(_boards.NET, _boards.net_key(host, port), host=host, ssh_port=port)
    b.found = True
    for e in data.get("boards", []):
        if e.get("key") == b.key:
            b.merge(e)
    if user:
        b.user = user
        b.named_user = True
    return b


def _pick(ctx, a):
    """The board `rpc connect` is to open, and the remembered data."""
    target = a.target or getattr(a, "port", None)
    if target:
        kind = _direct_target(target)
        data = _boards.load()
        if kind == "port":
            return _board_for_port(target), data
        if kind == "net":
            return _board_for_host(target, data), data
        if not target.isdigit():
            # A name: what is plugged in and remembered first, without a scan.
            rows, data = _discover(ctx, a, scan=False)
            hits = [b for b in _boards.match(rows, target) if b.found is not False]
            if len(hits) == 1:
                return hits[0], data
        rows, data = _discover(ctx, a)
        hits = _boards.match(rows, target)
        if len(hits) == 1:
            return hits[0], data
        if not hits:
            if "." in target or ":" in target:
                return _board_for_host(target, data), data     # a host name
            raise RpcError("no board here is called '{}'. 'rpc devices' lists them.".format(target))
        lines = _boards.table(rows)
        raise RpcError("'{}' could be any of these; name one by its number:\n  {}".format(
            target, "\n  ".join(lines[rows.index(b) + 1] for b in hits)))
    rows, data = _discover(ctx, a)
    if not rows:
        raise RpcError("No board found: none on USB, none answering on the network. "
                       "'rpc connect user@address' opens one by its address.")
    default = _boards.default_index(rows, data)
    for line in _boards.table(rows, default):
        err(line)
    if not sys.stdin.isatty():
        raise RpcError("which board? 'rpc connect N' (its number above), a name, a port or an address")
    b = _boards.choose(rows, default)
    if b is None:
        raise RpcError("No board chosen.")
    return b, data


def _account(a, b):
    """The account for an SSH login: --user, user@ in the target, else asked,
    defaulting to the one used last time for this board."""
    if getattr(a, "user", None):
        return a.user
    if getattr(b, "named_user", False):
        return b.user
    default = b.user or getpass.getuser()
    if not sys.stdin.isatty():
        return default
    sys.stderr.write("Account on {} [{}]: ".format(b.where, default))
    sys.stderr.flush()
    line = sys.stdin.readline()
    if not line:
        raise RpcError("No account given.")
    return line.strip() or default


class _Watch(object):
    """The console's bytes on their way to the screen, read in passing: the
    shell's prompt (user@name:path>) says who is logged in and what the board
    calls itself, and an ESP32's boot ROM says it restarted, which a USB-serial
    chip does without its port going away."""

    PROMPT = re.compile(r"(?:^|[\r\n])([A-Za-z0-9_.-]{1,32})@([A-Za-z0-9_.-]{1,40}):[^\r\n]{0,200}?> ")
    # What `ver` and the login banner print: "RPCortex v2.0.823-beta  (Vela II)",
    # "Platform: pico2 (RP2350)".
    VERSION = re.compile(r"RPCortex (v\d+\.\d+[0-9A-Za-z.+-]*)")
    PLATFORM = re.compile(r"Platform\s*:\s*([A-Za-z0-9_]+)")

    def __init__(self, t, status=None, esp=False):
        self.t = t
        self.name = t.name
        self.status = status or sys.stderr
        self.esp = esp
        self.tail = b""
        self.user = None
        self.hostname = None
        self.os = None
        self.board = None

    def read(self, timeout):
        data = self.t.read(timeout)
        if data:
            seen = self.tail + data
            if self.esp and seen.find(b"ESP-ROM:", max(0, len(self.tail) - 7)) >= 0:
                self.status.write("\r\n[rpc] the board restarted. Its USB-serial chip keeps the "
                                  "port open, so the terminal carries on.\r\n")
                self.status.flush()
            text = transport.strip_ansi(seen).decode("utf-8", "replace")
            for m in self.PROMPT.finditer(text):
                self.user, self.hostname = m.group(1), m.group(2)
            for m in self.VERSION.finditer(text):
                self.os = m.group(1)
            for m in self.PLATFORM.finditer(text):
                self.board = m.group(1)
            self.tail = seen[-512:]
        return data

    def __getattr__(self, name):
        return getattr(self.t, name)


def _back_on(b, wait):
    """The board's console again after it went away, found by its serial number;
    None after `wait` seconds."""
    end = time.monotonic() + wait
    time.sleep(1.0)
    while time.monotonic() < end:
        try:
            for p in transport.list_candidates():
                if (b.serial and p.serial_number == b.serial) or (not b.serial and p.device == b.port):
                    time.sleep(0.5)            # the port is there a moment before the console
                    return p.device
        except RpcError:
            pass
        time.sleep(1.0)
    return None


def _open_console(ctx, a, b):
    if not b.found:
        raise RpcError("{} is not plugged in{}.".format(
            b.name or "that board", " (serial {})".format(b.serial) if b.serial else ""))
    busy = _boards.port_users(b.port)
    if busy:
        raise RpcError("{} is in use ({}); not opening it. Try again when that program "
                       "lets it go.".format(b.port, busy))
    esp = b.kind == _boards.ESP
    if b.serial:
        _boards.remember(b.key, chosen=True, kind=b.kind, serial=b.serial, port=b.port)
    port = b.port
    while True:
        t = _Watch(transport.Transport(transport.open_serial(port), port), esp=esp)
        try:
            # No bridge offer for an ESP32: it has Wi-Fi of its own, and one on
            # RPCortex v1 would print the offer's bytes. DEVICE-UNCONFIRMED: the
            # ESP32 console through here (open_serial with DTR and RTS asserted,
            # measured not to reset an S3 by `rpc exec`) has not been opened on
            # the board; its port was in use by another program.
            gone = _term.run(t, bridge=None if esp else ctx.bridge(term=True))
        finally:
            t.t.close()
            if b.serial and (t.user or t.hostname or t.os or t.board):
                _boards.remember(b.key, kind=b.kind, serial=b.serial, port=port,
                                 user=t.user, hostname=t.hostname, os=t.os, board=t.board)
        if not gone or esp or not a.wait:
            return 0
        # A Pico's console goes away when it restarts (reboot, update) and comes
        # back under the same serial number, perhaps on another port.
        # DEVICE-UNCONFIRMED: tested against stand-ins only (no board was
        # restarted for it); the half second after the port reappears is a guess.
        ctx.note("Waiting up to {:g} s for the board to come back (Ctrl+C stops)...".format(a.wait))
        try:
            port = _back_on(b, a.wait)
        except KeyboardInterrupt:
            return 0
        if port is None:
            err("The board did not come back within {:g} s.".format(a.wait))
            return 1
        ctx.note("Back on {}.".format(port))


def cmd_connect(ctx, a):
    b, data = _pick(ctx, a)
    if b.kind != _boards.NET:
        return _open_console(ctx, a, b)
    account = _account(a, b)
    _boards.remember(b.key, chosen=True, kind=_boards.NET, host=b.host, ssh_port=b.ssh_port,
                     user=account)
    ssh_args = []
    if b.ssh_port != _scan.SSH_PORT:
        ssh_args += ["-p", str(b.ssh_port)]
    for opt in a.ssh_option or []:
        ssh_args += ["-o", opt]
    ctx.note("ssh {}@{}{}".format(account, b.host, "" if b.ssh_port == _scan.SSH_PORT
                                  else " -p {}".format(b.ssh_port)))
    return _sshre.run("{}@{}".format(account, b.host), ssh_args, wait=a.wait or 0)


# Commands after which the board restarts by design: losing it then is the
# command working, not failing.
_RESTARTS = re.compile(r"(^|[;&|]\s*)(sudo\s+)?(reboot|restart|update\s+(online|from-file|install|rollback\s+--now))\b")


def cmd_exec(ctx, a):
    line = " ".join(a.command)
    dev = ctx.device()
    try:
        r = dev.exec(line, a.timeout)
    except DeviceGone:
        if _RESTARTS.search(line):
            out("The board is restarting.")
            return 0
        raise
    _print_exec(r)
    if r.truncated:
        err("[output cut off at {} bytes by the device]".format(dev.link.exec_max if dev.link else "?"))
    if r.timed_out:
        err("[timed out after {:g} s; interrupted with Ctrl+C]".format(a.timeout))
        return EXIT_TIMEOUT
    return r.rc


def cmd_ls(ctx, a):
    dev = ctx.device()
    path = a.path or "."
    if dev.mode != "link":
        r = dev.exec("ls " + quote(path))
        _print_exec(r)
        return r.rc
    ents = dev.ls(path)
    ents.sort(key=lambda e: (not e.is_dir, e.name.lower()))
    for e in ents:
        if e.is_dir:
            out("d  {:>9}  {}/".format("-", e.name))
        else:
            out("f  {:>9}  {}".format(e.size, e.name))
    return 0


def cmd_stat(ctx, a):
    dev = ctx.device()
    path = dev.abspath(a.path)
    st = dev.stat(path)
    if st is None:
        err("{}: no such file or directory".format(path))
        return 1
    if st[0] == "d":
        out("{}  directory".format(path))
    else:
        out("{}  file  {} bytes".format(path, st[1]))
    return 0


def _push_tree(ctx, dev, local, remote):
    failed = 0
    local = os.path.abspath(local)
    for dirpath, dirnames, filenames in os.walk(local):
        dirnames.sort()
        rel = os.path.relpath(dirpath, local)
        rdir = remote if rel == "." else posixpath.join(remote, *rel.split(os.sep))
        dev.mkdir(rdir, parents=True)
        for fn in sorted(filenames):
            lp = os.path.join(dirpath, fn)
            try:
                _put_one(ctx, dev, _read_local(lp), posixpath.join(rdir, fn), os.path.relpath(lp))
            except (LinkError, OSError) as e:
                failed += 1
                err("could not send {}: {}".format(lp, e))
    return 1 if failed else 0


def cmd_put(ctx, a):
    local = a.local
    if os.path.isdir(local):
        if not a.recursive:
            err("{} is a directory; use -r to send it and everything in it".format(local))
            return 1
        dev = ctx.device()
        base = os.path.basename(os.path.abspath(local))
        remote = dev.abspath(a.remote) if a.remote else "/" + base
        return _push_tree(ctx, dev, local, remote)
    data = _read_local(local)
    dev = ctx.device()
    remote = _remote_target(dev, a.remote, os.path.basename(local))
    _put_one(ctx, dev, data, remote, local)
    return 0


def _write_local(path, data):
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def cmd_get(ctx, a):
    dev = ctx.device()
    remote = dev.abspath(a.remote)
    st = dev.stat(remote)
    if st is None:
        err("{}: no such file or directory".format(remote))
        return 1
    if st[0] == "d":
        if not a.recursive:
            err("{} is a directory; use -r to fetch it and everything in it".format(remote))
            return 1
        base = a.local or (posixpath.basename(remote.rstrip("/")) or "device")
        failed = 0
        for d, ents in dev.walk(remote):
            rel = posixpath.relpath(d, remote)
            ldir = base if rel == "." else os.path.join(base, *rel.split("/"))
            os.makedirs(ldir, exist_ok=True)
            for e in ents:
                if e.is_dir:
                    continue
                rp = posixpath.join(d, e.name)
                try:
                    data, secs = _get_one(ctx, dev, rp, e.size)
                    _write_local(os.path.join(ldir, e.name), data)
                    ctx.note("{} -> {}  {}  sha256 verified".format(
                        rp, os.path.join(ldir, e.name), human(len(data))))
                except LinkError as ex:
                    failed += 1
                    err("could not fetch {}: {}".format(rp, ex))
        return 1 if failed else 0
    name = posixpath.basename(remote)
    local = a.local or name
    if os.path.isdir(local):
        local = os.path.join(local, name)
    data, secs = _get_one(ctx, dev, remote, st[1])
    _write_local(local, data)
    ctx.note("{} -> {}  {}  sha256 verified  ({:.1f} s, {})".format(
        remote, local, human(len(data)), secs, rate(len(data), secs)))
    return 0


def cmd_rm(ctx, a):
    dev = ctx.device()
    failed = 0
    for p in a.paths:
        try:
            r = dev.rm(p, a.recursive)
            _print_exec(r)
        except RpcError as e:
            failed += 1
            err("{}: {}".format(p, e))
    return 1 if failed else 0


def cmd_mkdir(ctx, a):
    dev = ctx.device()
    failed = 0
    for p in a.paths:
        try:
            dev.mkdir(p, parents=a.parents)
        except RpcError as e:
            failed += 1
            err("{}: {}".format(p, e))
    return 1 if failed else 0


def cmd_mv(ctx, a):
    dev = ctx.device()
    r = dev.mv(a.src, a.dst)
    _print_exec(r)
    return 0


def cmd_cat(ctx, a):
    dev = ctx.device()
    for p in a.paths:
        if dev.mode != "link":
            r = dev.exec("cat " + quote(p))
            _print_exec(r)
            if r.rc:
                return r.rc
            continue
        out_bytes(dev.get(dev.abspath(p)))
    return 0


def _board_arch(dev):
    board = dev.hello.get("board")
    # The device says which build it runs, from the firmware that added it.
    # xtensa (an ESP32-S3, WebAssembly only) is what the firmware's package
    # system calls that board; DEVICE-UNCONFIRMED: no v2 ESP32 image says it yet.
    if dev.hello.get("arch") in ("armv6m", "armv8m", "xtensa"):
        return dev.hello["arch"], board
    if not board and dev.mode != "link":
        m = re.search(r"Platform\s*:\s*(\S+)", dev.exec("ver").text)
        board = m.group(1) if m else None
    return _repo.board_arch(board), board


def cmd_install(ctx, a):
    if a.list:
        return _list_index(ctx, a)
    if not a.targets:
        err("name a package file or a package to install (or --list)")
        return 2
    dev = ctx.device()
    index = None
    failed = 0
    for target in a.targets:
        if os.path.isfile(target) or target.lower().endswith(".app"):
            if not os.path.isfile(target):
                err("{}: no such file".format(target))
                failed += 1
                continue
            data = _read_local(target)
            name = os.path.basename(target)
            ctx.note("Installing {} ({})".format(name, human(len(data))))
            if needs_arch(data):
                # A fat package: only the slice this board runs is sent. A thin
                # one built for another processor: refused here. Not knowing the
                # board, the file goes as it is and the device decides.
                try:
                    data, said = thin_for(data, name, a.arch or _board_arch(dev)[0])
                except RpcError as e:
                    err(str(e))
                    failed += 1
                    continue
                if said:
                    ctx.note(said)
        else:
            if index is None:
                index = _repo.load_index(a.index)
            arch, board = _board_arch(dev)
            arch = a.arch or arch
            if arch is None:
                # `pkg install <file>` does not check the architecture, so this
                # is the only thing standing between ARMv8-M code and an RP2040.
                raise RpcError("rpc does not know which architecture the board '{}' runs; "
                               "say with --arch armv6m (RP2040) or --arch armv8m (RP2350)"
                               .format(board or "?"))
            pkg = _repo.choose(index, target, arch)
            # One package, a build per target (index format 3): the one this
            # board runs best, as the device's own `pkg install` picks it.
            build = _repo.build_for(pkg, arch)
            what = "{} build".format(build.target) if pkg.multi else pkg.arch or "any architecture"
            ctx.note("Installing {} {} ({}) for {}".format(
                pkg.name, pkg.ver, what, board or arch or "this board"))
            p = ctx.progress("download " + pkg.name)
            try:
                data, verified = _repo.download(build, p)
            finally:
                p.done()
            if verified:
                ctx.note("Checksum verified against the index.")
            else:
                err("warning: the index publishes no checksum for {}; it is installed unverified"
                    .format(pkg.name))
            name = pkg.name + ".app"
        p = ctx.progress("send " + name)
        try:
            r = install_bytes(dev, data, name, p)
        finally:
            p.done()
        _print_exec(r)
        if r.rc:
            failed += 1
    return 1 if failed else 0


def _list_index(ctx, a):
    pkgs = _repo.load_index(a.index)
    arch = a.arch or (_repo.board_arch(a.board) if a.board else None)
    for p in sorted(pkgs, key=lambda p: p.name.lower()):
        tail = ""
        if p.kind and p.kind != "app":
            tail += "  [{}]".format(p.kind)
        if arch and not _repo.runs_on(p, arch):
            tail += "  (not for {})".format(arch)
        out("{:<14} {:<8} {:<8} {}{}".format(p.name, p.ver, p.arch or "any", p.desc, tail))
    return 0


def cmd_fetch(ctx, a):
    p = ctx.progress("download")
    try:
        data = _repo.fetch(a.url, p)
    finally:
        p.done()
    dev = ctx.device()
    remote = _remote_target(dev, a.remote, _repo.url_basename(a.url))
    _put_one(ctx, dev, data, remote, _repo.url_basename(a.url))
    return 0


def cmd_wget(ctx, a):
    dev = ctx.device()
    line = "wget " + quote(a.url)
    if a.remote:
        line += " " + quote(a.remote)
    r = dev.exec(line, a.timeout)
    _print_exec(r)
    if r.timed_out:
        return EXIT_TIMEOUT
    return r.rc


def _backup_password(new):
    """The password of an encrypted backup: $RPC_BACKUP_PASSWORD, or asked for."""
    env = os.environ.get("RPC_BACKUP_PASSWORD")
    if env:
        return env
    if not sys.stdin.isatty():
        raise RpcError("an encrypted backup needs a password; give it in RPC_BACKUP_PASSWORD")
    pw = getpass.getpass("Password for this backup{}: ".format(
        " (nobody can open it without)" if new else ""))
    if new and getpass.getpass("The same again: ") != pw:
        raise RpcError("the two are not the same")
    return pw


def _write_private(path, data):
    """Whole or not at all, and readable by this account alone."""
    tmp = path + ".part"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def _say_left(keys):
    out("Left out:")
    for k in keys:
        out("  " + _devbackup.LEFT_TEXT.get(k, k))


def _device_backup(ctx, a):
    if a.with_packages or a.with_system:
        raise RpcError("an encrypted backup always holds the settings and the names of the packages, and "
                       "never the packages themselves or the device's secrets; leave the --with options away")
    pw = _backup_password(True)
    if len(pw) < _bkfile.PASSWORD_MIN:
        raise RpcError("a backup's password has at least {} letters".format(_bkfile.PASSWORD_MIN))
    dev = ctx.device()
    m = _devbackup.collect(dev, progress=lambda path, sz: ctx.progress(posixpath.basename(path)))
    data = _bkfile.write(pw, m.entries)
    _bkfile.read(data, pw)
    _write_private(a.dest, data)
    out("Backed up {} file{}, {} settings and the names of {} package{} to {} ({}, encrypted)".format(
        m.files, "" if m.files == 1 else "s", m.settings, m.packages, "" if m.packages == 1 else "s", a.dest,
        human(len(data))))
    _say_left(m.left)
    if not m.can_restore:
        why = _devbackup.why_not(dev.hello)
        out(why[0].upper() + why[1:] + ".")
    return 0


def _device_restore(ctx, a):
    with open(a.src, "rb") as f:
        data = f.read(_bkfile.FILE_MAX + 1024 * 1024)
    b = _devbackup.open_backup(data, _backup_password(False))
    parts = [p for p in (a.parts.split(",") if a.parts else _devbackup.PARTS)]
    if any(p not in _devbackup.PARTS for p in parts):
        raise RpcError("--parts takes files, settings and packages, with commas between")
    if a.skip_packages:
        parts = [p for p in parts if p != "packages"]
    if a.skip_system:
        parts = [p for p in parts if p != "settings"]
    dev = ctx.device()
    p = _devbackup.plan(dev, b, parts, only=a.only, home=a.home,
                        progress=lambda path, sz: ctx.progress(posixpath.basename(path)))
    out("Backup of {} ({}), made {}".format(b.info.get("board", "?"), b.info.get("os", "?"),
                                           time.strftime("%Y-%m-%d %H:%M", time.localtime(int(b.info.get("made", "0") or 0)))))
    for n in p.notes:
        out(n)
    if b.left:
        _say_left(b.left)
    signs = {"new": "+", "changed": "~", "refused": "!"}
    for c in p.of("new", "changed", "refused"):
        out("  {} {:<8} {}{}".format(signs[c.what], c.part, c.path, "  ({})".format(c.why) if c.why else ""))
    same, todo = len(p.of("same")), p.of("new", "changed")
    out("{} to add, {} to replace, {} the same already, {} refused".format(
        len(p.of("new")), len(p.of("changed")), same, len(p.of("refused"))))
    if a.dry_run:
        return 0
    if not todo:
        return 0
    if not _devbackup.can_restore(dev):
        raise NotSupported(_devbackup.why_not(dev.hello) + ". Nothing was changed.")
    if not a.yes:
        if not sys.stdin.isatty():
            err("Not asked, since nothing here can answer; --yes does it. Nothing was changed.")
            return 1
        sys.stderr.write("Put it back? The device restarts. [y/N] ")
        sys.stderr.flush()
        if sys.stdin.readline().strip().lower() not in ("y", "yes"):
            return 1
    packages = [c.path for c in p.of("new") if c.part == "packages"]
    files, sets = _devbackup.apply(dev, b, p, log=err if not a.quiet else None,
                                   progress=lambda path, sz: ctx.progress(posixpath.basename(path)))
    out("{} file{} and {} settings are on the device{}".format(
        files, "" if files == 1 else "s", sets,
        "; it takes them over while it restarts now." if dev.gone else "."))
    if packages:
        out("Packages to install again: rpc install " + " ".join(packages))
    return 0


def cmd_backup(ctx, a):
    if a.dest.lower().endswith(_bkfile.EXT):
        return _device_backup(ctx, a)
    dev = ctx.device()
    if dev.mode != "link":
        raise NotSupported("backup needs link mode, which this firmware does not have")
    log = (lambda s: None) if a.quiet else (lambda s: err(s))
    n, size, skipped = _backup.backup(
        dev, a.dest, a.with_packages, log=log, warn=lambda s: err("warning: " + s),
        progress=lambda path, sz: ctx.progress(posixpath.basename(path)),
        with_system=a.with_system)
    out("Backed up {} file{}, {}, to {}{}".format(
        n, "" if n == 1 else "s", human(size), a.dest,
        "  ({} skipped)".format(skipped) if skipped else ""))
    out("Not included:")
    for what, option in _backup.not_included(a.with_packages, a.with_system):
        out("  {}{}".format(what, "  (add with {})".format(option) if option else ""))
    return 1 if skipped else 0


def _confirm_system(a):
    def ask(notice):
        err(notice)
        if a.yes:
            return True
        if not sys.stdin.isatty():
            err("Not asked, since nothing here can answer; --yes restores them, "
                "--skip-system leaves them.")
            return False
        sys.stderr.write("Replace them? [y/N] ")
        sys.stderr.flush()
        return sys.stdin.readline().strip().lower() in ("y", "yes")
    return ask


def cmd_restore(ctx, a):
    if os.path.isfile(a.src) and not a.src.lower().endswith(".zip"):
        return _device_restore(ctx, a)
    dev = ctx.device()
    log = (lambda s: None) if a.quiet else (lambda s: err(s))
    done, failed = _backup.restore(
        dev, a.src, packages=not a.skip_packages, dry_run=a.dry_run, log=log,
        warn=lambda s: err("warning: " + s),
        progress=lambda path, sz: ctx.progress(posixpath.basename(path)),
        system=not a.skip_system, confirm=_confirm_system(a))
    out("{} {} item{}{}".format("Would restore" if a.dry_run else "Restored", done,
                                "" if done == 1 else "s",
                                ", {} failed".format(failed) if failed else ""))
    if dev.gone:
        out("The device is restarting with the restored settings.")
    return 1 if failed else 0


def cmd_trust(ctx, a):
    dev = ctx.device()
    if a.what == "pair":
        name = a.name or "rpc on " + (platform.node() or "a computer")
        _trust.pair(dev, name[:32], on_code=lambda c: err(
            "The device is asking whether to trust this computer. Say yes there only if it "
            "shows {} {}.".format(c[:3], c[3:])))
        out("Trusted. RPC Studio's page can now ask to use the device's radios; each time "
            "somebody has to allow it on the device.")
        return 0
    if a.what == "forget":
        out("Forgotten here. Take this computer off the device's own list too: Settings, Computers."
            if _trust.forget(dev) else "This computer is not paired with that device.")
        return 0
    s = _trust.sign_in(dev)
    if s is None:
        out("This computer is not paired with that device: rpc trust pair")
        return 1
    out('Trusted as "{}". Copies of messages are {}.'.format(
        s.get("name", "").replace("%20", " ").replace("%25", "%"), "on" if s.get("messages") == "1" else "off"))
    return 0


def cmd_unlock(ctx, a):
    # Never on the command line or in the environment: a shell keeps the one, other programs see the other.
    def code(left):
        if not sys.stdin.isatty():
            raise RpcError("The code is only asked for at a terminal.")
        return getpass.getpass("The device's code ({} {} left): ".format(left, "try" if left == 1 else "tries"))
    out("Unlocked. The device shows that this computer did it."
        if _trust.unlock(ctx.device(), code) else "The device is not locked.")
    return 0


def cmd_reboot(ctx, a):
    dev = ctx.device()
    path = dev.t.name
    r = dev.reboot()
    if r is not None:
        _print_exec(r)
        return r.rc or 1
    ctx.close()
    out("Rebooting.")
    if a.wait:
        end = time.monotonic() + a.wait
        time.sleep(2.0)
        while time.monotonic() < end:
            try:
                s = transport.open_serial(path)
                s.close()
                out("Back on {}.".format(path))
                return 0
            except RpcError:
                time.sleep(1.0)
        err("{} did not come back within {} s".format(path, a.wait))
        return 1
    return 0


def _exec_simple(command):
    def run(ctx, a):
        r = ctx.device().exec(command)
        _print_exec(r)
        return r.rc
    return run


def _usb_serial(port):
    """The USB serial number of the board on `port`, for picotool --ser."""
    try:
        real = os.path.realpath(port)
        for p in transport.list_candidates():
            if p.device in (port, real) and p.serial_number:
                return p.serial_number
    except RpcError:
        pass
    return None


def _board_on(ctx):
    """Which board is on the console ("pico2_w"), asked over the link; None
    when it cannot be asked (a login prompt, older firmware, busy)."""
    try:
        return ctx.device().hello.get("board") or None
    except RpcError:
        return None
    finally:
        ctx.close()


def _esp_port(a):
    """The ESP32 to use: --port, or the one board that is (or may be) an ESP32."""
    if getattr(a, "port", None):
        return a.port
    found = _esp.list_ports()
    sure = [p for p in found if p[1] == "esp32"]
    pool = sure or found
    if len(pool) == 1:
        return pool[0][0]
    if not pool:
        raise RpcError("no ESP32 board found. Plug it in with a data cable, or name it with --port.")
    raise RpcError("more than one serial port could be an ESP32: {}. Name one with --port."
                   .format(", ".join(p[0] for p in pool)))


def cmd_esp(ctx, a):
    """ESP32 boards (esp.py): info, backup, flash."""
    port = _esp_port(a)
    if a.action == "info":
        info = _esp.identify(port)
        for k in ("chip", "features", "flash", "crystal", "mac"):
            if info.get(k):
                out("{:<9}{}".format(k, info[k]))
        b = _esp.has_backup(info)
        out("{:<9}{}".format("backup", b or "none on this computer ('rpc esp backup')"))
        return 0
    if a.action == "backup":
        dest = _esp.backup(port, dest=a.file)
        out("Saved {}".format(dest))
        return 0
    if a.action == "flash":
        if not a.file or a.file == "latest":
            # The latest release's image for the board, as `rpc flash latest`.
            return _flash_latest_esp(ctx, a, "esp32s3", port)
        off = int(a.offset, 0) if a.offset else None
        _esp.flash(port, a.file, offset=off, no_backup=a.no_backup)
        out("Done. The board restarts into what was written.")
        return 0
    raise RpcError("rpc esp info | backup [file] | flash [image.bin | latest]")


# --- rpc flash latest -----------------------------------------------------------
#
# The image for the board from the latest release (releases/latest.json and
# releases.json in the OS repository, written by its tools/release.py), checked
# against the release's SHA-256 before anything is written: the .uf2 for a Pico
# through its BOOTSEL drive, the whole-flash .factory.bin for an ESP32 through
# esptool (the board backed up first, as for any ESP image).

# The chip each ESP32 board's image must be for (esp.image_info's names).
ESP_CHIPS = {"esp32s3": "ESP32-S3"}


def _release_files(base):
    """(latest.json, releases.json) at `base`: a URL or a folder; the OS repository's
    releases/ on GitHub when not given."""
    from .tui import firmware as _fw
    if not base:
        return _fw.MANIFEST_URL, _fw.HISTORY_URL
    sep = "" if base.endswith(("/", os.sep)) else ("/" if "://" in base else os.sep)
    return base + sep + "latest.json", base + sep + "releases.json"


def _localize(url, base):
    """An image's URL from the manifest, read from `base` instead when that is a
    folder (a copy of releases/ on this computer): the same file name there."""
    if base and "://" not in base:
        return os.path.join(base, url.rsplit("/", 1)[-1])
    return url


def _same_port(a, b):
    try:
        return os.path.realpath(a) == os.path.realpath(b)
    except (OSError, ValueError):
        return a == b


def _is_esp_port(port):
    """Whether a named port is one esp.list_ports offers (Espressif's own USB, or a
    USB serial bridge): never a Pico, whose ports carry the Raspberry Pi id."""
    return any(_same_port(port, dev) for dev, _kind, _what in _esp.list_ports())


def _stable_port(port):
    """A port's /dev/serial/by-id name where there is one: an ESP32's own USB port
    comes back after a reset possibly under another ttyACM number."""
    real = os.path.realpath(port)
    for p in sorted(glob.glob("/dev/serial/by-id/*")):
        if os.path.realpath(p) == real:
            return p
    return port


def _latest_board(ctx, a):
    """(board, ESP32 port or None) for `rpc flash latest`: --board, else what is
    plugged in. An ESP32 is told by its USB port (nothing is opened to ask); a Pico
    is asked over the link which board it is."""
    port = getattr(a, "port", None) or os.environ.get("RPC_PORT", "").strip() or None
    board = getattr(a, "board", None)
    if board:
        board = board.lower()
        return board, (_esp_port(a) if _fw_is_esp(board) else None)
    if port:
        if _is_esp_port(port):
            return "esp32s3", port
        have = _board_on(ctx)
        if not have:
            raise RpcError("Could not ask the board on {} which it is; say with --board "
                           "(pico2_w, pico2, pico_w, pico or esp32s3).".format(port))
        return have, None
    picos = [p for p in transport.list_candidates() if p.rpcortex]
    esps = _esp.list_ports()
    if picos and esps:
        raise RpcError("A Pico and a possible ESP32 are both plugged in; name the board with "
                       "--port or --board.")
    if esps:
        return "esp32s3", _esp_port(a)
    if picos:
        have = _board_on(ctx)
        if not have:
            raise RpcError("Could not ask the board which it is; say with --board "
                           "(pico2_w, pico2, pico_w or pico).")
        return have, None
    raise RpcError("No board found to flash. Plug one in, or say which with --board "
                   "(a Pico already in BOOTSEL needs it).")


def _fw_is_esp(board):
    from .tui import firmware as _fw
    return _fw.is_esp(board)


def _read_release(a):
    """(entry for the board, the history, base) from the release files."""
    from .tui import firmware as _fw
    base = getattr(a, "releases", None)
    m_url, h_url = _release_files(base)
    manifest = _fw.load_json(m_url)
    try:
        history = _fw.load_json(h_url)
    except RpcError:
        history = None
    return manifest, history, base


def _flash_latest_esp(ctx, a, board, port):
    from .tui import firmware as _fw
    manifest, history, base = _read_release(a)
    entry = _fw.board_entry(manifest, board)
    if entry is None:
        raise RpcError("The latest release has no image for the {}.".format(board))
    url, sha = _fw.factory_source(entry, history)
    url = _localize(url, base)
    ver = _fw.display_ver(entry)
    name = url.replace("\\", "/").rsplit("/", 1)[-1]
    ctx.note("Downloading {} for the {} ({}).".format(ver, board, name))
    data, verified = _fw.download_factory(url, sha)
    want = ESP_CHIPS.get(board)
    info = _esp.image_info(data)
    if want and not info["chip"].upper().startswith(want.upper()):
        raise RpcError("{} is built for an {}, not an {}. Nothing was written."
                       .format(name, info["chip"], want))
    if verified:
        ctx.note("{} matches the release's SHA-256 ({}...).".format(name, sha[:16]))
    else:
        ctx.note("The release publishes no SHA-256 for {}; only that it is a whole-flash {} "
                 "image was checked.".format(name, want or "ESP32"))
    port = _stable_port(port)
    d = tempfile.mkdtemp(prefix="rpc-esp-")
    try:
        path = os.path.join(d, name or "firmware.factory.bin")
        with open(path, "wb") as f:
            f.write(data)
        _esp.flash(port, path, offset=0, no_backup=getattr(a, "no_backup", False), out=sys.stderr)
    finally:
        shutil.rmtree(d, True)
    out("Wrote {} ({}) to the {} on {}. Its files are kept (the filesystem is not part "
        "of the image).".format(ver, human(len(data)), board, port))
    return _after_esp_flash(ctx, a, port)


def _after_esp_flash(ctx, a, port, timeout=30.0, sleep=time.sleep):
    """esptool restarts the board when it is done; wait for its port to be there again.
    Nothing is typed at it: an ESP32 has no system packages to see to."""
    if getattr(a, "no_wait_port", False):
        return 0
    if port.startswith("/dev/"):
        present = lambda: os.path.exists(port)               # noqa: E731
    else:
        present = lambda: any(_same_port(port, dev) for dev, _k, _w in _esp.list_ports())  # noqa: E731
    sleep(1.0)
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if present():
            out("Back on {}.".format(port))
            return 0
        sleep(0.5)
    ctx.note("The board's port has not come back yet; give it a moment ('rpc ports').")
    return 0


def _flash_latest(ctx, a):
    from .tui import firmware as _fw
    board, esp_port = _latest_board(ctx, a)
    if _fw.is_esp(board):
        return _flash_latest_esp(ctx, a, board, esp_port)
    manifest, history, base = _read_release(a)
    entry = _fw.board_entry(manifest, board)
    if entry is None:
        raise RpcError("The latest release has no image for the {}.".format(board))
    url, sha = _fw.uf2_source(entry, history)
    url = _localize(url, base)
    ver = _fw.display_ver(entry)
    name = "rpcortex-v2-{}.uf2".format(board)
    ctx.note("Downloading {} for the {} ({}).".format(ver, board, name))
    data, verified = _fw.download_uf2(url, sha)
    want = _flash.uf2_board(data)
    if want and want != board:
        raise RpcError("The release's {} image says it is for a {}. Nothing was written."
                       .format(board, want))
    ctx.note("{} matches the release's SHA-256.".format(name) if verified else
             "The release publishes no SHA-256 for {}; only the UF2 format and the chip "
             "are checked.".format(name))
    d = tempfile.mkdtemp(prefix="rpc-uf2-")
    try:
        path = os.path.join(d, name)
        with open(path, "wb") as f:
            f.write(data)
        return _flash_uf2(ctx, a, path, data, again="latest")
    finally:
        shutil.rmtree(d, True)


def cmd_flash(ctx, a):
    if a.file == "latest" and not os.path.exists(a.file):
        return _flash_latest(ctx, a)
    data = _read_local(a.file)
    # An ESP32 image (it starts with the ESP image magic, not a UF2 block): esptool.
    if _esp.image_info(data) is not None:
        off = int(a.offset, 0) if getattr(a, "offset", None) else None
        _esp.flash(_esp_port(a), a.file, offset=off, no_backup=a.no_backup)
        out("Done. The board restarts into what was written.")
        return 0
    return _flash_uf2(ctx, a, a.file, data)


def _flash_uf2(ctx, a, path, data, again=None):
    """A .uf2 onto a Pico through its BOOTSEL drive (or picotool). `again` is what
    to tell the person to run next time, when `path` is a temporary copy."""
    chip = _flash.uf2_chip(data)
    want = _flash.uf2_board(data)
    drive = a.drive
    port = None
    serial = None
    if not drive and not a.no_reset:
        try:
            port = transport.choose_port(getattr(a, "port", None), esp32=False)
        except RpcError:
            port = None
        if port is not None:
            serial = _usb_serial(port)
            # The chip cannot tell a Pico 2 from a Pico 2 W; the board can. An
            # image for the other one boots, then waits for hardware that is
            # not there, and the recovery ladder never sees a failed start.
            if want and not a.force:
                have = _board_on(ctx)
                if have and have != want:
                    err("{} is for a {}, but the board on {} is a {}. Nothing was written "
                        "(--force writes it anyway).".format(os.path.basename(path), want, port, have))
                    return 1
                if not have:
                    ctx.note("Could not ask the board which it is; {} is for a {}.".format(
                        os.path.basename(path), want))
        if port is None:
            present = _flash.find_drives()
            if present:
                drive = present[0]
            elif _flash.bootsel_on_usb():
                # Already in BOOTSEL, with no drive mounted (a headless machine):
                # picotool below, or the drive if one mounts in a moment.
                ctx.note("A board is waiting in BOOTSEL.")
                drive = _flash.wait_for_drive(min(a.wait, 3))
                if not drive and sys.platform.startswith("linux") and _flash.picotool_load(path, serial=serial):
                    out("Loaded {} with picotool.".format(path))
                    return _after_flash(ctx, a, serial)
            else:
                err("No device found, and no BOOTSEL drive is mounted. Hold BOOTSEL while "
                    "plugging the board in, then run this again.")
                return 1
        else:
            ctx.note("Resetting {} into BOOTSEL (1200 baud)...".format(port))
            transport.touch_1200(port)
    if not drive:
        ctx.note("Waiting for the BOOTSEL drive...")
        drive = _flash.wait_for_drive(a.wait)
    if not drive:
        if sys.platform.startswith("linux") and _flash.picotool_load(path, serial=serial):
            out("Loaded {} with picotool.".format(path))
            return _after_flash(ctx, a, serial)
        if _flash.bootsel_on_usb():
            err("The board is in BOOTSEL, but nothing mounted its drive. Mount the drive "
                "labelled RP2350 or RPI-RP2 (or install picotool) and run "
                "'rpc flash {} --no-reset'.".format(again or path))
        else:
            err("No BOOTSEL drive appeared. Hold BOOTSEL while plugging the board in, "
                "then run 'rpc flash {} --no-reset'.".format(again or path))
        return 1
    dchip = _flash.drive_chip(drive)
    if chip and dchip and chip != dchip and not a.force:
        err("{} is built for {}, but the board on {} is an {}. Nothing was written."
            .format(path, chip, drive, dchip))
        return 1
    _flash.copy_uf2(data, drive, os.path.basename(path))
    out("Wrote {} ({}) to {}. The board restarts on its own; the files on it are kept."
        .format(os.path.basename(path), human(len(data)), drive))
    return _after_flash(ctx, a, serial)


def _after_flash(ctx, a, serial=None):
    """Wait for the console to come back (the board named by `serial` when known),
    then see to the build's system packages."""
    if a.no_wait_port:
        return 0
    end = time.monotonic() + 30
    while time.monotonic() < end:
        try:
            back = [p for p in transport.list_candidates() if p.rpcortex]
        except RpcError:
            break
        # The board that was flashed, by its serial number, and no other: with
        # several attached, the first console back is often somebody else's.
        if serial:
            back = [p for p in back if _usb_serial(p.device) == serial]
        if back:
            out("Back on {}.".format(back[0].device))
            # Commands go only to a board known to be the one flashed: by serial,
            # or the only RPCortex console there is.
            if not getattr(a, "no_system", False) and (serial or len(back) == 1):
                _system_packages(ctx, back[0].device)
            return 0
        time.sleep(1.0)
    ctx.note("The console has not come back yet; give it a moment ('rpc ports').")
    return 0


# What 'update system install' says while the boot fetch is running.
_SYS_BUSY = "being fetched already"


def _install_system_packages(dev, timeout=180.0, every=5.0, sleep=time.sleep, clock=time.monotonic):
    """'sudo update system install', waiting out the board's own boot fetch.

    A board with Wi-Fi fetches its system packages itself once it has joined, and
    turns a second install away while that runs. Trying again is a safe probe: it
    is refused at once while the fetch runs, and once it has finished it either
    finds everything there or installs what is missing. Returns the last result."""
    r = dev.exec("sudo update system install", 300)
    end = clock() + timeout
    while r.rc != 0 and _SYS_BUSY in (r.text or "") and clock() < end:
        sleep(every)
        r = dev.exec("sudo update system install", 300)
    return r


def _system_packages(ctx, port):
    """After a flash, the system packages of the build now running: commands of the
    OS that live in packages rather than the firmware (RPCortex v2's PACKAGES.md,
    "System packages"). A board with Wi-Fi fetches them itself once it is joined;
    one without gets them here, through this computer's bridge, from the release.
    'update system' answers 0 when they are all there. Firmware from before them
    has no such subcommand and prints no table: then nothing more is done."""
    try:
        ctx.close()
        ctx.args.port = port
        # A board just started may answer before its accounts are read ("no
        # account called root", seen on a Pico): a few tries, a few seconds apart.
        for attempt in range(4):
            try:
                dev = ctx.device()
                break
            except RpcError:
                ctx.close()
                if attempt == 3:
                    raise
                time.sleep(3.0)
        r = dev.exec("update system", 60)
        if r.rc == 0 or "installed" not in (r.text or ""):
            return
        ctx.note("Installing this build's system packages (top, fetch, settings)...")
        r = _install_system_packages(dev)
        text = r.text.strip()
        if text:
            out(text)
        if r.rc != 0:
            ctx.note("They were not all installed; 'rpc exec \"sudo update system install\"' tries again.")
    except Exception as e:                       # never fail a flash that worked
        ctx.note("Could not check the system packages ({}); 'rpc exec \"update system\"' "
                 "shows where they stand.".format(e))


def cmd_image(ctx, a):
    """rpc image show | plan | build | apply (imagecli.py)."""
    from . import imagecli
    return imagecli.run(ctx, a)


def cmd_web(ctx, a):
    d = _web.find_web_dir(a.dir)
    src = a.build_source or None
    if a.build_listen and not src:
        raise RpcError("--build-listen is for the build API, which --build-source switches on")
    if src:
        from . import buildapi
        host = a.build_listen or "127.0.0.1"
        builder = buildapi.Builder(src)
        gate = buildapi.Gate(host, a.web_port)
        return _web.serve(d, a.web_port, open_browser=not a.no_browser, host=host,
                          build=(builder, gate))
    if d is None:
        # No local copy: the same tool is on the RPCortex site, and a browser
        # with Web Serial (Chrome, Edge, Opera) uses it from there just as well.
        out("The browser tool: " + _web.HOSTED_URL)
        if not a.no_browser:
            import webbrowser
            webbrowser.open(_web.HOSTED_URL)
        return 0
    return _web.serve(d, a.web_port, open_browser=not a.no_browser)


def cmd_tui(ctx, a):
    # The TUI opens and owns the port itself (a worker thread, reconnecting
    # after an unplug), so it is handed the options, not ctx's connection.
    from . import tui as _tui
    return _tui.run(a)


def cmd_bridge(ctx, a):
    """rpc bridge: serve every board's network port until stopped (netbridge.py)."""
    from . import netbridge
    if a.install or a.uninstall:
        if a.uninstall:
            out(netbridge.uninstall())
            return 0
        extra = ["--lan"] if a.lan else []
        out("rpc bridge will start at every login: " + netbridge.install(extra))
        return 0
    allow = []
    for item in getattr(a, "bridge_allow", None) or []:
        allow.extend(x for x in item.split(",") if x.strip())
    try:
        cap = _bridge.parse_size(getattr(a, "bridge_max", None) or _bridge.DEFAULT_MAX)
    except ValueError:
        raise RpcError("--bridge-max takes a size such as 8M or 512K")
    quiet = getattr(a, "quiet", False)
    log = (lambda text: None) if quiet else (lambda text: err("[rpc bridge] " + text))
    try:
        netbridge.serve(lan=a.lan, allow=allow, max_bytes=cap,
                        port=getattr(a, "port", None), log=log)
    except KeyboardInterrupt:
        return 0
    return 0


def cmd_watch(ctx, a):
    dev = ctx.device()
    line = " ".join(a.command)
    tty = sys.stdout.isatty()
    try:
        while True:
            r = dev.exec(line, a.timeout)
            if tty:
                sys.stdout.write("\x1b[H\x1b[2J")
            out("every {:g} s: {}    {}  rc={}".format(a.every, line, time.strftime("%H:%M:%S"), r.rc))
            out()
            _print_exec(r)
            if a.count:
                a.count -= 1
                if a.count == 0:
                    return 0
            time.sleep(a.every)
    except KeyboardInterrupt:
        return 0


# --- the parser -------------------------------------------------------------

def _common(p, suppress, short_port=True, port=True):
    d = (lambda v: argparse.SUPPRESS) if suppress else (lambda v: v)
    if port:
        flags = ("-p", "--port") if short_port else ("--port",)
        p.add_argument(*flags, default=d(None),
                       help="serial port (default: $RPC_PORT, else the one RPCortex device found)")
    p.add_argument("-u", "--user", default=d(None),
                   help="log in as this account if the device is at a login prompt "
                        "(password asked for, or $RPC_PASSWORD)")
    p.add_argument("-q", "--quiet", action="store_true", default=d(False),
                   help="no progress or notes, only results and errors")
    p.add_argument("--sudo", action="store_true", default=d(False),
                   help="give the device the password for sudo before starting (it is "
                        "otherwise asked for when first needed; $RPC_PASSWORD is used if set)")
    p.add_argument("--no-bridge", action="store_true", default=d(False),
                   help="do not offer a device without a network of its own this computer's "
                        "connection (the bridge is on by default; LINK.md)")
    p.add_argument("--bridge-allow", action="append", default=d(None), metavar="HOST",
                   help="fetch only from these hosts for the device (repeat, or a comma list; "
                        ".example.com covers its subdomains). Default: any http or https URL")
    p.add_argument("--bridge-max", default=d(None), metavar="SIZE",
                   help="the most one bridged fetch may bring in (default 8M)")


def build_parser():
    ap = argparse.ArgumentParser(
        prog="rpc", description="Drive an RPCortex v2 device over its USB serial console.",
        epilog="'rpc <command> --help' describes each command. Exit status: 0 ok, 1 failed, "
               "2 usage, 124 exec timed out, 130 interrupted.")
    ap.add_argument("--version", action="version", version="rpcortex-studio " + __version__)
    _common(ap, False)
    sub = ap.add_subparsers(dest="cmd", metavar="<command>")
    common = argparse.ArgumentParser(add_help=False)
    _common(common, True)
    no_short = argparse.ArgumentParser(add_help=False)       # mkdir keeps -p for --parents
    _common(no_short, True, short_port=False)
    no_port = argparse.ArgumentParser(add_help=False)        # web's --port is the HTTP port
    _common(no_port, True, port=False)

    def add(name, func, help_, aliases=(), parent=common):
        p = sub.add_parser(name, help=help_, description=help_, parents=[parent],
                           aliases=list(aliases))
        p.set_defaults(func=func)
        return p

    add("ports", cmd_ports, "list connected devices and BOOTSEL drives")
    add("info", cmd_info, "show the device's version, board, memory and storage")
    add("term", cmd_term, "an interactive terminal on the console (Ctrl+] quits)",
        aliases=("shell",))
    p = add("gateway", cmd_gateway,
            "a board's console for an SSH login to this computer: one session at a time, "
            "starting and ending at the board's login prompt (README, 'SSH to a wired board')")
    p.add_argument("board", nargs="?", default=None,
                   help="the board's serial number or a piece of it, or its port "
                        "(the only board attached when left out)")

    def discovery_options(p):
        p.add_argument("--no-scan", action="store_true",
                       help="do not look on the network; list USB and remembered boards only")
        p.add_argument("-t", "--timeout", type=float, default=1.0,
                       help="how long each network address gets to answer, in seconds (default 1)")
        p.add_argument("--subnet", action="append", default=None, metavar="CIDR",
                       help="look here instead of this computer's own networks "
                            "(192.168.1.0/24; repeat, or a comma list)")

    p = add("devices", cmd_devices,
            "list every board this computer can reach: on USB, on the network (a short look "
            "for SSH servers that greet as RPCortex), and remembered ones", aliases=("list",),
            parent=no_port)
    discovery_options(p)
    p.add_argument("--json", action="store_true", help="the list as JSON")

    p = add("connect", cmd_connect,
            "open a board: its console over USB, or an SSH login over the network. With "
            "nothing named, list them and ask (plain 'rpc' in a terminal does this too)",
            parent=no_port)
    p.add_argument("target", nargs="?", default=None, metavar="N|name|address|port",
                   help="a number from 'rpc devices', a name (board, serial number or a piece "
                        "of it), an address (user@host, host:port) or a serial port")
    discovery_options(p)
    p.add_argument("-o", dest="ssh_option", action="append", default=None, metavar="OPTION",
                   help="an option for ssh, as ssh -o takes it (repeat)")
    p.add_argument("--wait", type=float, default=120,
                   help="how long to wait for a board that restarts, to carry on with it, in "
                        "seconds (default 120; 0 does not wait)")

    p = add("ssh", cmd_ssh,
            "log in to a board over SSH, and back in by itself when it restarts "
            "(reboot, update); everything else is the system's ssh", parent=no_port)
    p.add_argument("target", help="user@board, or a Host from ~/.ssh/config")
    p.add_argument("ssh_args", nargs=argparse.REMAINDER,
                   help="more arguments for ssh, e.g. -p 2222 (after the target)")
    p.add_argument("--wait", type=float, default=120,
                   help="how long to wait for a restarting board, in seconds (default 120)")

    p = add("exec", cmd_exec, "run a command line and exit with its status")
    p.add_argument("command", nargs="+", help="the command line (quote it to keep ; | > for the device)")
    p.add_argument("-t", "--timeout", type=float, default=None,
                   help="send Ctrl+C after this many seconds (exit status 124)")

    p = add("ls", cmd_ls, "list a directory")
    p.add_argument("path", nargs="?", default=None)

    p = add("stat", cmd_stat, "show whether a path is a file or a directory, and its size")
    p.add_argument("path")

    p = add("put", cmd_put, "send a file (or with -r a directory) to the device")
    p.add_argument("local")
    p.add_argument("remote", nargs="?", default=None,
                   help="path on the device (default: /<name>); a directory puts it inside")
    p.add_argument("-r", "--recursive", action="store_true")

    p = add("get", cmd_get, "fetch a file (or with -r a directory) from the device")
    p.add_argument("remote")
    p.add_argument("local", nargs="?", default=None, help="default: its name, here")
    p.add_argument("-r", "--recursive", action="store_true")

    p = add("rm", cmd_rm, "remove files (-r: directories and what is in them)")
    p.add_argument("paths", nargs="+")
    p.add_argument("-r", "--recursive", action="store_true")

    p = add("mkdir", cmd_mkdir, "make directories", parent=no_short)
    p.add_argument("paths", nargs="+")
    p.add_argument("-p", "--parents", action="store_true",
                   help="make missing parents too; an existing directory is fine")

    p = add("mv", cmd_mv, "move or rename a file or directory")
    p.add_argument("src")
    p.add_argument("dst")

    p = add("cat", cmd_cat, "print files")
    p.add_argument("paths", nargs="+")

    p = add("install", cmd_install, "install a package file (.app) or a package from the repository")
    p.add_argument("targets", nargs="*", metavar="file.app|name")
    p.add_argument("--list", action="store_true", help="show what the repository offers")
    p.add_argument("--index", default=None,
                   help="package index URL or file (default: the official repository)")
    p.add_argument("--arch", choices=("armv6m", "armv8m", "xtensa"), default=None,
                   help="override the architecture taken from the board")
    p.add_argument("--board", default=None, help="with --list: mark what does not run on this board")

    p = add("fetch", cmd_fetch, "download a URL on this computer and send it to the device")
    p.add_argument("url")
    p.add_argument("remote", nargs="?", default=None, help="default: /<name from the URL>")

    p = add("wget", cmd_wget, "have the device download a URL itself (over its own network, "
            "or this computer's through the bridge)")
    p.add_argument("url")
    p.add_argument("remote", nargs="?", default=None)
    p.add_argument("-t", "--timeout", type=float, default=None)

    p = add("backup", cmd_backup, "the whole device in one encrypted file (name.rpcbackup), "
            "or its files in a directory or a .zip, not encrypted")
    p.add_argument("dest", metavar="name.rpcbackup|dir|file.zip")
    p.add_argument("--with-packages", action="store_true",
                   help="include the installed packages (/os/pkg/*.app)")
    p.add_argument("--with-system", action="store_true",
                   help="include the settings and Wi-Fi networks, the accounts, the device key "
                        "and the SSH host key (needs sudo)")

    p = add("restore", cmd_restore, "put a backup back on the device")
    p.add_argument("src", metavar="name.rpcbackup|dir|file.zip")
    p.add_argument("--parts", metavar="LIST", help="of an encrypted backup, only these: "
                   "files,settings,packages")
    p.add_argument("--only", metavar="PATH", action="append",
                   help="of an encrypted backup, only this file or folder (may be given again)")
    p.add_argument("--home", metavar="ACCOUNT", help="put the backup's home folder into this "
                   "account's, for a device where the account has another name")
    p.add_argument("--skip-packages", action="store_true",
                   help="do not reinstall packages the backup holds")
    p.add_argument("--skip-system", action="store_true",
                   help="leave the system files as they are, even if the backup holds them")
    p.add_argument("-y", "--yes", action="store_true",
                   help="replace the system files without asking")
    p.add_argument("-n", "--dry-run", action="store_true", help="say what would be done")

    p = add("trust", cmd_trust, "be a computer a Phylax D2 trusts: pair, look, or forget it")
    p.add_argument("what", nargs="?", choices=("status", "pair", "forget"), default="status")
    p.add_argument("--name", help="what the device calls this computer")

    add("unlock", cmd_unlock, "open the lock of a Phylax D2 that trusts this computer")

    p = add("reboot", cmd_reboot, "restart the device")
    p.add_argument("--wait", type=float, nargs="?", const=60.0, default=None,
                   help="wait (up to this many seconds, default 60) for the port to come back")

    add("log", _exec_simple("logdump"), "show the device's log (logdump)")
    add("ps", _exec_simple("ps"), "list the device's tasks")

    p = add("flash", cmd_flash, "write firmware: a .uf2 through the BOOTSEL drive (files are "
            "kept), or an ESP32 image through esptool (a backup of the board is taken first); "
            "'latest' downloads the board's image from the latest release and checks it first")
    p.add_argument("file", metavar="file.uf2|image.bin|latest")
    p.add_argument("--board", default=None,
                   help="latest: which board's image (pico2_w, pico2, pico_w, pico, esp32s3); "
                        "default: the one plugged in")
    p.add_argument("--releases", default=None,
                   help="latest: where latest.json and releases.json are (a URL or a folder)")
    p.add_argument("--offset", default=None, help="ESP32: where the image goes (a whole-flash image goes at 0 by itself)")
    p.add_argument("--no-backup", action="store_true", help="ESP32: write without backing the board up first")
    p.add_argument("--no-reset", action="store_true",
                   help="the board is already in BOOTSEL; do not reset it")
    p.add_argument("--drive", default=None, help="the BOOTSEL drive's mount point")
    p.add_argument("--wait", type=float, default=20.0, help="seconds to wait for the drive")
    p.add_argument("--force", action="store_true", help="write even if the chip or the board does not match")
    p.add_argument("--no-wait-port", action="store_true",
                   help="do not wait for the console to come back")
    p.add_argument("--no-system", action="store_true",
                   help="do not install the build's system packages afterwards")

    p = add("esp", cmd_esp, "ESP32 boards: info (chip, flash, PSRAM), backup of the whole flash, flash an image")
    p.add_argument("action", choices=("info", "backup", "flash"))
    p.add_argument("file", nargs="?", default=None,
                   help="backup: where to save it; flash: the image (none, or 'latest': the "
                        "latest release's ESP32-S3 image, downloaded and checked)")
    p.add_argument("--releases", default=None,
                   help="flash latest: where latest.json and releases.json are (a URL or a folder)")
    p.add_argument("--no-wait-port", action="store_true",
                   help="flash latest: do not wait for the board's port to come back")
    p.add_argument("--offset", default=None, help="flash: where the image goes")
    p.add_argument("--no-backup", action="store_true", help="flash: do not back the board up first")

    p = add("image", cmd_image, "custom images: the flash and each feature of the image on the "
            "board (show), another one estimated (plan), built from an RPCortex checkout (build), "
            "and put on the board after backing it up (apply)")
    isub = p.add_subparsers(dest="action", metavar="<show|plan|build|apply>")
    isub.required = True

    def iadd(name, help_):
        q = isub.add_parser(name, help=help_, description=help_, parents=[common])
        return q

    def feature_lists(q, against):
        q.add_argument("--with", dest="with_", action="append", default=[], metavar="A,B",
                       help="features to add, {} (repeat, or a comma list)".format(against))
        q.add_argument("--without", action="append", default=[], metavar="C,D",
                       help="features to leave out, {}".format(against))

    q = iadd("show", "the board's flash (the firmware against its slot, the files) and each "
                     "feature, in or out, largest first")
    q.add_argument("--watch", type=float, nargs="?", const=3.0, default=None, metavar="SECONDS",
                   help="look again every few seconds (default 3) until Ctrl+C")
    q.add_argument("-c", "--count", type=int, default=0, help="with --watch: stop after this many")
    q.add_argument("--json", action="store_true", help="what the board said, as JSON")
    q = iadd("plan", "estimate the image with these changes to the one on the board, from the "
                     "board's measured table, against its slot")
    feature_lists(q, "to the image on the board")
    q = iadd("build", "build an image from a checkout of the RPCortex repository "
                      "(tools/release.py image; needs the ARM toolchain and the pico-sdk)")
    q.add_argument("--source", default=None, metavar="DIR",
                   help="the RPCortex checkout (default: $RPCORTEX_SOURCE)")
    q.add_argument("--board", default=None,
                   help="pico2_w, pico2, pico_w, pico, esp32s3 or phylax_d2 (default: the board plugged in)")
    feature_lists(q, "to the board's standard image, as build.sh takes them")
    q = iadd("apply", "back the board up (files, packages, settings, and a copy of the whole "
                      "flash), write an image, then show what changed")
    q.add_argument("file", metavar="file.uf2|image.bin")
    q.add_argument("--backup-dir", default=None, metavar="DIR",
                   help="where the copies go (default: ~/.rpcortex/backups)")
    q.add_argument("--no-flash-dump", action="store_true",
                   help="no copy of the whole flash (it needs picotool, or esptool on an ESP32)")
    q.add_argument("--force", action="store_true",
                   help="write even if a copy failed or the image is for another board")
    q.add_argument("--no-restore-packages", action="store_true",
                   help="do not install again from the backup a package that is gone afterwards")
    q.add_argument("--offset", default=None, help="ESP32: where the image goes")
    q.add_argument("--wait", type=float, default=20.0, help="seconds to wait for BOOTSEL")
    q.add_argument("--no-wait-port", action="store_true",
                   help="do not wait for the board to come back, nor compare afterwards")
    q.add_argument("--no-system", action="store_true",
                   help="do not install the build's system packages afterwards")

    p = add("web", cmd_web, "serve the browser tool on localhost and open it", parent=no_port)
    p.add_argument("--port", dest="web_port", type=int, default=8765,
                   help="the HTTP port on localhost (default 8765)")
    p.add_argument("--dir", default=None, help="serve a local copy of the browser tool (the web folder of this repository) instead of opening the hosted one")
    p.add_argument("--no-browser", action="store_true")
    p.add_argument("--build-source", default=None, metavar="CHECKOUT",
                   help="build OS images for the Image tab from this RPCortex checkout (it needs "
                        "the ARM toolchain and the pico-sdk); the page names only a board and features")
    p.add_argument("--build-listen", default=None, metavar="ADDRESS",
                   help="listen on this address instead of localhost (0.0.0.0: every network), so a "
                        "phone can build too; every request then needs the token printed at start")

    from . import tui as _tui
    p = add("tui", cmd_tui, "a full-screen program for the device (files, packages, "
            "firmware, log, console)")
    _tui.add_arguments(p, connection=False)

    p = add("bridge", cmd_bridge, "give every board plugged in this computer's connection, "
            "all the time (its network port; firmware v2.0.69x or later)")
    p.add_argument("--lan", action="store_true",
                   help="let boards reach this computer's own network too (the router, other machines); off by default")
    p.add_argument("--install", action="store_true", help="start it at every login (systemd, launchd or the Startup folder)")
    p.add_argument("--uninstall", action="store_true", help="stop starting it at login")

    p = add("watch", cmd_watch, "run a command again every few seconds")
    p.add_argument("command", nargs="+")
    p.add_argument("-n", "--every", type=float, default=2.0, help="seconds between runs (default 2)")
    p.add_argument("-c", "--count", type=int, default=0, help="stop after this many runs")
    p.add_argument("-t", "--timeout", type=float, default=None)
    return ap


def main(argv=None, timing=None):
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass
    ap = build_parser()
    argv = list(sys.argv[1:] if argv is None else argv)
    a = ap.parse_args(argv)
    if not getattr(a, "func", None):
        # Nothing but options: in a terminal, the list of boards and a question
        # (rpc connect). Anywhere else (a script, a pipe) the help, as before.
        if not (sys.stdin.isatty() and sys.stdout.isatty()):
            ap.print_help()
            return 2
        a = ap.parse_args(argv + ["connect"])
    ctx = Ctx(a, timing)
    try:
        return a.func(ctx, a) or 0
    except KeyboardInterrupt:
        err("interrupted")
        return EXIT_INTERRUPTED
    except LinkError as e:
        err("error: {} [{}]".format(e.message or e.code, e.code))
        return 1
    except RpcError as e:
        err("error: {}".format(e))
        return 1
    except BrokenPipeError:
        # `rpc ... | head`: the reader has gone, which is not an error here.
        try:
            os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        except (OSError, AttributeError, ValueError):
            pass
        return 0
    except OSError as e:
        err("error: {}".format(e))
        return 1
    finally:
        try:
            ctx.close()
        except KeyboardInterrupt:
            pass
