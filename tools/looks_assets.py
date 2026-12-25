#!/usr/bin/env python3
"""What the D1 and D2 looks take from the devices themselves, made into files for the page.

    python3 tools/looks_assets.py <RPCortex checkout with os/apps/phylaxd1 and phylaxd2>

  web/fonts/PhylaxD1-5x7.woff   the D1's own 5 by 7 letters (novafont_data.inc), as a font. The shapes are
                                petabyt/font's (MIT, fonts/MIT-phylaxd1-5x7.txt), but for $ & @ [ \\ ] ^ |, which are
                                ours. On the D1 every letter is as wide as the next; here each has its own width,
                                or an l or an i would tear a word apart.
  web/css/d2colors.css          the D2's seven themes, dark and light (phylaxd2/assets/gen_palette.py)
  web/js/icons-devices.js       the D1's drawn icons as pixels (novaicons.cpp, compiled and run here),
                                and the D2's icon strokes (phylaxd2/assets/gen_assets.py)

Needs fontTools and g++. The results are committed: nobody needs this to build or run Studio.
"""
import ast
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "..", "web")

# The pages of Studio, and the icon each device already has for the nearest thing.
D1 = {"home": "set_home", "connect": "badusb", "terminal": "shell", "files": "files", "packages": "store",
      "firmware": "update", "device": "diag", "image": "sdcard", "settings": "settings"}
D2 = {"home": "apps", "connect": "usb", "terminal": "shell", "files": "files", "packages": "store",
      "firmware": "turn", "device": "tasks", "image": "stack", "settings": "system"}
# Neither has a "run": a triangle, in each one's manner.
D2_RUN = "M8 4.500l11 7.500-11 7.500z"


def font(src, out):
    from fontTools.fontBuilder import FontBuilder
    from fontTools.pens.ttGlyphPen import TTGlyphPen
    text = open(os.path.join(src, "novafont_data.inc")).read()
    data = [int(v, 16) for v in re.findall(r"0x([0-9a-f]{2})", text[text.index("{"):])]
    px = 128                                    # a letter is 6 by 8 of them: 16 px type is 2 px to a dot
    names, glyphs, width, cmap = [".notdef", "space"], {}, {}, {32: "space", 0xA0: "space"}
    empty = TTGlyphPen(None).glyph()
    glyphs[".notdef"] = glyphs["space"] = empty

    def draw(name, cols):
        lit = [x for x, c in enumerate(cols) if c]
        cols = (cols[lit[0]:lit[-1] + 1] + [0] * 5)[:5]
        width[name] = (lit[-1] - lit[0] + 2) * px             # what is lit, and one dot to the next letter
        pen = TTGlyphPen(None)
        for y in range(8):
            x = 0
            while x < 5:
                n = 0
                while x + n < 5 and cols[x + n] >> y & 1:
                    n += 1
                if n:
                    a, b, c, d = x * px, (x + n) * px, (6 - y) * px, (7 - y) * px
                    pen.moveTo((a, c)); pen.lineTo((a, d)); pen.lineTo((b, d)); pen.lineTo((b, c)); pen.closePath()
                x += n + 1
        return pen.glyph()
    extra = {"middot": (0xB7, [0, 0, 8, 0, 0]), "bullet": (0x2022, [0, 0x1C, 0x1C, 0x1C, 0]), "endash": (0x2013, [8] * 5),
             "quoteright": (0x2019, [0, 0, 5, 3, 0]), "ellipsis": (0x2026, [64, 0, 64, 0, 64]), "multiply": (0xD7, [0x22, 0x14, 8, 0x14, 0x22])}
    for i in range(1, 95):
        n = "u%04X" % (32 + i)
        names.append(n); cmap[32 + i] = n; glyphs[n] = draw(n, data[i * 5:i * 5 + 5])
    for n, (code, cols) in extra.items():
        names.append(n); cmap[code] = n; glyphs[n] = draw(n, cols)
    fb = FontBuilder(8 * px, isTTF=True)
    fb.setupGlyphOrder(names)
    fb.setupCharacterMap(cmap)
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics({n: (width.get(n, 4 * px), 0) for n in names})
    fb.setupHorizontalHeader(ascent=7 * px, descent=-px)
    fb.setupNameTable({"familyName": "Phylax D1 5x7", "styleName": "Regular", "copyright": "Shapes from petabyt/font, Copyright (c) 2020 Petabyte, MIT License",
                       "licenseDescription": "MIT License"})
    fb.setupOS2(sTypoAscender=7 * px, sTypoDescender=-px, usWinAscent=7 * px, usWinDescent=px)
    fb.setupPost()
    fb.font.flavor = "woff"
    fb.save(out)


