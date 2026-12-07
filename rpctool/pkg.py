"""Installing a package file that is on the computer."""
import re

from . import fatapp
from .errors import RpcError
from .util import human, quote

ELF_MAGIC = b"\x7fELF"

# The boards a build only some of them run is for, said in a refusal.
ARCH_BOARDS = {"armv8m": "Pico 2"}


def needs_arch(data):
    """Whether choosing what to send depends on the board: a fat package, or a
    thin .app whose header names its target. Anything else goes as it is,
    without asking the board anything."""
    return data[:4] in (fatapp.MAGIC, ELF_MAGIC)


def thin_for(data, name, arch):
    """What to send for a package file: (bytes, a line saying which build, or
    None).

    A fat package is cut down to the one slice the board runs best (checked
    against the SHA-256 the file carries for it), so the device gets only that:
    it works with firmware from before fat packages, and nothing the board
    cannot use lands on its filesystem. A thin .app built for a processor the
    board does not have is refused before anything is sent. With `arch`
    unknown the file goes unchanged and the device decides.

    Tested against the mock devices only. DEVICE-UNCONFIRMED: a real armv8m
    slice sent this way and installed on a Pico 2 W."""
    if not arch:
        return data, None
    if fatapp.is_fat(data):
        try:
            slices = fatapp.parse(data)
        except fatapp.FatError as e:
            raise RpcError("{}: {}".format(name, e))
        targets = [t for t, _o, _s, _d in slices]
        target = fatapp.pick(targets, arch)
        if not target:
            raise RpcError("{} has no build for this board ({}): it has {}."
                           .format(name, arch, ", ".join(targets)))
        try:
            thin = fatapp.slice_bytes(data, target)
        except fatapp.FatError as e:
            raise RpcError("{}: {}. Nothing was sent.".format(name, e))
        return thin, "Sending the {} build from {} ({} of {}, {} builds in the file).".format(
            target, name, human(len(thin)), human(len(data)), len(slices))
    if data[:4] == ELF_MAGIC:
        try:
            target = fatapp.thin_target(data)
        except Exception:  # noqa: BLE001 (struct.error, IndexError, ValueError)
            target = None            # not one the header can be read from: the device decides
        if target in ("armv6m", "armv8m") and fatapp.rank(target, arch) == 0:
            who = ARCH_BOARDS.get(target)
            raise RpcError("{} is built for {}{}; this board is {}. Nothing was sent."
                           .format(name, target, " ({})".format(who) if who else "", arch))
    return data, None


def tmp_name(name):
    base = re.sub(r"\.app$", "", name, flags=re.I)
    base = re.sub(r"[^A-Za-z0-9_.-]", "_", base) or "package"
    return "/tmp/{}.app".format(base[:40])


def install_bytes(dev, data, name, progress=None, timeout=None):
    """Copy a package to /tmp on the device, `pkg install` it, and remove the
    copy again whatever happened. Returns the install's ExecResult."""
    if not data:
        raise RpcError("{} is empty".format(name))
    tmp = tmp_name(name)
    dev.put(data, tmp, progress)
    try:
        # With sudo where the firmware has it: installing changes the system.
        return dev.exec(dev.sudo_line("pkg install " + quote(tmp)), timeout)
    finally:
        try:
            dev.exec("rm " + quote(tmp))
        except (RpcError, OSError):
            pass
