// Can this board run a package the index lists? The same cases as the firmware's own
// test (os/host/pkgcompat_test.cpp), in the same order, so the page and `pkg` cannot
// disagree; then the page's use of them: reasons, the plan, the board's features.
//
//   node web/test/pkgcompat.test.js
//   deno run web/test/pkgcompat.test.js

import { test, eq, ok, run } from "./harness.js";
import { OK, NEEDS_OS, NEEDS_API, NEEDS_FEATURE, check, parseAbi, parseFeatures, tag, explain } from "../js/pkgcompat.js";
import { parseIndex } from "../js/repo.js";
import { plan, entryCompat, readHost } from "../js/pkgs.js";
import { enterLink } from "../js/link.js";
import { MockDevice } from "../js/mockdev.js";

const entry = (abi, minos, needs) => ({ name: "pkg", ver: "1.0", abi, minos, needs });
const here = { os: "2.0.1123", apiMajor: 1, apiMinor: 37, features: "wifi bluetooth btclassic btaudio ssh tunnel sd peripherals tabs" };
const bare = { os: "2.0.1123", apiMajor: 1, apiMinor: 37, features: "sd" };
const code = (e, host, base = true) => check(e, base, host).code;

test("minos", () => {
  eq(code(entry("1.37", "", ""), here), OK, "no requirements: runs");
  eq(code(entry("1.37", "2.0.1123", ""), here), OK, "minos equal to this build: runs");
  eq(code(entry("1.37", "2.0.1000", ""), here), OK, "minos older: runs");
  eq(check(entry("1.37", "2.0.1130", ""), true, here), { code: NEEDS_OS, what: "2.0.1130" }, "minos newer: refused, and names the version");
  eq(code(entry("1.37", "2.1", ""), here), NEEDS_OS, "minos 2.1 on 2.0.x: refused");
  eq(code(entry("1.37", "2.0", ""), here), OK, "minos 2.0 on 2.0.1123: runs");
});

test("abi", () => {
  eq(code(entry("1.31", "", ""), here), OK, "older minor: runs");
  eq(code(entry("1.37", "", ""), here), OK, "the same minor: runs");
  eq(check(entry("1.38", "", ""), true, here), { code: NEEDS_API, what: "1.38" }, "newer minor: refused, and names it");
  eq(code(entry("2.0", "", ""), here), NEEDS_API, "another major: refused");
  // The number describes the entry's own url; another build in `builds` is checked by the loader.
  eq(code(entry("1.38", "", ""), here, false), OK, "abi ignored for another build");
  eq(code(entry("rpc 1.0", "", ""), here), OK, "a WebAssembly entry's abi is not the loader's");
  eq(parseAbi("1.37"), { major: 1, minor: 37 }, "parse 1.37");
  for (const bad of ["1.", "1.3x", "", ".3", "rpc 1.0", "1", "1.2.3", "10000.1", "1.10000", " 1.2"]) eq(parseAbi(bad), null, "parse refuses " + JSON.stringify(bad));
  eq(parseAbi("9999.9999"), { major: 9999, minor: 9999 }, "the largest it holds");
});

test("needs", () => {
  eq(code(entry("1.37", "", "tunnel"), here), OK, "needs a feature the image has");
  eq(check(entry("1.37", "", "tunnel"), true, bare), { code: NEEDS_FEATURE, what: "tunnel" }, "needs a feature the image lacks: names it");
  eq(check(entry("1.37", "", "sd,tabs"), true, bare), { code: NEEDS_FEATURE, what: "tabs" }, "the first missing of several");
  eq(code(entry("1.37", "", "tab"), here), NEEDS_FEATURE, "a prefix of a feature is not the feature");
  eq(code(entry("1.37", "", "tabs"), { os: "2.0.1123", apiMajor: 1, apiMinor: 37, features: "sd,tabs" }), OK, "a comma-separated feature list");
  // The OS version is checked first: updating the firmware is the one fix that may bring the feature too.
  eq(code(entry("1.37", "2.0.1130", "tunnel"), bare), NEEDS_OS, "minos reported before needs");
  eq(code(entry("1.37", "", "sd tabs"), bare), NEEDS_FEATURE, "a space-separated needs");
  eq(code(entry("1.37", "", "sd,tabs"), { ...bare, features: ["sd", "tabs"] }), OK, "features as a list");
});

