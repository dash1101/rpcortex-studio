"""The pretend device's half of protocol 5, written from the firmware: a restore that is
staged, checked and taken over (os/core/restage.cpp), and trusted computers
(os/core/trust.cpp). `press()` is the finger on the device: nothing a computer sends
reaches it.
"""
import base64
import binascii
import hashlib
import hmac
import os
import posixpath
import time

STAGE = "/os/restore"
SPARE = 32 * 1024
SYSTEM_SETTINGS = ("System.", "SSH.", "BT.Link", "WiFi.Net", "WiFi.Active", "WiFi.Auto", "Update.", "Sys.",
                   "Stock.", "Trust.", "Backup.", "User.")
SETTINGS_YET = ("System.TZ_Offset", "System.NTP_Server", "System.Clock_Auto")


class Refused(Exception):
    def __init__(self, code, msg):
        Exception.__init__(self, msg)
        self.code, self.msg = code, msg


def place_ok(p):
    if not p.startswith("/") or p == "/" or len(p.encode("utf-8", "surrogateescape")) >= 200:
        return False
    parts = p[1:].split("/")
    low = [x.lower() for x in parts]
    if any(x in ("", ".", "..") or any(ord(c) < 32 or ord(c) == 127 for c in x) for x in parts):
        return False
    return not (low[0] in ("os", "tmp", "sd", "dev") or ".ssh" in low or "messages" in low
                or low[:2] == ["etc", "backups"])


def setting_ok(k, v):
    if not k or len(k) >= 40 or len(v) >= 96 or v.startswith("~1"):
        return False
    if any(ord(c) <= 32 or c in "=#\x7f" for c in k) or any(ord(c) < 32 or ord(c) == 127 for c in v):
        return False
    return k in SETTINGS_YET or not k.startswith(SYSTEM_SETTINGS)


def order(p):
    return [1 if b == 47 else b for b in p.encode("utf-8", "surrogateescape")]


def settings(data):
    text = data.decode("utf-8", "surrogateescape")
    if len(data) > 8192 or (text and not text.endswith("\n")):
        raise Refused("perm", "a setting a restore may not change")
    out = {}
    for line in text.split("\n")[:-1]:
        k, eq, v = line.partition("=")
        if not eq or not setting_ok(k, v):
            raise Refused("perm", "a setting a restore may not change: " + k)
        out[k] = v
    return out


