"""ESP32 boards: finding them, identifying them, backing them up and flashing them.

RPCortex runs on the RP2040 and RP2350 today, and on the ESP32-S3 with v1 (the
MicroPython build). v2's ESP32 port is the next platform. This is the computer
side of working with those boards, so the commands are the same whatever is on the
desk: `rpc ports` lists them, `rpc flash <image>` writes one, and

    rpc esp info [--port P]               chip, flash, PSRAM, MAC (resets the board)
    rpc esp backup [file] [--port P]      the whole flash into a file
    rpc esp flash <image> [--port P]      write an image (rpc flash does this too)

esptool does the talking (`pip install esptool`); this decides what to call it with,
and refuses the one mistake that cannot be taken back: writing over a board's flash
without a copy of what was there. A board with no backup on this computer is backed
up first, unless --no-backup says otherwise.
"""
import os
import shutil
import struct
import subprocess
import sys
import time

from .errors import RpcError

# USB ids. Espressif's own (the S2/S3/C3/C6 built-in USB serial and JTAG, and TinyUSB
# CDC on the S2 and S3) say "ESP32" for certain. The bridge chips are on many ESP32
# boards and on plenty of other things, so for those it is only "maybe".
ESPRESSIF_VID = 0x303A
BRIDGES = {(0x1A86, 0x55D3): "CH343", (0x1A86, 0x7523): "CH340", (0x1A86, 0x55D4): "CH9102",
           (0x10C4, 0xEA60): "CP210x", (0x0403, 0x6001): "FT232", (0x0403, 0x6010): "FT2232"}

# The chip id in an ESP image's extended header (byte 12, little-endian 16 bits).
CHIPS = {0x0000: "ESP32", 0x0002: "ESP32-S2", 0x0005: "ESP32-C3", 0x0009: "ESP32-S3",
         0x000C: "ESP32-C2", 0x000D: "ESP32-C6", 0x0010: "ESP32-H2", 0x0012: "ESP32-P4",
         0x0017: "ESP32-C5", 0x0014: "ESP32-C61"}

IMAGE_MAGIC = 0xE9
PTABLE_AT = 0x8000          # where ESP-IDF puts the partition table
PTABLE_MAGIC = b"\xaa\x50"


def classify(vid, pid):
    """'esp32', 'maybe' (a USB serial bridge many ESP32 boards use) or None."""
    if vid == ESPRESSIF_VID:
        return "esp32"
    if (vid, pid) in BRIDGES:
        return "maybe"
    return None


def list_ports():
    """[(device, kind, description)] for every serial port that is or may be an ESP32."""
    from . import transport
    try:
        ports = transport.comports()
    except RpcError:              # no pyserial
        return []
    out = []
    for p in ports:
        kind = classify(p.vid, p.pid)
        if kind:
            what = "ESP32 (Espressif USB)" if kind == "esp32" else \
                "USB serial, {} (ESP32 boards use these; 'rpc esp info' asks)".format(BRIDGES[(p.vid, p.pid)])
            out.append((p.device, kind, what))
    return out


def image_info(data):
    """What an ESP image file is: {'chip', 'full'}, or None when it is not one.
    'full' means it begins with the bootloader and carries a partition table, so it is
    a whole flash (a merged image or a backup) and belongs at offset 0."""
    if len(data) < 24 or data[0] != IMAGE_MAGIC:
        return None
    chip_id = struct.unpack_from("<H", data, 12)[0]
    full = len(data) > PTABLE_AT + 2 and data[PTABLE_AT:PTABLE_AT + 2] == PTABLE_MAGIC
    return {"chip": CHIPS.get(chip_id, "unknown ESP chip (id %#x)" % chip_id), "full": full}


def default_offset(info):
    """Where an image goes when nobody says: a whole flash at 0; an app alone is not
    guessed, because the right place depends on the partition table on the board."""
    if info and info["full"]:
        return 0
    return None


def esptool_cmd():
    """How to run esptool here: the program, the copy built into a standalone RPC
    Studio program (run again with --run-esptool, studio.py), or the module under
    this Python."""
    exe = shutil.which("esptool") or shutil.which("esptool.py")
    if exe:
        return [exe]
    try:
        import esptool  # noqa: F401
    except ImportError:
        raise RpcError("esptool is not installed. 'pip install esptool' (it talks to ESP32 "
                       "boards over their serial port), then run this again. The RPC Studio "
                       "programs on its releases page have it built in.")
    if getattr(sys, "frozen", False):
        return [sys.executable, "--run-esptool"]
    return [sys.executable, "-m", "esptool"]


# An ESP32-S3's own USB port drops off the bus for a moment whenever the chip resets,
# and esptool resets it at the end of every run (see WATCHDOG_AFTER). The run after
# that one would then find no port to open: "Could not open /dev/serial/by-id/...,
# the port is busy or doesn't exist", seen on 2026-12-13 between the identify and the
# write of one `rpc flash`. So a real run waits for the port to be there, and one that
# still fails to open it is tried again.
OPEN_FAILED = ("Could not open", "could not open port")


def wait_for_port(port, seconds=12.0, sleep=time.sleep):
    """Whether `port` (a device path) exists within `seconds`; true at once for a name
    that is not a path (COM3)."""
    if not port.startswith("/"):
        return True
    end = time.monotonic() + seconds
    while not os.path.exists(port):
        if time.monotonic() >= end:
            return False
        sleep(0.25)
    return True


