"""Shared by the tests: the import path, short timings, and running the CLI
against a mock device with nothing real reachable."""
import contextlib
import io
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)                     # the repository
# A few tests check the tool against the firmware itself: its default package
# index, the index fixtures it is tested with, images it has built. They read a
# checkout of the RPCortex repository named by RPCORTEX_DIR (CI checks one out),
# and without one they are skipped, saying so, never counted as passed.
REPO = os.environ.get("RPCORTEX_DIR") or ""


def need_os_repo(test):
    if not REPO or not os.path.isfile(os.path.join(REPO, "os", "shell", "pkgrepo.cpp")):
        test.skipTest("needs a checkout of the RPCortex repository in RPCORTEX_DIR")
    return REPO
for p in (ROOT, HERE):
    if p not in sys.path:
        sys.path.insert(0, p)

from rpctool import boards, cli, esp, flash, scan, transport  # noqa: E402
from rpctool.device import Device  # noqa: E402
from rpctool.link import Timing  # noqa: E402

try:
    from unittest import mock
except ImportError:  # pragma: no cover
    import mock  # type: ignore


def fast():
    t = Timing()
    t.settle = 0.05
    t.enter = 2.0
    t.request = 3.0
    t.transfer = 2.0
    t.abort = 3.0
    t.bye = 0.5
    t.type_delay = 0.0
    t.legacy_put_ack = 2.0
    return t


def connect(dev, **kw):
    """A Device on the mock, connected."""
    kw.setdefault("timing", fast())
    return Device(transport.Transport(dev.open(), "mock"), **kw).connect()


class _Out(object):
    """Stands in for sys.stdout/stderr: text and bytes both land in one buffer."""

    def __init__(self):
        self.buffer = io.BytesIO()

    def write(self, s):
        self.buffer.write(s.encode("utf-8"))
        return len(s)

    def flush(self):
        pass

    def isatty(self):
        return False

    def text(self):
        return self.buffer.getvalue().decode("utf-8", "replace")


@contextlib.contextmanager
def no_real_ports():
    """Nothing in a test may reach a real serial port, a real BOOTSEL reset,
    picotool or a browser."""
    def refuse(*a, **k):
        raise AssertionError("a test tried to open a real port")
    env = dict(os.environ)
    env.pop("RPC_PORT", None)
    env.pop("RPC_PASSWORD", None)
    # The remembered boards (rpc devices, rpc connect): never the real file.
    scratch = tempfile.mkdtemp(prefix="rpctest-devices-")
    env["RPC_DEVICES_FILE"] = os.path.join(scratch, "devices.json")
    with mock.patch.dict(os.environ, env, clear=True), \
            mock.patch.object(transport, "open_serial", refuse), \
            mock.patch.object(transport, "touch_1200", refuse), \
            mock.patch.object(transport, "list_candidates", lambda **kw: []), \
            mock.patch.object(boards, "list_comports", lambda: []), \
            mock.patch.object(esp, "list_ports", lambda: []), \
            mock.patch.object(scan, "local_networks", lambda **kw: []), \
            mock.patch.object(flash, "find_drives", lambda: []), \
            mock.patch.object(flash, "bootsel_on_usb", lambda: False), \
            mock.patch("shutil.which", lambda name: None), \
            mock.patch("webbrowser.open", lambda *a, **k: True):
        try:
            yield
        finally:
            shutil.rmtree(scratch, True)


def run_cli(dev, argv, env=None):
    """Run `rpc <argv>` against the mock. Returns (status, stdout, stderr)."""
    out, err = _Out(), _Out()
    opener = (lambda path, baud=115200: dev.open()) if dev is not None else None
    with no_real_ports():
        os.environ.update(env or {})
        patches = [mock.patch.object(sys, "stdout", out), mock.patch.object(sys, "stderr", err)]
        if opener:
            patches.append(mock.patch.object(transport, "open_serial", opener))
        with contextlib.ExitStack() as stack:
            for p in patches:
                stack.enter_context(p)
            argv = list(argv)
            if dev is not None and "--port" not in argv:
                argv = ["--port", "mock"] + argv
            rc = cli.main(argv, timing=fast())
    return rc, out.buffer.getvalue(), err.text()