class Restage(object):
    def __init__(self, dev):
        self.dev = dev
        self.applied = 0
        self.power_after = None       # so many moves into the next start, the power goes

    @property
    def fs(self):
        return self.dev.fs

    def drop(self):
        if STAGE + "/go" not in self.fs.files:
            self.fs.rmtree(STAGE)

    def items(self, name):
        data = self.fs.files.get(STAGE + "/" + name)
        bad = Refused("badreq", "the plan is not one this device can follow")
        if data is None or b"\0" in data or not data.endswith(b"\n"):
            raise bad
        lines = data.decode("utf-8", "surrogateescape").split("\n")[:-1]
        if len(lines) < 2 or lines[0] != "rpc-restore 1" or lines[-1] != "end {}".format(len(lines) - 2):
            raise bad
        out = []
        for l in lines[1:-1]:
            w = l.split(" ", 4 if l.startswith("f ") else 3 if l.startswith("s ") else 1)
            if w[0] == "d" and len(w) == 2:
                out.append(("d", 0, 0, "", w[1]))
            elif (w[0] == "f" and len(w) == 5) or (w[0] == "s" and len(w) == 4):
                if not (w[1].isdigit() and w[2].isdigit() and int(w[1]) <= 9999 and int(w[2]) <= 0xFFFFFFFF
                        and len(w[3]) == 64 and all(c in "0123456789abcdef" for c in w[3])):
                    raise bad
                out.append((w[0], int(w[1]), int(w[2]), w[3], w[4] if w[0] == "f" else ""))
            else:
                raise bad
        return out

    def check(self):
        items = self.items("plan")
        fs = self.fs
        last_no, last, total, files, dirs, sets = 0, None, 0, 0, 0, None
        for kind, no, size, sha, path in items:
            if kind != "d":
                if no <= last_no:
                    raise Refused("badreq", "the plan is not one this device can follow")
                last_no = no
            if kind != "s":
                if not place_ok(path):
                    raise Refused("perm", "a restore may not write there: " + path)
                if last is not None:
                    if order(last[1]) >= order(path):
                        raise Refused("badreq", "the plan is not one this device can follow")
                    if last[0] == "f" and path.startswith(last[1] + "/"):
                        raise Refused("exists", "a folder and a file have the same name: " + path)
                last = (kind, path)
                up = path if kind == "d" else posixpath.dirname(path)
                while up != "/":
                    if fs.isfile(up):
                        raise Refused("exists", "a folder and a file have the same name: " + path)
                    up = posixpath.dirname(up)
                if kind == "f" and fs.isdir(path):
                    raise Refused("exists", "a folder and a file have the same name: " + path)
            if kind == "d":
                dirs += 1
                continue
            data = fs.files.get("{}/{}".format(STAGE, no))
            if data is None or len(data) != size:
                raise Refused("nofile", "it did not arrive whole: " + (path or "the settings"))
            if hashlib.sha256(data).hexdigest() != sha:
                raise Refused("digest", "it arrived with other bytes: " + (path or "the settings"))
            total += size
            if kind == "s":
                if sets is not None:
                    raise Refused("badreq", "the plan is not one this device can follow")
                sets = settings(data)
            else:
                files += 1
        if fs.free() < SPARE:
            raise Refused("nospace", "there is no room for it")
        return files, dirs, len(sets or {}), total

    def request(self, dev, what):
        try:
            if what == "begin":
                if STAGE + "/go" in self.fs.files:
                    raise Refused("busy", "a restore is waiting for a restart")
                self.fs.rmtree(STAGE)
                self.fs.dirs.add(STAGE)
                return dev.frame("OK free={}".format(self.fs.free()))
            if what == "drop":
                self.drop()
                return dev.frame("OK")
            if what in ("check", "commit"):
                n = self.check()
                if what == "check":
                    return dev.frame("OK files={} dirs={} settings={} bytes={}".format(*n))
                self.fs.files[STAGE + "/go"] = self.fs.files.pop(STAGE + "/plan")
                dev.frame("OK files={} dirs={} settings={} bytes={} restart=1".format(*n))
                time.sleep(0.05)
                self.start()
                from mockdev import Reboot
                raise Reboot()
        except Refused as e:
            return dev.err(e.code, e.msg)
        dev.err("badreq", "RESTORE begin|check|commit|drop")

    def start(self):
        """What a start does before anything else. With power_after, it is cut there, and
        done again, as the next start would."""
        while not self._start():
            pass

    def _start(self):
        fs, moves = self.fs, 0
        if STAGE + "/go" not in fs.files:
            self.drop()
            return True
        for kind, no, size, sha, path in self.items("go"):
            src = "{}/{}".format(STAGE, no)
            if kind == "s":
                continue
            top = path if kind == "d" else posixpath.dirname(path)
            while top != "/":
                fs.dirs.add(top)
                top = posixpath.dirname(top)
            if kind == "f" and src in fs.files:
                if self.power_after is not None and moves >= self.power_after:
                    self.power_after = None
                    return False
                fs.files[path] = fs.files.pop(src)
                moves += 1
        for kind, no, size, sha, path in self.items("go"):
            if kind == "s":
                have = {}
                for l in fs.files["/os/registry.cfg"].decode("utf-8", "surrogateescape").split("\n"):
                    k, eq, v = l.partition("=")
                    if eq:
                        have[k] = v
                have.update(settings(fs.files["{}/{}".format(STAGE, no)]))
                fs.files["/os/registry.cfg"] = "".join("{}={}\n".format(k, have[k]) for k in have).encode()
        del fs.files[STAGE + "/go"]
        self.drop()
        self.applied += 1
        return True


# --- trusted computers ------------------------------------------------------------------

def mac(secret, by_device, device, cid, hn, dn):
    label = b"RPCortex trust v1 device" if by_device else b"RPCortex trust v1 computer"
    return hmac.new(secret, label + b"\0" + device.encode() + b"\0" + cid + hn + dn, hashlib.sha256).digest()


