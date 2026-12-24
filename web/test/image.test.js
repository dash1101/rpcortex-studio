// The Image pane's logic: reading `features` and `df`, the planner, and the backup zip.
// The same cases as tests/test_image.py, so the two copies answer alike.
//
//   node web/test/image.test.js

import { test, eq, ok, rejects, run } from "./harness.js";
import { enterLink, sha256hex, RpcError } from "../js/link.js";
import { parseFeatures, parseDf, plan, bySize, variant, buildArgs, buildCommand, standard, canonical,
  makeZip, readZip, crc32, backupBoard, verifyBackup, backupName, readSnapshot, uf2Board, MANIFEST } from "../js/image.js";
import { MockDevice, FEATURES_TABLE } from "../js/mockdev.js";

const G = "\x1b[32m", Y = "\x1b[90m", C = "\x1b[36m", R = "\x1b[0m";
const row = (n, s, f, r, t) => `  ${n.padEnd(12)} ${s === "in" ? G : Y}${s.padEnd(4)}${R} ${f.padStart(7)} ${r.padStart(6)}  ${t}\r\n`;
const PICO_W = `  Image ${C}noble-bta-drv-big${R} (pico_w). Each feature's cost:\r\n` +
  "  Firmware 867 KB of a 1664 KB slot (797 KB free); files 384 KB.\r\n" +
  "                      flash    RAM\r\n" +
  row("wifi", "in", "451 KB", "72 KB", "Wi-Fi") + row("bluetooth", "in", "120 KB", "14 KB", "Bluetooth") +
  row("blelink", "out", "16 KB", "-", "Studio over Bluetooth") + row("btclassic", "in", "12 KB", "5 KB", "Bluetooth Classic") +
  row("btaudio", "in", "45 KB", "3 KB", "Bluetooth audio") + row("ssh", "in", "60 KB", "8 KB", "SSH") +
  row("tunnel", "out", "5 KB", "-", "Package networking") + row("sd", "in", "20 KB", "-", "microSD") +
  row("peripherals", "out", "14 KB", "-", "Add-on drivers (too big here)") + row("tabs", "out", "19 KB", "-3 KB", "Tabs") +
  row("drivers", "in", "8 KB", "-", "Drivers") + row("bigslot", "in", "-", "-", "Big firmware slot") +
  row("devpkgs", "out", "-", "-", "Development packages") + row("top", "out", "-", "-", "top (system) (module)") +
  row("fetch", "in", "9 KB", "6 KB", "fetch (system) (module)") +
  `  ${Y}Measured at build 931 (4ae6f8d4); a figure includes what needs it.${R}\r\n`;

const OLD = "  Image standard (pico2_w). Each feature's cost:\n                      flash    RAM\n" +
  row("wifi", "in", "480 KB", "80 KB", "Wi-Fi") + row("bluetooth", "in", "140 KB", "19 KB", "Bluetooth") +
  row("btclassic", "in", "50 KB", "5 KB", "Bluetooth Classic") + row("btaudio", "in", "40 KB", "-", "Bluetooth audio") +
  "  Measured at no build; a figure includes what needs it.\n  The nobt image (v2.0.931) waits for 'sudo reboot'.\n";

const FAST = { settle: 40, enter: 1500, request: 2000, transfer: 2000, abort: 2000, bye: 400 };

test("features: the new firmware's lines, colours stripped", () => {
  const s = parseFeatures(PICO_W);
  eq([s.board, s.variant, s.firmware_kb, s.slot_kb, s.slot_free_kb, s.files_kb], ["pico_w", "noble-bta-drv-big", 867, 1664, 797, 384]);
  eq(s.measured, "build 931 (4ae6f8d4)");
  eq(s.features.length, 13);
  eq(s.features[0], { name: "wifi", in: true, flash_kb: 451, ram_kb: 72, title: "Wi-Fi", too_big: false, module: false });
  const p = s.features.find((r) => r.name === "peripherals");
  eq([p.in, p.too_big, p.title], [false, true, "Add-on drivers"]);
  eq(s.features.find((r) => r.name === "tabs").ram_kb, -3);
  eq(s.modules.map((m) => [m.name, m.in, m.title]), [["top", false, "top (system)"], ["fetch", true, "fetch (system)"]]);
});

test("features: older firmware, a waiting switch, and none at all", () => {
  const s = parseFeatures(OLD);
  eq([s.firmware_kb, s.slot_kb, s.measured], [null, null, null]);
  eq(s.pending, { variant: "nobt", version: "v2.0.931" });
  eq(parseFeatures("'features' is not a command or executable file.\n"), null);
});

