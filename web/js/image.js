// The Image pane's logic: what the image on the board holds (`features` and `df`), what
// another would cost, and the backup taken before one is written. No DOM: the tests run
// it (test/image.test.js), and the pane at the bottom of app.js draws it.
//
// The same as rpctool/image.py, which says more about the figures: each is what a feature
// cost against the board's STANDARD image, measured at an earlier build, and "includes
// what needs it" (leaving Wi-Fi out takes Bluetooth and SSH, and Wi-Fi's figure holds
// theirs). The planner counts every change once on those terms; its answer is an
// estimate, and only a build gives the real size. The feature table below is a copy of
// the OS's tools/features.py, the same copy image.py holds; a test keeps them equal.
//
// The backup is the layout of `rpc backup --with-packages --with-system` (backup.py),
// written as a .zip, so `rpc restore` takes it: rpc-backup.json, files/<path>,
// packages/<name>.app, system/os/<name>. It is not encrypted, so a Phylax D2's messages, which
// hold its private message keys, are never in it (stays(), as _stays() there); `left` says so.

import { LinkError, RpcError, sha256hex, stripAnsi } from "./link.js";

export const BOARDS = ["pico2_w", "pico_w", "pico2", "pico"];
export const ESP32_BOARDS = ["esp32s3"];
// The Phylax D2: a Pico 2 W's features but the add-on drivers and Bluetooth input, and three
// of its own (the last rows of FEATURES).
export const D2_BOARDS = ["phylax_d2"];
const PICO_SDK = [...BOARDS, ...D2_BOARDS];
export const ALL_BOARDS = [...BOARDS, ...ESP32_BOARDS, ...D2_BOARDS];
const RADIO = ["pico2_w", "pico_w", ...D2_BOARDS];
const W2 = ["pico2_w", ...D2_BOARDS];
const RP2350 = ["pico2_w", "pico2", ...D2_BOARDS];
const NET = [...RADIO, ...ESP32_BOARDS];

// name, tag, requires, the boards that can have it, the boards whose standard image has it, aliases
export const FEATURES = [
  ["wifi", "wifi", [], NET, NET, ["wi-fi", "network", "net"]],
  ["bluetooth", "bt", ["wifi"], RADIO, RADIO, ["bt"]],
  ["blelink", "ble", ["bluetooth"], RADIO, RADIO, ["btlink", "studiolink"]],
  ["btinput", "bti", ["bluetooth"], RADIO, ["pico2_w"], ["controllers", "gamepad"]],
  ["btclassic", "btc", ["bluetooth"], RADIO, W2, ["classic", "br", "bredr"]],
  ["btaudio", "bta", ["btclassic"], RADIO, W2, ["audio", "a2dp"]],
  ["ssh", "ssh", ["wifi"], NET, NET, []],
  ["tunnel", "tun", ["wifi"], NET, W2, ["vpn", "udp", "pkgnet", "tailnet"]],
  ["sd", "sd", [], PICO_SDK, PICO_SDK, ["microsd", "sdcard"]],
  ["peripherals", "periph", [], BOARDS, ["pico2_w", "pico2"], ["periph", "addons"]],
  ["tabs", "tabs", [], [...PICO_SDK, ...ESP32_BOARDS], [...RP2350, ...ESP32_BOARDS], ["multiplexer"]],
  ["drivers", "drv", [], PICO_SDK, [], ["driver", "display"]],
  ["bigslot", "big", [], ["pico_w"], [], ["big", "noupdate"]],
  ["devpkgs", "dev", [], PICO_SDK, [], ["dev", "dev-packages", "devpackages"]],
  ["phylaxui", "ui", [], D2_BOARDS, D2_BOARDS, ["interface", "ui"]],
  ["maps", "maps", ["phylaxui"], D2_BOARDS, D2_BOARDS, ["map"]],
  ["messages", "msg", ["phylaxui"], D2_BOARDS, D2_BOARDS, ["talk"]],
];

// name, package, the firmware features it runs on, boards, system
export const MODULES = [
  ["scan", "hwkit", ["drivers"], PICO_SDK, false],
  ["top", "top", [], PICO_SDK, true],
  ["fetch", "fetch", [], PICO_SDK, true],
  ["settings", "settings", [], PICO_SDK, true],
];

