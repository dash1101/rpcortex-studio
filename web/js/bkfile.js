// The encrypted backup file, .rpcbackup (docs/BACKUP.md in the RPCortex repository): the browser's
// copy of rpctool/bkfile.py and the device's os/core/bkfile.cpp. The three are tested against one
// file (test/bkfile-vector.js). PBKDF2-HMAC-SHA256 and AES-256-GCM are the browser's own.
import { RpcError } from "./link.js";

export const HEAD = 48, REC = 4096, TAG = 16;
export const ITER = 600000, ITER_MIN = 100000, ITER_MAX = 4000000;
export const NAME_MAX = 199, FILE_MAX = 64 * 1024 * 1024, PASSWORD_MIN = 8, EXT = ".rpcbackup";
export const INFO = 1, DIR = 2, FILE = 3, SETTINGS = 4, PACKAGES = 5, END = 255;
const MAGIC = "RPCBACK\n";
const enc = new TextEncoder(), dec = new TextDecoder();

// `code`: notone, newer, password, damaged, shape.
export class BackupError extends RpcError {
  constructor(code, msg) { super(msg); this.code = code; }
}
const notOne = () => new BackupError("notone", "This is not an RPCortex backup.");
const shape = (why) => new BackupError("shape", "The backup does not hold what it should: " + why + ".");

const sha = async (d) => new Uint8Array(await crypto.subtle.digest("SHA-256", d));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

async function pump(stream, bytes, max = Infinity) {
  const w = stream.writable.getWriter();
  const fed = w.write(bytes).then(() => w.close());
  fed.catch(() => {});
  const out = [];
  let n = 0;
  const r = stream.readable.getReader();
  for (;;) {
    const { value, done } = await r.read();
    if (done) break;
    n += value.length;
    if (n > max) { r.cancel().catch(() => {}); throw shape("a file of another size than it says"); }
    out.push(value);
  }
  await fed;
  const all = new Uint8Array(n);
  let at = 0;
  for (const p of out) { all.set(p, at); at += p.length; }
  return all;
}

async function keyOf(password, salt, iterations) {
  const k = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, k, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
function nonce(head, no, last) {
  const n = new Uint8Array(12);
  n.set(head.subarray(36, 43));
  new DataView(n.buffer).setUint32(7, no);
  n[11] = last ? 1 : 0;
  return n;
}

async function entry(e, compress) {
  const name = enc.encode(e.name || ""), data = e.data || new Uint8Array(0);
  if (name.length > NAME_MAX || name.includes(0)) throw new RpcError("The path is too long for a backup: " + e.name);
  if (data.length > FILE_MAX) throw new RpcError(`${e.name} is too big for a backup.`);
  let method = 0, stored = data;
  if (compress && data.length > 64 && typeof CompressionStream !== "undefined") {
    let p = null;
    try { p = await pump(new CompressionStream("deflate-raw"), data); } catch (x) { p = null; }        // an older browser: stored
    if (p && p.length < data.length) { method = 1; stored = p; }
  }
  const h = new Uint8Array(12), v = new DataView(h.buffer);
  h[0] = e.type; h[1] = method;
  v.setUint16(2, name.length, true); v.setUint32(4, data.length, true); v.setUint32(8, stored.length, true);
  return [h, name, stored, await sha(data)];
}

const join = (parts) => {
  const all = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
};
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };

