// Settings (js/settings.js): the four values, checked; the desktop app's file store
// and a browser's own; the theme's precedence; noticing a change made elsewhere
// (Orbit); and the board used last.
//
//   deno run web/test/settings.test.js     (or node)

import { test, eq, ok, rejects, sleep, run } from "./harness.js";
import { normalize, checkPatch, pickTheme, validAccount, settingsStore, watchSettings, lastBoard, rememberBoard, pickPort, DEFAULTS, THEMES } from "../js/settings.js";

function memory(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
}

test("each value is checked, with its default", () => {
  eq(normalize(null), DEFAULTS);
  eq(normalize({ theme: "amber", account: "dash", reconnect: false, motion: false }), { ...DEFAULTS, theme: "amber", account: "dash", reconnect: false, motion: false });
  eq(normalize({ theme: "auto", account: "a b", reconnect: "yes", motion: 0, tell_dot: "no" }), DEFAULTS, "nothing odd gets through");
  ok(validAccount("") && validAccount("root") && validAccount("guest"));
  ok(!validAccount("a/b") && !validAccount("..") && !validAccount("x".repeat(25)) && !validAccount("a b") && !validAccount(3));
  eq(checkPatch({ theme: null, motion: true }), { theme: null, motion: true });
  for (const bad of [{ theme: "auto" }, { account: "a b" }, { reconnect: 1 }, { tell_dot: 1 }, { password: "x" }]) {
    let threw = false; try { checkPatch(bad); } catch (e) { threw = true; } ok(threw, JSON.stringify(bad));
  }
  eq(THEMES.length, 9);
});

test("the theme: the one it was opened in, then the saved one, then the system's", () => {
  eq(pickTheme({ saved: "frost", launch: "amber", systemDark: true }), "amber");
  eq(pickTheme({ saved: "frost", launch: null, systemDark: true }), "frost");
  eq(pickTheme({ saved: null, launch: null, systemDark: true }), "tui");
  eq(pickTheme({ saved: null, launch: null, systemDark: false }), "paper");
  eq(pickTheme({ saved: null, launch: "nope", systemDark: false }), "paper");
});

test("in a browser: its own storage, and the old theme switch carried over", async () => {
  const st = memory({ "rpc-web-theme": "light" });
  const s = settingsStore({ storage: st });
  eq(s.kind, "browser");
  eq((await s.load()).settings.theme, "paper", "the old light became paper");
  const r = await s.save({ account: "dash", motion: false });
  eq(r.settings, { ...DEFAULTS, theme: "paper", account: "dash", reconnect: true, motion: false });
  eq(JSON.parse(st.getItem("rpc-studio-settings")).account, "dash");
  await rejects(s.save({ account: "no/slash" }));
  eq((await settingsStore({ storage: memory({ "rpc-studio-settings": "{broken" }) }).load()).settings, DEFAULTS);
});

test("in the desktop app: the shared file, through its two commands", async () => {
  let file = { theme: "ocean", other: "kept by the app" }, n = 0;
  const calls = [];
  const core = { async invoke(cmd, args) {
    calls.push(cmd);
    if (cmd === "studio_settings_set") { file = { ...file, ...args.patch }; n++; }
    return { settings: file, stamp: String(n), path: "/x/rpc-tui/config.json", dataDir: "/x/data", launchTheme: "amber" };
  } };
  const s = settingsStore({ core });
  eq(s.kind, "file");
  const r = await s.load();
  eq(r.settings.theme, "ocean"); eq(r.launchTheme, "amber"); eq(r.path, "/x/rpc-tui/config.json");
  ok(!("other" in r.settings), "only Studio's own keys reach the page");
  eq((await s.save({ reconnect: false })).settings.reconnect, false);
  await rejects(s.save({ theme: "auto" }));
  eq(calls, ["studio_settings", "studio_settings_set"], "a bad patch never reaches the app");
});

test("a change made elsewhere is noticed and applied once; one made here is not news", async () => {
  let stamp = "1", theme = "tui";
  const store = { async load() { return { settings: normalize({ theme }), stamp }; } };
  const seen = [];
  const w = watchSettings(store, await store.load(), (next, prev) => seen.push([prev.settings.theme, next.settings.theme]), 20);
  await sleep(70);
  eq(seen, [], "nothing changed");
  theme = "amber"; stamp = "2";                 // Orbit wrote the file
  await sleep(80);
  eq(seen, [["tui", "amber"]]);
  w.seen({ settings: normalize({ theme: "frost" }), stamp: "3" });   // saved here
  theme = "frost"; stamp = "3";
  await sleep(80);
  eq(seen.length, 1);
  w.stop();
});

test("reconnecting picks the same port, and never guesses between two boards", () => {
  const port = (path, vid = 0x2e8a, pid = 0x0011) => ({ path, getInfo: () => ({ usbVendorId: vid, usbProductId: pid }) });
  const a = port("/dev/ttyACM0"), b = port("/dev/ttyACM1"), other = port("/dev/ttyUSB0", 0x1a86, 0x55d3);
  eq(pickPort([a, b, other], { kind: "usb", vid: 0x2e8a, pid: 0x0011, path: "/dev/ttyACM1" }), b);
  eq(pickPort([a, other], { kind: "usb", vid: 0x2e8a, pid: 0x0011, path: "/dev/ttyACM1" }), a, "renumbered, and the only one of its kind");
  eq(pickPort([a, b], { kind: "usb", vid: 0x2e8a, pid: 0x0011 }), null, "two alike and no name: not guessed");
  eq(pickPort([other], { kind: "usb", vid: 0x2e8a, pid: 0x0011 }), null);
  eq(pickPort([a], { kind: "wifi", fingerprint: "x", user: "dash" }), null);
});

test("the board used last", () => {
  const st = memory();
  eq(lastBoard(st), null);
  rememberBoard({ kind: "usb", vid: 0x2e8a, pid: 0x0011 }, st);
  eq(lastBoard(st), { kind: "usb", vid: 0x2e8a, pid: 0x0011 });
  rememberBoard({ kind: "usb", vid: 1, pid: 2, path: "/dev/ttyACM3" }, st);
  eq(lastBoard(st), { kind: "usb", vid: 1, pid: 2, path: "/dev/ttyACM3" });
  rememberBoard({ kind: "wifi", fingerprint: "SHA256:x", user: "dash", extra: 1 }, st);
  eq(lastBoard(st), { kind: "wifi", fingerprint: "SHA256:x", user: "dash" });
  st.setItem("rpc-studio-last", '{"kind":"usb","vid":"x"}');
  eq(lastBoard(st), null);
  rememberBoard(null, st);
  eq(lastBoard(st), null);
});

await run();