export const ORDER = FEATURES.map((f) => f[0]);
const TAG = Object.fromEntries(FEATURES.map((f) => [f[0], f[1]]));
const REQUIRES = Object.fromEntries(FEATURES.map((f) => [f[0], f[2]]));
const CAN = Object.fromEntries(FEATURES.map((f) => [f[0], f[3]]));
const STD = Object.fromEntries(FEATURES.map((f) => [f[0], f[4]]));
const MODULE_BY = Object.fromEntries(MODULES.map((m) => [m[0], m]));
const ALIAS = {};
for (const f of FEATURES) for (const n of [f[0], ...f[5]]) ALIAS[n] = f[0];
for (const m of MODULES) { if (!(m[0] in ALIAS)) ALIAS[m[0]] = m[0]; if (!(m[1] in ALIAS)) ALIAS[m[1]] = m[0]; }
export const BIGSLOT = "bigslot";

export const ESTIMATE_NOTE = "An estimate from the board's measured table (each figure is against the standard image, measured at an earlier build), not a build: the image rpc image build makes is the real size.";

export const canonical = (name) => ALIAS[String(name || "").trim().toLowerCase()] || null;
export const isModule = (name) => name in MODULE_BY;

// The features to speak of on a board: all but the D2's own on another board (image.py for_board).
export const forBoard = (board) => ORDER.filter((n) => D2_BOARDS.includes(board) || CAN[n] !== D2_BOARDS);

export function splitNames(text) {
  if (text == null) return [];
  if (Array.isArray(text)) return text.flatMap(splitNames);
  return String(text).replace(/,/g, " ").split(/\s+/).filter(Boolean);
}

export const standard = (board) => ORDER.filter((n) => STD[n].includes(board));

function closureUp(name) {
  const out = new Set();
  const todo = [...(REQUIRES[name] || [])];
  while (todo.length) {
    const r = todo.pop();
    if (!out.has(r)) { out.add(r); todo.push(...(REQUIRES[r] || [])); }
  }
  return out;
}

export function requiresOf(name) { return [...closureUp(name)]; }
export function dependents(name, among) { return among.filter((f) => closureUp(f).has(name)); }

export function variant(board, chosen) {
  const std = standard(board);
  const parts = [];
  for (const f of ORDER) {
    if (std.includes(f) && !chosen.includes(f)) {
      if (REQUIRES[f].some((r) => !chosen.includes(r))) continue;
      parts.push("no" + TAG[f]);
    } else if (chosen.includes(f) && !std.includes(f)) {
      if (ORDER.some((g) => chosen.includes(g) && !std.includes(g) && REQUIRES[g].includes(f))) continue;
      parts.push(TAG[f]);
    }
  }
  return parts.join("-");
}

export function buildArgs(board, chosen) {
  const std = standard(board);
  const w = ORDER.filter((f) => chosen.includes(f) && !std.includes(f)
    && !ORDER.some((g) => chosen.includes(g) && !std.includes(g) && closureUp(g).has(f)));
  const wo = ORDER.filter((f) => std.includes(f) && !chosen.includes(f)
    && ![...closureUp(f)].some((r) => std.includes(r) && !chosen.includes(r)));
  return { with: w, without: wo };
}

export function buildCommand(board, w, wo, source = "path/to/RPCortex") {
  const q = (s) => (/^[A-Za-z0-9_./:-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, "\\$1")}"`);
  const parts = ["rpc", "image", "build", "--source", q(source), "--board", board];
  if (w.length) parts.push("--with", w.join(","));
  if (wo.length) parts.push("--without", wo.join(","));
  return parts.join(" ");
}

// --- reading the board -----------------------------------------------------------------

const ROW = /^\s+(\S+)\s+(in|out)\s+(-?\d+ KB|-)\s+(-?\d+ KB|-)\s\s(.*?)\s*$/;
const IMAGE = /Image\s+(\S+)\s+\(([^)]*)\)\.\s+Each feature's cost/;
const FIRMWARE = /Firmware\s+(\d+)\s*KB of a\s+(\d+)\s*KB slot\s+\((\d+)\s*KB free\);\s*files\s+(\d+)\s*KB/;
const MEASURED = /Measured at (.*?);\s*a figure/;
const PENDING = /The (\S+) image \((.*?)\) waits for/;
const kb = (t) => (t == null || t.trim() === "-" ? null : parseInt(t, 10));

