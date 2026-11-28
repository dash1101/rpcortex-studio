"""Write the web UI's themes (web/css/themes.css) from rpctool/tui/themes.py, so the browser
tool, the desktop app, the terminal app and the phone app all draw with Orbit's colours.

    python3 tools/theme_css.py [out.css]          # writes web/css/themes.css by default
    python3 tools/theme_css.py --check [out.css]  # exits 1 when the file is out of date

Each theme is a block of CSS custom properties, one per role (--bg, --raise, --line,
--line-hi, --text, --muted, --legend, --accent, --accent-ink, --ok, --warn, --down,
--off, --sel). :root carries the default; [data-theme="<name>"] on <html> picks another.
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from rpctool.tui.themes import THEMES, ORDER, DEFAULT  # noqa: E402

FIELDS = ["bg", "raise_", "line", "line_hi", "text", "muted", "legend", "accent", "accent_ink", "ok",
          "warn", "down", "off", "sel"]
DEFAULT_OUT = ROOT / "web" / "css" / "themes.css"


def var(field):
    return "--" + field.rstrip("_").replace("_", "-")


def block(selector, theme):
    lines = ["%s {" % selector]
    for f in FIELDS:
        lines.append("  %s: %s;" % (var(f), theme[f]))
    scheme = "light" if theme is THEMES.get("paper") else "dark"
    lines.append("  color-scheme: %s;" % scheme)
    lines.append("}")
    return "\n".join(lines)


def render():
    out = ["/* GENERATED from rpctool/tui/themes.py by tools/theme_css.py: Orbit's themes, the same",
           "   tokens the terminal and phone apps use. Edit themes.py, then run the tool. */", ""]
    out.append(block(":root", THEMES[DEFAULT]))
    for name in ORDER:
        out.append("")
        out.append(block('[data-theme="%s"]' % name, THEMES[name]))
    out.append("")
    out.append("/* The theme names, in Orbit's order, for a picker: %s */" % " ".join(ORDER))
    return "\n".join(out) + "\n"


def main(argv):
    check = "--check" in argv
    rest = [a for a in argv if a != "--check"]
    path = Path(rest[0]) if rest else DEFAULT_OUT
    text = render()
    if check:
        if not path.exists() or path.read_text() != text:
            print("%s is out of date: run tools/theme_css.py" % path)
            return 1
        return 0
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    print("wrote %s (%d themes)" % (path, len(ORDER)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
