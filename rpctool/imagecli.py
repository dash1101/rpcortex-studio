"""rpc image: the image on a board, another one planned, built, and put on it.

    rpc image show [--watch S]       the flash: firmware against its slot, the files, and
                                     each feature in or out with what it costs
    rpc image plan --with a --without b
                                     what the image would be with those changes to the
                                     one on the board (an estimate, image.py)
    rpc image build --source DIR [--board B] --with a --without b
                                     build it from an RPCortex checkout
                                     (tools/release.py image), changes to the standard
                                     image as build.sh takes them
    rpc image apply file.uf2         back the board up, copy its whole flash, write the
                                     image, then say what changed

`apply` writes nothing until both copies exist and have been read back: the board's
files, packages and system settings in a .zip (backup.py, checked against the
SHA-256 of every file), and its whole flash in a .bin (picotool save --all from
BOOTSEL, or esptool read-flash on an ESP32), whose SHA-256 is kept beside it. A
failed copy stops it unless --force is given.
"""
import os
import re
import shutil
import subprocess
import sys
import time

from . import backup as _backup
from . import esp as _esp
from . import flash as _flash
from . import image as _image
from . import transport
from .errors import NotSupported, RpcError
from .pkg import install_bytes
from .util import human, quote


def _cli():
    from . import cli
    return cli


def out(text=""):
    _cli().out(text)


def err(text):
    _cli().err(text)


# --- reading the board ------------------------------------------------------------------

def read_snapshot(dev):
    """`features` and `df` from the board, parsed (image.snapshot); None when the
    firmware has no `features`."""
    f = dev.exec("features", 30)
    snap = _image.parse_features(f.text)
    if snap is None:
        return None
    snap["fs"] = _image.parse_df(dev.exec("df", 30).text)
    return snap


def _need(snap):
    if snap is None:
        raise NotSupported("this firmware has no 'features' command, which says what its image "
                           "holds; 'rpc flash latest' puts on firmware that has it")
    return snap


def bar(used, total, width=30):
    if not total or used is None:
        return "[" + "?" * width + "]"
    fill = max(0, min(width, int(round(width * float(used) / total))))
    return "[" + "#" * fill + "." * (width - fill) + "]"


def _kb(v):
    return "-" if v is None else "{} KB".format(v)


def render(snap):
    """The live view, as lines."""
    lines = ["Image {} on the {}".format(snap["variant"], snap["board"])]
    fw, slot = snap.get("firmware_kb"), snap.get("slot_kb")
    if fw is not None and slot:
        lines.append("  firmware  {}  {} KB of a {} KB slot, {} KB free".format(
            bar(fw, slot), fw, slot, snap.get("slot_free_kb")))
    else:
        lines.append("  firmware  (this firmware does not say how big it is; later builds do)")
    fs = snap.get("fs")
    if fs and fs.get("used_kb") is not None:
        lines.append("  files     {}  {} KB used of {} KB, {} KB free".format(
            bar(fs["used_kb"], fs["total_kb"]), fs["used_kb"], fs["total_kb"], fs["free_kb"]))
    lines.append("")
    lines.append("  {:<12} {:<4} {:>7} {:>6}  {}".format("feature", "", "flash", "RAM", ""))
    for r in _image.by_size(snap["features"]):
        lines.append("  {:<12} {:<4} {:>7} {:>6}  {}{}".format(
            r["name"], "in" if r["in"] else "out", _kb(r["flash_kb"]), _kb(r["ram_kb"]), r["title"],
            " (too big here)" if r["too_big"] else ""))
    if snap.get("modules"):
        lines.append("")
        lines.append("  Modules: packages in the filesystem, not the firmware ('sudo features add <name>'):")
        for r in _image.by_size(snap["modules"]):
            lines.append("  {:<12} {:<4} {:>7} {:>6}  {}".format(
                r["name"], "in" if r["in"] else "out", _kb(r["flash_kb"]), _kb(r["ram_kb"]), r["title"]))
    lines.append("")
    lines.append("  Figures measured at {} against the board's standard image; each includes what "
                 "needs it.".format(snap.get("measured") or "no build"))
    if snap.get("pending"):
        lines.append("  The {} image ({}) is waiting for a restart ('sudo features cancel' forgets it)."
                     .format(snap["pending"]["variant"], snap["pending"]["version"]))
    return lines


