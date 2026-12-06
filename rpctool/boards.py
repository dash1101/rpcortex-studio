"""Every board this computer can reach, in one list: `rpc devices` and `rpc connect`.

Three sources, merged into one row per board:

  * USB. The serial ports themselves, from the USB descriptors alone: a Pico's
    console (Raspberry Pi's vendor ID; RPCortex v2 says "RPCortex" and gives its
    serial number) and a USB-serial chip an ESP32 may sit behind (a CH343, CP210x
    and the like). No port is opened. Asking a board which board and firmware it
    is means a Ctrl+C and a `link` typed at its console, which stops whatever it
    is running and types into a login prompt, so that is never done for a list:
    what is known comes from the remembered boards below.
  * The network. Boards with Wi-Fi run an SSH server whose greeting names it
    (scan.py).
  * Remembered boards, in `devices.json` in rpc's settings folder (beside the
    TUI's, see tui/themes.py): every board `rpc connect` opened, with the account
    used and the address or serial number, and what any rpc command learnt about
    it over the link (board, firmware, account). A remembered board that is not
    found now is listed too, marked so.

A USB board is known by its serial number, never its port name, which changes
from one plug-in to the next.
"""
import json
import os
import re
import sys
import time

from . import esp as _esp
from . import scan as _scan
from . import transport

USB = "usb"          # a Pico's own USB console
ESP = "esp"          # a USB-serial chip (an ESP32's, perhaps)
NET = "ssh"          # an SSH server on the network

STORE_NAME = "devices.json"
KEEP = 50            # remembered boards, most recent first


# --- the remembered boards ------------------------------------------------------

def store_path():
    env = os.environ.get("RPC_DEVICES_FILE")
    if env:
        return env
    from .tui import themes
    return os.path.join(themes.config_dir(), STORE_NAME)


def load(path=None):
    path = path or store_path()
    try:
        with open(path, "r") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {"boards": []}
    if not isinstance(data, dict) or not isinstance(data.get("boards"), list):
        return {"boards": []}
    data["boards"] = [b for b in data["boards"] if isinstance(b, dict) and b.get("key")]
    return data


