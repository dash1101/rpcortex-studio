"""`rpc gateway`: which board a name picks, and refusing when it is ambiguous. The
session itself (exclusive open, login prompt at both ends, letting go on a hangup)
needs a board and is checked on one (the commit that added it says how)."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import support  # noqa: E402,F401
from rpctool import gateway  # noqa: E402
from rpctool.errors import RpcError  # noqa: E402


class FindBoard(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.old = gateway.BY_ID
        gateway.BY_ID = self.dir.name
        for serial in ("E6642815E34C7B25", "E665983523988936"):
            for itf in ("if00", "if05"):
                open(os.path.join(self.dir.name, "usb-Nova_Labs_RPCortex_%s-%s" % (serial, itf)), "w").close()
        open(os.path.join(self.dir.name, "usb-Some_Other_Thing_1234-if00"), "w").close()

    def tearDown(self):
        gateway.BY_ID = self.old
        self.dir.cleanup()

    def test_a_piece_of_the_serial_number_picks_the_console(self):
        p = gateway.find_board("e66598")
        self.assertTrue(p.endswith("E665983523988936-if00"))

    def test_the_network_port_is_never_picked(self):
        self.assertFalse(gateway.find_board("E6642815").endswith("if05"))

    def test_a_name_that_matches_two_boards_is_refused(self):
        with self.assertRaises(RpcError) as c:
            gateway.find_board("E66")
        self.assertIn("more than one", str(c.exception))

    def test_no_name_with_two_boards_is_refused(self):
        with self.assertRaises(RpcError):
            gateway.find_board(None)

    def test_a_name_that_matches_nothing_is_refused(self):
        with self.assertRaises(RpcError) as c:
            gateway.find_board("ABCDEF")
        self.assertIn("no RPCortex board", str(c.exception))

    def test_a_path_is_taken_as_it_is(self):
        self.assertEqual(gateway.find_board("/dev/ttyACM9"), "/dev/ttyACM9")


if __name__ == "__main__":
    unittest.main()
