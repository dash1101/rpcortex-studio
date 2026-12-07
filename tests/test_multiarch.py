"""One package, a build per processor: choosing a build from the package index
(format 3), and installing a fat package file (several builds in one .app).

    armv6m   Cortex-M0+: every Pico
    armv8m   Cortex-M33: Pico 2 and Pico 2 W only, and faster there
    wasm     every board, through the wasm package
    xtensa   the ESP32-S3, which runs only WebAssembly

The firmware's rules are the reference: repo_pick_build (os/core/repoindex.cpp,
cases in os/host/repoindex_test.cpp) and tools/fatapp.py, of which
rpctool/fatapp.py is a copy. With RPCORTEX_DIR set, the copy is checked against
the original.

    python3 tests/test_multiarch.py --write-vectors

rewrites web/test/fatapp-vectors.js, the fat file the browser tool's tests read.
"""
import base64
import hashlib
import importlib.util
import json
import os
import struct
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402
from support import run_cli  # noqa: E402
from mockdev import MockDevice, make_app  # noqa: E402
from rpctool import fatapp, pkg, repo  # noqa: E402
from rpctool.errors import DigestMismatch, RpcError  # noqa: E402

H6 = "1" * 64
H8 = "8" * 64
HW = "e" * 64
VECTORS = os.path.join(support.ROOT, "web", "test", "fatapp-vectors.js")


def make_elf(name, ver, target_bits):
    """A minimal thin .app: an ELF32 header, a .rpc_app_header section with an
    RpcAppHeader (magic, API 1.34, name, version, flags with the target in bits
    16-19) and a section-name table. Enough for fatapp.thin_target and for the
    mocks' `pkg install`; nothing a board would load."""
    head = struct.pack("<IHH24s12sI", fatapp.RPC_APP_MAGIC, 1, 34, name.encode(), ver.encode(),
                       target_bits << fatapp.TARGET_SHIFT)
    names = b"\0.rpc_app_header\0.shstrtab\0"
    at_head = 52
    at_names = at_head + len(head)
    at_sh = (at_names + len(names) + 3) & ~3
    sh = b"\0" * 40
    sh += struct.pack("<10I", 1, 1, 2, 0, at_head, len(head), 0, 0, 4, 0)
    sh += struct.pack("<10I", 17, 3, 0, 0, at_names, len(names), 0, 0, 1, 0)
    ident = b"\x7fELF\x01\x01\x01" + b"\0" * 9
    ehdr = ident + struct.pack("<HHIIIIIHHHHHH", 1, 40, 1, 0, 0, at_sh, 0x5000200, 52, 0, 0, 40, 3, 2)
    body = ehdr + head + names
    return body + b"\0" * (at_sh - len(body)) + sh


def fat_fixture():
    """The fat file both test suites use: a slice per target, each a package
    the mocks install, told apart by its version."""
    s6 = make_app("fp", "6.0", 700)
    s8 = make_app("fp", "8.0", 650)
    sw = b"\0asm\x01\0\0\0" + bytes(range(40))
    return fatapp.pack([("armv6m", s6), ("armv8m", s8), ("wasm", sw)]), {"armv6m": s6, "armv8m": s8, "wasm": sw}


def js_vectors():
    fat, slices = fat_fixture()
    only8 = fatapp.pack([("armv8m", slices["armv8m"])])
    b64 = lambda b: base64.b64encode(b).decode()  # noqa: E731
    lines = [
        "// Fat package vectors for fatapp.test.js, written by rpctool/fatapp.py (Python).",
        "// Regenerate: python3 tests/test_multiarch.py --write-vectors",
        "// tests/test_multiarch.py fails when this file and the Python disagree.",
        "",
        "export const FAT = \"{}\";".format(b64(fat)),
        "export const ONLY8 = \"{}\";".format(b64(only8)),
        "export const SLICES = {};".format(json.dumps({t: b64(b) for t, b in slices.items()}, sort_keys=True)),
        "export const THIN8 = \"{}\";".format(b64(make_elf("thin", "8.1", 1))),
        "export const THIN6 = \"{}\";".format(b64(make_elf("thin", "6.1", 0))),
        "",
    ]
    return "\n".join(lines)