def save(data, path=None):
    """Write it whole, through a temporary file; a failure (a read-only home) is
    not worth stopping a connection for."""
    path = path or store_path()
    try:
        d = os.path.dirname(path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(data, f, indent=2, sort_keys=True)
        os.replace(tmp, path)
        return True
    except OSError:
        return False


def usb_key(serial):
    return "usb:" + serial


def net_key(host, port=_scan.SSH_PORT):
    return "net:{}:{}".format(host, port)


def remember(key, path=None, chosen=False, **fields):
    """Add what is known about a board to its remembered entry (made if new).
    Fields that are None are left as they were. `chosen` makes it the default
    for next time."""
    data = load(path)
    boards = data["boards"]
    entry = None
    for b in boards:
        if b.get("key") == key:
            entry = b
            break
    if entry is None:
        entry = {"key": key}
    else:
        boards.remove(entry)
    for k, v in fields.items():
        if v is not None and v != "":
            entry[k] = v
    entry["seen"] = int(time.time())
    boards.insert(0, entry)
    del boards[KEEP:]
    if chosen:
        data["last"] = key
    return save(data, path)


def remember_hello(serial, hello, path=None):
    """What a link connection said about a USB board (rpc info, exec, ...)."""
    if not serial or not hello:
        return False
    return remember(usb_key(serial), path, kind=USB, serial=serial,
                    board=hello.get("board"), os=hello.get("os"),
                    build=hello.get("build"), user=hello.get("user"))


# --- a row ----------------------------------------------------------------------

class Board(object):
    def __init__(self, kind, key, port=None, host=None, ssh_port=_scan.SSH_PORT,
                 serial=None, product=None, what=None):
        self.kind = kind
        self.key = key
        self.port = port            # the serial port, for USB and ESP
        self.host = host            # the address, for the network
        self.ssh_port = ssh_port
        self.serial = serial
        self.product = product
        self.what = what            # how it was found: the USB product, the SSH greeting
        self.found = False          # here now (plugged in, or answered the scan)
        self.busy = None            # "python, pid 1234": another program has the port
        self.board = None           # pico2_w, from the link
        self.os = None
        self.build = None
        self.user = None            # the account last used or seen
        self.hostname = None        # the shell prompt's name for the board
        self.remembered = None      # its entry in devices.json
        self.note = None

    @property
    def where(self):
        if self.kind == NET:
            return self.host if self.ssh_port == _scan.SSH_PORT else "{}:{}".format(self.host, self.ssh_port)
        return self.port or "-"

    @property
    def firmware(self):
        if self.os and self.build and self.build not in self.os:
            return "{} ({})".format(self.os, self.build)
        return self.os or ""

    @property
    def name(self):
        return self.board or self.hostname or ""

    def merge(self, entry):
        """Fill in what the remembered entry knows and this row does not."""
        self.remembered = entry
        for k in ("board", "os", "build", "user", "hostname"):
            if getattr(self, k) is None and entry.get(k):
                setattr(self, k, entry[k])
        if self.kind == ESP and entry.get("board") is None and entry.get("label"):
            self.board = entry["label"]

    def status(self):
        if self.found is None:
            return self.note or "not looked for"
        if not self.found:
            if self.kind == NET:
                return "not found now"
            return "not plugged in"
        if self.busy:
            return "in use ({})".format(self.busy)
        if self.note:
            return self.note
        return ""

    def as_json(self):
        return {"kind": self.kind, "key": self.key, "where": self.where, "port": self.port,
                "host": self.host, "ssh_port": self.ssh_port if self.kind == NET else None,
                "serial": self.serial, "product": self.product, "what": self.what,
                "found": self.found, "busy": self.busy, "board": self.board, "os": self.os,
                "build": self.build, "user": self.user, "hostname": self.hostname,
                "remembered": self.remembered is not None, "status": self.status()}


# --- USB ------------------------------------------------------------------------

def port_users(path):
    """Who else has a serial port open, as "name, pid N" (Linux, from /proc; a
    process of another account is not visible). None where this cannot be seen,
    "" when nobody."""
    if not sys.platform.startswith("linux") or not os.path.isdir("/proc"):
        return None
    try:
        real = os.path.realpath(path)
    except OSError:
        return None
    me = os.getpid()
    users = []
    for pid in os.listdir("/proc"):
        if not pid.isdigit() or int(pid) == me:
            continue
        fd_dir = os.path.join("/proc", pid, "fd")
        try:
            fds = os.listdir(fd_dir)
        except OSError:
            continue
        for fd in fds:
            try:
                if os.readlink(os.path.join(fd_dir, fd)) == real:
                    try:
                        with open(os.path.join("/proc", pid, "comm")) as f:
                            comm = f.read().strip()
                    except OSError:
                        comm = "?"
                    users.append("{}, pid {}".format(comm, pid))
                    break
            except OSError:
                continue
    return "; ".join(users)


def by_id_path(device, serial):
    """/dev/serial/by-id/... for a port on Linux, which keeps its name across a
    replug; the device itself elsewhere."""
    d = "/dev/serial/by-id"
    if not os.path.isdir(d):
        return device
    real = os.path.realpath(device)
    for n in sorted(os.listdir(d)):
        p = os.path.join(d, n)
        if os.path.realpath(p) == real:
            return p
    return device


def list_comports():
    """pyserial's list of serial ports; [] without pyserial."""
    try:
        transport._pyserial()
        from serial.tools import list_ports
        return list(list_ports.comports())
    except Exception:
        return []


def usb_boards(comports=None):
    """A Board per console and per possible ESP32, from the descriptors alone."""
    comports = list_comports() if comports is None else comports
    out = []
    for p in comports:
        vid, pid = p.vid, p.pid
        if vid is None:
            continue
        sn = p.serial_number or ""
        if vid == transport.RPI_VID:
            info = transport.PortInfo(p.device, p.description, vid, pid, p.manufacturer,
                                      p.product, sn, getattr(p, "interface", "") or "")
            if info.network:
                continue           # the board's network port, for rpc bridge; not a console
            if pid in transport.BOOTSEL_PIDS:
                continue
            what = "RPCortex" if info.rpcortex else (p.product or p.description or "Pico")
            b = Board(USB, usb_key(sn) if sn else "port:" + p.device, port=p.device,
                      serial=sn or None, product=p.product, what=what)
            out.append(b)
            continue
        kind = _esp.classify(vid, pid)
        if kind:
            chip = "ESP32 (Espressif USB)" if kind == "esp32" else \
                "{}, maybe an ESP32".format(_esp.BRIDGES[(vid, pid)])
            b = Board(ESP, usb_key(sn) if sn else "port:" + p.device, port=p.device,
                      serial=sn or None, product=p.product, what=chip)
            out.append(b)
    for b in out:
        b.found = True
        b.busy = port_users(b.port) or None
    out.sort(key=lambda b: (b.kind != USB, b.port))
    return out


# --- everything -----------------------------------------------------------------

def discover(scan=True, timeout=1.0, subnets=None, data=None, comports=None,
             nets=None, prober=None, log=None):
    """[Board], numbered in this order: on USB, on the network, then remembered
    boards not found now. `subnets` (IPv4Networks) replaces the networks this
    computer is on; `nets`, `comports` and `prober` are for tests."""
    data = load() if data is None else data
    rows = usb_boards(comports)
    remembered = {b["key"]: b for b in data.get("boards", [])}
    by_key = {}
    for b in rows:
        by_key[b.key] = b

    # The network: every address of this computer's networks, and every remembered one.
    net_rows = []
    known_hosts = []
    for e in data.get("boards", []):
        if e.get("kind") == NET and e.get("host"):
            known_hosts.append((e["host"], int(e.get("ssh_port") or _scan.SSH_PORT)))
    if scan:
        if subnets:
            nets = [(n, None) for n in subnets]
        elif nets is None:
            nets = _scan.local_networks()
        hosts = _scan.hosts_of(nets)
        if log:
            log("Looking for boards on {} ({} addresses)...".format(
                ", ".join(str(n) for n, _own in nets) or "no network", len(hosts)))
        found = _scan.scan(hosts, _scan.SSH_PORT, timeout, prober=prober)
        # Remembered boards on another port, or outside these networks: asked directly.
        extra = [(h, p) for h, p in known_hosts if p != _scan.SSH_PORT or h not in found and h not in hosts]
        for h, p in extra:
            state, g = (prober or _scan.probe)(h, p, timeout)
            if state is not _scan.NOTHING:
                found[(h, p)] = (state, g)
        for k in sorted(found, key=_host_order):
            host, port = k if isinstance(k, tuple) else (k, _scan.SSH_PORT)
            state, g = found[k]
            key = net_key(host, port)
            if not _scan.is_rpcortex(g) and key not in remembered and state != _scan.CLOSED:
                continue           # someone else's SSH server, or one that holds on silently
            b = Board(NET, key, host=host, ssh_port=port, what=g["line"] if g else None)
            b.found = True
            if g is None:
                # A board with both its SSH sessions in use closes a new connection
                # before its greeting, and so does one turning quick reconnects away.
                b.note = "closed at once without a greeting (a board does this with both " \
                         "its SSH sessions in use)"
            elif not _scan.is_rpcortex(g):
                b.note = "now answers as {}".format(g["software"])
            net_rows.append(b)
            by_key[key] = b
    rows.extend(net_rows)

    for b in rows:
        if b.key in remembered:
            b.merge(remembered[b.key])
    for e in data.get("boards", []):
        if e["key"] in by_key:
            continue
        kind = e.get("kind") or (NET if e["key"].startswith("net:") else USB)
        if kind == NET:
            b = Board(NET, e["key"], host=e.get("host"),
                      ssh_port=int(e.get("ssh_port") or _scan.SSH_PORT))
            if not scan:
                b.note = "not looked for (--no-scan)"
                b.found = None
        else:
            b = Board(kind, e["key"], port=e.get("port"), serial=e.get("serial"))
        b.merge(e)
        rows.append(b)
        by_key[e["key"]] = b
    return rows


def _host_order(k):
    host, port = k if isinstance(k, tuple) else (k, _scan.SSH_PORT)
    try:
        parts = tuple(int(x) for x in host.split("."))
    except ValueError:
        parts = (999,)
    return parts, port


def default_index(rows, data):
    """The row to offer first: the board chosen last time, when it is here."""
    last = data.get("last")
    for i, b in enumerate(rows):
        if b.key == last and b.found is not False:
            return i
    return None


# --- showing them ---------------------------------------------------------------

def table(rows, default=None):
    """The rows as lines of text, numbered from 1."""
    head = ("#", "VIA", "PORT / ADDRESS", "BOARD", "FIRMWARE", "ACCOUNT", "")
    lines = []
    for i, b in enumerate(rows, 1):
        detail = []
        if b.kind == NET:
            detail.append(b.what or "")
        else:
            detail.append(b.what or "")
            if b.serial:
                detail.append("serial " + b.serial)
        st = b.status()
        if st:
            detail.append(st)
        mark = "*" if default is not None and i - 1 == default else ""
        lines.append(("{}{}".format(i, mark), b.kind, b.where, b.name or "-", b.firmware or "-",
                      b.user or "-", "  ".join(d for d in detail if d)))
    widths = [max(len(head[c]), max([len(r[c]) for r in lines] or [0])) for c in range(6)]
    fmt = "  ".join("{:<%d}" % w for w in widths) + "  {}"
    out = [fmt.format(*head).rstrip()]
    for r in lines:
        out.append(fmt.format(*r).rstrip())
    return out


# --- choosing one ---------------------------------------------------------------

_PORTISH = re.compile(r"^(/dev/|COM\d+$|\\\\\.\\)", re.I)


def looks_like_port(text):
    return bool(_PORTISH.match(text)) or (os.path.exists(text) and not os.path.isdir(text))


def split_target(text):
    """'user@host:port' -> (user, host, port); the parts not given are None."""
    user, _, rest = text.rpartition("@")
    host, port = rest, None
    if rest.count(":") == 1:
        h, _, p = rest.partition(":")
        if p.isdigit():
            host, port = h, int(p)
    return user or None, host, port


def match(rows, text):
    """The rows a typed name picks: its number, its port or address, its serial
    number (or a piece of it), its board name or the name in its prompt."""
    t = text.strip()
    if t.isdigit() and 1 <= int(t) <= len(rows):
        return [rows[int(t) - 1]]
    low = t.lower()
    _user, host, port = split_target(t)
    exact = []
    for b in rows:
        if b.kind == NET:
            if b.host and b.host.lower() == host.lower() and (port is None or port == b.ssh_port):
                exact.append(b)
        elif b.port and (b.port == t or os.path.realpath(b.port) == os.path.realpath(t)):
            exact.append(b)
        elif b.serial and b.serial.lower() == low:
            exact.append(b)
    if exact:
        return exact
    loose = []
    for b in rows:
        names = [b.serial or "", b.board or "", b.hostname or "",
                 (b.remembered or {}).get("label", "")]
        if any(n and low in n.lower() for n in names):
            loose.append(b)
    return loose


def choose(rows, default=None, ask=None, out=None):
    """Ask which row, by number or name. Enter takes the default. Returns the
    Board, or None when nothing was chosen (empty input with no default, q, EOF)."""
    out = out or sys.stderr
    ask = ask or _ask_line
    while True:
        hint = "1-{}".format(len(rows)) if len(rows) > 1 else "1"
        if default is not None:
            hint += ", Enter for {}".format(default + 1)
        text = ask("Which one? [{}, q quits] ".format(hint))
        if text is None:
            return None
        text = text.strip()
        if not text:
            if default is not None:
                return rows[default]
            continue
        if text.lower() in ("q", "quit", "exit"):
            return None
        hits = match(rows, text)
        if len(hits) == 1:
            return hits[0]
        if not hits:
            out.write("Nothing here is called '{}'.\n".format(text))
        else:
            out.write("'{}' could be any of {}; type its number.\n".format(
                text, ", ".join(str(rows.index(b) + 1) for b in hits)))
        out.flush()


def _ask_line(prompt):
    sys.stderr.write(prompt)
    sys.stderr.flush()
    line = sys.stdin.readline()
    if not line:
        return None
    return line