def show(ctx, a):
    dev = ctx.device()
    tty = sys.stdout.isatty()
    count = a.count
    try:
        while True:
            snap = _need(read_snapshot(dev))
            if a.json:
                import json
                out(json.dumps(snap, indent=1, sort_keys=True))
            else:
                if a.watch and tty:
                    sys.stdout.write("\x1b[H\x1b[2J")
                for ln in render(snap):
                    out(ln)
                if a.watch:
                    out("  every {:g} s, {}; Ctrl+C stops".format(a.watch, time.strftime("%H:%M:%S")))
            if not a.watch:
                return 0
            if count:
                count -= 1
                if count == 0:
                    return 0
            time.sleep(a.watch)
    except KeyboardInterrupt:
        return 0


def render_plan(p):
    lines = []
    if not p["added"] and not p["removed"] and not p["modules"]:
        lines.append("No change to the image.")
    if p["added"]:
        lines.append("  adds      {}{}".format(", ".join(n for n in p["added"] if n not in p["brought"]),
                                               " (and what it needs: {})".format(", ".join(p["brought"]))
                                               if p["brought"] else ""))
    if p["removed"]:
        lines.append("  removes   {}{}".format(", ".join(n for n in p["removed"] if n not in p["taken"]),
                                               " (and what needs it: {})".format(", ".join(p["taken"]))
                                               if p["taken"] else ""))
    for name, how in p["modules"]:
        lines.append("  module    {0}: 'sudo features {1} {0}' on the board, no new image".format(name, how))
    if p["predicted_kb"] is not None and p["predicted_slot_kb"]:
        lines.append("  firmware  {}  about {} KB of a {} KB slot (now {} KB, {:+d} KB){}".format(
            bar(p["predicted_kb"], p["predicted_slot_kb"]), p["predicted_kb"], p["predicted_slot_kb"],
            p["firmware_kb"], p["delta_kb"], "" if p["fits"] else "  DOES NOT FIT"))
    else:
        lines.append("  firmware  {:+d} KB against this image".format(p["delta_kb"]))
    if (p["added"] or p["removed"]) and p["variant"] is not None:
        lines.append("  image     rpcortex-v2-{}{}.uf2".format(p["board"], "-" + p["variant"] if p["variant"] else ""))
        lines.append("  build     " + _image.build_command(p["board"], p["with_args"], p["without_args"]))
    for w in p["warnings"]:
        lines.append("  note: " + w)
    for e in p["errors"]:
        lines.append("  error: " + e)
    lines.append(p["note"])
    return lines


def plan(ctx, a):
    snap = _need(read_snapshot(ctx.device()))
    p = _image.plan(snap, a.with_, a.without)
    out("On the {}, from the {} image:".format(snap["board"], snap["variant"]))
    for ln in render_plan(p):
        out(ln)
    return 1 if p["errors"] else 0


# --- building ---------------------------------------------------------------------------

def _python():
    """The Python to run the OS's tools with: this one, or for a standalone RPC Studio
    program (which is not a Python), the system's."""
    if not getattr(sys, "frozen", False):
        return sys.executable
    exe = shutil.which("python3") or shutil.which("python")
    if not exe:
        raise RpcError("building an image needs Python 3 on this computer (the OS's tools are Python)")
    return exe


def run_streaming(cmd, cwd, emit):
    """Run `cmd`, handing each line of its output to `emit` as it comes. Returns
    (exit status, the lines)."""
    p = subprocess.Popen(cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         universal_newlines=True, errors="replace", bufsize=1)
    lines = []
    try:
        for line in p.stdout:
            line = line.rstrip("\r\n")
            lines.append(line)
            emit(line)
    finally:
        p.stdout.close()
    return p.wait(), lines


_NAME = re.compile(r"^[a-z0-9_-]+$")


def build(ctx, a):
    src = a.source or os.environ.get("RPCORTEX_SOURCE") or ""
    script = os.path.join(src, "tools", "release.py")
    if not src or not os.path.isfile(script):
        raise RpcError("--source names a checkout of the RPCortex repository (the folder with "
                       "tools/release.py); it needs the ARM toolchain and the pico-sdk to build")
    board = a.board
    if not board:
        board = _cli()._board_on(ctx)
        if not board:
            raise RpcError("No board to ask which it is; say with --board (pico2_w, pico2, pico_w, "
                           "pico or esp32s3).")
    w, wo = _image.split_names(a.with_), _image.split_names(a.without)
    for n in [board] + w + wo:
        if not _NAME.match(n):
            raise RpcError("'{}' is not a board or feature name".format(n))
    cmd = [_python(), script, "image", board]
    if w:
        cmd += ["--with", ",".join(w)]
    if wo:
        cmd += ["--without", ",".join(wo)]
    ctx.note("Running {} in {}".format(" ".join(quote(c) for c in cmd[1:]), src))
    rc, lines = run_streaming(cmd, src, out)
    rel = _image.built_image(lines)
    if rc != 0 or not rel:
        err("The build did not make an image (see above).")
        return 1
    path = os.path.abspath(os.path.join(src, rel))
    out("")
    out("Built {}".format(path))
    out("Put it on the board (the board is backed up first):  rpc image apply {}".format(quote(path)))
    return 0


