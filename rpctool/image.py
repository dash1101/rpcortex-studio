"""Custom images: what the image on a board has, and what another would cost.

A board running RPCortex v2 says what its firmware was built with (`features`):
each feature, in or out of this image, and what it costs in flash and RAM on this
board. Since build 931 or so it also says how much of the firmware slot the image
fills. `df` says how full the filesystem is. This module reads those two outputs
(parse_features, parse_df) and estimates what an image with other features would
take (plan). It talks to nothing: rpc image (cli.py) runs the commands and the
builds, and web/js/image.js is the same logic for the browser tool.

THE FIGURES are the board's own table, measured by the OS's tools/features.py at
the build the output names, against the board's STANDARD image: for a feature the
standard image has, what leaving it out saved; for one it does not, what adding it
took. "A figure includes what needs it": leaving Wi-Fi out also takes Bluetooth
and SSH, and Wi-Fi's figure already holds theirs. The planner counts each change
once on those terms, so its answer is an estimate from the measured table, never a
build. Only a build (rpc image build) gives the real size.

The features' dependencies and boards are not in the board's output, so they are
kept here, copied from tools/features.py in the RPCortex repository (FEATURES and
MODULES there). A test checks this copy against that file, and another keeps
web/js/image.js equal to this one.
"""
import hashlib
import json
import re
import zipfile

ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")

BOARDS = ("pico2_w", "pico_w", "pico2", "pico")
ESP32_BOARDS = ("esp32s3",)
# The Phylax D2: a Pico 2 W's features but the add-on drivers and Bluetooth input, and three
# of its own (the last rows of FEATURES).
D2_BOARDS = ("phylax_d2",)
_PICO_SDK = BOARDS + D2_BOARDS
ALL_BOARDS = BOARDS + ESP32_BOARDS + D2_BOARDS
CHIP = {"pico2_w": "RP2350", "pico2": "RP2350", "pico_w": "RP2040", "pico": "RP2040",
        "esp32s3": "ESP32-S3", "phylax_d2": "RP2350"}
_RADIO = ("pico2_w", "pico_w") + D2_BOARDS
_W2 = ("pico2_w",) + D2_BOARDS
_RP2350 = ("pico2_w", "pico2") + D2_BOARDS
_NET = _RADIO + ESP32_BOARDS

# The firmware features, in tools/features.py's order (a feature after everything it
# requires): name, the tag an image name carries, what it requires, the boards that can
# have it, the boards whose standard image has it, and the other names it answers to.
FEATURES = (
    ("wifi", "wifi", (), _NET, _NET, ("wi-fi", "network", "net")),
    ("bluetooth", "bt", ("wifi",), _RADIO, _RADIO, ("bt",)),
    ("blelink", "ble", ("bluetooth",), _RADIO, _RADIO, ("btlink", "studiolink")),
    ("btinput", "bti", ("bluetooth",), _RADIO, ("pico2_w",), ("controllers", "gamepad")),
    ("btclassic", "btc", ("bluetooth",), _RADIO, _W2, ("classic", "br", "bredr")),
    ("btaudio", "bta", ("btclassic",), _RADIO, _W2, ("audio", "a2dp")),
    ("ssh", "ssh", ("wifi",), _NET, _NET, ()),
    ("tunnel", "tun", ("wifi",), _NET, _W2, ("vpn", "udp", "pkgnet", "tailnet")),
    ("sd", "sd", (), _PICO_SDK, _PICO_SDK, ("microsd", "sdcard")),
    ("peripherals", "periph", (), BOARDS, ("pico2_w", "pico2"), ("periph", "addons")),
    ("tabs", "tabs", (), _PICO_SDK + ESP32_BOARDS, _RP2350 + ESP32_BOARDS, ("multiplexer",)),
    ("drivers", "drv", (), _PICO_SDK, (), ("driver", "display")),
    ("bigslot", "big", (), ("pico_w",), (), ("big", "noupdate")),
    ("devpkgs", "dev", (), _PICO_SDK, (), ("dev", "dev-packages", "devpackages")),
    ("phylaxui", "ui", (), D2_BOARDS, D2_BOARDS, ("interface", "ui")),
    ("maps", "maps", ("phylaxui",), D2_BOARDS, D2_BOARDS, ("map",)),
    ("messages", "msg", ("phylaxui",), D2_BOARDS, D2_BOARDS, ("talk",)),
)