def entry(**kw):
    return repo.Package(kw, None)


# --- the fat package module, against the firmware's ---------------------------------

class TestFatappCopy(unittest.TestCase):
    """rpctool/fatapp.py is a copy of the firmware's tools/fatapp.py. The device
    (os/core/fatapp.cpp) is checked against that one; this checks the copy."""

    def firmware(self):
        support.need_os_repo(self)
        path = os.path.join(support.REPO, "tools", "fatapp.py")
        if not os.path.isfile(path):
            self.skipTest("this RPCortex checkout has no tools/fatapp.py (from before fat packages)")
        spec = importlib.util.spec_from_file_location("firmware_fatapp", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod, path

    def test_the_source_is_the_firmware_s_but_for_one_note(self):
        fw, path = self.firmware()
        with open(path) as f:
            theirs = f.read()
        with open(fatapp.__file__) as f:
            ours = f.read()
        note = "RPCortex Studio carries a copy of this file (rpctool/fatapp.py).\n"
        self.assertIn(note, theirs)
        ours_note = ours[ours.index("This is RPCortex Studio's copy."):]
        ours_note = ours_note[:ours_note.index('"""')]
        self.assertEqual(theirs.replace(note, ours_note), ours,
                         "rpctool/fatapp.py has drifted from the firmware's tools/fatapp.py: copy it again")

    def test_the_same_bytes_and_the_same_choices(self):
        fw, _ = self.firmware()
        fat, slices = fat_fixture()
        self.assertEqual(fw.pack(list(slices.items())), fat)
        self.assertEqual(fw.parse(fat), fatapp.parse(fat))
        for t in slices:
            self.assertEqual(fw.slice_bytes(fat, t), fatapp.slice_bytes(fat, t))
        self.assertEqual(fw.BOARD_ARCH, fatapp.BOARD_ARCH)
        arches = list(fatapp.TARGETS) + ["riscv32", ""]
        for t in arches:
            for a in arches:
                self.assertEqual(fw.rank(t, a), fatapp.rank(t, a), (t, a))
        for a in arches:
            self.assertEqual(fw.pick(list(slices), a), fatapp.pick(list(slices), a), a)
        for bits, want in ((0, "armv6m"), (1, "armv8m"), (5, None)):
            elf = make_elf("x", "1.0", bits)
            self.assertEqual(fw.thin_target(elf), want)
            self.assertEqual(fatapp.thin_target(elf), want)

    def test_real_builds_if_there_are_any(self):
        fw, _ = self.firmware()
        os_dir = os.path.join(support.REPO, "os")
        seen = 0
        for d in sorted(os.listdir(os_dir)):
            apps = os.path.join(os_dir, d, "apps")
            if not d.startswith("build") or not os.path.isdir(apps):
                continue
            for f in sorted(os.listdir(apps))[:6]:
                if f.endswith(".app"):
                    with open(os.path.join(apps, f), "rb") as fh:
                        data = fh.read()
                    self.assertIn(fatapp.thin_target(data), ("armv6m", "armv8m"), f)
                    self.assertEqual(fatapp.thin_target(data), fw.thin_target(data), f)
                    seen += 1
        if not seen:
            self.skipTest("no built packages in this RPCortex checkout")


class TestJsVectors(unittest.TestCase):
    def test_vectors_file_is_what_python_writes(self):
        with open(VECTORS) as f:
            self.assertEqual(f.read(), js_vectors(),
                             "web/test/fatapp-vectors.js is stale: python3 tests/test_multiarch.py --write-vectors")


# --- choosing a build from the index (repo_pick_build) -------------------------------

class TestPickBuild(unittest.TestCase):
    """The cases of os/host/repoindex_test.cpp, "one package, a build per target"."""

    def setUp(self):
        self.calc = entry(name="calc", ver="1.2", arch="armv6m", size=6000, sha256=H6,
                          url="https://r/p/calc.app", builds="armv8m:{}:5900,wasm:{}:900".format(H8, HW))
        self.novad1 = entry(name="novad1", arch="armv8m", sha256=H6, url="https://r/p/novad1.app",
                            builds="armv8m:{}:170000".format(H8))
        self.fpu = entry(name="fpu", arch="armv8m", base="armv8m", sha256=H8, url="https://r/p/fpu.app")
        self.hello = entry(name="hello", arch="wasm", sha256=HW, url="https://r/p/hello.wasm")

    def test_each_board_takes_its_own(self):
        arch = fatapp.BOARD_ARCH
        b = repo.pick_build(self.calc, arch["pico2_w"])
        self.assertEqual((b.target, b.url, b.sha256, b.size), ("armv8m", "https://r/p/armv8m/calc.app", H8, 5900))
        b = repo.pick_build(self.calc, arch["pico_w"])
        self.assertEqual((b.target, b.url, b.sha256, b.size), ("armv6m", "https://r/p/calc.app", H6, 6000))
        b = repo.pick_build(self.calc, arch["esp32s3"])
        self.assertEqual((b.target, b.url, b.sha256, b.size), ("wasm", "https://r/p/wasm/calc.wasm", HW, 900))
        # Studio's own names agree with the package system's for the Picos.
        for board in ("pico", "pico_w", "pico2", "pico2_w"):
            self.assertEqual(repo.board_arch(board), arch[board])

    def test_offered_to_armv8m_only(self):
        self.assertIsNone(repo.pick_build(self.novad1, "armv6m"))
        self.assertFalse(repo.runs_on(self.novad1, "armv6m"))
        self.assertEqual(repo.pick_build(self.novad1, "armv8m").target, "armv8m")
        with self.assertRaises(RpcError) as e:
            repo.build_for(self.novad1, "armv6m")
        self.assertIn("novad1 is built for armv8m; this board is armv6m.", str(e.exception))

    def test_base_names_the_entry_s_own_build(self):
        b = repo.pick_build(self.fpu, "armv8m")
        self.assertEqual((b.target, b.url), ("armv8m", self.fpu.url))
        self.assertIsNone(repo.pick_build(self.fpu, "armv6m", True),
                          "an armv8m base never reaches an RP2040, whatever arch says")
        b = repo.pick_build(self.hello, "armv6m")
        self.assertEqual((b.target, b.url), ("wasm", self.hello.url))

    def test_malformed_builds_are_skipped_one_at_a_time(self):
        x = entry(name="x", url="https://r/p/x.app", sha256=H6,
                  builds="armv8m:abc:1,:{0}:1,armv8m{0}:2,armv8m:{1}:3,toolongtarget:{0}:4".format(H8, "A" * 64))
        self.assertEqual(repo.pick_build(x, "armv8m").target, "armv6m")
        y = entry(name="y", url="https://r/p/y.app", sha256=H6,
                  builds="armv8m:abc:1,armv8m:{}:12kb".format(H8))
        self.assertEqual((repo.pick_build(y, "armv8m").target, repo.pick_build(y, "armv8m").size), ("armv8m", 12))

    def test_ties_go_to_the_entry_then_the_first(self):
        t = entry(name="t", url="https://r/p/t.app", sha256=H6,
                  builds="armv6m:{}:1,wasm:{}:2,wasm:{}:3".format(H8, HW, "f" * 64))
        self.assertEqual(repo.pick_build(t, "armv6m").sha256, H6)
        self.assertEqual(repo.pick_build(t, "xtensa").sha256, HW)

    def test_a_relative_url_in_a_local_index(self):
        self.assertEqual(repo.build_url("calc.app", "armv8m"), "armv8m/calc.app")
        self.assertEqual(repo.build_url("pk/calc.app", "wasm"), "pk/wasm/calc.wasm")
        self.assertEqual(repo.build_url("https://h/a.b/calc", "armv8m"), "https://h/a.b/armv8m/calc.app")

    def test_format_1_is_untouched(self):
        old = entry(name="old", arch="armv8m", url="o.app", sha256=H6)
        self.assertFalse(old.multi)
        self.assertIs(repo.build_for(old, "armv8m"), old)
        self.assertFalse(repo.runs_on(old, "armv6m"))
        self.assertEqual(repo.choose([old, entry(name="old", arch="armv6m", url="p.app")], "old", "armv8m").url, "o.app")

    def test_choose_offers_a_wasm_build_to_an_esp32(self):
        self.assertIs(repo.choose([self.calc], "calc", "xtensa"), self.calc)
        with self.assertRaises(RpcError):
            repo.choose([entry(name="plain", arch="armv6m", url="p.app")], "plain", "xtensa")


# --- what a package file becomes before it is sent -----------------------------------

class TestThinFor(unittest.TestCase):
    def test_fat_takes_the_board_s_slice(self):
        fat, slices = fat_fixture()
        for arch, want in (("armv8m", "armv8m"), ("armv6m", "armv6m"), ("xtensa", "wasm")):
            data, said = pkg.thin_for(fat, "fp.app", arch)
            self.assertEqual(data, slices[want], arch)
            self.assertIn("the {} build".format(want), said)
        self.assertEqual(pkg.thin_for(fat, "fp.app", None), (fat, None), "unknown: sent as it is")

    def test_fat_with_nothing_for_the_board(self):
        only8 = fatapp.pack([("armv8m", make_app("fp", "8.0"))])
        with self.assertRaises(RpcError) as e:
            pkg.thin_for(only8, "fp.app", "armv6m")
        self.assertIn("no build for this board (armv6m): it has armv8m", str(e.exception))

    def test_damaged_fat(self):
        fat, slices = fat_fixture()
        bad = bytearray(fat)
        bad[fatapp.parse(fat)[1][1] + 3] ^= 0xFF              # a byte of the armv8m slice
        with self.assertRaises(RpcError) as e:
            pkg.thin_for(bytes(bad), "fp.app", "armv8m")
        self.assertIn("does not match its SHA-256", str(e.exception))
        with self.assertRaises(RpcError):
            pkg.thin_for(fat[:60], "fp.app", "armv8m")

    def test_thin_by_its_header(self):
        e8, e6 = make_elf("t", "1", 1), make_elf("t", "1", 0)
        with self.assertRaises(RpcError) as e:
            pkg.thin_for(e8, "t.app", "armv6m")
        self.assertIn("built for armv8m (Pico 2); this board is armv6m", str(e.exception))
        self.assertEqual(pkg.thin_for(e8, "t.app", "armv8m"), (e8, None))
        self.assertEqual(pkg.thin_for(e6, "t.app", "armv8m"), (e6, None))
        self.assertEqual(pkg.thin_for(e6, "t.app", "armv6m"), (e6, None))
        self.assertEqual(pkg.thin_for(e8[:70], "t.app", "armv6m"), (e8[:70], None),
                         "a header that cannot be read: the device decides")
        self.assertEqual(pkg.thin_for(b"RPCAPP x 1\n", "t.app", "armv6m"), (b"RPCAPP x 1\n", None))


# --- rpc install, against the mock ---------------------------------------------------

class InstallCase(unittest.TestCase):
    board = "pico2_w"

    def setUp(self):
        import shutil
        import tempfile
        self.dev = MockDevice(board=self.board).start()
        self.addCleanup(self.dev.shutdown)
        self.tmp = tempfile.mkdtemp(prefix="rpctest-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def rpc(self, *argv):
        rc, out, err = run_cli(self.dev, argv, env={"RPC_PASSWORD": "rootpw"})
        time.sleep(0.05)
        self.assertFalse(self.dev.in_link)
        return rc, out.decode("utf-8", "replace"), err

    def write(self, rel, data):
        p = os.path.join(self.tmp, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)
        return p

    def puts(self):
        return [r for r in self.dev.requests if r.startswith("PUT")]

    def nothing_sent(self):
        self.assertEqual(self.puts(), [], "nothing may be sent")
        self.assertFalse(any(p.startswith("/tmp/") for p in self.dev.fs.files))


class IndexCase(InstallCase):
    """An index in format 3 on this computer; the build the board runs best is
    downloaded, checked against its own SHA-256, and only it is sent."""

    def setUp(self):
        InstallCase.setUp(self)
        sha = lambda b: hashlib.sha256(b).hexdigest()  # noqa: E731
        self.b6 = make_app("calc", "1.6", 800)
        self.b8 = make_app("calc", "1.8", 700)
        self.bw = make_app("calc", "1.9", 300)           # what the mock installs; a module on a real board
        self.write("repo/calc.app", self.b6)
        self.write("repo/armv8m/calc.app", self.b8)
        self.write("repo/wasm/calc.wasm", self.bw)
        n6 = make_app("novad1", "2.6")
        n8 = make_app("novad1", "2.8")
        self.write("repo/novad1.app", n6)
        self.write("repo/armv8m/novad1.app", n8)
        bad = make_app("bad", "1.0")
        self.write("repo/bad.app", bad)
        self.write("repo/armv8m/bad.app", make_app("bad", "1.8"))
        packages = [
            {"name": "calc", "ver": "1.2", "arch": "armv6m", "url": "calc.app", "size": len(self.b6),
             "sha256": sha(self.b6),
             "builds": "armv8m:{}:{},wasm:{}:{}".format(sha(self.b8), len(self.b8), sha(self.bw), len(self.bw))},
            {"name": "novad1", "ver": "2.0", "arch": "armv8m", "url": "novad1.app", "sha256": sha(n6),
             "builds": "armv8m:{}:{}".format(sha(n8), len(n8))},
            {"name": "bad", "ver": "1.0", "arch": "armv6m", "url": "bad.app", "sha256": sha(bad),
             "builds": "armv8m:{}:9".format("0" * 64)},
        ]
        self.index = self.write("repo/index.json", json.dumps({"format": 2, "packages": packages}).encode())

    def installed_bytes(self, name):
        return self.dev.fs.files.get("/os/pkg/{}.app".format(name))


class TestInstallByNamePico2W(IndexCase):
    def test_pico2_w_takes_armv8m(self):
        rc, out, err = self.rpc("install", "--index", self.index, "calc")
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.installed_bytes("calc"), self.b8)
        self.assertIn("(armv8m build) for pico2_w", err)
        self.assertIn("Checksum verified", err)
        self.assertEqual(self.puts(), ["PUT {} {} /tmp/calc.app".format(len(self.b8), hashlib.sha256(self.b8).hexdigest())])

    def test_a_wrong_build_hash_installs_nothing(self):
        rc, out, err = self.rpc("install", "--index", self.index, "bad")
        self.assertEqual(rc, 1)
        self.assertIn("Checksum mismatch", err)
        self.nothing_sent()
        self.assertNotIn("bad", self.dev.installed)


class TestInstallByNamePicoW(IndexCase):
    board = "pico_w"

    def test_pico_w_takes_armv6m(self):
        rc, out, err = self.rpc("install", "--index", self.index, "calc")
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.installed_bytes("calc"), self.b6)
        self.assertIn("(armv6m build) for pico_w", err)

    def test_offered_to_armv8m_only_is_refused(self):
        rc, out, err = self.rpc("install", "--index", self.index, "novad1")
        self.assertEqual(rc, 1)
        self.assertIn("novad1 is built for armv8m; this board is armv6m", err)
        self.nothing_sent()

    def test_a_wrong_build_hash_installs_nothing(self):
        # The bad armv8m build is never chosen here: the armv6m one installs.
        rc, out, err = self.rpc("install", "--index", self.index, "bad")
        self.assertEqual((rc, self.dev.installed.get("bad")), (0, "1.0"), err)

    def test_list_marks_what_is_not_for_the_board(self):
        rc, out, err = run_cli(None, ["install", "--list", "--index", self.index, "--board", "pico_w"])
        lines = out.decode().splitlines()
        self.assertIn("(not for armv6m)", [ln for ln in lines if ln.startswith("novad1")][0])
        self.assertNotIn("(not for", [ln for ln in lines if ln.startswith("calc")][0])


