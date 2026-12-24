"""A backup of the whole device in one encrypted file, and putting it back.

What goes in: the files (everything a person put on the device), the settings (the
registry, and /etc: what starts by itself), and the NAMES of the installed packages.
What stays out, always, and is said each time (LEFT):

  * the messages: today the device keeps its private message keys unencrypted, in the
    same files as the history. Two devices with one identity would also break the
    conversations of both;
  * the device's own secrets: accounts and passwords, the device key, its SSH and
    Bluetooth keys, the computers it trusts, saved Wi-Fi networks;
  * everybody's .ssh folder, which holds private keys and decides who may log in.

A restore never writes over a file in use. Everything goes to /os/restore first with a
plan; the device checks it all, and only then takes it over, in one step, while it
restarts (LINK.md, "RESTORE"). A link lost before that has changed nothing.

The device refuses what it must by itself. The rules here are the same ones, so that a
person sees what would happen before anything is sent.
"""
import hashlib
import posixpath
import time

from . import bkfile as bk
from .errors import DeviceGone, LinkError, NotSupported, RpcError
from .util import human

SKIP_TOP = ("os", "tmp", "sd")
REGISTRY = "/os/registry.cfg"
PARTS = ("files", "settings", "packages")
SPARE = 32 * 1024
SETTINGS_MAX = 8192

# reason -> what a person reads. In this order.
LEFT = [
    ("messages", "Messages and their keys. They are not encrypted on the device yet, so they stay there."),
    ("keys", "The device's own secrets: accounts and passwords, its keys, and the computers it trusts."),
    ("wifi", "Saved Wi-Fi networks and their passwords."),
    ("ssh", "SSH keys and who may log in with one."),
    ("card", "The memory card."),
    ("firmware", "RPCortex itself, and the packages' own files: only their names are kept."),
]
LEFT_TEXT = dict(LEFT)


def left_out(path):
    """Why a path never goes into a backup, or None."""
    parts = [p.lower() for p in path.strip("/").split("/")]
    if parts[0] == "os":
        return "keys"
    if parts[0] in ("tmp",):
        return "tmp"
    if parts[0] == "sd":
        return "card"
    if "messages" in parts:
        return "messages"
    if ".ssh" in parts:
        return "ssh"
    if parts[:2] == ["etc", "backups"]:
        return "keys"              # the backup package's copies of the account file
    return None


def place_ok(path):
    """The device's own rule for where a restore may write (core/restage.cpp)."""
    if not path.startswith("/") or path == "/" or len(path.encode("utf-8", "surrogateescape")) >= 200:
        return False
    parts = path[1:].split("/")
    if any(p in ("", ".", "..") or any(ord(c) < 32 or ord(c) == 127 for c in p) for p in parts):
        return False
    return parts[0].lower() not in ("os", "tmp", "sd", "dev") and left_out(path) is None


SETTINGS_NEVER = ("System.", "SSH.", "BT.Link", "WiFi.Net", "WiFi.Active", "WiFi.Auto", "Update.", "Sys.",
                  "Stock.", "Trust.", "Backup.", "User.")
SETTINGS_YET = ("System.TZ_Offset", "System.NTP_Server", "System.Clock_Auto")
# How this very board is wired and driven: nothing for another one.
SETTINGS_OWN = ("Board.", "Driver.", "Hardware.", "Swap.", "Display.", "Net.")


def setting_kind(key, value):
    """'any' goes to every device, 'same' only back to the one it came from, 'never' into no backup."""
    if (not key or len(key) >= 40 or len(value.encode("utf-8", "surrogateescape")) >= 96
            or any(ord(c) <= 32 or c in "=#\x7f" for c in key) or any(ord(c) < 32 or ord(c) == 127 for c in value)):
        return "never"
    if value.startswith("~1") or (key.startswith(SETTINGS_NEVER) and key not in SETTINGS_YET):
        return "never"
    return "same" if key.startswith(SETTINGS_OWN) or "_PIN_" in key else "any"


def parse_settings(data):
    out = {}
    for line in data.decode("utf-8", "surrogateescape").split("\n"):
        k, eq, v = line.partition("=")
        if eq and not k.startswith("#"):
            out[k] = v
    return out