# Features that are packages, not firmware: `sudo features add <name>` installs one with
# no new image. Name, package, the firmware features it runs on, the boards, system
# (one of the OS's own packages, from the release).
MODULES = (
    ("scan", "hwkit", ("drivers",), _PICO_SDK, False),
    ("top", "top", (), _PICO_SDK, True),
    ("fetch", "fetch", (), _PICO_SDK, True),
    ("settings", "settings", (), _PICO_SDK, True),
)

ORDER = [f[0] for f in FEATURES]
TAG = {f[0]: f[1] for f in FEATURES}
REQUIRES = {f[0]: f[2] for f in FEATURES}
CAN = {f[0]: f[3] for f in FEATURES}
STD = {f[0]: f[4] for f in FEATURES}
MODULE_NAMES = {m[0]: m for m in MODULES}
_ALIAS = {}
for _f in FEATURES:
    for _n in (_f[0],) + _f[5]:
        _ALIAS[_n] = _f[0]
for _m in MODULES:
    _ALIAS.setdefault(_m[0], _m[0])
    _ALIAS.setdefault(_m[1], _m[0])

# The feature whose presence changes the slot itself: a Pico W running from the whole
# flash reserve instead of half of it.
BIGSLOT = "bigslot"

ESTIMATE_NOTE = ("An estimate from the board's measured table (each figure is against the "
                 "standard image, measured at an earlier build), not a build: the image "
                 "rpc image build makes is the real size.")


def strip_ansi(text):
    return ANSI.sub("", text or "")


def canonical(name):
    """A feature's or module's own name for any name it answers to, or None."""
    return _ALIAS.get((name or "").strip().lower())


def for_board(board):
    """The features to speak of on a board: all of them but the D2's own on another
    board, which that board's own `features` never lists either."""
    return [n for n in ORDER if board in D2_BOARDS or CAN[n] != D2_BOARDS]


def split_names(text):
    """'wifi,bt' or 'wifi bt' or a list of either, into names. Empty parts are ignored."""
    if text is None:
        return []
    if isinstance(text, (list, tuple)):
        out = []
        for t in text:
            out += split_names(t)
        return out
    return [p for p in text.replace(",", " ").split() if p]


def standard(board):
    """The features of a board's standard image, in table order."""
    return [n for n in ORDER if board in STD[n]]


def _closure_up(name):
    """Everything `name` requires, directly or not."""
    out, todo = set(), list(REQUIRES.get(name, ()))
    while todo:
        r = todo.pop()
        if r not in out:
            out.add(r)
            todo.extend(REQUIRES.get(r, ()))
    return out


def dependents(name, among):
    """The features in `among` that need `name`, directly or not."""
    return {f for f in among if name in _closure_up(f)}


def variant(board, chosen):
    """The name an image with `chosen` carries ("" for the standard one), as
    tools/features.py variant() makes it: -no<tag> for each feature left out and
    -<tag> for each added, not naming what went or came only with another."""
    std = standard(board)
    parts = []
    for f in ORDER:
        if f in std and f not in chosen:
            if any(r not in chosen for r in REQUIRES[f]):
                continue
            parts.append("no" + TAG[f])
        elif f in chosen and f not in std:
            if any(g in chosen and g not in std and f in REQUIRES[g] for g in ORDER):
                continue
            parts.append(TAG[f])
    return "-".join(parts)


def build_args(board, chosen):
    """(with, without) for tools/release.py image (and build.sh), which take changes to
    the board's STANDARD image. The fewest names: a feature that comes or goes with
    another named is not named again."""
    std = standard(board)
    w = [f for f in ORDER if f in chosen and f not in std
         and not any(g in chosen and g not in std and f in _closure_up(g) for g in ORDER)]
    wo = [f for f in ORDER if f in std and f not in chosen
          and not any(r in std and r not in chosen for r in _closure_up(f))]
    return w, wo


# --- reading the board ----------------------------------------------------------------

_ROW = re.compile(r"^\s+(\S+)\s+(in|out)\s+(-?\d+ KB|-)\s+(-?\d+ KB|-)\s\s(.*?)\s*$")
_IMAGE = re.compile(r"Image\s+(\S+)\s+\(([^)]*)\)\.\s+Each feature's cost")
_FIRMWARE = re.compile(r"Firmware\s+(\d+)\s*KB of a\s+(\d+)\s*KB slot\s+\((\d+)\s*KB free\);"
                       r"\s*files\s+(\d+)\s*KB")
