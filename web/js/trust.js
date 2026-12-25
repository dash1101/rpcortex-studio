// This computer as one a Phylax D2 trusts (LINK.md, "Trusted computers"). The rules are the device's:
// nothing here can say yes for the person who holds it. The secret is kept as a key that no
// script can read back, only use (as the Bluetooth link's is, blestore.js).
import { RpcError } from "./link.js";

const enc = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const unhex = (s) => {
  if (!/^([0-9a-f]{2})*$/.test(s || "")) throw new RpcError("The device sent something that is not an answer.");
  return Uint8Array.from(s.match(/../g) || [], (x) => parseInt(x, 16));
};
export const importTrust = (bytes) => crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export function message(byDevice, device, id, hostNonce, deviceNonce) {
  const parts = [enc.encode(byDevice ? "RPCortex trust v1 device" : "RPCortex trust v1 computer"), new Uint8Array(1), enc.encode(device), new Uint8Array(1), id, hostNonce, deviceNonce];
  const all = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

export const canTrust = (link) => link.hello.trust === "1" && !!link.hello.id;
const kv = async (link, line) => (await link.request(line)).final.kv();
const b64 = (t) => btoa(String.fromCharCode(...enc.encode(t)));

// Ask the device to trust this computer. onCode(six digits) once they stand on both screens. Resolves to what
// to keep: {id, key, device, at}.
export async function pair(link, name, { onCode = () => {}, wait = (ms) => new Promise((r) => setTimeout(r, ms)), stopped = () => false } = {}) {
  const r = await kv(link, "TRUST pair " + b64(name));
  onCode(r.code);
  for (;;) {
    await wait(700);
    if (stopped()) throw new RpcError("Stopped. The question on the device goes away by itself.");
    const p = await kv(link, "TRUST poll");
    if (p.state === "wait") continue;
    if (p.state === "yes") return { id: p.id, key: await importTrust(unhex(p.secret)), device: link.hello.id, at: Date.now() };
    throw new RpcError({ no: "The device said no.", late: "Nobody answered on the device in time.", full: "The device trusts 8 computers already. Remove one there." }[p.state] || "The device is not asking any more.");
  }
}

// Prove it, for this session. The device proves itself first: something that only calls itself this device
// learns nothing. Resolves to {name, since, messages}.
export async function signIn(link, cred) {
  if (cred.device !== link.hello.id) throw new RpcError("That was agreed with another device.");
  const id = unhex(cred.id), hn = crypto.getRandomValues(new Uint8Array(16));
  const r = await kv(link, `TRUST hello ${cred.id} ${hex(hn)}`);
  const dn = unhex(r.nonce);
  if (!(await crypto.subtle.verify("HMAC", cred.key, unhex(r.mac), message(true, link.hello.id, id, hn, dn)))) {
    throw new RpcError("This device does not know the secret it was paired with. It may be another one with the same number.");
  }
  const mine = new Uint8Array(await crypto.subtle.sign("HMAC", cred.key, message(false, link.hello.id, id, hn, dn)));
  const s = await kv(link, "TRUST prove " + hex(mine));
  return { name: decodeURIComponent(s.name || ""), since: Number(s.since || 0), messages: s.messages === "1" };
}

// off, asked, on, no, late, time, stopped, switch, locked, removed, link: {radio, left (seconds), sends}
export async function radio(link, what = "") {
  const r = await kv(link, ("RADIO " + what).trim());
  return { radio: r.radio, left: Number(r.left || 0), sends: Number(r.sends || 0) };
}
export const RADIO_WORDS = {
  off: "Off. This computer cannot send.", asked: "Look at the device: it is asking whether this computer may send.",
  no: "The device said no.", late: "Nobody answered on the device.", time: "The time is up.", stopped: "Stopped.",
  switch: "The radios are switched off on the device.", locked: "The device was locked.", removed: "The device does not trust this computer any more.", link: "The connection ended.",
};

// --- what is kept, one for each device, in this browser --------------------------------------
const DB = "rpc-studio-trust", STORE = "devices";
function tx(mode, fn) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "device" });
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const t = r.result.transaction(STORE, mode), out = fn(t.objectStore(STORE));
      t.oncomplete = () => { r.result.close(); resolve(out.result); };
      t.onerror = () => { r.result.close(); reject(t.error); };
    };
  });
}
export const keepTrust = (c) => tx("readwrite", (s) => s.put(c));
export const forgetTrust = (device) => tx("readwrite", (s) => s.delete(device));
export const trustFor = async (device) => { try { return (await tx("readonly", (s) => s.get(device))) || null; } catch (e) { return null; } };
