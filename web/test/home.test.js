// Home's two readers, against what boards actually print (taken from a Pico 2 W's
// `fetch` and `apps`, colours and all).
//
//   node web/test/home.test.js

import { test, eq, ok, run } from "./harness.js";
import { parseFetch, parseApps } from "../js/home.js";

const FETCH = "\n  \x1b[96m      :::::::   :::::::   ::::::  \x1b[0m \x1b[96mdash\x1b[0m@\x1b[96mvela\x1b[0m\n" +
  "  \x1b[36m     :+:   :+: :+:   :+: :+:      \x1b[0m OS       RPCortex v2.0.772-beta Vela II\n" +
  "     +:+   +:+ +:+   +:+ +:+       Host     pico2_w (RP2350)\n" +
  "    +#+  +#+  +#+       +#+         Uptime   0m 22s\n" +
  "  ###    ## ###        ########     CPU      2x Cortex-M33 @ 150 MHz  (2 cores in use)\n" +
  "                                    Memory   222 / 318 KB  [██████░░░░] 69%\n" +
  "                                    Disk     752 / 1792 KB  [████░░░░░░] 41%\n" +
  "                                    Power    USB\n" +
  "                                    Network  dash_\n";

const APPS = "  \x1b[36mnovad1          \x1b[0m 80544 B\n  \x1b[36mgreet           \x1b[0m 512 B\n" +
  "  \x1b[36mbrowse          \x1b[0m \x1b[90mloads when used: browse, www\x1b[0m\n" +
  "  \x1b[36mhtop            \x1b[0m \x1b[90mloads when used: htop\x1b[0m\n";

test("fetch: memory, storage, uptime and network", () => {
  const f = parseFetch(FETCH);
  eq(f.memory, { used: 222, total: 318 });
  eq(f.disk, { used: 752, total: 1792 });
  eq(f.uptime, "0m 22s");
  eq(f.network, "dash_");
});

test("fetch: what it does not say comes back empty, not wrong", () => {
  const f = parseFetch("nothing useful here");
  eq(f.memory, null);
  eq(f.disk, null);
  eq(f.uptime, null);
});

test("apps: resident packages and ones that load when used, with their commands", () => {
  const a = parseApps(APPS);
  eq(a.map((x) => x.name), ["novad1", "greet", "browse", "htop"]);
  eq(a[2].commands, ["browse", "www"]);
  ok(a[0].resident && !a[2].resident, "resident or on demand");
});

test("apps: an empty board", () => {
  eq(parseApps("  (no packages loaded)\n"), []);
});

run();
