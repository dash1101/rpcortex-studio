"""rpc gateway: a board's console as the whole of an SSH login on this computer.

A board plugged in by USB has no network address of its own. This computer does,
so its own SSH server can stand in: an `authorized_keys` line with
`command="rpc gateway <board>"` makes that login a terminal on the board and
nothing else. OpenSSH does the encryption and the computer's key check; the board
still asks for its own username and password, because the gateway always starts
the console at the login prompt.

What it guarantees:

  * one session per board. The port is opened exclusively (TIOCEXCL), so a second
    gateway, or `rpc exec`, is refused with "in use" instead of the two typing
    into one shell;
  * every session starts and ends logged out. `rpc exec` and `rpc term` leave the
    console logged in; a gateway that inherited that would hand the next person
    over SSH whoever was last signed in;
  * it lets go when the connection does: end of input, a hangup (sshd closing the
    session), or a terminate all log the console out and release the port.

The board cannot tell a console reached this way from one typed at locally (a
switch such as `network off` therefore cannot stop it); not running the gateway is
this computer's side of that.
"""
import errno
import glob
import os
import signal
import sys
import time

from . import transport
from . import term as _term
from .errors import RpcError

BY_ID = "/dev/serial/by-id"


def find_board(name):
    """A board's console, from a serial number (or a piece of one), a by-id path or
    a /dev path. With no name, the one RPCortex board attached."""
    if name and (name.startswith("/dev/") or os.path.exists(name)):
        return name
    consoles = sorted(glob.glob(os.path.join(BY_ID, "*RPCortex*-if00")))
    if name:
        hits = [p for p in consoles if name.lower() in os.path.basename(p).lower()]
    else:
        hits = consoles
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise RpcError("no RPCortex board{} is plugged in".format(
            " matching '{}'".format(name) if name else ""))
    raise RpcError("more than one board matches{}: {}\n  Name one by its serial number.".format(
        " '{}'".format(name) if name else "",
        ", ".join(os.path.basename(p).split("_")[-1].replace("-if00", "") for p in hits)))


def open_exclusive(path):
    """The port, held so nothing else on this computer can open it while we have it."""
    serial = transport._pyserial()
    s = serial.Serial()
    s.port = path
    s.baudrate = 115200
    s.timeout = transport.READ_SLICE
    s.write_timeout = 10
    s.dtr = True
    s.rts = True
    s.exclusive = True
    try:
        s.open()
    except serial.SerialException as e:
        text = str(e).lower()
        if "busy" in text or "errno 16" in text or "lock" in text:
            raise RpcError("{} is in use: another session (a gateway, rpc term or rpc "
                           "exec) has it. Try again when that ends.".format(path))
        raise RpcError(transport._open_hint(path, e))
    # pyserial's `exclusive` is an advisory lock that only other exclusive openers
    # honour; `rpc exec`, the desktop app and a terminal program do not ask for it,
    # and one of them walked into a gateway session in testing. TIOCEXCL is the
    # kernel's: every further open of this port fails with EBUSY (root excepted)
    # until it is closed.
    if sys.platform != "win32":
        try:
            import fcntl
            import termios
            fcntl.ioctl(s.fileno(), termios.TIOCEXCL)
        except (ImportError, OSError, AttributeError):
            s.close()
            raise RpcError("could not take {} for this session alone; not opening it".format(path))
    try:
        s.dtr = True
    except (OSError, serial.SerialException):
        pass
    return s


def _drain(s, seconds):
    end = time.monotonic() + seconds
    got = b""
    while time.monotonic() < end:
        d = s.read(4096)
        if d:
            got += d
            end = max(end, time.monotonic() + 0.2)
    return got


LOGIN_MARK = b"Username"
# What a board prints above its login prompt while `network off` holds (session.cpp).
NETOFF_MARK = b"Switched off on this board"


def to_login(s):
    """Bring the console to its login prompt, whatever was running. What it printed
    on the way when it is there, None when it is not. Ctrl+C ends a command or a full-screen app, `logout` leaves a shell; at
    the login prompt already, the Enter just asks again."""
    s.write(b"\x03")
    _drain(s, 0.4)
    s.write(b"\x03\r")
    seen = _drain(s, 0.8)
    for _ in range(3):
        if LOGIN_MARK in seen[-400:]:
            return seen
        s.write(b"logout\r")
        seen = _drain(s, 1.2)
    return seen if LOGIN_MARK in seen[-400:] else None


def run(name, bridge=None, out=None):
    path = find_board(name)
    s = open_exclusive(path)
    t = transport.Transport(s, path)
    status = sys.stderr

    def stop(signum, frame):
        raise SystemExit(0)
    for sig in (signal.SIGHUP, signal.SIGTERM):
        try:
            signal.signal(sig, stop)
        except (ValueError, OSError):
            pass

    try:
        seen = to_login(s)
        if seen is None:
            raise RpcError("the board's console did not come to its login prompt (a board "
                           "that logs in by itself, with autonomy, never shows one); "
                           "not handing it over")
        if NETOFF_MARK in seen:
            raise RpcError("this board's network is switched off ('network off'), so it is "
                           "not reachable through the network, this gateway included. "
                           "'sudo network on' at the board's USB console.")
        status.write("RPCortex board {} (USB, through this computer). "
                     "Log in to the board. Ctrl+] leaves.\r\n".format(
                         os.path.basename(path).split("_")[-1].replace("-if00", "")))
        status.flush()
        s.write(b"\r")
        try:
            _term.run(t, bridge=bridge, out=out)
        except OSError as e:
            if e.errno not in (errno.EIO, errno.EBADF):
                raise
    finally:
        # Logged out for whoever comes next, and the port let go.
        try:
            to_login(s)
        except Exception:
            pass
        try:
            t.close()
        except Exception:
            pass
    return 0