_MEASURED = re.compile(r"Measured at (.*?);\s*a figure")
_PENDING = re.compile(r"The (\S+) image \((.*?)\) waits for")


def _kb(text):
    if text is None or text.strip() == "-":
        return None
    return int(text.strip().split()[0])


def parse_features(text):
    """The `features` output as a dict, or None when the firmware has no such command
    (or it printed no table). Keys: board, variant ("standard" or the custom name),
    firmware_kb, slot_kb, slot_free_kb, files_kb (None on firmware from before the
    Firmware line; files_kb is the filesystem's size), measured, pending ({variant,
    version} of a switch waiting for a restart, or None), features and modules (lists
    of {name, in, flash_kb, ram_kb, title, too_big, module})."""
    text = strip_ansi(text).replace("\r", "")
    m = _IMAGE.search(text)
    if not m:
        return None
    out = {"variant": m.group(1), "board": m.group(2).strip(), "firmware_kb": None,
           "slot_kb": None, "slot_free_kb": None, "files_kb": None, "measured": None,
           "pending": None, "features": [], "modules": []}
    fw = _FIRMWARE.search(text)
    if fw:
        out["firmware_kb"], out["slot_kb"], out["slot_free_kb"], out["files_kb"] = \
            [int(x) for x in fw.groups()]
    me = _MEASURED.search(text)
    if me:
        out["measured"] = None if me.group(1).strip() == "no build" else me.group(1).strip()
    pe = _PENDING.search(text)
    if pe:
        out["pending"] = {"variant": pe.group(1), "version": pe.group(2)}
    for line in text.split("\n"):
        r = _ROW.match(line)
        if not r:
            continue
        title = r.group(5)
        module = too_big = False
        if title.endswith(" (module)"):
            module, title = True, title[:-len(" (module)")]
        if title.endswith(" (too big here)"):
            too_big, title = True, title[:-len(" (too big here)")]
        row = {"name": r.group(1), "in": r.group(2) == "in", "flash_kb": _kb(r.group(3)),
               "ram_kb": _kb(r.group(4)), "title": title, "too_big": too_big, "module": module}
        (out["modules"] if module else out["features"]).append(row)
    return out


_DF_TOTAL = re.compile(r"Total\s*:?\s*(\d+)\s*KB")
_DF_USED = re.compile(r"Used\s*:?\s*(\d+)\s*KB")
_DF_FREE = re.compile(r"Free\s*:?\s*(\d+)\s*KB")
_DF_PCT = re.compile(r"\((\d+)%\)")


def parse_df(text):
    """`df` as {total_kb, used_kb, free_kb, percent}, or None without a total."""
    text = strip_ansi(text)
    g = lambda rx: (lambda m: int(m.group(1)) if m else None)(rx.search(text))  # noqa: E731
    total, used, free, pct = g(_DF_TOTAL), g(_DF_USED), g(_DF_FREE), g(_DF_PCT)
    if total is None:
        return None
    if used is None and free is not None:
        used = total - free
    if free is None and used is not None:
        free = total - used
    if pct is None and used is not None and total:
        pct = used * 100 // total
    return {"total_kb": total, "used_kb": used, "free_kb": free, "percent": pct}


def snapshot(features_text, df_text):
    """parse_features with the filesystem (parse_df) under "fs"; None as parse_features."""
    s = parse_features(features_text)
    if s is not None:
        s["fs"] = parse_df(df_text)
    return s


def by_size(rows):
    """Rows largest flash figure first; unmeasured last; then by name."""
    return sorted(rows, key=lambda r: (r["flash_kb"] is None, -(r["flash_kb"] or 0), r["name"]))


def diff(before, after):
    """[(name, was in, is in)] for every feature or module whose state changed, and the
    firmware's size before and after."""
    if not before or not after:
        return {"changed": [], "firmware": (None, None), "variant": (None, None)}
    was = {r["name"]: r["in"] for r in before["features"] + before["modules"]}
    now = {r["name"]: r["in"] for r in after["features"] + after["modules"]}
    names = [n for n in list(was) + [n for n in now if n not in was]]
    changed = [(n, was.get(n), now.get(n)) for n in names if was.get(n) != now.get(n)]
    return {"changed": changed, "firmware": (before["firmware_kb"], after["firmware_kb"]),
            "variant": (before["variant"], after["variant"])}


# --- planning ---------------------------------------------------------------------------

