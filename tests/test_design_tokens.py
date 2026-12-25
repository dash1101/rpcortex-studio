"""The page's icons and motion timings each live in one place (web/js/icons.js, web/css/tokens.css),
so Orbit, or any other app, can take them from there and they cannot drift inside this one.

These checks keep it that way: no icon path or duration written out anywhere else, every icon and
token that is used exists, and the JavaScript that reads a token reads one that is defined."""
import os
import re
import unittest

WEB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web")


def read(*p):
    with open(os.path.join(WEB, *p), encoding="utf-8") as f:
        return f.read()


class Icons(unittest.TestCase):
    def setUp(self):
        self.src = read("js", "icons.js")
        self.names = set(re.findall(r'^\s+"?([a-z-]+)"?:\s*"M', self.src, re.M))

    def test_there_is_a_set(self):
        for n in ("home", "connect", "terminal", "files", "run", "packages", "firmware", "device", "settings"):
            self.assertIn(n, self.names)

    def test_the_rail_draws_only_icons_that_exist_and_holds_no_paths(self):
        html = read("index.html")
        used = re.findall(r'data-icon="([a-z-]+)"', html)
        self.assertGreaterEqual(len(used), 9)
        for u in used:
            self.assertIn(u, self.names, u)
        self.assertNotIn("<path", html, "an icon drawn in the page instead of taken from js/icons.js")

    def test_home_takes_its_icons_from_the_set(self):
        src = read("js", "home.js")
        for u in re.findall(r'icon: "([a-z-]+)"', src):
            self.assertIn(u, self.names, u)
        self.assertNotRegex(src, r'"M\d', "an icon path written out in js/home.js")

    def test_no_other_script_draws_a_path(self):
        for f in os.listdir(os.path.join(WEB, "js")):
            if f in ("icons.js", "icons-devices.js", "mockdev.js", "demo.js") or not f.endswith(".js"):
                continue
            self.assertNotRegex(read("js", f), r'"M\d+(\.\d+)?[ ,]\d', f + " writes out an icon path")


class Motion(unittest.TestCase):
    def setUp(self):
        self.tokens = read("css", "tokens.css")
        self.defined = set(re.findall(r"^\s*(--[a-z0-9-]+):", self.tokens, re.M))
        self.style = read("css", "style.css")

    def test_every_token_used_is_defined(self):
        for css in (self.style, self.tokens):
            for v in re.findall(r"var\((--(?:dur|ease|pop|stagger)[a-z0-9-]*)", css):
                self.assertIn(v, self.defined, v)

    def test_no_duration_is_written_out_outside_the_tokens(self):
        css = self.style
        for m in re.finditer(r"(?<![\w.-])(\d*\.?\d+)(ms|s)\b", css):
            if m.group(0) in ("0s", "0ms"):
                continue
            line = css[:m.start()].count("\n") + 1
            self.fail("style.css writes out a duration (%s, line %d of what remains): use a token from tokens.css" % (m.group(0), line))

    def test_the_javascript_reads_only_tokens_that_exist(self):
        js = read("js", "motion.js")
        for v in re.findall(r'"(--dur-[a-z0-9-]+)"', js):
            self.assertIn(v, self.defined, v)
        self.assertNotIn("tokens.css", self.style, "tokens.css is linked from the page, not imported")
        self.assertIn('href="css/tokens.css"', read("index.html"))


if __name__ == "__main__":
    unittest.main()
