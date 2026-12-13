// Custom themes (js/themes.js, and how settings.js keeps them): the fourteen colour
// roles every theme has, a copy of a theme to edit, which one is drawn, and what is
// refused. The file format is described in desktop/src-tauri/src/config.rs; its tests
// check the same cases.
//
//   deno run web/test/themes.test.js     (or node)

import { test, eq, ok, run } from "./harness.js";
import {
  ROLES, BUILTIN, validColour, validThemeName, validCustom, customFrom, checkCustomThemes, isLight, contrast,
  copyName, duplicateTheme, activeCustom, cssVars,
} from "../js/themes.js";
import { normalize, checkPatch, settingsStore, DEFAULTS } from "../js/settings.js";

// What the page reads off a built-in theme to copy it (themes.css, dusk).
const DUSK = { bg: "#1c1c1e", raise: "#262629", line: "#3d3d42", "line-hi": "#5b5b62", text: "#d6d6d8", muted: "#8c8c93", legend: "#9a9aa1",
  accent: "#f0668e", "accent-ink": "#1c1c1e", ok: "#23a55a", warn: "#f0b232", down: "#f23f43", off: "#6d6f78", sel: "#e8e8ea" };
const mine = (over = {}) => ({ base: "tui", colors: { ...DUSK, ...over } });
function memory(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
}

test("the roles are the ones every theme has, in the terminal program's order", () => {
  eq(ROLES, ["bg", "raise", "line", "line-hi", "text", "muted", "legend", "accent", "accent-ink", "ok", "warn", "down", "off", "sel"]);
  eq(Object.keys(DUSK), ROLES);
  eq(BUILTIN, ["tui", "phosphor", "amber", "ember", "frost", "lilac", "mono", "ocean", "paper"]);
});

test("a colour is #rrggbb; a name is plain and not a built-in's", () => {
  for (const g of ["#000000", "#ABCDEF", "#1c1c1e"]) ok(validColour(g), g);
  for (const b of ["red", "#fff", "#12345g", "#1234567", "101418", "", null, 3, "#10141"]) ok(!validColour(b), String(b));
  ok(validThemeName("my dusk") && validThemeName("Ünïcode ok") && validThemeName("x".repeat(32)));
  for (const b of ["", " lead", "trail ", "tui", "paper", "auto", "__proto__", "x".repeat(33), "tab\there", null]) ok(!validThemeName(b), JSON.stringify(b));
  ok(validCustom(mine()));
  ok(!validCustom({ base: "nope", colors: DUSK }) && !validCustom({ colors: DUSK }) && !validCustom({ base: "tui" }));
  ok(!validCustom(mine({ extra: "#000000" })) && !validCustom(mine({ bg: "blue" })));
  const missing = mine(); delete missing.colors.sel; ok(!validCustom(missing));
  ok(!validCustom({ ...mine(), more: 1 }) && !validCustom(null) && !validCustom([]));
});