// `features`, as image.py parse_features reads it; null when the firmware has no table.
export function parseFeatures(text) {
  text = stripAnsi(String(text || "")).replace(/\r/g, "");
  const m = IMAGE.exec(text);
  if (!m) return null;
  const out = { variant: m[1], board: m[2].trim(), firmware_kb: null, slot_kb: null, slot_free_kb: null,
    files_kb: null, measured: null, pending: null, features: [], modules: [] };
  const fw = FIRMWARE.exec(text);
  if (fw) [out.firmware_kb, out.slot_kb, out.slot_free_kb, out.files_kb] = fw.slice(1).map(Number);
  const me = MEASURED.exec(text);
  if (me) out.measured = me[1].trim() === "no build" ? null : me[1].trim();
  const pe = PENDING.exec(text);
  if (pe) out.pending = { variant: pe[1], version: pe[2] };
  for (const line of text.split("\n")) {
    const r = ROW.exec(line);
    if (!r) continue;
    let title = r[5], module = false, tooBig = false;
    if (title.endsWith(" (module)")) { module = true; title = title.slice(0, -" (module)".length); }
    if (title.endsWith(" (too big here)")) { tooBig = true; title = title.slice(0, -" (too big here)".length); }
    const row = { name: r[1], in: r[2] === "in", flash_kb: kb(r[3]), ram_kb: kb(r[4]), title, too_big: tooBig, module };
    (module ? out.modules : out.features).push(row);
  }
  return out;
}

export function parseDf(text) {
  text = stripAnsi(String(text || ""));
  const g = (rx) => { const m = rx.exec(text); return m ? parseInt(m[1], 10) : null; };
  const total = g(/Total\s*:?\s*(\d+)\s*KB/);
  let used = g(/Used\s*:?\s*(\d+)\s*KB/), free = g(/Free\s*:?\s*(\d+)\s*KB/), pct = g(/\((\d+)%\)/);
  if (total === null) return null;
  if (used === null && free !== null) used = total - free;
  if (free === null && used !== null) free = total - used;
  if (pct === null && used !== null && total) pct = Math.floor((used * 100) / total);
  return { total_kb: total, used_kb: used, free_kb: free, percent: pct };
}

