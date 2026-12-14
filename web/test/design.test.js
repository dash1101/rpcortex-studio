// The page's icons (js/icons.js) and motion helpers (js/motion.js). The rule that nothing else
// writes an icon path or a duration out is kept by tests/test_design_tokens.py.
//
//   deno run web/test/design.test.js     (or node)

import { test, eq, ok, run } from "./harness.js";
import { ICONS, iconPath } from "../js/icons.js";
import { ms, tokenMs, STAY } from "../js/motion.js";

test("every icon is plain path data on the 24 grid, and a name that is not one is an error", () => {
  eq(Object.keys(ICONS), ["home", "connect", "terminal", "files", "run", "packages", "firmware", "device", "image", "settings"]);
  for (const [n, d] of Object.entries(ICONS)) {
    ok(/^M[\d.\sMLHVhvlaAzZ,-]+$/.test(d), n + " is not path data");
    for (const num of d.match(/\d+(\.\d+)?/g)) ok(parseFloat(num) <= 24, `${n}: ${num} is off the grid`);
  }
  eq(iconPath("home"), ICONS.home);
  for (const bad of ["nope", "constructor", "__proto__", ""]) {
    let threw = false; try { iconPath(bad); } catch (e) { threw = true; } ok(threw, bad);
  }
});

test("a CSS time in milliseconds", () => {
  eq([ms(".3s"), ms("0.26s"), ms("150ms"), ms(" 2.4s "), ms("1s")], [300, 260, 150, 2400, 1000]);
  ok(Number.isNaN(ms("")) && Number.isNaN(ms("fast")) && Number.isNaN(ms("3")) && Number.isNaN(ms(null)));
  eq(tokenMs("--dur-mid", 300, null), 300, "no page: the fallback");
  ok(STAY.toastBad > STAY.toast);
});

run();