test("what is read from the file keeps the good themes and drops the rest; what is written is refused whole", () => {
  eq(customFrom({ good: mine(), bad: { base: "tui", colors: { bg: "#12" } }, tui: mine(), n: 3 }), { good: mine() });
  eq(customFrom("nonsense"), {});
  eq(customFrom(null), {});
  eq(checkCustomThemes({ a: mine() }), { a: mine() });
  for (const bad of [{ a: 3 }, { tui: mine() }, { a: mine({ bg: "x" }) }, []]) {
    let threw = false; try { checkCustomThemes(bad); } catch (e) { threw = true; } ok(threw, JSON.stringify(bad));
  }
  const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}`, mine()]));
  eq(Object.keys(checkCustomThemes(many(16))).length, 16);
  let threw = false; try { checkCustomThemes(many(17)); } catch (e) { threw = true; } ok(threw, "more than 16");
});

test("settings: the two keys are checked and defaulted like the other four", () => {
  eq(DEFAULTS.custom_theme, null);
  eq(DEFAULTS.custom_themes, {});
  eq(normalize({ custom_themes: { a: mine() }, custom_theme: "a", theme: "tui" }).custom_theme, "a");
  eq(normalize({ custom_themes: { a: mine() }, custom_theme: "ghost" }).custom_theme, null, "a choice with no theme behind it");
  eq(normalize({ custom_themes: { a: mine({ bg: "x" }) }, custom_theme: "a" }), DEFAULTS);
  eq(normalize({ custom_theme: "constructor" }).custom_theme, null, "a name an object has anyway is not a theme");
  eq(normalize({ custom_themes: JSON.parse('{"__proto__": ' + JSON.stringify(mine()) + '}') }).custom_themes, {}, "__proto__ is not a name");
  eq(checkPatch({ custom_themes: { a: mine() }, custom_theme: "a" }).custom_theme, "a");
  eq(checkPatch({ custom_theme: null }), { custom_theme: null });
  for (const bad of [{ custom_themes: { tui: mine() } }, { custom_theme: 3 }, { custom_themes: [] }]) {
    let threw = false; try { checkPatch(bad); } catch (e) { threw = true; } ok(threw, JSON.stringify(bad));
  }
});

test("a browser keeps them in its own storage, and a choice cannot outlive its theme", async () => {
  const st = memory();
  const s = settingsStore({ storage: st });
  let r = await s.save({ custom_themes: { a: mine() }, custom_theme: "a", theme: "tui" });
  eq([r.settings.custom_theme, Object.keys(r.settings.custom_themes)], ["a", ["a"]]);
  eq(JSON.parse(st.getItem("rpc-studio-settings")).custom_themes.a, mine());
  r = await s.save({ custom_themes: {}, custom_theme: null });
  eq([r.settings.custom_theme, r.settings.custom_themes], [null, {}]);
  // the choice dropped from under it is dropped with it, not kept as a ghost
  await s.save({ custom_themes: { a: mine() }, custom_theme: "a" });
  r = await s.save({ custom_themes: {} });
  eq(r.settings.custom_theme, null);
});

test("luminance and contrast", () => {
  ok(!isLight("#1c1c1e") && isLight("#f3f0e8"));
  ok(isLight("#ffffff") && !isLight("#000000"));
  ok(Math.abs(contrast("#000000", "#ffffff") - 21) < 0.01);
  ok(Math.abs(contrast("#ffffff", "#ffffff") - 1) < 0.001);
  ok(contrast("#d6d6d8", "#1c1c1e") > 7, "dusk's text on its ground reads well");
  ok(contrast("#777777", "#808080") < 2, "grey on grey does not");
});

test("a copy of a theme: a name that is not taken, its colours, its built-in", () => {
  eq(copyName("dusk", []), "dusk copy");
  eq(copyName("dusk", ["dusk copy"]), "dusk copy 2");
  eq(copyName("dusk", ["dusk copy", "dusk copy 2", "DUSK COPY 3"]), "dusk copy 4", "case does not make a name free");
  ok(copyName("x".repeat(40), []).length <= 32);
  ok(validThemeName(copyName("x".repeat(40), [])));
  ok(validThemeName(copyName("tui", [])), "a built-in's name plus copy is not a built-in's");
  const d = duplicateTheme("dusk", "tui", DUSK, {});
  eq(d.name, "dusk copy");
  eq(d.theme, { base: "tui", colors: DUSK });
  ok(d.theme.colors !== DUSK, "a copy, not the same object");
  // copying a custom theme keeps what it was based on
  const e = duplicateTheme("my dusk", "frost", mine().colors, { "my dusk copy": mine() });
  eq([e.name, e.theme.base], ["my dusk copy 2", "frost"]);
});

test("which custom theme is drawn: the chosen one, unless another program has since chosen a built-in", () => {
  const s = normalize({ theme: "tui", custom_theme: "a", custom_themes: { a: mine() } });
  eq(activeCustom(s, null).name, "a");
  eq(activeCustom(s, null).colors, DUSK);
  eq(activeCustom({ ...s, theme: "frost" }, null), null, "the terminal program or Orbit chose frost after: that wins");
  eq(activeCustom(s, "amber"), null, "opened in Orbit's theme: that wins until one is chosen here");
  eq(activeCustom(normalize({ theme: "tui" }), null), null);
  eq(activeCustom({ ...s, custom_theme: null }, null), null);
});

test("the CSS roles a custom theme sets, and the scheme it is", () => {
  const v = cssVars(DUSK);
  eq(Object.keys(v).length, 15);
  eq([v["--bg"], v["--line-hi"], v["--accent-ink"], v["color-scheme"]], ["#1c1c1e", "#5b5b62", "#1c1c1e", "dark"]);
  eq(cssVars({ ...DUSK, bg: "#f3f0e8" })["color-scheme"], "light");
});

run();