def settings_text(d):
    return "".join("{}={}\n".format(k, d[k]) for k in sorted(d)).encode("utf-8", "surrogateescape")


def installed(dev):
    """{name: version} of the installed packages, from `_pkgs`, the list for programs."""
    out = {}
    text = dev.exec("_pkgs").text
    if "PKGS_BEGIN" not in text or "PKGS_END" not in text:
        raise RpcError("the device did not give its list of packages")
    for line in text.split("\n"):
        w = line.strip().split(":", 2)
        if len(w) == 3 and w[0] == "PKG":
            out[w[1]] = w[2]
    return out


def packages_text(d):
    return "".join("{} {}\n".format(k, d[k]) for k in sorted(d)).encode("utf-8")


def parse_packages(data):
    out = {}
    for line in data.decode("utf-8", "replace").split("\n"):
        w = line.split()
        if len(w) == 2 and all(c.isalnum() or c in "-_." for c in w[0]):
            out[w[0]] = w[1]
    return out


# --- making one -------------------------------------------------------------------------

class Made(object):
    """entries for bkfile.write(), and what to tell the person."""

    def __init__(self):
        self.entries, self.left, self.files, self.bytes, self.packages, self.settings = [], [], 0, 0, 0, 0
        self.can_restore = False


def collect(dev, progress=None, now=None):
    """Read everything a backup holds. A file that cannot be read stops it: a backup
    with a hole nobody noticed is worse than none."""
    if dev.mode != "link":
        raise NotSupported("a backup needs link mode, which this firmware does not have")
    m, seen, body = Made(), {"keys", "wifi", "card", "firmware"}, []

    def keep(path, size):
        why = left_out(path)
        if why:
            seen.add(why)
            return
        data = dev.get(path, progress(path, size) if progress else None)
        if data[:6] == b"PXTALK":          # the message keys, wherever somebody copied them to
            seen.add("messages")
            return
        body.append(bk.Entry(bk.FILE, path, data))
        m.files += 1
        m.bytes += len(data)
        if m.bytes > bk.FILE_MAX:
            raise RpcError("there is more on the device than a backup takes (64 MB)")

    def walk(d):
        why = left_out(d)
        if why:
            seen.add(why)
            return
        body.append(bk.Entry(bk.DIR, d))
        ents = dev.ls(d)
        for e in ents:
            p = posixpath.join(d, e.name)
            if e.is_dir:
                walk(p)
            else:
                keep(p, e.size)

    try:
        for e in dev.ls("/"):
            if e.is_dir and e.name in SKIP_TOP:
                continue
            if e.is_dir:
                walk("/" + e.name)
            else:
                keep("/" + e.name, e.size)
        reg = parse_settings(dev.get(REGISTRY))
    except LinkError as e:
        if e.code == "perm":
            raise RpcError("this account may not read everything on the device ({}); "
                           "sign in as an admin".format(e))
        raise
    good = {k: v for k, v in reg.items() if setting_kind(k, v) != "never"}
    pk = installed(dev)
    m.settings, m.packages = len(good), len(pk)
    body.append(bk.Entry(bk.SETTINGS, "", settings_text(good)))
    body.append(bk.Entry(bk.PACKAGES, "", packages_text(pk)))
    m.left = [k for k, _ in LEFT if k in seen]
    h = dev.hello
    info = [("format", 1), ("by", "studio"), ("made", int(time.time() if now is None else now)),
            ("os", h.get("os", "")), ("board", h.get("board", "")), ("device", h.get("id", "")),
            ("user", h.get("user", ""))] + [("left", k) for k in m.left]
    m.entries = [bk.Entry(bk.INFO, "", bk.info_text(info))] + body
    m.can_restore = h.get("restore") == "1"
    return m


# --- reading one ----------------------------------------------------------------------------

class Backup(object):
    """An opened backup: all of it was checked before this exists."""

    def __init__(self, entries):
        self.info, self.left = bk.parse_info(entries[0].data)
        self.dirs = [e.name for e in entries if e.type == bk.DIR]
        self.files = {}
        self.settings, self.packages = {}, {}
        for e in entries:
            if e.type == bk.FILE:
                if e.name in self.files:
                    raise bk.BackupError("shape", "the backup holds {} twice".format(e.name))
                self.files[e.name] = e.data
            elif e.type == bk.SETTINGS:
                self.settings.update(parse_settings(e.data))
            elif e.type == bk.PACKAGES:
                self.packages.update(parse_packages(e.data))