def _covered(n, group, std):
    """Whether feature n's cost is already inside another figure in `group` (the
    features going, or the ones coming). A standard feature's figure is what leaving it
    out of the standard image saved, which takes the standard features that need it
    along: so a standard n is inside a standard requirement's figure. A feature beyond
    the standard has what adding it took, with whatever it needs that the standard
    lacks: so such an n is inside the figure of one beyond the standard that needs it."""
    if n in std:
        return any(r in group and r in std for r in _closure_up(n))
    return any(g in group and g not in std and n in _closure_up(g) for g in group)


def _estimate(rows, image, std):
    """An image's size against the standard image, in KB, from the measured figures:
    what it lacks of the standard subtracted and what it has beyond it added, each
    figure counted once (_covered). A feature with no figure counts as nothing."""
    image = set(image)
    total = 0
    for sign, group in ((-1, [n for n in ORDER if n in std and n not in image]),
                        (1, [n for n in ORDER if n in image and n not in std])):
        for n in group:
            if _covered(n, group, std):
                continue
            fig = rows[n]["flash_kb"] if n in rows else None
            if fig is not None:
                total += sign * fig
    return total


def plan(snap, with_=(), without=()):
    """What the image would be with these changes to the one on the board.

    `with_` and `without` are names (any spelling a feature answers to), changes to
    the CURRENT image. Asking for a feature brings what it needs; leaving one out
    takes what needs it. Returns a dict: board, current and wanted (sets, in table
    order as lists), added, removed, brought (added only as a requirement),
    taken (removed only as a dependent), modules ([(name, "add"|"remove")]: packages,
    no image), errors and warnings (sentences), firmware_kb, slot_kb (now),
    predicted_kb, predicted_slot_kb, delta_kb, fits (True, False, or None when the
    board did not say its firmware size), with_args/without_args/variant (for
    rpc image build), note (that it is an estimate)."""
    board = snap["board"]
    rows = {r["name"]: r for r in snap["features"]}
    mrows = {r["name"]: r for r in snap.get("modules", [])}
    cur = [n for n in ORDER if n in rows and rows[n]["in"]]
    errors, warnings, modules = [], [], []
    here = for_board(board)

    def names(lst, how):
        out = []
        for n in split_names(lst):
            c = canonical(n)
            if c is None or (c in ORDER and c not in here):
                errors.append("There is no feature called '{}'. The features are: {}.".format(
                    n, ", ".join(here)))
            elif c in MODULE_NAMES:
                m = MODULE_NAMES[c]
                if board not in m[3]:
                    errors.append("A {} cannot have the {} module.".format(board, c))
                else:
                    modules.append((c, how))
            elif board in ALL_BOARDS and board not in CAN[c]:
                errors.append("{} cannot be built for the {}; only for {}.".format(
                    c, board, ", ".join(CAN[c])))
            elif c not in out:
                out.append(c)
        return out

    want_add = names(with_, "add")
    want_drop = names(without, "remove")
    both = [n for n in want_add if n in want_drop]
    for n in both:
        errors.append("{} is asked for both with and without.".format(n))
    want = set(cur)
    brought, taken = [], []
    for n in want_add:
        if n in both:
            continue
        for r in [n] + sorted(_closure_up(n), key=ORDER.index):
            if r in want_drop:
                errors.append("{} needs {}, which this leaves out.".format(n, r))
            elif r not in want:
                want.add(r)
                if r != n and r not in want_add:
                    brought.append(r)
    for n in want_drop:
        if n in both:
            continue
        want.discard(n)
        for d in sorted(dependents(n, list(want)), key=ORDER.index):
            if d in want_add:
                errors.append("{} needs {}, which this leaves out.".format(d, n))
                continue
            want.discard(d)
            if d not in want_drop:
                taken.append(d)
    for c, how in modules:
        m = MODULE_NAMES[c]
        if how == "add":
            missing = [r for r in m[2] if r not in want]
            if missing:
                errors.append("The {} module runs on {}, which the image would not have.".format(
                    c, " and ".join(missing)))
    wanted = [n for n in ORDER if n in want]
    added = [n for n in wanted if n not in cur]
    removed = [n for n in cur if n not in want]
    std = set(standard(board)) if board in ALL_BOARDS else set()

    # Each figure is against the standard image, so both images are estimated from
    # there and the difference taken: a change on a board whose image is not the
    # standard one then counts only what really changes (_estimate).
    delta = _estimate(rows, wanted, std) - _estimate(rows, cur, std)
    unmeasured = [n for n in removed + added if n not in rows or rows[n]["flash_kb"] is None]
    for n in added:
        if n in rows and rows[n]["too_big"]:
            warnings.append("{} was measured as too big for this board's slot beside the "
                            "standard image.".format(n))
    if unmeasured:
        warnings.append("No figure for {}: left out of the estimate.".format(", ".join(unmeasured)))

    fw, slot = snap.get("firmware_kb"), snap.get("slot_kb")
    new_slot = slot
    if slot is not None and BIGSLOT in added:
        new_slot = slot * 2
        warnings.append("The big slot doubles the room for firmware, and the board then has no "
                        "staged updates or USB drive: it is updated with rpc flash only.")
    elif slot is not None and BIGSLOT in removed:
        new_slot = slot // 2
    predicted = fw + delta if fw is not None else None
    fits = None if predicted is None or new_slot is None else predicted <= new_slot
    if fits is False:
        errors.append("About {} KB would not fit the {} KB slot ({} KB over).".format(
            predicted, new_slot, predicted - new_slot))
    if fw is None:
        warnings.append("This firmware does not say how big it is, so only the change is "
                        "estimated.")
    w_args, wo_args = build_args(board, wanted) if board in ALL_BOARDS else ([], [])
    return {"board": board, "current": cur, "wanted": wanted, "added": added,
            "removed": removed, "brought": brought, "taken": taken, "modules": modules,
            "errors": errors, "warnings": warnings, "firmware_kb": fw, "slot_kb": slot,
            "predicted_kb": predicted, "predicted_slot_kb": new_slot, "delta_kb": delta,
            "fits": fits, "with_args": w_args, "without_args": wo_args,
            "variant": variant(board, wanted) if board in ALL_BOARDS else None,
            "note": ESTIMATE_NOTE}


