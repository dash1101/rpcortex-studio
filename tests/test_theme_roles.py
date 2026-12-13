"""The colour roles and built-in theme names are written down in four places: the terminal
program's themes (rpctool/tui/themes.py, which tools/theme_css.py turns into web/css/themes.css),
the page's custom-theme code (web/js/themes.js) and the desktop app's settings checks
(desktop/src-tauri/src/config.rs). They have to agree, or a custom theme made in one is refused by
another. Android's Theme.kt is generated from themes.py and is checked by its own tests."""
import os
import re
import sys
import unittest

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
sys.path.insert(0, ROOT)
from rpctool.tui import themes  # noqa: E402


def read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


def quoted(text, start):
    """The strings in the list assigned (`= [...]`) after `start`."""
    i = text.index("= [", text.index(start))
    return re.findall(r'"([^"]+)"', text[i:text.index("]", i)])


class Roles(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, os.path.join(ROOT, "tools"))
        import theme_css
        self.css = [theme_css.var(f)[2:] for f in theme_css.FIELDS]

    def test_the_roles_agree(self):
        self.assertEqual(len(self.css), 14)
        self.assertEqual(quoted(read("web", "js", "themes.js"), "export const ROLES"), self.css)
        self.assertEqual(quoted(read("desktop", "src-tauri", "src", "config.rs"), "pub const ROLES"), self.css)

    def test_the_built_in_names_agree(self):
        order = list(themes.ORDER)
        self.assertEqual(quoted(read("web", "js", "themes.js"), "export const BUILTIN"), order)
        self.assertEqual(quoted(read("desktop", "src-tauri", "src", "config.rs"), "pub const THEMES"), order)

    def test_the_page_checks_what_the_app_checks(self):
        js, rs = read("web", "js", "themes.js"), read("desktop", "src-tauri", "src", "config.rs")
        self.assertIn("CUSTOM_MAX = 16", js)
        self.assertIn("NAME_MAX = 32", js)
        self.assertIn("CUSTOM_MAX: usize = 16", rs)
        self.assertIn("CUSTOM_NAME_MAX: usize = 32", rs)


if __name__ == "__main__":
    unittest.main()
