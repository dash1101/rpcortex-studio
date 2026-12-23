"""The encrypted backup file, `.rpcbackup` (docs/BACKUP.md in the RPCortex repository).

PBKDF2-HMAC-SHA256 makes the key from the password, AES-256-GCM seals the contents
in records of 4 KB. The device writes and reads the same file (os/core/bkfile.cpp
there), and so does the page (web/js/bkfile.js); all three are tested against one file.

AES-GCM comes from the `cryptography` package, since Python's standard library has
none. It is imported when a backup is made or opened, so the rest of the tool works
without it.
"""
import hashlib
import os
import struct
import zlib

from .errors import RpcError

MAGIC = b"RPCBACK\n"
HEAD, REC, TAG = 48, 4096, 16
ITER, ITER_MIN, ITER_MAX = 600000, 100000, 4000000
NAME_MAX = 199
FILE_MAX = 64 * 1024 * 1024          # one file, and the whole of what a backup unpacks to
PASSWORD_MIN = 8
EXT = ".rpcbackup"
INFO, DIR, FILE, SETTINGS, PACKAGES, END = 1, 2, 3, 4, 5, 255


class BackupError(RpcError):
    """A backup that cannot be used. `code`: notone, newer, password, damaged, shape."""

    def __init__(self, code, msg):
        RpcError.__init__(self, msg)
        self.code = code


def _not_one():
    return BackupError("notone", "this is not an RPCortex backup")


def _shape(why):
    return BackupError("shape", "the backup does not hold what it should: " + why)


def _aesgcm(key):
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError:
        raise RpcError("encrypted backups need the 'cryptography' package: pip install cryptography")
    return AESGCM(key)


class Entry(object):
    __slots__ = ("type", "name", "data")

    def __init__(self, type_, name="", data=b""):
        self.type, self.name, self.data = type_, name, bytes(data)

    def __repr__(self):
        return "Entry({}, {!r}, {} bytes)".format(self.type, self.name, len(self.data))


def info_text(pairs):
    """`key=value` lines, in the order given; a key may come more than once."""
    return "".join("{}={}\n".format(k, str(v).replace("\n", " ")) for k, v in pairs).encode("utf-8")


def parse_info(data):
    """(dict of the first value of each key, list of what was left out)."""
    d, left = {}, []
    for line in data.decode("utf-8", "replace").split("\n"):
        k, eq, v = line.partition("=")
        if not eq:
            continue
        if k == "left":
            left.append(v)
        else:
            d.setdefault(k, v)
    return d, left


def _nonce(prefix, no, last):
    return prefix + struct.pack(">I", no) + (b"\x01" if last else b"\x00")


def _entry(e, compress):
    name = e.name.encode("utf-8", "surrogateescape")
    if len(name) > NAME_MAX or b"\0" in name:
        raise RpcError("the path is too long for a backup: " + e.name)
    if len(e.data) > FILE_MAX:
        raise RpcError("{} is too big for a backup".format(e.name))
    method, stored = 0, e.data
    if compress and e.type in (FILE, SETTINGS, PACKAGES) and len(e.data) > 64:
        z = zlib.compressobj(9, zlib.DEFLATED, -15)
        packed = z.compress(e.data) + z.flush()
        if len(packed) < len(e.data):
            method, stored = 1, packed
    return (struct.pack("<BBHII", e.type, method, len(name), len(e.data), len(stored)) + name + stored
            + hashlib.sha256(e.data).digest())