test("what the board has not said is not guessed", () => {
  const blind = { os: null, apiMajor: null, apiMinor: null, features: null };
  eq(code(entry("1.99", "9.9.9", "anything"), blind), OK, "nothing known: nothing refused");
  eq(code(entry("1.99", "", ""), { ...here, apiMajor: null, apiMinor: null }), OK, "the API unknown: the abi is not checked");
  eq(code(entry("1.37", "2.0.1130", ""), { ...here, features: null }), NEEDS_OS, "the rest still is");
  eq(code(null, here), OK, "no entry");
  eq(code(entry("1.99", "", ""), null), OK, "no host");
});

test("the index: new keys read, and change nothing else", () => {
  const doc = {
    name: "R", format: 3,
    packages: [
      { name: "a", ver: "1.0", url: "a.app", sha256: "0".repeat(64), abi: "1.37", minos: "2.0.1130", needs: "tunnel,tabs", size: 10,
        builds: "armv8m:" + "1".repeat(64) + ":12", replaces: "x,y" },
      // a key nothing knows yet, and one that is not a string
      { name: "b", ver: "2.0", url: "b.app", later: "a value", count: 12345, abi: "1.31" },
    ],
  };
  const [a, b] = parseIndex(doc, "https://example.invalid/r/index.json");
  eq([a.minos, a.needs, a.replaces], ["2.0.1130", "tunnel,tabs", "x,y"], "minos, needs and replaces read");
  eq([a.ver, a.size, a.abi, a.builds.startsWith("armv8m:")], ["1.0", 10, "1.37", true], "the other fields unchanged beside them");
  eq([b.name, b.ver, b.abi, b.minos, b.needs, b.replaces], ["b", "2.0", "1.31", "", "", ""], "an unknown key skipped, the entry intact");
});

test("the board's features, from ver", () => {
  eq(parseFeatures("RPCortex v2.0.1123  (Vela II)\nCommit: abc\nFeatures: wifi ssh sd\n"), ["wifi", "ssh", "sd"]);
  eq(parseFeatures("Features: wifi ssh  (custom image: nobt)\n"), ["wifi", "ssh"], "a custom image's note dropped");
  eq(parseFeatures("Features: none\n"), [], "none is empty");
  eq(parseFeatures("\x1b[36mFeatures:\x1b[0m wifi\r\n"), ["wifi"], "colour codes and CRLF");
  eq(parseFeatures("RPCortex v2.0.640\nno such line\n"), null, "firmware that does not say");
  eq(parseFeatures(""), null);
});

test("the words said for each refusal, as pkg says them", () => {
  const e = { name: "tailnet", ver: "0.2" };
  eq(tag({ code: NEEDS_OS, what: "2.0.1130" }), "needs RPCortex 2.0.1130");
  eq(tag({ code: NEEDS_API, what: "1.38" }), "needs newer firmware");
  eq(tag({ code: NEEDS_FEATURE, what: "tunnel" }), "needs the tunnel feature");
  eq(tag({ code: OK, what: "" }), "");
  ok(/needs RPCortex 2\.0\.1130 or later; this board runs 2\.0\.1123/.test(explain(e, { code: NEEDS_OS, what: "2.0.1130" }, here)));
  ok(/package API 1\.38; this firmware has 1\.37/.test(explain(e, { code: NEEDS_API, what: "1.38" }, here)));
  ok(/sudo features add tunnel/.test(explain(e, { code: NEEDS_FEATURE, what: "tunnel" }, bare)), "the way to get it");
  const esp = explain(e, { code: NEEDS_FEATURE, what: "tunnel" }, bare, { esp: true });
  ok(/No ESP32-S3 image has it yet/.test(esp) && !/features add/.test(esp), "no features add on the ESP32-S3");
});

const IDX = (list) => parseIndex({ name: "R", format: 3, packages: list.map((p) => ({ url: p.name + ".app", sha256: "", ...p })) }, "https://example.invalid/r/index.json");