// The file. `entries`: {type, name, data}, INFO first. `random` (23 bytes) is for the tests alone.
export async function write(password, entries, { iterations = ITER, compress = true, random = null } = {}) {
  if (password.length < PASSWORD_MIN) throw new RpcError(`A backup's password has at least ${PASSWORD_MIN} letters.`);
  if (!entries.length || entries[0].type !== INFO) throw new Error("a backup begins with what it is");
  if (entries.reduce((a, e) => a + (e.data ? e.data.length : 0), 0) > FILE_MAX) throw new RpcError("That is more than a backup takes (64 MB).");
  const parts = [];
  for (const e of entries) parts.push(...await entry(e, compress));
  parts.push(...await entry({ type: END, data: u32(entries.length) }, false));
  const plain = join(parts);
  const head = new Uint8Array(HEAD), v = new DataView(head.buffer);
  head.set(enc.encode(MAGIC));
  v.setUint16(8, 1, true); head[10] = 1; head[11] = 1;
  v.setUint32(12, iterations, true); v.setUint32(16, REC, true);
  head.set(random || crypto.getRandomValues(new Uint8Array(23)), 20);
  const key = await keyOf(password, head.slice(20, 36), iterations);
  const out = [head];
  for (let at = 0, no = 0; at < plain.length; at += REC, no++) {
    out.push(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce(head, no, at + REC >= plain.length), additionalData: head }, key, plain.subarray(at, at + REC))));
  }
  return join(out);
}

export const isBackup = (data) => dec.decode(data.subarray(0, 8)) === MAGIC;

async function open(data, password) {
  if (data.length < HEAD + TAG + 1 || !isBackup(data)) throw notOne();
  const head = data.slice(0, HEAD), v = new DataView(head.buffer);
  if (v.getUint16(8, true) !== 1 || head[10] !== 1 || head[11] !== 1 || v.getUint32(16, true) !== REC || head.subarray(43).some((x) => x)) {
    throw new BackupError("newer", "This backup was made by a newer version of RPCortex. Update RPC Studio.");
  }
  const iterations = v.getUint32(12, true);
  if (iterations < ITER_MIN || iterations > ITER_MAX) throw notOne();
  const key = await keyOf(password, head.slice(20, 36), iterations);
  const out = [];
  for (let at = HEAD, no = 0; at < data.length; at += REC + TAG, no++) {
    const last = data.length - at <= REC + TAG;
    try {
      out.push(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce(head, no, last), additionalData: head }, key, data.subarray(at, at + REC + TAG))));
    } catch (e) {
      throw no === 0 ? new BackupError("password", "The password is wrong, or the file was changed.")
        : new BackupError("damaged", "The backup is damaged or not all there. Nothing in it was used.");
    }
  }
  return join(out);
}

// Every entry, once all of the file has been checked. INFO is the first; END is not returned.
export async function read(data, password) {
  const p = await open(data, password), v = new DataView(p.buffer);
  const out = [];
  let at = 0, total = 0;
  for (;;) {
    if (p.length - at < 12) throw shape("it ends too early");
    const type = p[at], method = p[at + 1], nlen = v.getUint16(at + 2, true), size = v.getUint32(at + 4, true), stored = v.getUint32(at + 8, true);
    at += 12;
    if (![INFO, DIR, FILE, SETTINGS, PACKAGES, END].includes(type) || method > 1 || nlen > NAME_MAX) throw shape("an entry of an unknown kind");
    total += size;
    if (size > FILE_MAX || total > FILE_MAX || stored > size || (method === 0 && stored !== size) || p.length - at < nlen + stored + 32) throw shape("a size that cannot be");
    const nameBytes = p.subarray(at, at + nlen);
    let data2 = p.slice(at + nlen, at + nlen + stored);
    const digest = p.subarray(at + nlen + stored, at + nlen + stored + 32);
    at += nlen + stored + 32;
    if (nameBytes.includes(0)) throw shape("a name that cannot be");
    if (method === 1) {
      // Never more than it says it is: a few bytes can unpack to gigabytes.
      try { data2 = await pump(new DecompressionStream("deflate-raw"), data2, size); } catch (e) { throw e instanceof BackupError ? e : shape("a file that does not unpack"); }
      if (data2.length !== size) throw shape("a file of another size than it says");
    }
    if (!same(await sha(data2), digest)) throw shape("a file with other bytes than it says");
    if ((type === INFO) !== !out.length || (type === DIR && size)) throw shape("its parts are not in order");
    if (type === END) {
      if (nlen || size !== 4 || method || new DataView(data2.buffer).getUint32(0, true) !== out.length || at !== p.length) throw shape("its end does not fit");
      return out;
    }
    out.push({ type, name: dec.decode(nameBytes), data: data2 });
  }
}