export function bySize(rows) {
  return [...rows].sort((a, b) => (a.flash_kb === null) - (b.flash_kb === null)
    || (b.flash_kb || 0) - (a.flash_kb || 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// `features` and `df` over the link; null when the firmware has no `features`.
export async function readSnapshot(link) {
  const f = await link.exec("features", { timeout: 30000 });
  const snap = parseFeatures(f.text);
  if (!snap) return null;
  snap.fs = parseDf((await link.exec("df", { timeout: 30000 })).text);
  return snap;
}

// --- planning ------------------------------------------------------------------------------

function covered(n, group, std) {
  if (std.has(n)) return [...closureUp(n)].some((r) => group.includes(r) && std.has(r));
  return group.some((g) => !std.has(g) && closureUp(g).has(n));
}

// An image's size against the standard image from the measured figures: image.py _estimate().
function estimate(rows, image, std) {
  const has = new Set(image);
  let total = 0;
  for (const [sign, group] of [[-1, ORDER.filter((n) => std.has(n) && !has.has(n))], [1, ORDER.filter((n) => has.has(n) && !std.has(n))]]) {
    for (const n of group) {
      if (covered(n, group, std)) continue;
      const fig = rows[n] ? rows[n].flash_kb : null;
      if (fig !== null) total += sign * fig;
    }
  }
  return total;
}

// What the image would be with these changes to the one on the board: image.py plan().
export function plan(snap, withNames = [], withoutNames = []) {
  const board = snap.board;
  const rows = Object.fromEntries(snap.features.map((r) => [r.name, r]));
  const cur = ORDER.filter((n) => rows[n] && rows[n].in);
  const errors = [], warnings = [], modules = [];
  const known = ALL_BOARDS.includes(board);
  const here = forBoard(board);
  const names = (list, how) => {
    const out = [];
    for (const n of splitNames(list)) {
      const c = canonical(n);
      if (!c || (ORDER.includes(c) && !here.includes(c))) errors.push(`There is no feature called '${n}'. The features are: ${here.join(", ")}.`);
      else if (isModule(c)) {
        if (!MODULE_BY[c][3].includes(board)) errors.push(`A ${board} cannot have the ${c} module.`);
        else modules.push([c, how]);
      } else if (known && !CAN[c].includes(board)) errors.push(`${c} cannot be built for the ${board}; only for ${CAN[c].join(", ")}.`);
      else if (!out.includes(c)) out.push(c);
    }
    return out;
  };
  const wantAdd = names(withNames, "add");
  const wantDrop = names(withoutNames, "remove");
  const both = wantAdd.filter((n) => wantDrop.includes(n));
  for (const n of both) errors.push(`${n} is asked for both with and without.`);
  const want = new Set(cur);
  const brought = [], taken = [];
  for (const n of wantAdd) {
    if (both.includes(n)) continue;
    for (const r of [n, ...[...closureUp(n)].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))]) {
      if (wantDrop.includes(r)) errors.push(`${n} needs ${r}, which this leaves out.`);
      else if (!want.has(r)) { want.add(r); if (r !== n && !wantAdd.includes(r)) brought.push(r); }
    }
  }
  for (const n of wantDrop) {
    if (both.includes(n)) continue;
    want.delete(n);
    for (const d of dependents(n, [...want]).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))) {
      if (wantAdd.includes(d)) { errors.push(`${d} needs ${n}, which this leaves out.`); continue; }
      want.delete(d);
      if (!wantDrop.includes(d)) taken.push(d);
    }
  }
  for (const [c, how] of modules) {
    if (how !== "add") continue;
    const missing = MODULE_BY[c][2].filter((r) => !want.has(r));
    if (missing.length) errors.push(`The ${c} module runs on ${missing.join(" and ")}, which the image would not have.`);
  }
  const wanted = ORDER.filter((n) => want.has(n));
  const added = wanted.filter((n) => !cur.includes(n));
  const removed = cur.filter((n) => !want.has(n));
  const std = new Set(known ? standard(board) : []);
  // Both images estimated from the standard one, which every figure is measured against.
  const delta = estimate(rows, wanted, std) - estimate(rows, cur, std);
  const unmeasured = [...removed, ...added].filter((n) => !rows[n] || rows[n].flash_kb === null);
  for (const n of added) if (rows[n] && rows[n].too_big) warnings.push(`${n} was measured as too big for this board's slot beside the standard image.`);
  if (unmeasured.length) warnings.push(`No figure for ${unmeasured.join(", ")}: left out of the estimate.`);
  const fw = snap.firmware_kb, slot = snap.slot_kb;
  let newSlot = slot;
  if (slot !== null && added.includes(BIGSLOT)) {
    newSlot = slot * 2;
    warnings.push("The big slot doubles the room for firmware, and the board then has no staged updates or USB drive: it is updated with rpc flash only.");
  } else if (slot !== null && removed.includes(BIGSLOT)) newSlot = Math.floor(slot / 2);
  const predicted = fw !== null ? fw + delta : null;
  const fits = predicted === null || newSlot === null ? null : predicted <= newSlot;
  if (fits === false) errors.push(`About ${predicted} KB would not fit the ${newSlot} KB slot (${predicted - newSlot} KB over).`);
  if (fw === null) warnings.push("This firmware does not say how big it is, so only the change is estimated.");
  const args = known ? buildArgs(board, wanted) : { with: [], without: [] };
  return { board, current: cur, wanted, added, removed, brought, taken, modules, errors, warnings,
    firmware_kb: fw, slot_kb: slot, predicted_kb: predicted, predicted_slot_kb: newSlot, delta_kb: delta, fits,
    with_args: args.with, without_args: args.without, variant: known ? variant(board, wanted) : null, note: ESTIMATE_NOTE };
}

// --- a .zip, stored (no compression): what the backup is kept in --------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// [{name, data}] (a name ending in / is a folder) into the bytes of a .zip.
export function makeZip(entries) {
  const parts = [], central = [];
  let off = 0;
  const DOS_DATE = 0x21;          // 1980-01-01: the time is in the manifest
  for (const e of entries) {
    const name = enc.encode(e.name);
    const data = e.data || new Uint8Array(0);
    const crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
    h.setUint16(8, 0, true); h.setUint16(10, 0, true); h.setUint16(12, DOS_DATE, true);
    h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true);
    h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true); c.setUint16(12, 0, true); c.setUint16(14, DOS_DATE, true);
    c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true);
    c.setUint16(28, name.length, true); c.setUint32(38, e.name.endsWith("/") ? 0x10 : 0, true); c.setUint32(42, off, true);
    parts.push(new Uint8Array(h.buffer), name, data);
    central.push(new Uint8Array(c.buffer), name);
    off += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of all) { out.set(p, o); o += p.length; }
  return out;
}

