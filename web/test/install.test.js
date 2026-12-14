// The Install screen's detection (js/install.js): what is plugged in, and so what to offer. No
// DOM and no board; the BOOTSEL drive and the ESP32 are stood in for by what the desktop app and
// the port list would say. tests/test_usb_ids.py keeps the USB ids the same as the command line tool's.
//
//   deno run web/test/install.test.js     (or node)

import { test, eq, ok, run } from "./harness.js";
import { classifyUsb, planInstall, boardsFor, FLASH_COMMAND, usbName } from "../js/install.js";

const ENTRY = { name: "pico2_w", ver: "2.0.1118", size: 1, sha256: "", url: "" };
const ESP_ENTRY = { name: "esp32s3", ver: "2.0.1118" };
const hello = (o) => ({ board: "pico2_w", os: "v2.0.1000", build: "1000", ...o });
const kinds = (p) => p.actions.map((a) => a.id);

test("what a USB id is", () => {
  eq(classifyUsb(0x2e8a, 0x0011).kind, "rpcortex");
  eq(classifyUsb(0x2e8a, 0x0003), { kind: "bootsel", chip: "RP2040", name: "a Pico in BOOTSEL (RP2040)" });
  eq(classifyUsb(0x2e8a, 0x000f).chip, "RP2350");
  eq(classifyUsb(0x2e8a, 0x0005).kind, "rp2", "a Pico running something else (MicroPython)");
  eq(classifyUsb(0x2e8a, 0x000a).kind, "rp2");
  eq(classifyUsb(0x303a, 0x1001).kind, "esp32");
  eq(classifyUsb(0x303a, 0x0002).kind, "esp32", "the ROM's download mode");
  eq(classifyUsb(0x1a86, 0x55d3), { kind: "bridge", name: "a USB serial adapter (CH343) that ESP32 boards use" });
  for (const [v, p] of [[0x1a86, 0x7523], [0x10c4, 0xea60], [0x0403, 0x6001]]) eq(classifyUsb(v, p).kind, "bridge");
  eq(classifyUsb(0x046d, 0xc52b), null);
  eq(classifyUsb(undefined, undefined), null);
  eq(usbName({ usbVendorId: 0x303a, usbProductId: 0x1001 }), "ESP32");
  eq(usbName({ usbVendorId: 0x2e8a, usbProductId: 0x0011 }), "RPCortex");
  eq(usbName({ usbVendorId: 0x2e8a, usbProductId: 0x0005 }), "Pico");
  eq(usbName({}), "serial port");
});

test("nothing plugged in", () => {
  const p = planInstall({ ports: [], hello: null, entry: null, drives: [] });
  eq(p.state, "none");
  eq(p.actions, []);
  ok(/Plug/.test(p.detail));
});

test("(b) a board on an older build is offered the update", () => {
  const p = planInstall({ ports: [], hello: hello(), entry: ENTRY, drives: [] });
  eq([p.state, kinds(p)], ["older", ["update-ota", "from-computer"]]);
  ok(/v2\.0\.1000/.test(p.detail) && /2\.0\.1118/.test(p.detail), p.detail);
  // a board with no radio has no over-the-air update
  const q = planInstall({ ports: [], hello: hello({ board: "pico2" }), entry: { ...ENTRY, name: "pico2" }, drives: [] });
  eq(kinds(q), ["from-computer"]);
  // one that numbered its versions the old way is asked to force it, once
  const f = planInstall({ ports: [], hello: hello({ os: "v2.05-beta", build: "635" }), entry: ENTRY, drives: [] });
  eq([f.state, kinds(f)[0]], ["older", "update-ota"]);
  ok(/--force|force/.test(f.detail));
  // up to date, and ahead of the release
  eq(planInstall({ ports: [], hello: hello({ os: "v2.0.1118", build: "1118" }), entry: ENTRY, drives: [] }).state, "current");
  eq(planInstall({ ports: [], hello: hello({ os: "v2.0.1200", build: "1200" }), entry: ENTRY, drives: [] }).state, "ahead");
  // the release could not be read
  eq(planInstall({ ports: [], hello: hello(), entry: null, drives: [] }).state, "unknown");
  // an ESP32 on an older build is updated the same way
  const e = planInstall({ ports: [], hello: hello({ board: "esp32s3" }), entry: ESP_ENTRY, drives: [] });
  eq([e.state, kinds(e)[0]], ["older", "update-ota"]);
});

