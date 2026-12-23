"""The one backup file all three programs are tested against: web/test/bkfile-vector.js here and
os/host/bkfile_vector.h in the RPCortex repository.  python3 tests/make_bkfile_vector.py [that repository]"""
import base64
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from rpctool import bkfile as b  # noqa: E402

PASSWORD = "gr\u00fcner Tee 42"
RANDOM = bytes(range(0xA0, 0xA0 + 23))


def entries():
    return [b.Entry(b.INFO, "", b.info_text([("format", 1), ("by", "test"), ("left", "messages")])),
            b.Entry(b.DIR, "/home/me"), b.Entry(b.FILE, "/home/me/a.txt", b"hello\n"),
            b.Entry(b.FILE, "/home/me/big", bytes((i * 7 + (i >> 8)) & 255 for i in range(5000))),
            b.Entry(b.FILE, "/home/me/empty"), b.Entry(b.SETTINGS, "", b"Shell.Colour=blue\n"),
            b.Entry(b.PACKAGES, "", b"greet 1.0\n")]


def make(compress):
    return b.write(PASSWORD, entries(), iterations=b.ITER_MIN, compress=compress, random=RANDOM)


if __name__ == "__main__":
    plain, packed = make(False), make(True)
    with open(os.path.join(HERE, "..", "web", "test", "bkfile-vector.js"), "w") as f:
        f.write("// Made by tests/make_bkfile_vector.py.\nexport const PASSWORD = \"gr\\u00fcner Tee 42\";\n")
        for name, d in (("PLAIN", plain), ("PACKED", packed)):
            f.write("export const {} = \"{}\";\n".format(name, base64.b64encode(d).decode()))
    if len(sys.argv) > 1:
        with open(os.path.join(sys.argv[1], "os", "host", "bkfile_vector.h"), "w") as f:
            f.write("// Made by tests/make_bkfile_vector.py in RPCortex Studio: the backup file that the device, Python and\n"
                    "// the browser are all tested against. kBkPlain is what a device writes, kBkPacked what Studio does.\n"
                    "#pragma once\n#include <stdint.h>\nstatic const char kBkPassword[] = \"gr\\xc3\\xbcner Tee 42\";\n")
            for name, d in (("kBkPlain", plain), ("kBkPacked", packed)):
                f.write("static const uint8_t {}[{}] = {{".format(name, len(d)))
                f.write("".join(("\n    " if i % 24 == 0 else "") + "{},".format(x) for i, x in enumerate(d)) + "\n};\n")