def build_command(board, w, wo, source="path/to/RPCortex"):
    """The `rpc image build` line for an image with these changes to the standard one."""
    parts = ["rpc", "image", "build", "--source", source, "--board", board]
    if w:
        parts += ["--with", ",".join(w)]
    if wo:
        parts += ["--without", ",".join(wo)]
    return " ".join(parts)


# --- building ---------------------------------------------------------------------------

_OUT_LINE = re.compile(r"^(out[/\\]\S+\.(?:uf2|bin))\b")


def built_image(lines):
    """The image a `tools/release.py image` run made, from its output: the first line
    starting out/...uf2 (or .bin for an ESP32), relative to the checkout."""
    found = []
    for ln in lines:
        m = _OUT_LINE.match(ln.strip())
        if m:
            found.append(m.group(1))
    for f in found:
        if f.endswith(".uf2"):
            return f
    return found[0] if found else None


# --- backups ----------------------------------------------------------------------------

def verify_backup(path):
    """Read a backup zip back and check it: the zip's own CRCs, then every file the
    manifest lists against its SHA-256. Returns (files checked, problems)."""
    from .backup import MANIFEST
    problems = []
    n = 0
    try:
        z = zipfile.ZipFile(path)
    except (OSError, zipfile.BadZipFile) as e:
        return 0, ["cannot open {}: {}".format(path, e)]
    try:
        bad = z.testzip()
        if bad:
            problems.append("{} is damaged in the zip".format(bad))
        try:
            man = json.loads(z.read(MANIFEST).decode("utf-8"))
        except (KeyError, ValueError) as e:
            return 0, problems + ["no readable manifest ({})".format(e)]
        entries = ([("files" + e["path"], e) for e in man.get("files", [])] +
                   [("packages/" + e["name"], e) for e in man.get("packages", [])] +
                   [("system" + e["path"], e) for e in man.get("system", [])])
        for name, e in entries:
            try:
                data = z.read(name)
            except KeyError:
                problems.append("{} is in the manifest but not in the zip".format(name))
                continue
            if hashlib.sha256(data).hexdigest() != e.get("sha256"):
                problems.append("{} does not match its SHA-256".format(name))
            n += 1
    finally:
        z.close()
    return n, problems


def backup_packages(path):
    """The package files a backup holds ("greet.app"), from its manifest."""
    from .backup import MANIFEST
    with zipfile.ZipFile(path) as z:
        man = json.loads(z.read(MANIFEST).decode("utf-8"))
    return [e["name"] for e in man.get("packages", [])]


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()
