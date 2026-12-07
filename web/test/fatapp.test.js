// Several builds of one package: choosing a build from the index (format 3,
// repo_pick_build in os/core/repoindex.cpp) and installing a fat package file
// (tools/fatapp.py in the firmware). The fat file is written by the Python
// module (fatapp-vectors.js), so this also proves the two read it alike.
//
//   node web/test/fatapp.test.js
//   deno run web/test/fatapp.test.js

import { test, eq, ok, rejects, run } from "./harness.js";
import { enterLink, sha256hex, RpcError } from "../js/link.js";
import { buildUrl, choose, parseIndex, pickBuild, runsOn } from "../js/repo.js";
import { isFat, parseFat, pick, rank, sliceBytes, thinFor, thinTarget } from "../js/fatapp.js";
import { installEntry, installFile, plan, readInstalled } from "../js/pkgs.js";
import { MockDevice, makeApp } from "../js/mockdev.js";
import { FAT, ONLY8, SLICES, THIN6, THIN8 } from "./fatapp-vectors.js";

const FAST = { settle: 40, enter: 1500, request: 2000, transfer: 2000, abort: 2000, bye: 400 };
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const H6 = "1".repeat(64), H8 = "8".repeat(64), HW = "e".repeat(64);
const fat = b64(FAT), slices = Object.fromEntries(Object.entries(SLICES).map(([k, v]) => [k, b64(v)]));

async function connected(board) {
  const dev = new MockDevice({ board }).start();
  const r = await enterLink(dev.stream(), { timing: FAST });
  r.link.sudoPassword = async () => "rootpw";
  return { dev, link: r.link };
}

test("a fat file written by Python: its slices, their hashes, and the rule", async () => {
  ok(isFat(fat) && !isFat(slices.armv6m));
  const s = parseFat(fat);
  eq(s.map((x) => x.target), ["armv6m", "armv8m", "wasm"]);
  for (const x of s) {
    eq(x.sha256, await sha256hex(slices[x.target]), x.target);
    ok(x.offset % 4 === 0, "4-aligned");
  }
  ok(same(await sliceBytes(fat, "armv8m"), slices.armv8m));
  eq([rank("armv8m", "armv8m"), rank("armv6m", "armv8m"), rank("wasm", "armv6m"), rank("armv8m", "armv6m"), rank("xtensa", "armv8m")], [3, 2, 1, 0, 0]);
  eq([pick(["armv6m", "armv8m", "wasm"], "armv8m"), pick(["armv6m", "wasm"], "armv8m"), pick(["armv6m", "armv8m", "wasm"], "xtensa"), pick(["armv8m"], "armv6m")],
    ["armv8m", "armv6m", "wasm", null]);
  eq([thinTarget(b64(THIN8)), thinTarget(b64(THIN6)), thinTarget(slices.wasm), thinTarget(slices.armv6m), thinTarget(b64(THIN8).slice(0, 70))],
    ["armv8m", "armv6m", "wasm", null, null]);
});

test("what a file becomes before it is sent", async () => {
  for (const [arch, want] of [["armv8m", "armv8m"], ["armv6m", "armv6m"], ["xtensa", "wasm"]]) {
    const r = await thinFor(fat, "fp.app", arch);
    ok(same(r.data, slices[want]), arch);
    ok(r.note.includes(`the ${want} build`), r.note);
  }
  ok((await thinFor(fat, "fp.app", null)).data === fat, "an unknown board: the file as it is");
  let e = await rejects(thinFor(b64(ONLY8), "fp.app", "armv6m"), RpcError, "nothing for an RP2040");
  ok(e.message.includes("no build for this board (armv6m): it has armv8m"), e.message);
  const bad = fat.slice();
  bad[parseFat(fat)[1].offset + 3] ^= 0xff;
  e = await rejects(thinFor(bad, "fp.app", "armv8m"), RpcError, "a damaged slice");
  ok(e.message.includes("does not match its SHA-256"), e.message);
  await rejects(Promise.resolve().then(() => parseFat(fat.slice(0, 60))), RpcError, "cut short");
  e = await rejects(thinFor(b64(THIN8), "t.app", "armv6m"), RpcError, "thin armv8m on an RP2040");
  ok(e.message.includes("built for armv8m (Pico 2); this board is armv6m"), e.message);
  ok((await thinFor(b64(THIN6), "t.app", "armv8m")).data.length === b64(THIN6).length);
});

test("installing a fat file sends only the board's slice", async () => {
  for (const [board, want, ver] of [["pico2_w", "armv8m", "8.0"], ["pico", "armv6m", "6.0"]]) {
    const { dev, link } = await connected(board);
    const r = await installFile(link, fat, "fp.app");
    eq([r.rc, dev.installed.fp], [0, ver], board);
    ok(same(dev.files.get("/os/pkg/fp.app"), slices[want]), board + ": the slice byte for byte");
    eq(dev.requests.filter((q) => q.startsWith("PUT")).map((q) => q.split(" ")[1]), [String(slices[want].length)]);
    await link.bye(); dev.stop();
  }
  const { dev, link } = await connected("pico");
  await rejects(installFile(link, b64(THIN8), "t.app"), RpcError, "thin armv8m");
  await rejects(installFile(link, b64(ONLY8), "fp.app"), RpcError, "fat with armv8m only");
  ok(!dev.requests.some((q) => q.startsWith("PUT") || q.includes("pkg install")), "nothing sent");
  const r = await installFile(link, b64(THIN6), "t.app");
  eq([r.rc, dev.installed.thin], [0, "6.1"], "a thin armv6m one goes");
  await link.bye(); dev.stop();
});