# --- applying ---------------------------------------------------------------------------

def default_backup_dir():
    """~/.rpcortex/backups, where `rpc esp backup` keeps its copies too."""
    return _esp.backup_dir()


def _label(serial, board):
    return re.sub(r"[^A-Za-z0-9_.-]", "_", serial or board or "board")


def take_backup(ctx, dev, zip_path):
    """The board's files, packages and system settings into `zip_path`, then read back
    and checked. Returns (ok, why not)."""
    ctx.note("Backing up the files, packages and settings to {}...".format(zip_path))
    quiet = getattr(ctx.args, "quiet", False)
    try:
        n, size, skipped = _backup.backup(
            dev, zip_path, with_packages=True, with_system=True,
            log=(lambda s: None) if quiet else err, warn=lambda s: err("warning: " + s),
            progress=lambda path, sz: ctx.progress(os.path.basename(path)))
    except (RpcError, OSError) as e:
        return False, str(e)
    if skipped:
        return False, ("{} item{} could not be read (above). The settings, accounts and keys need "
                       "an admin account and its password for sudo".format(skipped, "" if skipped == 1 else "s"))
    checked, problems = _image.verify_backup(zip_path)
    if problems:
        return False, "reading it back: " + "; ".join(problems[:5])
    out("Backed up {} file{} ({}) to {}; read back, every one matches its SHA-256.".format(
        checked, "" if checked == 1 else "s", human(size), zip_path))
    return True, None


def wait_bootsel(timeout, sleep=time.sleep):
    """Whether a board in BOOTSEL appears within `timeout` seconds. Where that cannot be
    told (no drive mounted, not Linux), true at the end, for picotool to try."""
    end = time.monotonic() + timeout
    while True:
        on = _flash.bootsel_on_usb()
        if on or _flash.find_drives():
            sleep(1.0)            # the boot ROM's USB is up; give picotool a moment
            return True
        if time.monotonic() >= end:
            return on is None
        sleep(0.5)


def _write_sha(path, sha):
    with open(path + ".sha256", "w") as f:
        f.write("{}  {}\n".format(sha, os.path.basename(path)))


def have_picotool():
    return bool(shutil.which("picotool"))


MIN_FLASH = 2 * 1024 * 1024


def dump_and_write(ctx, a, port, serial, uf2_path, bin_path):
    """BOOTSEL, the whole flash into `bin_path`, then the image, all with picotool and
    only on the board with `serial`. Returns {"ok", "sha", "bin"}."""
    if not have_picotool():
        err("The copy of the whole flash needs picotool, which is not installed. Install it "
            "(it comes with the pico-sdk, and as a package on most systems), or run again with "
            "--no-flash-dump to go on with the file backup only.")
        return {"ok": False, "sha": None, "bin": None}
    ctx.note("Resetting {} into BOOTSEL (1200 baud)...".format(port))
    transport.touch_1200(port)
    if not wait_bootsel(a.wait):
        err("The board did not come up in BOOTSEL within {:g} s. Nothing was written.".format(a.wait))
        return {"ok": False, "sha": None, "bin": None}
    ctx.note("Copying the whole flash to {} (a minute or two)...".format(bin_path))
    sha = None
    try:
        if not _flash.picotool_save(bin_path, serial=serial):
            raise RpcError("picotool is not installed")
        size = os.path.getsize(bin_path)
        # Every board here has 2 MB of flash or more, read in whole 4 KB sectors.
        if size < MIN_FLASH or size % 4096:
            raise RpcError("picotool saved {} bytes, which is not a whole flash".format(size))
        sha = _image.sha256_file(bin_path)
        _write_sha(bin_path, sha)
        out("Copied the whole flash ({}) to {}; sha256 {}.".format(
            human(os.path.getsize(bin_path)), bin_path, sha))
    except (RpcError, OSError) as e:
        err("The copy of the flash failed: {}".format(e))
        if not a.force:
            _flash.picotool_reboot(serial=serial)
            err("Nothing was written; the board was restarted into the firmware it had. "
                "--force writes the image without that copy.")
            return {"ok": False, "sha": None, "bin": None}
        ctx.note("Writing the image without it (--force).")
    ctx.note("Writing {} with picotool...".format(os.path.basename(uf2_path)))
    if not _flash.picotool_load(uf2_path, serial=serial):
        raise RpcError("picotool went away before the write; the board is still in BOOTSEL")
    out("Wrote {}.".format(os.path.basename(uf2_path)))
    return {"ok": True, "sha": sha, "bin": bin_path if sha else None}