def run(args, port, runner=None, quiet=False, sleep=time.sleep, tries=4):
    """esptool with `args` on `port`. Returns its output; raises with its last lines."""
    cmd = esptool_cmd() + ["--port", port] + args
    real = runner is None
    runner = runner or subprocess.run
    for attempt in range(tries):
        if real:
            wait_for_port(port, sleep=sleep)
        r = runner(cmd, capture_output=True, text=True)
        if r.returncode == 0:
            return r.stdout
        text = (r.stdout or "") + (r.stderr or "")
        if attempt + 1 < tries and any(m in text for m in OPEN_FAILED):
            sleep(1.5)                      # it is on its way back; the port comes up again
            continue
        tail = "\n".join(text.strip().splitlines()[-6:])
        raise RpcError("esptool failed:\n" + tail)


def parse_identity(text):
    """The interesting lines of `esptool chip-id` and `flash-id`, as a dict."""
    want = {"Chip type": "chip", "Features": "features", "MAC": "mac",
            "Detected flash size": "flash", "Crystal frequency": "crystal"}
    out = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        k = k.strip()
        if k in want and want[k] not in out:
            out[want[k]] = v.strip()
    return out


# The chips whose own USB port (USB Serial/JTAG) leaves them in the boot ROM's
# download mode after esptool's usual hard reset: "boot:0x0 (DOWNLOAD(USB/UART0))
# ... waiting for download", and nothing runs until another reset (seen on an
# ESP32-S3 N16R8, 2026-12-09). A watchdog reset starts the firmware, over that port
# and over a USB serial bridge alike, so it ends every esptool run on these chips.
WATCHDOG_AFTER = ("ESP32-S3",)


def after_args(info):
    """esptool's --after for the board `info` describes: a watchdog reset for the
    chips above, esptool's default otherwise."""
    chip = ((info or {}).get("chip") or "").upper()
    if any(chip.startswith(c.upper()) for c in WATCHDOG_AFTER):
        return ["--after", "watchdog-reset"]
    return []


def identify(port, runner=None):
    info = parse_identity(run(["chip-id"], port, runner))
    # The second run is the last one for `rpc esp info`: it leaves the board running.
    info.update({k: v for k, v in parse_identity(run(after_args(info) + ["flash-id"], port, runner)).items()
                 if k not in info})
    return info


def flash_bytes(size_text):
    """'16MB' -> 16777216."""
    t = (size_text or "").strip().upper()
    for unit, mul in (("MB", 1 << 20), ("KB", 1 << 10)):
        if t.endswith(unit) and t[:-len(unit)].strip().isdigit():
            return int(t[:-len(unit)]) * mul
    return None


def backup_dir():
    """Where backups go by default: ~/.rpcortex/backups (made on first use)."""
    d = os.path.join(os.path.expanduser("~"), ".rpcortex", "backups")
    os.makedirs(d, exist_ok=True)
    return d


def backup_name(info):
    mac = (info.get("mac") or "unknown").replace(":", "")
    chip = (info.get("chip") or "esp").split(" ")[0]
    return "%s-%s-%s.bin" % (chip.lower(), mac, time.strftime("%Y%m%d-%H%M%S"))


def has_backup(info, folder=None):
    mac = (info.get("mac") or "").replace(":", "")
    if not mac:
        return None
    folder = folder or backup_dir()
    for f in sorted(os.listdir(folder), reverse=True):
        if mac in f and f.endswith(".bin"):
            return os.path.join(folder, f)
    return None


def backup(port, dest=None, info=None, runner=None, out=sys.stderr, baud=921600):
    info = info or identify(port, runner)
    size = flash_bytes(info.get("flash"))
    if not size:
        raise RpcError("esptool did not say how big the flash is; not guessing")
    dest = dest or os.path.join(backup_dir(), backup_name(info))
    out.write("Backing up %s of %s on %s to %s (a few minutes)...\n"
              % (info.get("flash"), info.get("chip", "the board"), port, dest))
    out.flush()
    run(after_args(info) + ["--baud", str(baud), "read-flash", "0", hex(size), dest], port, runner)
    return dest


def flash(port, path, offset=None, no_backup=False, runner=None, out=sys.stderr, baud=921600):
    data = open(path, "rb").read()
    img = image_info(data)
    if offset is None:
        offset = default_offset(img)
    if offset is None:
        raise RpcError("%s is %s; say where it goes with --offset (an ESP-IDF app is usually "
                       "0x10000), or flash the merged image instead."
                       % (os.path.basename(path), "an ESP app image" if img else "not an ESP image"))
    info = identify(port, runner)
    if img and img["chip"] != "unknown" and info.get("chip") and \
            not info["chip"].upper().startswith(img["chip"].upper()):
        raise RpcError("%s is for an %s; the board on %s is an %s. Nothing was written."
                       % (os.path.basename(path), img["chip"], port, info["chip"]))
    if not no_backup and not has_backup(info):
        backup(port, info=info, runner=runner, out=out, baud=baud)
    out.write("Writing %s at %#x...\n" % (os.path.basename(path), offset))
    out.flush()
    run(after_args(info) + ["--baud", str(baud), "write-flash", hex(offset), path], port, runner)
    return offset