test("df, and the order the rows are drawn in", () => {
  eq(parseDf("\x1b[36mFilesystem\x1b[0m\n  Total : 384 KB\n  Used  : 120 KB  (31%)\n  Free  : 264 KB\n"),
    { total_kb: 384, used_kb: 120, free_kb: 264, percent: 31 });
  eq(parseDf("Total : 100 KB\nFree : 40 KB\n"), { total_kb: 100, used_kb: 60, free_kb: 40, percent: 60 });
  eq(parseDf("nothing"), null);
  const order = bySize(parseFeatures(PICO_W).features).map((r) => r.name);
  eq(order.slice(0, 3), ["wifi", "bluetooth", "ssh"]);
  eq(order.slice(-2), ["bigslot", "devpkgs"]);
});

test("plan: each figure counted once, what comes and goes with a change", () => {
  const s = parseFeatures(PICO_W);
  let p = plan(s);
  eq([p.added, p.removed, p.delta_kb, p.predicted_kb, p.fits, p.variant], [[], [], 0, 867, true, "noble-bta-drv-big"]);
  p = plan(s, [], ["wifi"]);
  eq(p.removed, ["wifi", "bluetooth", "btclassic", "btaudio", "ssh"]);
  eq(p.taken, ["bluetooth", "btclassic", "btaudio", "ssh"]);
  eq(p.delta_kb, -(451 - 16 + 45)); // this image has no Bluetooth link already
  eq(p.variant, "nowifi-drv-big");
  eq(p.without_args, ["wifi"]);
  p = plan(parseFeatures(OLD), [], ["btclassic"]);
  eq([p.removed, p.delta_kb, p.predicted_kb, p.fits], [["btclassic", "btaudio"], -50, null, null]);
});

test("plan: the big slot, too big, and what cannot be", () => {
  const s = parseFeatures(PICO_W);
  let p = plan(s, [], ["big"]);
  eq([p.predicted_slot_kb, p.predicted_kb, p.fits], [832, 867, false]);
  ok(p.errors.some((e) => e.includes("would not fit the 832 KB slot (35 KB over)")));
  p = plan(s, ["peripherals"]);
  eq(p.predicted_kb, 881);
  ok(p.warnings.some((w) => w.includes("too big")));
  ok(plan(s, ["warp"]).errors.some((e) => e.includes("no feature called 'warp'")));
  ok(plan(s, ["blelink"], ["bluetooth"]).errors.some((e) => e.includes("blelink needs bluetooth")));
  ok(plan(parseFeatures(PICO_W.replace("(pico_w)", "(pico)")), ["ssh"]).errors.some((e) => e.includes("cannot be built for the pico")));
  eq(plan(s, ["top"]).modules, [["top", "add"]]);
});

test("names, variants and the build line", () => {
  eq(canonical("Wi-Fi"), "wifi");
  eq(canonical("hwkit"), "scan");
  eq(standard("pico_w"), ["wifi", "bluetooth", "blelink", "ssh", "sd"]);
  eq(variant("pico_w", ["wifi", "bluetooth", "btclassic", "btaudio", "ssh", "sd", "drivers", "bigslot"]), "noble-bta-drv-big");
  eq(buildArgs("pico2_w", ["wifi", "ssh", "sd", "peripherals", "tabs", "drivers"]), { with: ["drivers"], without: ["bluetooth", "tunnel"] });
  eq(buildCommand("pico_w", ["drivers"], ["sd"]), "rpc image build --source path/to/RPCortex --board pico_w --with drivers --without sd");
});