class Trust(object):
    ASK, PROVE, TRIES, REST, MOST = 60.0, 10.0, 3, 60.0, 8

    def __init__(self):
        self.peers = []               # dicts: id, secret, name, since, seen, messages
        self.radios_on = True         # the switch on the edge
        self.now = time.monotonic
        self.refused, self.refused_at, self.no = 0, 0, 0
        self.why, self.until, self.sends = "off", 0, 0
        self.code, self.locked, self.outside, self.left, self.seen = "2468", False, False, 5, []
        self.link_down()

    # the session

    def link_down(self):
        self.end("link")
        if getattr(self, "pair", None) == "yes" and self.new:
            self.remove(self.new["id"])
        self.who, self.tries, self.challenge, self.ask, self.pair, self.new = None, 0, None, None, None, None
        self.new_here, self.auths = False, None

    def end(self, why):
        if getattr(self, "ask", None) and self.ask["what"] == "radio":
            self.ask = None
        if self.why in ("on", "asked"):
            self.why = why

    def tick(self):
        now = self.now()
        if self.ask and now - self.ask["at"] >= self.ASK:
            if self.ask["what"] == "pair":
                self.pair = "late"
            else:
                self.why = "late"
            self.ask = None
            self.down()
        if self.why == "on" and not self.radios_on:
            self.end("switch")
        if self.why == "on" and now >= self.until:
            self.end("time")

    def down(self):
        self.refused += 1
        self.refused_at = self.now()

    def resting(self):
        if self.refused >= self.TRIES and self.now() - self.refused_at >= self.REST:
            self.refused = 0
        return self.refused >= self.TRIES

    def remove(self, cid):
        if self.who and self.who["id"] == cid:
            self.end("removed")
            self.who = None
        self.peers = [p for p in self.peers if p["id"] != cid]

    # the device's own screen

    def press(self, yes=True, no=None):
        """OK, or Back, on the page that asks. False: nothing was being asked."""
        self.tick()
        if not self.ask or (no is not None and no != self.ask["no"]):
            return False
        ask, self.ask = self.ask, None
        if not yes:
            self.down()
            if ask["what"] == "pair":
                self.pair = "no"
            else:
                self.why = "no"
            return True
        self.refused = 0
        if ask["what"] == "pair":
            self.new = {"id": os.urandom(16), "secret": os.urandom(32), "name": ask["name"],
                        "since": int(time.time()), "seen": int(time.time()), "messages": False}
            self.peers.append(self.new)
            self.pair = "yes"
        elif self.radios_on and self.who:
            self.why, self.until, self.sends = "on", self.now() + ask["minutes"] * 60, 0
        else:
            self.why = "switch"
        return True

    # the requests

    def request(self, dev, verb, rest):
        self.tick()
        w = rest.split(" ") if rest else []
        try:
            if verb == "UNLOCK":
                return self.unlock(dev, rest)
            if self.locked and rest not in ("", "poll") and not (self.outside and w[0] in ("hello", "prove")):
                raise Refused("locked", "the device is locked")
            if verb == "TRUST":
                return self.trust(dev, w)
            return self.radio(dev, w)
        except Refused as e:
            return dev.err(e.code, e.msg)
        except (binascii.Error, ValueError, IndexError):
            return dev.err("badreq", verb + " what?")

    def unlock(self, dev, rest):
        """os/shell/companion.cpp, unlock_request: an AUTH is good for one of these."""
        if not rest:
            return dev.frame("OK on={} locked={} left={}".format(int(self.outside), int(self.locked), self.left))
        code = base64.b64decode(rest, validate=True).decode("utf-8")
        authed, self.auths = self.auths != len(dev.auths) and dev.grace, len(dev.auths)
        if not self.who:
            raise Refused("trust", "this computer has not shown that it is trusted here")
        if self.new_here or self.ask:
            raise Refused("trust", "not in the session in which it was paired")
        if not self.outside:
            raise Refused("off", "unlocking from a computer is switched off on the device")
        if not self.locked:
            raise Refused("open", "the device is not locked")
        if not authed:
            raise Refused("sudo", "send AUTH with the password first, each time")
        if not self.left:
            raise Refused("later", "five wrong tries: only the device's own buttons unlock it now")
        self.left -= 1
        if code != self.code:
            raise Refused("auth", "wrong code")
        self.locked, self.left = False, 5
        self.seen.append(self.who["name"])
        return dev.frame("OK")

    def trust(self, dev, w):
        if w[0] == "pair":
            name = base64.b64decode(w[1], validate=True).decode("utf-8", "replace")
            name = "".join(c if " " <= c <= "~" else "?" for c in name).strip()[:32] or "A computer"
            if len(self.peers) >= self.MOST:
                raise Refused("full", "8 computers are trusted already; remove one on the device")
            if self.ask or self.pair == "yes":
                raise Refused("busy", "the device is asking something already")
            if self.resting():
                raise Refused("later", "it was refused three times; wait a minute")
            self.no += 1
            self.ask = {"what": "pair", "no": self.no, "at": self.now(), "name": name, "minutes": 0,
                        "code": "{:06d}".format(int.from_bytes(os.urandom(4), "big") % 1000000)}
            self.pair = "wait"
            return dev.frame("OK code={} wait=60".format(self.ask["code"]))
        if w[0] == "poll":
            state, new = self.pair or "none", self.new
            if state != "wait":
                self.pair = self.new = None
            if state == "yes":
                self.new_here = True
                return dev.frame("OK state=yes id={} secret={}".format(new["id"].hex(), new["secret"].hex()))
            return dev.frame("OK state=" + state)
        if w[0] == "hello":
            cid, hn = bytes.fromhex(w[1]), bytes.fromhex(w[2])
            if len(cid) != 16 or len(hn) != 16:
                raise ValueError
            if self.tries >= self.TRIES:
                raise Refused("later", "too many wrong answers; connect again")
            if self.who:
                self.end("stopped")
            self.who = self.challenge = None
            p = next((p for p in self.peers if p["id"] == cid), None)
            if p is None:
                self.tries += 1
                raise Refused("trust", "this computer is not trusted here")
            dn = os.urandom(16)
            self.challenge = (p, hn, dn, self.now())
            return dev.frame("OK nonce={} mac={}".format(
                dn.hex(), mac(p["secret"], True, dev.device_id, cid, hn, dn).hex()))
        if w[0] == "prove":
            c, self.challenge = self.challenge, None
            if c is None or self.now() - c[3] >= self.PROVE:
                raise Refused("trust", "say TRUST hello first")
            p, hn, dn, _ = c
            if not hmac.compare_digest(bytes.fromhex(w[1]), mac(p["secret"], False, dev.device_id, p["id"], hn, dn)):
                self.tries += 1
                raise Refused("trust", "this computer is not trusted here")
            self.who, p["seen"] = p, int(time.time())
            return dev.frame("OK name={} since={} messages={}".format(
                p["name"].replace("%", "%25").replace(" ", "%20"), p["since"], int(p["messages"])))
        raise ValueError

    def radio(self, dev, w):
        what = w[0] if w else ""
        if what == "ask":
            minutes = min(60, int(w[1]) if len(w) > 1 else 15) or 15
            if not self.who:
                raise Refused("trust", "this computer is not trusted here")
            if not self.radios_on:
                raise Refused("switch", "the radios are switched off on the device")
            if self.ask:
                raise Refused("busy", "the device is asking something already")
            if self.resting():
                raise Refused("later", "it was refused three times; wait a minute")
            if self.why != "on":
                self.no += 1
                self.ask = {"what": "radio", "no": self.no, "at": self.now(), "name": self.who["name"],
                            "minutes": minutes, "code": ""}
                self.why = "asked"
        elif what == "off":
            self.end("stopped")
        elif what == "send":
            if not (self.who and self.why == "on" and self.radios_on):
                raise Refused("perm", "sending is not allowed now")
            self.sends += 1
            raise Refused("unsupported", "this device has no radio driver yet")
        elif what:
            raise ValueError
        left = int(self.until - self.now() + 0.999) if self.why == "on" else 0
        dev.frame("OK radio={} left={} sends={}".format(self.why, left, self.sends))