test("the page's reasons: processor first, then the firmware", () => {
  const sha = "1".repeat(64);
  const index = IDX([
    { name: "calc", ver: "1.2", arch: "armv6m", abi: "1.29", builds: "armv8m:" + sha + ":10" },     // every board
    { name: "novad1", ver: "1.8.1", arch: "armv8m", abi: "1.37" },                                  // RP2350 only
    { name: "tailnet", ver: "0.2", arch: "armv8m", abi: "1.37", needs: "tunnel" },
    { name: "newer", ver: "1.0", arch: "armv6m", abi: "1.37", minos: "2.0.1300" },
    { name: "hello", ver: "1.0", arch: "wasm", abi: "rpc 1.0" },
  ]);
  const by = (arch, host) => Object.fromEntries(plan([], index, arch, host).available.map((r) => [r.name, r]));
  const big = by("armv8m", { os: "2.0.1123", apiMajor: null, apiMinor: null, features: ["wifi", "sd"] });
  eq(big.calc.state, "available");
  eq(big.novad1.state, "available");
  eq([big.tailnet.state, big.tailnet.compat.kind, big.tailnet.compat.tag], ["blocked", NEEDS_FEATURE, "needs the tunnel feature"]);
  ok(/features add tunnel/.test(big.tailnet.compat.why), "and says what to do");
  eq([big.newer.state, big.newer.compat.tag], ["blocked", "needs RPCortex 2.0.1300"]);
  eq(big.hello.state, "available", "WebAssembly runs on every board");
  // An RP2040 cannot run the armv8m ones, and the page says so before the firmware's reasons.
  const small = by("armv6m", { os: "2.0.1123", apiMajor: null, apiMinor: null, features: [] });
  eq([small.novad1.state, small.novad1.compat.kind], ["notforboard", "arch"]);
  ok(/RP2350/.test(small.novad1.compat.why), "needs an RP2350");
  eq(small.tailnet.state, "notforboard", "tailnet: the processor, not the feature, is what stops it");
  // The ESP32-S3: nothing here is built for it but WebAssembly.
  const esp = by("xtensa", { os: "2.0.1123", apiMajor: null, apiMinor: null, features: [] });
  eq(esp.calc.state, "notforboard");
  ok(/ESP32-S3/.test(esp.calc.compat.why), "not built for the ESP32-S3: " + esp.calc.compat.why);
  eq(esp.hello.state, "available");
  // No board known: nothing is offered.
  eq(by(null, null).calc.state, "notforboard");
  // Without the board's features, only the processor is checked.
  eq(by("armv8m", null).tailnet.state, "available");
});

test("the plan: an upgrade this board cannot take waits, and says why; replaced packages are named", () => {
  const index = IDX([
    { name: "greet", ver: "1.1", arch: "armv6m", abi: "1.31" },
    { name: "tailnet", ver: "0.3", arch: "armv8m", abi: "1.37", needs: "tunnel" },
    { name: "comet", ver: "2.0", arch: "armv6m", abi: "1.37", replaces: "browse,ask" },
  ]);
  const installed = [{ name: "greet", ver: "1.0" }, { name: "tailnet", ver: "0.2" }, { name: "browse", ver: "1.0" }];
  const p = plan(installed, index, "armv8m", { os: "2.0.1123", apiMajor: null, apiMinor: null, features: ["sd"] });
  const st = Object.fromEntries(p.rows.map((r) => [r.name, r.state]));
  eq(st, { browse: "unlisted", greet: "upgrade", tailnet: "waits" });
  eq(p.rows.find((r) => r.name === "tailnet").compat.tag, "needs the tunnel feature");
  eq(p.rows.find((r) => r.name === "browse").replacedBy.name, "comet");
  eq(p.rows.find((r) => r.name === "greet").replacedBy, null);
  eq(p.available.map((r) => r.name), ["comet"], "an installed package is not offered again");
  // The same board with the feature: it upgrades.
  const q = plan(installed, index, "armv8m", { os: "2.0.1123", apiMajor: null, apiMinor: null, features: ["sd", "tunnel"] });
  eq(q.rows.find((r) => r.name === "tailnet").state, "upgrade");
  // Once comet is installed nothing is left to replace.
  const r = plan([...installed, { name: "comet", ver: "2.0" }], index, "armv8m", null);
  eq(r.rows.find((x) => x.name === "browse").replacedBy, null);
});

test("readHost: the version and features from a board", async () => {
  const dev = new MockDevice({ os: "v2.0.1123-beta", build: 1123 }).start();
  dev.features = "wifi ssh tunnel";
  const { link } = await enterLink(dev.stream(), { timing: { settle: 40, enter: 1500, request: 2000, transfer: 2000, abort: 2000, bye: 400 } });
  const h = await readHost(link);
  eq([h.os, h.features, h.apiMajor], ["2.0.1123", ["wifi", "ssh", "tunnel"], null]);
  eq(entryCompat({ name: "t", ver: "1", url: "t.app", arch: "armv8m", abi: "1.37", needs: "tunnel", minos: "", builds: "", base: "" }, "armv8m", h).ok, true);
  dev.features = null;                      // firmware that does not say
  eq((await readHost(link)).features, null);
  await link.bye(); dev.stop();
});

run();