def write(password, entries, iterations=ITER, compress=True, random=None):
    """The file, as bytes. `entries` begins with the INFO one; END is added here.
    `random` (23 bytes) is for the test file alone."""
    if len(password) < PASSWORD_MIN:
        raise RpcError("a backup's password has at least {} letters".format(PASSWORD_MIN))
    entries = list(entries)
    if not entries or entries[0].type != INFO:
        raise ValueError("a backup begins with what it is")
    if sum(len(e.data) for e in entries) > FILE_MAX:
        raise RpcError("that is more than a backup takes (64 MB)")
    plain = b"".join(_entry(e, compress) for e in entries)
    plain += _entry(Entry(END, "", struct.pack("<I", len(entries))), False)
    rnd = random or os.urandom(23)
    head = MAGIC + struct.pack("<HBBII", 1, 1, 1, iterations, REC) + rnd + b"\0" * 5
    aead = _aesgcm(hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), rnd[:16], iterations))
    out = [head]
    for no, at in enumerate(range(0, len(plain), REC)):
        last = at + REC >= len(plain)
        out.append(aead.encrypt(_nonce(rnd[16:], no, last), plain[at:at + REC], head))
    return b"".join(out)


def is_backup(data):
    return data[:8] == MAGIC


def _open(data, password):
    if len(data) < HEAD + TAG + 1 or not is_backup(data):
        raise _not_one()
    head = data[:HEAD]
    version, kdf, cipher, iterations, rec = struct.unpack("<HBBII", head[8:20])
    if version != 1 or kdf != 1 or cipher != 1 or rec != REC or head[43:48] != b"\0" * 5:
        raise BackupError("newer", "this backup was made by a newer version of RPCortex; update RPCortex Studio")
    if not ITER_MIN <= iterations <= ITER_MAX:
        raise _not_one()
    from cryptography.exceptions import InvalidTag
    aead = _aesgcm(hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), head[20:36], iterations))
    out = []
    step = REC + TAG
    for no, at in enumerate(range(HEAD, len(data), step)):
        last = len(data) - at <= step
        try:
            out.append(aead.decrypt(_nonce(head[36:43], no, last), data[at:at + step], head))
        except (InvalidTag, ValueError):
            if no == 0:
                raise BackupError("password", "the password is wrong, or the file was changed")
            raise BackupError("damaged", "the backup is damaged or not all there; nothing in it was used")
    return b"".join(out)


def read(data, password):
    """Every entry, once ALL of it has been checked: a file changed or cut anywhere
    gives nothing at all. The INFO entry is first; END is not returned."""
    p = _open(data, password)
    out, at, total = [], 0, 0
    while True:
        if len(p) - at < 12:
            raise _shape("it ends too early")
        type_, method, nlen, size, stored = struct.unpack("<BBHII", p[at:at + 12])
        at += 12
        if type_ not in (INFO, DIR, FILE, SETTINGS, PACKAGES, END) or method > 1 or nlen > NAME_MAX:
            raise _shape("an entry of an unknown kind")
        total += size
        if size > FILE_MAX or total > FILE_MAX or stored > size or (method == 0 and stored != size) \
                or len(p) - at < nlen + stored + 32:
            raise _shape("a size that cannot be")
        name = p[at:at + nlen]
        body = p[at + nlen:at + nlen + stored]
        digest = p[at + nlen + stored:at + nlen + stored + 32]
        at += nlen + stored + 32
        if b"\0" in name:
            raise _shape("a name that cannot be")
        if method == 1:
            # Never more than it says it is: a few bytes can unpack to gigabytes.
            z = zlib.decompressobj(-15)
            try:
                body = z.decompress(body, size + 1)
            except zlib.error:
                raise _shape("a file that does not unpack")
            if len(body) != size or not z.eof or z.unused_data:
                raise _shape("a file of another size than it says")
        if hashlib.sha256(body).digest() != digest:
            raise _shape("a file with other bytes than it says")
        if (type_ == INFO) != (not out) or (type_ == DIR and size):
            raise _shape("its parts are not in order")
        if type_ == END:
            if nlen or size != 4 or method or struct.unpack("<I", body)[0] != len(out) or at != len(p):
                raise _shape("its end does not fit")
            return out
        out.append(Entry(type_, name.decode("utf-8", "surrogateescape"), body))