// A stored .zip back into {name: {data, crcOk}}. Compressed entries are refused.
export function readZip(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = bytes.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new RpcError("not a zip file");
  const n = v.getUint16(e + 10, true);
  let p = v.getUint32(e + 16, true);
  const out = {};
  for (let i = 0; i < n; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new RpcError("the zip's directory is damaged");
    const method = v.getUint16(p + 10, true), crc = v.getUint32(p + 16, true), size = v.getUint32(p + 20, true);
    const nlen = v.getUint16(p + 28, true), elen = v.getUint16(p + 30, true), clen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nlen));
    if (method !== 0) throw new RpcError(`${name} is compressed; only stored entries are read here`);
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + size);
    out[name] = { data, crcOk: crc32(data) === crc };
    p += 46 + nlen + elen + clen;
  }
  return out;
}

// --- the backup -----------------------------------------------------------------------------

export const MANIFEST = "rpc-backup.json";
const SKIP_TOP = ["os", "tmp", "sd"];
const SYSTEM_FILES = ["/os/registry.cfg", "/os/users.cfg", "/os/device.key"];
const SYSTEM_TREES = ["/os/ssh"];
const isDir = (e) => e.type === "d" || e.type === "dir";
const join = (d, n) => (d === "/" ? "/" + n : d + "/" + n);

// Left out on purpose, so not a failure: a folder called "messages" and all in it, however
// it is written, and a message file wherever somebody copied it to.
const stays = (path) => path.toLowerCase().split("/").includes("messages");
const isMessageFile = (data) => data.length >= 6 && dec.decode(data.subarray(0, 6)) === "PXTALK";

