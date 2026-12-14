// Install: what is plugged in, and so what to offer. One screen for the two cases a person
// has: a board with no RPCortex on it (a Pico in BOOTSEL, or an ESP32-S3), and a board that has
// one, on an older build.
//
// This file only decides; the page (app.js) gathers what it needs (the USB ids of the ports, the
// BOOTSEL drives the desktop app sees, the connected board's HELLO, the latest release's entry)
// and draws the answer, and each action is one the Firmware tab already has.
//
// The USB ids are the command line tool's (rpctool/esp.py, rpctool/transport.py);
// tests/test_usb_ids.py keeps them the same.
//
// DEVICE-UNCONFIRMED: no ESP32-S3 or BOOTSEL board was attached when this was written. What a
// real board's USB ids and drive look like is taken from the sources the command line tool uses.

import { verdict, deviceVersion } from "./version.js";

export const RPI_VID = 0x2e8a;
export const ESPRESSIF_VID = 0x303a;
const BOOTSEL_PIDS = { 0x0003: "RP2040", 0x000f: "RP2350" };
const RPCORTEX_PID = 0x0011;
/** USB serial chips many ESP32 boards, and plenty of other things, sit behind. */
export const BRIDGES = [[0x1a86, 0x55d3, "CH343"], [0x1a86, 0x7523, "CH340"], [0x1a86, 0x55d4, "CH9102"],
  [0x10c4, 0xea60, "CP210x"], [0x0403, 0x6001, "FT232"], [0x0403, 0x6010, "FT2232"]];

/** What the command line says to write an ESP32 (or any board) with the latest release. */
export const FLASH_COMMAND = "rpc flash latest";

const BOARDS = { RP2350: ["pico2_w", "pico2"], RP2040: ["pico_w", "pico"], "ESP32-S3": ["esp32s3"] };
export const boardsFor = (chip) => (BOARDS[chip] || []).slice();

/** {kind, name, chip?} for a USB id; null when it is nothing this page knows. kind: rpcortex | bootsel | rp2 | esp32 | bridge. */
export function classifyUsb(vid, pid) {
  if (vid === RPI_VID) {
    if (pid === RPCORTEX_PID) return { kind: "rpcortex", name: "an RPCortex board" };
    if (BOOTSEL_PIDS[pid]) return { kind: "bootsel", chip: BOOTSEL_PIDS[pid], name: `a Pico in BOOTSEL (${BOOTSEL_PIDS[pid]})` };
    return { kind: "rp2", name: "a Pico that is not running RPCortex" };
  }
  if (vid === ESPRESSIF_VID) return { kind: "esp32", name: "an ESP32 board" };
  const b = BRIDGES.find(([v, p]) => v === vid && p === pid);
  if (b) return { kind: "bridge", name: `a USB serial adapter (${b[2]}) that ESP32 boards use` };
  return null;
}

/** The short name a port is listed under in the chooser. */
export function usbName(info) {
  const c = classifyUsb(info && info.usbVendorId, info && info.usbProductId);
  if (!c) return "serial port";
  return { rpcortex: "RPCortex", bootsel: "Pico (BOOTSEL)", rp2: "Pico", esp32: "ESP32", bridge: "USB serial" }[c.kind];
}

/** The filters for the port chooser: Raspberry Pi boards, Espressif's own USB, and the adapters ESP32 boards use. */
export function chooserFilters() {
  return [{ usbVendorId: RPI_VID }, { usbVendorId: ESPRESSIF_VID }, ...BRIDGES.map(([v, p]) => ({ usbVendorId: v, usbProductId: p }))];
}

const act = (id, label, note = "") => ({ id, label, note });

/**
 * What to say and offer. `ports` are {vid, pid} of what is plugged in, `hello` the connected board's
 * HELLO (or null), `entry` the latest release's manifest entry for it (or null), `drives` the BOOTSEL
 * drives the desktop app found ({path, chip}). Returns {state, headline, detail, actions: [{id, label}],
 * board?, boards?}; state is one of none, older, current, ahead, unknown, bootsel, rp2-other, connect, esp32.
 */