def d1_icons(src):
    code = """#include "novacanvas.h"
#include "novaicons.h"
#include <cstdio>
int main(int n, char **a) { for (int i = 1; i < n; i++) { static unsigned char b[400]; nova::Canvas c; c.attach(b, 40, 40); c.clear(0);
  nova::icons::draw(c, a[i], 20, 20, 12, "?"); for (int y = 5; y < 36; y++) { for (int x = 5; x < 36; x++) putchar(c.get(x, y) ? '#' : '.'); puts(""); } } }
"""
    with tempfile.TemporaryDirectory() as t:
        open(os.path.join(t, "i.cpp"), "w").write(code)
        subprocess.check_call(["g++", "-I" + src, os.path.join(t, "i.cpp"), os.path.join(src, "novacanvas.cpp"), os.path.join(src, "novaicons.cpp"), "-o", os.path.join(t, "i")])
        rows = subprocess.check_output([os.path.join(t, "i")] + list(D1.values()), text=True).split("\n")
    art = {k: rows[i * 31:i * 31 + 31] for i, k in enumerate(D1)}
    art["run"] = ["".join("#" if 9 <= x <= 9 + 2 * h and (x < 11 or x > 6 + 2 * h) else "." for x in range(31)) if h >= 0 else "." * 31
                  for h in [10 - abs(y - 15) if abs(y - 15) <= 10 else -1 for y in range(31)]]
    out = {}
    for k, r in art.items():
        d = ""
        for y, row in enumerate(r):
            for m in re.finditer("#+", row):
                d += "M%d %dh%dv1h-%dz" % (m.start(), y, len(m.group()), len(m.group()))
        out[k] = d
    return out


def d2_icons(src):
    text = open(os.path.join(src, "assets", "gen_assets.py")).read()
    i = text.index("ICONS = {")
    icons = ast.literal_eval(text[i + 8:text.index("\n}", i) + 2])

    def path(parts):
        d = ""
        for p in parts:
            if isinstance(p, tuple):                      # a dot: a very short line with a round cap would be too thin, so a small ring
                x, y, r = p
                d += "M%g %ga%g %g 0 1 0 %g 0a%g %g 0 1 0 -%g 0z" % (x - r / 2, y, r / 2, r / 2, r, r / 2, r / 2, r)
            elif p[0] == "R":
                x, y, w, h, r = map(float, p[1:].split())
                d += "M%g %gh%ga%g %g 0 0 1 %g %gv%ga%g %g 0 0 1 -%g %gh-%ga%g %g 0 0 1 -%g -%gv-%ga%g %g 0 0 1 %g -%gz" % (
                    x + r, y, w - 2 * r, r, r, r, r, h - 2 * r, r, r, r, r, w - 2 * r, r, r, r, r, h - 2 * r, r, r, r, r)
            elif p[0] == "C":
                x, y, r = map(float, p[1:].split())
                d += "M%g %ga%g %g 0 1 0 %g 0a%g %g 0 1 0 -%g 0z" % (x - r, y, r, r, 2 * r, r, r, 2 * r)
            else:
                d += p
        return d
    out = {k: path(icons[v]) for k, v in D2.items()}
    out["run"] = D2_RUN
    return out