test("(a) a Pico in BOOTSEL: the drive is found, the image is for its chip", () => {
  const p = planInstall({ ports: [], hello: null, entry: ENTRY, drives: [{ path: "/run/media/u/RP2350", chip: "RP2350" }] });
  eq(p.state, "bootsel");
  eq(kinds(p), ["save-uf2", "write-uf2"]);
  eq(p.boards, ["pico2_w", "pico2"], "which of the RP2350 boards it is has to be said");
  ok(/RP2350/.test(p.headline) && /run\/media/.test(p.detail));
  eq(planInstall({ ports: [], hello: null, entry: ENTRY, drives: [{ path: "E:\\", chip: "RP2040" }] }).boards, ["pico_w", "pico"]);
  // the USB id of a BOOTSEL device says the same where there is no drive to read
  const u = planInstall({ ports: [{ vid: 0x2e8a, pid: 0x000f }], hello: null, entry: ENTRY, drives: [] });
  eq(u.state, "bootsel");
  eq(kinds(u), ["save-uf2"], "no drive known: the image can be saved, not written");
  // a connected board wins over a stale drive
  eq(planInstall({ ports: [], hello: hello(), entry: ENTRY, drives: [{ path: "x", chip: "RP2350" }] }).state, "older");
});

test("(a) a Pico that is not running RPCortex: put it in BOOTSEL", () => {
  const p = planInstall({ ports: [{ vid: 0x2e8a, pid: 0x0005 }], hello: null, entry: ENTRY, drives: [] });
  eq([p.state, kinds(p)], ["rp2-other", []]);
  ok(/BOOTSEL/.test(p.detail));
});

test("an RPCortex console that is not connected: connect first", () => {
  const p = planInstall({ ports: [{ vid: 0x2e8a, pid: 0x0011 }], hello: null, entry: ENTRY, drives: [] });
  eq([p.state, kinds(p)], ["connect", ["connect"]]);
});

test("(a) an ESP32-S3: written with esptool, which this page does not speak", () => {
  const p = planInstall({ ports: [{ vid: 0x303a, pid: 0x1001 }], hello: null, entry: ESP_ENTRY, drives: [] });
  eq([p.state, p.board], ["esp32", "esp32s3"]);
  eq(kinds(p), ["save-factory", "copy-flash"]);
  ok(p.detail.includes(FLASH_COMMAND), p.detail);
  eq(FLASH_COMMAND, "rpc flash latest");
  // a bridge chip is only maybe an ESP32
  const b = planInstall({ ports: [{ vid: 0x1a86, pid: 0x55d3 }], hello: null, entry: ESP_ENTRY, drives: [] });
  eq(b.state, "esp32");
  ok(/maybe|may be|could be/i.test(b.headline), b.headline);
  // both a Pico and an ESP32: the BOOTSEL drive comes first, since it is certain
  eq(planInstall({ ports: [{ vid: 0x303a, pid: 0x1001 }], hello: null, entry: ENTRY, drives: [{ path: "x", chip: "RP2040" }] }).state, "bootsel");
});

test("boards for a chip", () => {
  eq(boardsFor("RP2350"), ["pico2_w", "pico2"]);
  eq(boardsFor("RP2040"), ["pico_w", "pico"]);
  eq(boardsFor("ESP32-S3"), ["esp32s3"]);
  eq(boardsFor("nope"), []);
});

run();