export function planInstall({ ports = [], hello = null, entry = null, drives = [] }) {
  if (hello) {
    const v = verdict(hello, entry);
    const mine = deviceVersion(hello);
    const shown = mine ? mine.display : "an unknown version";
    const radio = !/^pico2?$/.test(String(hello.board || ""));
    if (v.state === "update" || v.state === "force") {
      const actions = [];
      if (radio) actions.push(act("update-ota", "Update over the air", "The board downloads the image itself."));
      actions.push(act("from-computer", "Send the image from this computer", "Works on a board with no Wi-Fi."));
      return { state: "older", board: hello.board, actions,
        headline: `This board runs an older build.`,
        detail: `It runs ${shown}; ${entry.ver} is the latest release.` +
          (v.state === "force" ? " It numbered its versions the old way, so the update is installed with --force once; the Firmware tab does that." : "") };
    }
    if (v.state === "current") return { state: "current", board: hello.board, actions: [], headline: "This board is up to date.", detail: `It runs ${shown}, the latest release.` };
    if (v.state === "ahead") return { state: "ahead", board: hello.board, actions: [], headline: "This board is newer than the latest release.", detail: `It runs ${shown}, a build of its own.` };
    return { state: "unknown", board: hello.board, actions: [], headline: "The latest release could not be compared.", detail: `This board runs ${shown}. Check the Firmware tab for the release.` };
  }

  // A BOOTSEL drive is certain: the board is waiting for an image.
  const bootsel = drives[0] || null;
  const port = ports.map((p) => ({ p, c: classifyUsb(p.vid, p.pid) })).filter((x) => x.c);
  const byUsb = port.find((x) => x.c.kind === "bootsel");
  if (bootsel || byUsb) {
    const chip = bootsel ? bootsel.chip : byUsb.c.chip;
    const actions = [act("save-uf2", "Save the .uf2", "Checked against the release; drag it onto the drive.")];
    if (bootsel) actions.push(act("write-uf2", "Write it to the drive", "The board restarts with RPCortex."));
    return { state: "bootsel", chip, boards: boardsFor(chip), actions,
      headline: `A board in BOOTSEL (${chip}) is waiting for an image.`,
      detail: bootsel ? `Its drive is ${bootsel.path}. Say which board it is, and write the image.` : "Its drive was not found, so the image is saved here to drag onto it. Say which board it is first." };
  }
  const rpc = port.find((x) => x.c.kind === "rpcortex");
  if (rpc) return { state: "connect", actions: [act("connect", "Connect")], headline: "An RPCortex board is plugged in.", detail: "Connect to it to see what it runs and whether an update is waiting." };
  const rp2 = port.find((x) => x.c.kind === "rp2");
  if (rp2) return { state: "rp2-other", actions: [],
    headline: "A Pico is plugged in that is not running RPCortex.",
    detail: "Unplug it, then plug it in again while holding the BOOTSEL button. This screen then offers the image." };
  const esp = port.find((x) => x.c.kind === "esp32") || port.find((x) => x.c.kind === "bridge");
  if (esp) {
    const sure = esp.c.kind === "esp32";
    return { state: "esp32", board: "esp32s3", boards: boardsFor("ESP32-S3"),
      actions: [act("save-factory", "Save the .factory.bin", "Checked against the release; write it at offset 0 with esptool."), act("copy-flash", "Copy the command")],
      headline: sure ? "An ESP32 board is plugged in." : "Something plugged in may be an ESP32 board.",
      detail: `An ESP32-S3 with no RPCortex is written with esptool, which this page does not speak. From this computer, run ${FLASH_COMMAND}: it finds the board, checks the release's image, backs the board up and writes it. A board that already runs RPCortex is connected and updated here instead.` };
  }
  return { state: "none", actions: [], headline: "No board found.", detail: "Plug a board in with a data cable. A Pico in BOOTSEL and an ESP32 board show up here; one running RPCortex is connected on the Connect tab." };
}