def _find_console(serial):
    try:
        back = [p for p in transport.list_candidates() if p.rpcortex]
    except RpcError:
        return None
    if serial:
        back = [p for p in back if _cli()._usb_serial(p.device) == serial]
    return back[0].device if len(back) == 1 or (serial and back) else None


def _reopen(ctx, port):
    ctx.close()
    ctx.args.port = port
    for attempt in range(4):
        try:
            return ctx.device()
        except RpcError:
            ctx.close()
            if attempt == 3:
                raise
            time.sleep(3.0)


def after(ctx, a, port, before, zip_path, dump, serial=None, esp=False):
    """The board back: its features against before, and its packages against the
    backup (any missing are installed again from it). Then where the copies are."""
    status = 0
    try:
        port = port or _find_console(serial)
        if not port:
            out("The board's console is not back yet. Once it is, 'rpc image show' shows the "
                "new image.")
            return 0
        dev = _reopen(ctx, port)
        now = read_snapshot(dev)
        d = _image.diff(before, now)
        if now is None:
            out("The new firmware has no 'features' command to compare.")
        else:
            out("Now running the {} image (was {}).".format(now["variant"], d["variant"][0] or "unknown"))
            fw0, fw1 = d["firmware"]
            if fw0 is not None and fw1 is not None:
                out("  firmware  {} KB -> {} KB ({:+d} KB)".format(fw0, fw1, fw1 - fw0))
            for name, was, is_ in d["changed"]:
                out("  {:<12} {} -> {}".format(name, "-" if was is None else ("in" if was else "out"),
                                                "-" if is_ is None else ("in" if is_ else "out")))
            if before and not d["changed"]:
                out("  No feature changed.")
        status = check_packages(ctx, a, dev, zip_path)
    finally:
        restore_help(zip_path, dump, serial, esp)
    return status


def check_packages(ctx, a, dev, zip_path):
    """Every package the backup holds should still be installed; any that is not is
    installed again from the backup (unless --no-restore-packages). Returns 0 or 1."""
    try:
        want = _image.backup_packages(zip_path)
    except Exception:
        return 0
    try:
        have = {e.name for e in dev.ls("/os/pkg") if not e.is_dir}
    except RpcError as e:
        err("Could not list the installed packages ({}).".format(e))
        return 1
    missing = [n for n in want if n not in have]
    if not missing:
        out("All {} package{} from before are installed.".format(len(want), "" if len(want) == 1 else "s"))
        return 0
    out("Not installed any more: {}.".format(", ".join(missing)))
    if a.no_restore_packages:
        out("Left as they are (--no-restore-packages); 'rpc restore {}' installs them.".format(quote(zip_path)))
        return 1
    import zipfile
    bad = 0
    with zipfile.ZipFile(zip_path) as z:
        for n in missing:
            r = install_bytes(dev, z.read("packages/" + n), n)
            if r.rc == 0:
                out("  installed {} again from the backup".format(n))
            else:
                bad += 1
                err("  could not install {}:\n{}".format(n, r.text.rstrip()))
    return 1 if bad else 0


def restore_help(zip_path, dump, serial, esp=False):
    out("")
    out("The copies taken before the write:")
    out("  {}  files, packages and settings".format(zip_path))
    out("    put back with:  rpc restore {}".format(quote(zip_path)))
    if dump and dump.get("bin"):
        out("  {}  the whole flash, sha256 {}".format(dump["bin"], dump["sha"]))
        if esp:
            out("    put back with:  rpc esp flash {} --offset 0".format(quote(dump["bin"])))
        else:
            sel = " --ser {}".format(serial) if serial else ""
            out("    put back, with the board in BOOTSEL:  picotool load {}{}  then  picotool reboot{}"
                .format(quote(dump["bin"]), sel, sel))
    else:
        out("  no copy of the whole flash was taken")


