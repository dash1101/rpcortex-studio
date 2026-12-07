// Fat packages in the browser: one .app file with a build of the same package
// for each kind of board (tools/fatapp.py in the firmware repository is the
// reference, rpctool/fatapp.py the copy rpc uses). Only the slice the board
// runs best is sent to it, checked against the SHA-256 the file carries for it,
// so the board gets a plain package it would have taken on its own.
//
// The format (version 1), little-endian:
//   0  "RPCF"   4  format (1)   6  slice count (1-8)
//   8  per slice, 52 bytes: target (12, NUL-padded), offset, size, SHA-256 (32)

import { sha256hex, RpcError } from "./link.js";

export const FORMAT = 1;
export const MAX_SLICES = 8;
const HEAD = 8, ENTRY = 52;

export function isFat(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x50 && bytes[2] === 0x43 && bytes[3] === 0x46;
}

const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");

// [{ target, offset, size, sha256 }] for a fat file. Throws RpcError on
// anything a device would refuse.
export function parseFat(bytes) {
  if (bytes.length < HEAD || !isFat(bytes)) throw new RpcError("not a fat package (no RPCF magic)");
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fmt = v.getUint16(4, true), count = v.getUint16(6, true);
  if (fmt !== FORMAT) throw new RpcError(`fat package format ${fmt}; this reads ${FORMAT}`);
  if (count < 1 || count > MAX_SLICES) throw new RpcError(`fat package with ${count} slices`);
  const table = HEAD + count * ENTRY;
  if (bytes.length < table) throw new RpcError("fat package header is cut short");
  const out = [], seen = new Set();
  for (let i = 0; i < count; i++) {
    const at = HEAD + i * ENTRY;
    let target = "";
    for (let j = 0; j < 12 && bytes[at + j]; j++) target += String.fromCharCode(bytes[at + j]);
    const offset = v.getUint32(at + 12, true), size = v.getUint32(at + 16, true);
    if (!target || seen.has(target)) throw new RpcError(`slice ${i}: missing or repeated target '${target}'`);
    if (offset % 4 || offset < table || size === 0 || offset + size > bytes.length) {
      throw new RpcError(`slice ${target}: outside the file`);
    }
    seen.add(target);
    out.push({ target, offset, size, sha256: hex(bytes.subarray(at + 20, at + 52)) });
  }
  return out;
}

// fatapp.rank: 3 the board's own processor, 2 armv6m on an armv8m board (it
// runs ARMv6-M code), 1 WebAssembly (every board, through the wasm package),
// 0 not at all. The repository's builds are chosen by the same table.
export function rank(target, arch) {
  if (target === arch) return 3;
  if (target === "armv6m" && arch === "armv8m") return 2;
  if (target === "wasm") return 1;
  return 0;
}

// The best of `targets` for the board, or null when it runs none of them.
export function pick(targets, arch) {
  let best = null, score = 0;
  for (const t of targets) {
    const r = rank(t, arch);
    if (r > score) { best = t; score = r; }
  }
  return best;
}

// The slice for `target`, a copy of its bytes, checked against its hash.
export async function sliceBytes(bytes, target) {
  const s = parseFat(bytes).find((x) => x.target === target);
  if (!s) throw new RpcError(`no ${target} slice`);
  const blob = bytes.slice(s.offset, s.offset + s.size);
  if ((await sha256hex(blob)) !== s.sha256) throw new RpcError(`slice ${target} does not match its SHA-256`);
  return blob;
}

// A thin package's target: armv6m or armv8m from an .app's RpcAppHeader
// (flags bits 16-19), wasm for a module, null when it is neither or cannot be
// read. fatapp.thin_target in Python.
export function thinTarget(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) return "wasm";
  if (bytes.length < 52 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) return null;
  try {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const shoff = v.getUint32(0x20, true);
    const shentsize = v.getUint16(0x2e, true), shnum = v.getUint16(0x30, true), shstrndx = v.getUint16(0x32, true);
    if (shstrndx >= shnum) return null;
    const sec = (i) => ({ name: v.getUint32(shoff + i * shentsize, true), off: v.getUint32(shoff + i * shentsize + 16, true),
      size: v.getUint32(shoff + i * shentsize + 20, true) });
    const strs = sec(shstrndx).off;
    const want = ".rpc_app_header";
    for (let i = 0; i < shnum; i++) {
      const s = sec(i);
      let name = "";
      for (let j = strs + s.name; j < bytes.length && bytes[j] && name.length <= want.length; j++) name += String.fromCharCode(bytes[j]);
      if (name !== want || s.size < 48) continue;
      if (v.getUint32(s.off, true) !== 0x52504341) return null;        // 'RPCA'
      return { 0: "armv6m", 1: "armv8m" }[(v.getUint32(s.off + 44, true) >>> 16) & 0xf] || null;
    }
  } catch (e) { /* cut short: not one whose header can be read */ }
  return null;
}

// What to send for a package file the person picked: { data, note }. A fat
// package becomes the one slice this board runs best (nothing the board cannot
// use lands on it, and firmware from before fat packages takes it); a thin .app
// for a processor the board does not have is refused before anything is sent.
// With `arch` unknown the file goes as it is and the device decides.
export async function thinFor(bytes, name, arch) {
  if (!arch) return { data: bytes, note: null };
  if (isFat(bytes)) {
    const slices = parseFat(bytes);
    const targets = slices.map((s) => s.target);
    const target = pick(targets, arch);
    if (!target) throw new RpcError(`${name} has no build for this board (${arch}): it has ${targets.join(", ")}.`);
    const data = await sliceBytes(bytes, target);
    return { data, note: `Sending the ${target} build from ${name} (${data.length} of ${bytes.length} bytes, ${slices.length} builds in the file).` };
  }
  const t = thinTarget(bytes);
  if ((t === "armv6m" || t === "armv8m") && rank(t, arch) === 0) {
    throw new RpcError(`${name} is built for ${t}${t === "armv8m" ? " (Pico 2)" : ""}; this board is ${arch}. Nothing was sent.`);
  }
  return { data: bytes, note: null };
}
