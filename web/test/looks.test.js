// The looks (js/looks.js): who gets which, what is written on the page, and the parts each brings:
// icons (js/icons-devices.js) and the terminal's colours. That the names and colours agree with the
// desktop app and the style sheets is checked by tests/test_looks.py.
//
//   deno run web/test/looks.test.js     (or node)

import { test, eq, ok, run } from "./harness.js";
import { LOOKS, D2_COLORS, chosenLook, drawLook } from "../js/looks.js";
import { normalize, checkPatch, DEFAULTS } from "../js/settings.js";
import { ICONS } from "../js/icons.js";
import { D1, D2 } from "../js/icons-devices.js";
import { ansi } from "../js/terminal.js";

function page() {
  const names = new Set();
  return { dataset: {}, classList: { toggle: (c, on) => (on ? names.add(c) : names.delete(c)), contains: (c) => names.has(c) } };
}

test("nobody loses the theme they picked; only somebody who never chose gets the new look", () => {
  eq(chosenLook(normalize({}), null), "rpc");
  eq(chosenLook(null, null), "rpc", "before the settings are read");
  eq(chosenLook(normalize({ theme: "amber" }), null), "tui");
  const base = "tui", colors = Object.fromEntries("bg raise line line-hi text muted legend accent accent-ink ok warn down off sel".split(" ").map((r) => [r, "#123456"]));
  eq(chosenLook(normalize({ theme: "tui", custom_theme: "mine", custom_themes: { mine: { base, colors } } }), null), "tui");
  eq(chosenLook(normalize({}), "ember"), "tui", "opened in Orbit's theme");
});

test("a look chosen here wins over a theme from Orbit", () => {
  for (const look of Object.keys(LOOKS)) {
    eq(chosenLook(normalize({ look, theme: "amber" }), null), look);
    eq(chosenLook(normalize({ look }), "ember"), look);
  }
  eq(chosenLook(normalize({ look: "tui" }), null), "tui", "TUI that follows the system is a choice, though it has no theme");
});

test("what is drawn: dark or light, the D2's color, and a class for all but TUI", () => {
  const at = (s, systemDark) => { const r = page(); drawLook(normalize(s), { systemDark }, r); return [r.dataset.look, r.dataset.scheme, r.dataset.d2, r.classList.contains("lk")]; };
  eq(at({}, true), ["rpc", "dark", "red", true]);
  eq(at({}, false), ["rpc", "light", "red", true]);
  eq(at({ look: "phylax", scheme: "light" }, true), ["phylax", "light", "red", true]);
  eq(at({ look: "d2", scheme: "dark", d2_color: "pink" }, false), ["d2", "dark", "pink", true]);
  eq(at({ look: "d1", scheme: "light" }, false), ["d1", "dark", "red", true], "the D1's screen is dark");
  eq(at({ look: "tui" }, false), ["tui", "dark", "red", false]);
});

test("the three settings are checked", () => {
  eq([DEFAULTS.look, DEFAULTS.scheme, DEFAULTS.d2_color], [null, null, "red"]);
  eq(normalize({ look: "nope", scheme: "auto", d2_color: 3 }), DEFAULTS);
  eq(normalize({ look: "constructor" }).look, null);
  checkPatch({ look: "d1", scheme: null, d2_color: "graphite" });
  checkPatch({ look: null });
  for (const bad of [{ look: "D2" }, { look: "toString" }, { scheme: "auto" }, { d2_color: "green" }, { d2_color: null }]) {
    let threw = false; try { checkPatch(bad); } catch (e) { threw = true; } ok(threw, JSON.stringify(bad));
  }
  eq(D2_COLORS.length, 7);
});

test("every look has an icon for every page", () => {
  for (const set of [D1, D2]) {
    eq(Object.keys(set).sort(), Object.keys(ICONS).sort());
    for (const [n, d] of Object.entries(set)) ok(/^M[\d.\sMLHVhvlaAzZ,-]+$/.test(d), n + " is not path data");
  }
});

test("the terminal's sixteen colors, or xterm's own", () => {
  const list = Array.from({ length: 16 }, (_, i) => "#0000" + i.toString(16).padStart(2, "0"));
  const c = ansi(" " + list.join("  ") + " ");
  eq(Object.keys(c).length, 16);
  eq([c.black, c.white, c.brightBlack, c.brightWhite], ["#000000", "#000007", "#000008", "#00000f"]);
  eq(ansi(""), {}); eq(ansi(undefined), {}); eq(ansi("#fff #000"), {});
});

run();
