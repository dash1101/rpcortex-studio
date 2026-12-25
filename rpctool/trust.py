"""This computer as one a Phylax D2 trusts (LINK.md, "Trusted computers").

Pairing: the device shows this computer's name and six digits, the same ones as here, and
somebody says yes on the device itself. That is when a secret is agreed. In every session
after, the device proves that it holds the secret, then this computer does. Being trusted
lets a computer ASK to use the device's radios; each session that is allowed, or not, with
a press on the device. None of it is decided here.

The secrets are kept in trusted.json beside the remembered boards, readable by this account
alone.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import time

from .boards import store_path
from .errors import LinkError, NotSupported, RpcError

WHY = {"no": "the device said no", "late": "nobody answered on the device in time",
       "full": "the device trusts 8 computers already; remove one there"}


def _path():
    return os.path.join(os.path.dirname(store_path()), "trusted.json")


def _load():
    try:
        with open(_path(), "r") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _save(d):
    p = _path()
    if os.path.dirname(p):
        os.makedirs(os.path.dirname(p), exist_ok=True)
    fd = os.open(p + ".part", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(d, f, indent=1)
    os.replace(p + ".part", p)


def mac(secret, by_device, device, cid, host_nonce, device_nonce):
    label = b"RPCortex trust v1 device" if by_device else b"RPCortex trust v1 computer"
    return hmac.new(secret, label + b"\0" + device.encode("utf-8") + b"\0" + cid + host_nonce + device_nonce,
                    hashlib.sha256).digest()


def _need(dev):
    if dev.mode != "link" or dev.hello.get("trust") != "1" or not dev.hello.get("id"):
        raise NotSupported("this device keeps no trusted computers; a Phylax D2 does")
    return dev.hello["id"]


def _hex(s, n):
    if not re.match(r"^[0-9a-f]{%d}$" % (2 * n), s or ""):
        raise RpcError("the device sent something that is not an answer")
    return bytes.fromhex(s)


def _ask(dev, line):
    return dev.link.request(line)[0].kv()


def pair(dev, name, on_code=None, sleep=time.sleep):
    """Ask the device to trust this computer, and keep what it hands over."""
    did = _need(dev)
    r = _ask(dev, "TRUST pair " + base64.b64encode(name.encode("utf-8")).decode("ascii"))
    if on_code:
        on_code(r.get("code", ""))
    while True:
        sleep(0.5)
        r = _ask(dev, "TRUST poll")
        s = r.get("state")
        if s == "wait":
            continue
        if s != "yes":
            raise RpcError(WHY.get(s, "the device is not asking any more"))
        _hex(r.get("id"), 16), _hex(r.get("secret"), 32)
        d = _load()
        d[did] = {"id": r["id"], "secret": r["secret"], "name": name, "at": int(time.time())}
        _save(d)
        return


def sign_in(dev):
    """Prove it for this session, the device first. Returns what the device says: name, since,
    messages. None when this computer was never paired with it."""
    did = _need(dev)
    c = _load().get(did)
    if not c:
        return None
    cid, secret, hn = _hex(c.get("id"), 16), _hex(c.get("secret"), 32), os.urandom(16)
    r = _ask(dev, "TRUST hello {} {}".format(c["id"], hn.hex()))
    dn = _hex(r.get("nonce"), 16)
    if not hmac.compare_digest(_hex(r.get("mac"), 32), mac(secret, True, did, cid, hn, dn)):
        raise RpcError("this device does not know the secret it was paired with; it may be another one "
                       "with the same number")
    return _ask(dev, "TRUST prove " + mac(secret, False, did, cid, hn, dn).hex())


def radio(dev, what=""):
    """RADIO, and its answer: radio, left, sends."""
    _need(dev)
    return _ask(dev, ("RADIO " + what).strip())


def unlock(dev, code):
    """Open the screen lock of a Phylax D2. In the device's order: this computer proves itself,
    then the account's password, then the code. `code` is called for it, last; it is said once
    and kept nowhere. The device decides, and counts the wrong ones."""
    _need(dev)
    try:
        s = _ask(dev, "UNLOCK")
    except LinkError as e:
        if e.code in ("badreq", "unsupported"):
            raise NotSupported("this device's firmware cannot be unlocked from a computer") from None
        raise
    if s.get("locked") != "1":
        return False
    if s.get("on") != "1":
        raise RpcError("Unlocking from a computer is switched off on the device.")
    if s.get("left") == "0":
        raise RpcError("Five wrong tries: only the device's own buttons unlock it now.")
    if sign_in(dev) is None:
        raise RpcError("This computer is not paired with that device: rpc trust pair")
    if not dev.authenticate():
        raise NotSupported("this device asks for no password, so it cannot be unlocked from here")
    c = code(int(s.get("left", "0")))
    if not c:
        raise RpcError("No code, so nothing was tried.")
    _ask(dev, "UNLOCK " + base64.b64encode(c.encode("utf-8")).decode("ascii"))
    return True


def forget(dev):
    d = _load()
    had = d.pop(_need(dev), None) is not None
    if had:
        _save(d)
    return had