function isoNow(now) {
  const d = now || new Date();
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// The board's files, its packages and (withSystem) its system settings, as backup.py takes
// them, in a .zip. Resolves to {data, manifest, count, bytes, skipped: [path: why], left: [path]}.
// `onFile(path)` is told each file as it is fetched.
export async function backupBoard(link, { withSystem = true, onFile = () => {}, now } = {}) {
  const manifest = { format: 1, created: isoNow(now), device: link.hello || {}, files: [], dirs: [], packages: [] };
  if (withSystem) manifest.system = [];
  const entries = [];
  const skipped = [];
  const left = [];
  let bytes = 0;
  const fetch = async (path) => {
    if (stays(path)) { left.push(path); return null; }
    try {
      onFile(path);
      const data = await link.get(path);
      if (isMessageFile(data)) { left.push(path); return null; }
      return data;
    } catch (e) {
      if (e instanceof LinkError && ["perm", "nofile", "io", "toolong", "sudo"].includes(e.code)) { skipped.push([path, e.message || e.code]); return null; }
      throw e;
    }
  };
  const keep = async (prefix, path, data, list, key) => {
    entries.push({ name: prefix + path, data });
    list.push({ [key]: key === "name" ? path.slice(1) : path, size: data.length, sha256: await sha256hex(data) });
    bytes += data.length;
  };
  const walk = async (dir, each) => {
    if (stays(dir)) { left.push(dir); return; }
    let ents;
    try { ents = await link.ls(dir); } catch (e) {
      if (e instanceof LinkError && ["perm", "nofile", "io", "sudo"].includes(e.code)) { skipped.push([dir, e.message || e.code]); return; }
      throw e;
    }
    await each(dir, ents);
    for (const f of ents) if (isDir(f)) await walk(join(dir, f.name), each);
  };
  for (const e of await link.ls("/")) {
    if (isDir(e) && SKIP_TOP.includes(e.name)) continue;
    const path = "/" + e.name;
    if (!isDir(e)) {
      const data = await fetch(path);
      if (data) await keep("files", path, data, manifest.files, "path");
      continue;
    }
    await walk(path, async (d, ents) => {
      manifest.dirs.push(d);
      entries.push({ name: "files" + d + "/" });
      for (const f of ents) {
        if (isDir(f)) continue;
        const fp = join(d, f.name);
        const data = await fetch(fp);
        if (data) await keep("files", fp, data, manifest.files, "path");
      }
    });
  }
  for (const e of await link.ls("/os/pkg")) {
    if (isDir(e) || !e.name.endsWith(".app")) continue;
    const data = await fetch("/os/pkg/" + e.name);
    if (data) await keep("packages", "/" + e.name, data, manifest.packages, "name");
  }
  if (withSystem) {
    const paths = [];
    for (const p of SYSTEM_FILES) {
      let st;
      try { st = await link.stat(p); } catch (e) {
        if (e instanceof LinkError) { skipped.push([p, e.message || e.code]); continue; }
        throw e;
      }
      if (st && !isDir(st)) paths.push(p);
    }
    for (const top of SYSTEM_TREES) {
      let st;
      try { st = await link.stat(top); } catch (e) {
        if (e instanceof LinkError) { skipped.push([top, e.message || e.code]); continue; }
        throw e;
      }
      if (st && isDir(st)) await walk(top, async (d, ents) => { for (const f of ents) if (!isDir(f)) paths.push(join(d, f.name)); });
    }
    for (const p of paths) {
      const data = await fetch(p);
      if (data) await keep("system", p, data, manifest.system, "path");
    }
  }
  entries.unshift({ name: MANIFEST, data: enc.encode(JSON.stringify(manifest, null, 2)) });
  const count = manifest.files.length + manifest.packages.length + (manifest.system || []).length;
  return { data: makeZip(entries), manifest, count, bytes, skipped, left };
}

// Read a backup back: every entry's CRC, and every file the manifest lists against its
// SHA-256. Resolves to {checked, problems}.
export async function verifyBackup(bytes) {
  let z;
  try { z = readZip(bytes); } catch (e) { return { checked: 0, problems: [e.message] }; }
  const problems = Object.entries(z).filter(([, v]) => !v.crcOk).map(([k]) => `${k} is damaged in the zip`);
  if (!z[MANIFEST]) return { checked: 0, problems: [...problems, "no manifest"] };
  let man;
  try { man = JSON.parse(dec.decode(z[MANIFEST].data)); } catch (e) { return { checked: 0, problems: [...problems, "the manifest is not JSON"] }; }
  const want = [...(man.files || []).map((e) => ["files" + e.path, e]), ...(man.packages || []).map((e) => ["packages/" + e.name, e]),
    ...(man.system || []).map((e) => ["system" + e.path, e])];
  let checked = 0;
  for (const [name, e] of want) {
    if (!z[name]) { problems.push(`${name} is in the manifest but not in the zip`); continue; }
    if ((await sha256hex(z[name].data)) !== e.sha256) problems.push(`${name} does not match its SHA-256`);
    checked++;
  }
  return { checked, problems };
}

// The file name a backup is saved under: the board and the time, in UTC, no colons.
export function backupName(board, now = new Date()) {
  const p = (x) => String(x).padStart(2, "0");
  const t = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}T${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}Z`;
  return `rpc-backup-${String(board || "board").replace(/[^A-Za-z0-9_.-]/g, "_")}-${t}.zip`;
}

// The board a .uf2 says it is for ("pico2_w"), from the marker RPCortex images carry
// (flash.py uf2_board); null without one. The payloads are put in address order first,
// since the marker can straddle two blocks.
export function uf2Board(data) {
  if (!data || data.length < 512) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const blocks = [];
  for (let o = 0; o + 512 <= data.length; o += 512) {
    if (v.getUint32(o, true) !== 0x0a324655 || v.getUint32(o + 4, true) !== 0x9e5d5157) continue;
    const size = v.getUint32(o + 16, true);
    if (size > 476) continue;
    blocks.push([v.getUint32(o + 12, true), data.subarray(o + 32, o + 32 + size)]);
  }
  blocks.sort((a, b) => a[0] - b[0]);
  const text = blocks.map(([, p]) => String.fromCharCode(...p)).join("");
  const re = /RPCORTEX-IMAGE board=([a-z0-9_]+)[ \0]/g;
  const m = re.exec(text);
  return m ? m[1] : null;
}

// A board's standard image as a snapshot with no figures: what the Image tab plans from
// when no board is connected (a phone choosing a board to build for). No sizes, so the
// plan says what comes and goes but estimates nothing.
export function standardSnapshot(board) {
  const std = standard(board);
  return {
    board, variant: "standard", synthetic: true,
    features: ORDER.filter((n) => CAN[n].includes(board)).map((n) => ({ name: n, in: std.includes(n), flash_kb: null, ram_kb: null, title: n, too_big: false, module: false })),
    modules: [], firmware_kb: null, slot_kb: null, slot_free_kb: null, files_kb: null, measured: null, pending: null, fs: null,
  };
}