def open_backup(data, password):
    return Backup(bk.read(data, password))


# --- putting it back ---------------------------------------------------------------------------

class Change(object):
    __slots__ = ("part", "what", "path", "source", "size", "why")

    def __init__(self, part, what, path, source=None, size=0, why=""):
        self.part, self.what, self.path, self.source, self.size, self.why = part, what, path, source, size, why

    def __repr__(self):
        return "{} {} {}".format(self.what, self.part, self.path)


class Plan(object):
    """What a restore would do. `changes`: new, changed, same or refused, one for each thing."""

    def __init__(self):
        self.changes, self.dirs, self.same_device, self.notes = [], [], False, []

    def of(self, *what):
        return [c for c in self.changes if c.what in what]

    @property
    def bytes(self):
        return sum(c.size for c in self.of("new", "changed") if c.part == "files")


def part_of(path):
    return "settings" if path.startswith("/etc/") or path == "/etc" else "files"


def plan(dev, backup, parts=PARTS, only=None, home=None, progress=None):
    """Compare a backup with the device. Reads, and changes nothing.

    `only`: paths (files, or folders with all in them) to take from it. `home`: put what was in
    the backup's /home/<user> into this account's home, for a device where the account has
    another name."""
    p = Plan()
    was, now = backup.info.get("device", ""), dev.hello.get("id", "")
    p.same_device = bool(was) and was == now
    src_home = "/home/" + backup.info.get("user", "") if backup.info.get("user") else None

    def place(path):
        if home and src_home and (path == src_home or path.startswith(src_home + "/")):
            return "/home/" + home + path[len(src_home):]
        return path

    def wanted(path):
        return part_of(path) in parts and (not only or any(path == o or path.startswith(o.rstrip("/") + "/")
                                                           for o in only))
    taken = {}
    for path in sorted(backup.files):
        if not wanted(path):
            continue
        data, to = backup.files[path], place(path)
        part = part_of(path)
        if not place_ok(to) or data[:6] == b"PXTALK":
            p.changes.append(Change(part, "refused", to, path, len(data), "a restore may not write there"))
            continue
        if to in taken:
            p.changes.append(Change(part, "refused", to, path, len(data), "two files would go there"))
            continue
        taken[to] = path
        st = dev.stat(to)
        what = "new"
        if st is not None and st[0] == "d":
            p.changes.append(Change(part, "refused", to, path, len(data), "there is a folder of that name"))
            continue
        if st is not None:
            what = "changed"
            # Read only where the size alone does not tell.
            if st[1] == len(data) and dev.get(to, progress(to, len(data)) if progress else None) == data:
                what = "same"
        p.changes.append(Change(part, what, to, path, len(data)))
    for d in sorted(backup.dirs):
        if wanted(d) and place_ok(place(d)):
            p.dirs.append(place(d))
    if "settings" in parts and not only:
        have = parse_settings(dev.get(REGISTRY))
        for k in sorted(backup.settings):
            v, kind = backup.settings[k], setting_kind(k, backup.settings[k])
            if kind == "never":
                p.changes.append(Change("settings", "refused", k, k, 0, "a restore may not change it"))
            elif kind == "same" and not p.same_device:
                p.changes.append(Change("settings", "refused", k, k, 0, "it belongs to the other device's board"))
            else:
                p.changes.append(Change("settings", "same" if have.get(k) == v else "changed" if k in have
                                        else "new", k, k, 0))
    if "packages" in parts and not only:
        have = installed(dev)
        for n in sorted(backup.packages):
            p.changes.append(Change("packages", "same" if n in have else "new", n, backup.packages[n]))
    names = {e.name for e in dev.ls("/home") if e.is_dir} if any(c.path.startswith("/home/") for c in p.changes) else set()
    away = sorted({c.path.split("/")[2] for c in p.of("new", "changed") if c.path.startswith("/home/")
                   and c.path.count("/") > 2} - names)
    for a in away:
        p.notes.append("There is no account {} on this device; its files would be there, and nobody's.".format(a))
    if not p.same_device:
        p.notes.append("This backup is from another device." if was and now else
                       "It cannot be told whether this backup is from this device.")
    return p