def d2_colours(src):
    text = open(os.path.join(src, "assets", "gen_palette.py")).read()
    ns = {"__file__": os.path.join(src, "assets", "gen_palette.py"), "__name__": "palette"}
    exec(compile(text, "gen_palette.py", "exec"), ns)
    h = lambda c: "#%06x" % c
    dark = [ns["theme"](t) for t in ns["THEMES"]]
    light = [ns["on_light"](t, a) for t, a in zip(ns["THEMES"], ns["LIGHT_ACCENT"])]
    under = ("GROUND", "GROUND_FAR", "CARD", "SEL", "BAR", "FIELD", "GLASS", "POP", "POP_LOW", "KEY", "SKY", "MINE")
    grounds = [p[g] for p in light for g in under]
    moded = {n: (d, l if l is not None else ns["deep"](d, grounds, 4.7)) for n, d, l in ns["MODED"]}
    roles = [("bg", "GROUND_FAR"), ("raise", "CARD"), ("line", "CARD_LINE"), ("line-hi", "POP_LINE"), ("text", "TEXT"), ("muted", "DIM"),
             ("legend", "LABEL"), ("accent", "ACCENT"), ("accent-ink", "INK"), ("ok", "GREEN"), ("warn", "AMBER"), ("down", "RED"),
             ("off", "OFF"), ("sel", "ACCENT"),
             ("ground", "GROUND"), ("bar-bg", "BAR"), ("rule", "RULE"), ("sel-bg", "SEL"), ("sel-line", "SEL_LINE"), ("field", "FIELD"),
             ("pop", "POP"), ("track", "TRACK"), ("strong", "STRONG"), ("hue-accent-a", "ACCENT_TOP"), ("hue-accent-b", "ACCENT_DARK")]
    o = ["/* GENERATED by tools/looks_assets.py from the Phylax D2's own table of colours (phylaxd2/assets/gen_palette.py):",
         "   its seven themes, dark and light. The first fourteen are Studio's colour roles, the rest is what the D2 look draws with. */", ""]
    for i, t in enumerate(ns["THEMES"]):
        for m, p in ((0, dark[i]), (1, light[i])):
            o.append('[data-look="d2"][data-d2="%s"][data-scheme="%s"] {' % (t[0].lower(), "light" if m else "dark"))
            o.append("  " + " ".join("--%s: %s;" % (r, h(p[n] if n in p else moded[n][m])) for r, n in roles))
            o.append("  color-scheme: %s;\n}" % ("light" if m else "dark"))
    o.append("")
    for n, l, d in ns["HUES"]:                             # the tiles' two corners; a little deeper on light, as there
        top = ns["deep"](0xF58A1F if n == "AMBER" else l, [0xFFFFFF], 3.5, 0.68)
        L, C, hue = ns["lch"](top)
        o.append('[data-look="d2"][data-scheme="dark"] { --hue-%s-a: %s; --hue-%s-b: %s; }' % (n.lower(), h(l), n.lower(), h(d)))
        o.append('[data-look="d2"][data-scheme="light"] { --hue-%s-a: %s; --hue-%s-b: %s; }' % (n.lower(), h(top), n.lower(), h(ns["rgb"](L - 0.16, C, hue))))
    return "\n".join(o) + "\n"


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    apps = os.path.join(sys.argv[1], "os", "apps")
    d1, d2 = os.path.join(apps, "phylaxd1"), os.path.join(apps, "phylaxd2")
    font(d1, os.path.join(WEB, "fonts", "PhylaxD1-5x7.woff"))
    open(os.path.join(WEB, "css", "d2colors.css"), "w").write(d2_colours(d2))
    js = ["// GENERATED by tools/looks_assets.py: the Phylax D1's icons, dot for dot (31 by 31, filled), and the", "// Phylax D2's (24 by 24, strokes of 2 with round ends), for the looks of the same name.", ""]
    for name, set_ in (("D1", d1_icons(d1)), ("D2", d2_icons(d2))):
        js.append("export const %s = {" % name)
        js += ['  %s: "%s",' % (k, v) for k, v in set_.items()]
        js.append("};")
    open(os.path.join(WEB, "js", "icons-devices.js"), "w").write("\n".join(js) + "\n")


main()