// The cases of os/host/repoindex_test.cpp, "one package, a build per target".
const INDEX = parseIndex({ format: 2, packages: [
  { name: "calc", ver: "1.2", arch: "armv6m", size: 6000, sha256: H6, url: "https://r/p/calc.app",
    builds: `armv8m:${H8}:5900,wasm:${HW}:900` },
  { name: "novad1", arch: "armv8m", sha256: H6, url: "https://r/p/novad1.app", builds: `armv8m:${H8}:170000` },
  { name: "fpu", arch: "armv8m", base: "armv8m", sha256: H8, url: "https://r/p/fpu.app" },
  { name: "hello", arch: "wasm", sha256: HW, url: "https://r/p/hello.wasm" },
  { name: "x", url: "https://r/p/x.app", sha256: H6, builds: `armv8m:abc:1,:${H8}:1,armv8m${H8}:2,armv8m:${"A".repeat(64)}:3` },
] });
const E = (n) => INDEX.find((e) => e.name === n);

test("choosing a build from the index, as the device does", () => {
  eq(pickBuild(E("calc"), "armv8m"), { target: "armv8m", url: "https://r/p/armv8m/calc.app", sha256: H8, size: 5900 });
  eq(pickBuild(E("calc"), "armv6m"), { target: "armv6m", url: "https://r/p/calc.app", sha256: H6, size: 6000 });
  eq(pickBuild(E("calc"), "xtensa"), { target: "wasm", url: "https://r/p/wasm/calc.wasm", sha256: HW, size: 900 });
  eq(pickBuild(E("novad1"), "armv6m"), null, "offered to armv8m only");
  eq(pickBuild(E("novad1"), "armv8m").target, "armv8m");
  eq(pickBuild(E("fpu"), "armv8m").url, "https://r/p/fpu.app", "base names the entry's own build");
  eq(pickBuild(E("fpu"), "armv6m", true), null, "an armv8m base never reaches an RP2040");
  eq(pickBuild(E("hello"), "armv6m").target, "wasm");
  eq(pickBuild(E("x"), "armv8m").target, "armv6m", "malformed builds skipped one at a time");
  eq([runsOn(E("novad1"), "armv6m"), runsOn(E("calc"), "xtensa")], [false, true]);
  eq(choose(INDEX, "CALC", "xtensa").name, "calc");
  eq(buildUrl("https://h/a.b/calc", "armv8m"), "https://h/a.b/armv8m/calc.app");
});

test("installing by name downloads the build the board runs best, checked against its own hash", async () => {
  const blobs = {}, base = "https://example.invalid/repo-v2/";
  const b6 = makeApp("calc", "1.6", 800), b8 = makeApp("calc", "1.8", 700), n6 = makeApp("novad1", "2.6");
  blobs[base + "p/calc.app"] = b6;
  blobs[base + "p/armv8m/calc.app"] = b8;
  blobs[base + "p/novad1.app"] = n6;
  const index = parseIndex({ format: 2, packages: [
    { name: "calc", ver: "1.2", arch: "armv6m", url: "p/calc.app", sha256: await sha256hex(b6), builds: `armv8m:${await sha256hex(b8)}:${b8.length}` },
    { name: "novad1", ver: "2.0", arch: "armv8m", url: "p/novad1.app", sha256: await sha256hex(n6), builds: `armv8m:${"0".repeat(64)}:9` },
  ] }, base + "index.json");
  const fetched = [];
  const fetchFn = async (url) => { fetched.push(url); return url in blobs ? new Response(blobs[url]) : new Response("no", { status: 404 }); };

  let { dev, link } = await connected("pico2_w");
  const r = await installEntry(link, E2(index, "calc"), { fetchFn });
  eq([r.rc, r.target, dev.installed.calc], [0, "armv8m", "1.8"]);
  eq(fetched, [base + "p/armv8m/calc.app"]);
  // The armv8m build's hash is wrong: refused, nothing sent.
  await rejects(installEntry(link, E2(index, "novad1"), { fetchFn }), Error, "wrong build hash");
  ok(!("novad1" in dev.installed));
  await link.bye(); dev.stop();

  ({ dev, link } = await connected("pico_w"));
  eq((await installEntry(link, E2(index, "calc"), { fetchFn })).target, "armv6m");
  eq(dev.installed.calc, "1.6");
  const p = plan((await readInstalled(link)).list, index, "armv6m");
  eq(p.available.find((x) => x.name === "novad1").state, "notforboard");
  await rejects(installEntry(link, E2(index, "novad1"), { fetchFn }), RpcError, "offered to armv8m only");
  await link.bye(); dev.stop();
});
const E2 = (index, n) => index.find((e) => e.name === n);

run();