class TestInstallByNameEsp32(IndexCase):
    board = "esp32s3"           # HELLO says arch=xtensa: it runs only WebAssembly

    def test_esp32s3_takes_wasm(self):
        rc, out, err = self.rpc("install", "--index", self.index, "calc")
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.installed_bytes("calc"), self.bw)
        self.assertIn("(wasm build)", err)
        self.assertEqual(self.puts()[0].split()[1], str(len(self.bw)))


class TestInstallFatFile(InstallCase):
    def test_pico2_w_gets_only_the_armv8m_slice(self):
        fat, slices = fat_fixture()
        rc, out, err = self.rpc("install", self.write("fp.app", fat))
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.dev.installed["fp"], "8.0")
        self.assertEqual(self.dev.fs.files["/os/pkg/fp.app"], slices["armv8m"])
        self.assertEqual(self.puts(), ["PUT {} {} /tmp/fp.app".format(
            len(slices["armv8m"]), hashlib.sha256(slices["armv8m"]).hexdigest())])
        self.assertIn("Sending the armv8m build from fp.app", err)

    def test_a_damaged_slice_is_not_sent(self):
        fat, _ = fat_fixture()
        bad = bytearray(fat)
        bad[fatapp.parse(fat)[1][1] + 10] ^= 1
        rc, out, err = self.rpc("install", self.write("fp.app", bytes(bad)))
        self.assertEqual(rc, 1)
        self.assertIn("does not match its SHA-256", err)
        self.nothing_sent()

    def test_a_thin_armv8m_app_goes_to_a_pico_2(self):
        rc, out, err = self.rpc("install", self.write("t.app", make_elf("thin", "8.1", 1)))
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.dev.installed["thin"], "8.1")