def _order(path):
    return [1 if b == 47 else b for b in path.encode("utf-8", "surrogateescape")]


def _sha(d):
    return hashlib.sha256(d).hexdigest()


def plan_text(backup, p):
    """([(number, data)], the plan the device follows). Sorted the way it wants it."""
    staged, lines, no = [], ["rpc-restore 1"], 0
    sets = {c.path: backup.settings[c.path] for c in p.of("new", "changed") if c.part == "settings" and not c.path.startswith("/")}
    if sets:
        data = settings_text(sets)
        if len(data) > SETTINGS_MAX:
            raise RpcError("the backup holds more settings than the device takes")
        no += 1
        staged.append((no, data))
        lines.append("s {} {} {}".format(no, len(data), _sha(data)))
    files = {c.path: backup.files[c.source] for c in p.of("new", "changed") if c.path.startswith("/")}
    for path in sorted(set(files) | set(p.dirs), key=_order):
        if path in files:
            no += 1
            staged.append((no, files[path]))
            lines.append("f {} {} {} {}".format(no, len(files[path]), _sha(files[path]), path))
        else:
            lines.append("d " + path)
    lines.append("end {}".format(len(lines) - 1))
    return staged, ("\n".join(lines) + "\n").encode("utf-8", "surrogateescape")


def can_restore(dev):
    return dev.mode == "link" and dev.hello.get("restore") == "1"


def why_not(hello):
    """Why this device takes no backup back: firmware from before there were any (protocol 5),
    or a board whose firmware has no room for it."""
    if str(hello.get("proto", "1")) in ("1", "2", "3", "4"):
        return "this device's firmware cannot take a backup back safely: update it first"
    return "this board's firmware has no room to take a backup back; a Pico 2 or a Phylax D2 can"


def apply(dev, backup, p, progress=None, log=None):
    """Stage it, have the device check it, and have it taken over. Files and settings only;
    packages are installed afterwards (missing()). Returns (files, settings).

    Whatever goes wrong before the last request leaves the device as it was."""
    log = log or (lambda s: None)
    if not can_restore(dev):
        raise NotSupported(why_not(dev.hello) + ". Nothing was changed.")
    staged, text = plan_text(backup, p)
    if len(staged) == 0 and all(dev.is_dir(d) for d in p.dirs):
        return 0, 0
    link, lines = dev.link, text.decode("utf-8", "surrogateescape").split("\n")

    def ask(what):
        return dev._with_sudo(lambda: link.request("RESTORE " + what, max(60.0, link.timing.request)))[0].kv()
    need = sum(len(d) for _, d in staged) + len(text) + 4096 * (len(staged) // 8 + 1)
    free = int(ask("begin").get("free", "0"))
    try:
        if free < need + SPARE:
            raise RpcError("there is not enough room on the device: {} are needed while it is put back, {} are free. "
                           "Nothing was changed.".format(human(need + SPARE), human(free)))
        for no, data in staged:
            # The name the plan gives it, for whoever is watching.
            label = next((l.split(" ", 4)[4] for l in lines if l.startswith("f {} ".format(no))), "settings")
            dev.put(data, "/os/restore/{}".format(no), progress(label, len(data)) if progress else None)
        dev.put(text, "/os/restore/plan")
        log("The device checks it")
        ask("check")
    except DeviceGone:
        raise                          # the device sweeps it away by itself
    except BaseException:
        try:
            ask("drop")
        except (RpcError, OSError):
            pass
        raise
    try:
        r = ask("commit")
    except DeviceGone:
        raise RpcError("the link ended just as the device was told to take it over. It has either all of it or "
                       "nothing: connect again and look what a restore would still change")
    dev.gone = True                    # it restarts now
    return int(r.get("files", "0")), int(r.get("settings", "0"))


def missing(dev, backup):
    """The packages the backup names that are not installed."""
    have = installed(dev)
    return [n for n in sorted(backup.packages) if n not in have]
