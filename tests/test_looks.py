"""The looks are written down in three places: the page (web/js/looks.js), the style sheets
(web/css/looks.css, d2colors.css) and the desktop app's settings checks (config.rs). They have to
agree. Also: words are readable in every look, and the fonts are here, with their licenses."""
import os
import re
import unittest

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
WEB = os.path.join(ROOT, "web")


def read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


def rust(name):
    m = re.search(r"pub const %s: \[&str; \d+\] = \[([^\]]*)\]" % name, read("desktop", "src-tauri", "src", "config.rs"))
    return re.findall(r'"([^"]+)"', m.group(1))


def rules():
    css = re.sub(r"/\*.*?\*/", "", read("web", "css", "looks.css") + read("web", "css", "d2colors.css"), flags=re.S)
    return re.findall(r"([^{}]+)\{([^{}]*)\}", css)


def values(look, scheme, d2=None):
    """The --values a look sets on <html>: every rule whose selector is only attributes that hold."""
    have = {"look": look, "scheme": scheme, "d2": d2}
    out = {}
    for sel, body in rules():
        for one in sel.split(","):
            one = one.strip()
            if re.fullmatch(r'(\[data-[a-z0-9]+="\w+"\])+', one) and all(have.get(k) == v for k, v in re.findall(r'data-([a-z0-9]+)="(\w+)"', one)):
                out.update(re.findall(r"--([a-z0-9-]+):\s*([^;]+);", body))
                break
    return out


def light(c):
    c = c.lstrip("#")
    c = "".join(x * 2 for x in c) if len(c) == 3 else c
    v = [int(c[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    v = [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in v]
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]


def contrast(a, b):
    a, b = light(a), light(b)
    return (max(a, b) + 0.05) / (min(a, b) + 0.05)


ROLES = "bg raise line line-hi text muted legend accent accent-ink ok warn down off sel".split()


class Looks(unittest.TestCase):
    def setUp(self):
        js = read("web", "js", "looks.js")
        self.looks = re.findall(r"^  (\w+): \{ name:", js, re.M)
        self.colors = re.findall(r'"(\w+)"', re.search(r"D2_COLORS = \[([^\]]*)\]", js).group(1))
        self.all = [(k, s, None) for k in ("rpc", "phylax") for s in ("dark", "light")] + [("d1", "dark", None)]
        self.all += [("d2", s, c) for c in self.colors for s in ("dark", "light")]

    def test_the_names_agree_with_the_app(self):
        self.assertEqual(self.looks, ["rpc", "phylax", "d1", "d2", "tui"])
        self.assertEqual(rust("LOOKS"), self.looks)
        self.assertEqual(rust("D2_COLORS"), self.colors)
        self.assertEqual(rust("SCHEMES"), ["dark", "light"])

    def test_every_look_has_every_role(self):
        for one in self.all:
            v = values(*one)
            for r in ROLES:
                self.assertRegex(v.get(r, ""), r"^#[0-9a-f]{3,6}$", "%s: --%s" % (one, r))

    def test_words_are_readable(self):
        for one in self.all:
            v = values(*one)
            for word in ("text", "muted", "legend", "accent"):
                self.assertGreaterEqual(contrast(v[word], v["bg"]), 4.5, "%s: %s on the page" % (one, word))
            self.assertGreaterEqual(contrast(v["accent-ink"], v["accent"]), 4.5, "%s: a filled button" % (one,))
            self.assertGreaterEqual(contrast(v["term-fg"], v["term-bg"]), 7, "%s: the terminal" % (one,))
            ansi = v["term-ansi"].split()
            self.assertEqual(len(ansi), 16)
            for c in ansi[1:]:                                # black is a ground, not a colour for words
                self.assertGreaterEqual(contrast(c, v["term-bg"]), 4.5, "%s: %s in the terminal" % (one, c))

    def test_the_fonts_are_here_with_their_licenses(self):
        css = read("web", "css", "looks.css")
        urls = re.findall(r'url\("([^"]+)"\)', css)
        fonts = [u for u in urls if not u.startswith("data:")]
        self.assertEqual(len(fonts), 4)
        for u in fonts:
            self.assertTrue(os.path.isfile(os.path.join(WEB, "css", u)), u)
        self.assertNotRegex(re.sub(r'url\("data:[^"]*"\)', "", css), r"https?://|@import", "a look fetches nothing")
        there = os.listdir(os.path.join(WEB, "fonts"))
        for lic, what in (("OFL-bricolagegrotesque.txt", "SIL OPEN FONT LICENSE"), ("OFL-instrumentsans.txt", "SIL OPEN FONT LICENSE"),
                          ("OFL-jetbrainsmono.txt", "SIL OPEN FONT LICENSE"), ("MIT-phylaxd1-5x7.txt", "Copyright (c) 2020 Petabyte")):
            self.assertIn(lic, there)
            self.assertIn(what, read("web", "fonts", lic))

    def test_the_page_loads_the_looks_after_the_page_itself(self):
        html = read("web", "index.html")
        order = re.findall(r'href="css/([\w-]+)\.css"', html)
        self.assertLess(order.index("style"), order.index("looks"))
        self.assertLess(order.index("d2colors"), order.index("looks"))


if __name__ == "__main__":
    unittest.main()