class TestInstallFatFilePico(InstallCase):
    board = "pico"

    def test_pico_gets_only_the_armv6m_slice(self):
        fat, slices = fat_fixture()
        rc, out, err = self.rpc("install", self.write("fp.app", fat))
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.dev.installed["fp"], "6.0")
        self.assertEqual(self.dev.fs.files["/os/pkg/fp.app"], slices["armv6m"])
        self.assertEqual([p.split()[1] for p in self.puts()], [str(len(slices["armv6m"]))])
        self.assertIn("Sending the armv6m build", err)

    def test_nothing_for_an_rp2040(self):
        only8 = fatapp.pack([("armv8m", make_app("fp", "8.0"))])
        rc, out, err = self.rpc("install", self.write("fp.app", only8))
        self.assertEqual(rc, 1)
        self.assertIn("no build for this board (armv6m): it has armv8m", err)
        self.nothing_sent()

    def test_a_thin_armv8m_app_is_refused(self):
        rc, out, err = self.rpc("install", self.write("t.app", make_elf("thin", "8.1", 1)))
        self.assertEqual(rc, 1)
        self.assertIn("t.app is built for armv8m (Pico 2); this board is armv6m", err)
        self.nothing_sent()
        self.assertNotIn("thin", self.dev.installed)

    def test_a_thin_armv6m_app_installs(self):
        rc, out, err = self.rpc("install", self.write("t.app", make_elf("thin", "6.1", 0)))
        self.assertEqual(rc, 0, err)
        self.assertEqual(self.dev.installed["thin"], "6.1")

    def test_arch_override(self):
        fat, slices = fat_fixture()
        rc, out, err = self.rpc("install", "--arch", "armv8m", self.write("fp.app", fat))
        self.assertEqual(self.dev.installed.get("fp"), "8.0", err)


class TestInstallFatFileUnknownBoard(InstallCase):
    board = "esp32s3"

    def test_unknown_arch_sends_the_file_as_it_is(self):
        self.dev.send_arch = False          # firmware that does not say, and a board rpc does not know
        fat, _ = fat_fixture()
        rc, out, err = self.rpc("install", self.write("fp.app", fat))
        self.assertEqual([p.split()[1] for p in self.puts()], [str(len(fat))])
        # The mock is firmware from before fat packages: it refuses the file itself.
        self.assertEqual(rc, 1)
        self.assertIn("Not a valid package", out)


def _write_vectors():
    with open(VECTORS, "w") as f:
        f.write(js_vectors())
    print("wrote " + os.path.relpath(VECTORS))


if __name__ == "__main__":
    if "--write-vectors" in sys.argv:
        _write_vectors()
    else:
        unittest.main()