test("zip: what is written reads back, and damage is seen", async () => {
  eq(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const z = makeZip([{ name: "a/" }, { name: "a/b.txt", data: new TextEncoder().encode("hello") }]);
  const back = readZip(z);
  eq(Object.keys(back), ["a/", "a/b.txt"]);
  eq(new TextDecoder().decode(back["a/b.txt"].data), "hello");
  ok(back["a/b.txt"].crcOk);
  const bad = z.slice();
  bad[30 + 2 + 30 + 7] ^= 1;           // a byte of b.txt's data
  ok(!readZip(bad)["a/b.txt"].crcOk);
});

test("backup over the link: files, packages and settings, read back", async () => {
  const dev = new MockDevice().start();
  const { link } = await enterLink(dev.stream(), { timing: FAST });
  link.sudoPassword = () => Promise.resolve("rootpw");
  const seen = [];
  const b = await backupBoard(link, { onFile: (p) => seen.push(p) });
  eq(b.skipped, []);
  const z = readZip(b.data);
  ok(z[MANIFEST], "manifest");
  ok(z["files/home/root/notes.txt"], "a user file");
  ok(z["packages/greet.app"], "a package");
  ok(z["system/os/registry.cfg"], "the settings");
  ok(z["system/os/users.cfg"], "the accounts, with sudo");
  ok(!Object.keys(z).some((n) => n.startsWith("files/os/")), "system files only under system/");
  eq(b.manifest.packages[0].name, "greet.app");
  eq(b.manifest.packages[0].sha256, await sha256hex(dev.files.get("/os/pkg/greet.app")));
  const v = await verifyBackup(b.data);
  eq(v.problems, []);
  eq(v.checked, b.count);
  ok(seen.includes("/os/pkg/greet.app"));
  await link.bye();
  dev.stop();
});

test("backup: no message and no message key goes into the .zip, which is not encrypted", async () => {
  const dev = new MockDevice().start();
  const secret = new TextEncoder().encode("PXTALK private keys and history");
  dev.dirs.add("/home/root/messages"); dev.dirs.add("/home/root/messages/old"); dev.dirs.add("/usb"); dev.dirs.add("/usb/Messages");
  for (const f of ["/home/root/messages/base.a", "/home/root/messages/old/x", "/usb/Messages/base.b", "/home/root/a-copy"]) dev.files.set(f, secret);
  dev.files.set("/home/root/messages/history.txt", new TextEncoder().encode("what was said"));
  dev.files.set("/home/root/messages.txt", new TextEncoder().encode("a note"));
  const { link } = await enterLink(dev.stream(), { timing: FAST });
  link.sudoPassword = () => Promise.resolve("rootpw");
  const b = await backupBoard(link);
  eq(b.skipped, [], "left out on purpose is not a failure");
  eq(b.left.sort(), ["/home/root/a-copy", "/home/root/messages", "/usb/Messages"]);
  const z = readZip(b.data);
  const all = Object.entries(z).map(([n, v]) => n + new TextDecoder("latin1").decode(v.data || new Uint8Array())).join("\n");
  ok(!all.includes("PXTALK") && !all.includes("what was said") && !all.toLowerCase().includes("messages/"), "nothing of them");
  ok(z["files/home/root/messages.txt"], "a file that is only called that stays in");
  eq((await verifyBackup(b.data)).problems, []);
  await link.bye();
  dev.stop();
});

test("backup: without the password for sudo it fails, and says why", async () => {
  const dev = new MockDevice().start();
  const { link } = await enterLink(dev.stream(), { timing: FAST });
  const e = await rejects(backupBoard(link), RpcError, "no password");
  ok(/sudo/.test(e.message), e.message);
  await link.bye();
  dev.stop();
});

test("the live view reads the demo device", async () => {
  const dev = new MockDevice().start();
  const { link } = await enterLink(dev.stream(), { timing: FAST });
  const s = await readSnapshot(link);
  eq([s.board, s.variant, s.firmware_kb, s.slot_kb], ["pico2_w", "standard", 1455, 1536]);
  ok(s.fs && s.fs.total_kb > 0);
  eq(s.features.length, 12);
  eq(parseFeatures(FEATURES_TABLE).modules.length, 3);
  dev.featuresTable = null;
  eq(await readSnapshot(link), null);
  await link.bye();
  dev.stop();
});

test("the board a .uf2 is for", () => {
  const blocks = [];
  const payload = new TextEncoder().encode("\0".repeat(250) + "RPCORTEX-IMAGE board=pico2_w \0" + "\0".repeat(250));
  for (let n = 0; n * 256 < payload.length; n++) {
    const b = new Uint8Array(512), v = new DataView(b.buffer);
    v.setUint32(0, 0x0a324655, true); v.setUint32(4, 0x9e5d5157, true); v.setUint32(8, 0x2000, true);
    v.setUint32(12, 0x10000000 + 256 * n, true);
    const piece = payload.subarray(256 * n, 256 * n + 256);
    v.setUint32(16, piece.length, true); v.setUint32(28, 0xe48bff59, true); v.setUint32(508, 0x0ab16f30, true);
    b.set(piece, 32);
    blocks.push(b);
  }
  // The marker straddles blocks 0 and 1; written out of order, it is still found.
  const all = new Uint8Array(512 * blocks.length);
  [...blocks].reverse().forEach((b, i) => all.set(b, 512 * i));
  eq(uf2Board(all), "pico2_w");
  eq(uf2Board(new Uint8Array(512)), null);
});

test("backup names", () => {
  eq(backupName("pico2_w", new Date(Date.UTC(2026, 11, 14, 9, 5, 7))), "rpc-backup-pico2_w-20261214T090507Z.zip");
});

run();