class _FlashArgs(object):
    """What cli._flash_uf2 reads from its arguments, for apply --no-flash-dump."""

    def __init__(self, a):
        self.port = getattr(a, "port", None)
        self.drive = None
        self.no_reset = False
        self.force = a.force
        self.wait = a.wait
        self.no_wait_port = a.no_wait_port
        self.no_system = a.no_system


def apply(ctx, a):
    path = a.file
    with open(path, "rb") as f:
        data = f.read()
    esp = _esp.image_info(data) is not None
    cli = _cli()
    if esp:
        port = cli._esp_port(a)
        serial = None
        chip = None
        want = None
    else:
        chip = _flash.uf2_chip(data)          # raises when it is not a UF2 file at all
        want = _flash.uf2_board(data)
        port = transport.choose_port(getattr(a, "port", None), esp32=False)
        serial = cli._usb_serial(port)
    ctx.args.port = port
    dev = ctx.device()
    if dev.mode != "link":
        raise NotSupported("rpc image apply needs link mode, which this firmware does not have; "
                           "'rpc backup' and 'rpc flash' work on it one at a time")
    board = dev.hello.get("board")
    name = os.path.basename(path)
    if not a.force:
        if want and board and want != board:
            err("{} is for a {}, but the board on {} is a {}. Nothing was done (--force writes it "
                "anyway).".format(name, want, port, board))
            return 1
        if chip and board in _image.CHIP and _image.CHIP[board] != chip:
            err("{} is built for the {}, and the board on {} is a {} ({}). Nothing was done."
                .format(name, chip, port, board, _image.CHIP[board]))
            return 1
    before = read_snapshot(dev)
    folder = a.backup_dir or default_backup_dir()
    os.makedirs(folder, exist_ok=True)
    base = os.path.join(folder, "{}-{}".format(_label(serial, board), time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())))
    zip_path, bin_path = base + ".zip", base + ".bin"

    ok, why = take_backup(ctx, dev, zip_path)
    if not ok:
        err("The backup failed: {}.".format(why))
        if not a.force:
            err("Nothing was written. --force writes the image without a complete backup.")
            return 1
        ctx.note("Going on without a complete backup (--force).")
    if before and before.get("pending"):
        # A switch `features add|remove` left waiting would be written over this image
        # at the next restart.
        ctx.note("Forgetting the {} image that was waiting for a restart.".format(before["pending"]["variant"]))
        r = dev.exec(dev.sudo_line("features cancel"), 60)
        if r.rc != 0 and not a.force:
            err("Could not forget it ({}); it would replace this image at the next restart. "
                "Nothing was written.".format(r.text.strip()))
            return 1
    ctx.close()

    if esp:
        dump = None
        if a.no_flash_dump:
            ctx.note("No copy of the whole flash (--no-flash-dump).")
        else:
            try:
                ctx.note("Copying the whole flash to {} (a few minutes)...".format(bin_path))
                _esp.backup(port, dest=bin_path)
                sha = _image.sha256_file(bin_path)
                _write_sha(bin_path, sha)
                dump = {"ok": True, "sha": sha, "bin": bin_path}
                out("Copied the whole flash ({}) to {}; sha256 {}.".format(
                    human(os.path.getsize(bin_path)), bin_path, sha))
            except (RpcError, OSError) as e:
                err("The copy of the flash failed: {}".format(e))
                if not a.force:
                    err("Nothing was written. --force writes the image without that copy.")
                    return 1
        off = int(a.offset, 0) if a.offset else None
        _esp.flash(port, path, offset=off, no_backup=True)
        out("Wrote {}.".format(name))
        cli._after_esp_flash(ctx, a, port)
        return after(ctx, a, _cli()._stable_port(port), before, zip_path, dump, esp=True)

    if a.no_flash_dump:
        ctx.note("No copy of the whole flash (--no-flash-dump).")
        rc = cli._flash_uf2(ctx, _FlashArgs(a), path, data)
        if rc:
            return rc
        if a.no_wait_port:
            restore_help(zip_path, None, serial)
            return 0
        return after(ctx, a, None, before, zip_path, None, serial=serial)
    dump = dump_and_write(ctx, a, port, serial, path, bin_path)
    if not dump["ok"]:
        return 1
    if a.no_wait_port:
        restore_help(zip_path, dump, serial)
        return 0
    cli._after_flash(ctx, a, serial)
    return after(ctx, a, None, before, zip_path, dump, serial=serial)


def run(ctx, a):
    return {"show": show, "plan": plan, "build": build, "apply": apply}[a.action](ctx, a)
