// The whole-device backup in the page: what goes in, what a restore would change, and putting it
// back. The same rules as rpctool/devbackup.py, which says why each is as it is; a test holds
// the two together. No DOM here (companionpane.js draws it).
import { LinkError, RpcError, sha256hex } from "./link.js";
import * as bk from "./bkfile.js";

const enc = new TextEncoder(), dec = new TextDecoder();
const REGISTRY = "/os/registry.cfg", SPARE = 32 * 1024, SETTINGS_MAX = 8192;

export const LEFT = [
  ["messages", "Messages and their keys. They are not encrypted on the device yet, so they stay there."],
  ["keys", "The device's own secrets: accounts and passwords, its keys, and the computers it trusts."],
  ["wifi", "Saved Wi-Fi networks and their passwords."],
  ["ssh", "SSH keys and who may log in with one."],
  ["card", "The memory card."],
  ["firmware", "RPCortex itself, and the packages' own files: only their names are kept."],
];

const isDir = (e) => e.type === "d";
const isMessageFile = (d) => d.length >= 6 && dec.decode(d.subarray(0, 6)) === "PXTALK";
const plainText = (s) => ![...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

export function leftOut(path) {
  const p = path.toLowerCase().replace(/^\/+|\/+$/g, "").split("/");
  if (p[0] === "os") return "keys";
  if (p[0] === "tmp") return "tmp";
  if (p[0] === "sd") return "card";
  if (p.includes("messages")) return "messages";
  if (p.includes(".ssh")) return "ssh";
  if (p[0] === "etc" && p[1] === "backups") return "keys";
  return null;
}
// The device's own rule for where a restore may write (core/restage.cpp).
export function placeOk(path) {
  if (!path.startsWith("/") || path === "/" || enc.encode(path).length >= 200) return false;
  const p = path.slice(1).split("/");
  if (p.some((x) => x === "" || x === "." || x === ".." || !plainText(x))) return false;
  return !["os", "tmp", "sd", "dev"].includes(p[0].toLowerCase()) && leftOut(path) === null;
}

const NEVER = ["System.", "SSH.", "BT.Link", "WiFi.Net", "WiFi.Active", "WiFi.Auto", "Update.", "Sys.", "Stock.", "Trust.", "Backup.", "User."];
const YET = ["System.TZ_Offset", "System.NTP_Server", "System.Clock_Auto"];
const OWN = ["Board.", "Driver.", "Hardware.", "Swap.", "Display.", "Net."];
export function settingKind(key, value) {
  if (!key || key.length >= 40 || enc.encode(value).length >= 96 || /[\s=#]/.test(key) || !plainText(key) || !plainText(value)) return "never";
  if (value.startsWith("~1") || (NEVER.some((n) => key.startsWith(n)) && !YET.includes(key))) return "never";
  return OWN.some((n) => key.startsWith(n)) || key.includes("_PIN_") ? "same" : "any";
}
export function parseSettings(data) {
  const out = new Map();
  for (const l of dec.decode(data).split("\n")) {
    const i = l.indexOf("=");
    if (i >= 0 && !l.startsWith("#")) out.set(l.slice(0, i), l.slice(i + 1));
  }
  return out;
}
const settingsText = (m) => enc.encode([...m.keys()].sort().map((k) => `${k}=${m.get(k)}\n`).join(""));

export async function installed(link) {
  const t = (await link.exec("_pkgs")).text;
  if (!t.includes("PKGS_BEGIN") || !t.includes("PKGS_END")) throw new RpcError("The device did not give its list of packages.");
  const out = new Map();
  for (const l of t.split("\n")) { const m = /^PKG:([^:]+):(.*)$/.exec(l.trim()); if (m) out.set(m[1], m[2]); }
  return out;
}

export const canRestore = (link) => link.hello.restore === "1";
// Why not: firmware from before protocol 5, or a board whose firmware has no room for it.
export const whyNoRestore = (link) => Number(link.hello.proto || 1) < 5
  ? "This device's firmware cannot take a backup back safely. Update it first."
  : "This board's firmware has no room to take a backup back. A Pico 2 or a Phylax D2 can.";

// Everything a backup holds. A file that cannot be read stops it.
export async function collect(link, { onFile = () => {}, now = Date.now() } = {}) {
  const seen = new Set(["keys", "wifi", "card", "firmware"]), body = [];
  const m = { files: 0, bytes: 0, settings: 0, packages: 0, left: [], entries: [] };
  const keep = async (path) => {
    const why = leftOut(path);
    if (why) { seen.add(why); return; }
    onFile(path);
    const data = await link.get(path);
    if (isMessageFile(data)) { seen.add("messages"); return; }
    body.push({ type: bk.FILE, name: path, data });
    m.files++; m.bytes += data.length;
    if (m.bytes > bk.FILE_MAX) throw new RpcError("There is more on the device than a backup takes (64 MB).");
  };
  const walk = async (d) => {
    const why = leftOut(d);
    if (why) { seen.add(why); return; }
    body.push({ type: bk.DIR, name: d });
    for (const e of await link.ls(d)) await (isDir(e) ? walk : keep)(d + "/" + e.name);
  };
  let reg;
  try {
    for (const e of await link.ls("/")) {
      if (isDir(e) && ["os", "tmp", "sd"].includes(e.name)) continue;
      await (isDir(e) ? walk : keep)("/" + e.name);
    }
    reg = parseSettings(await link.get(REGISTRY));
  } catch (e) {
    if (e instanceof LinkError && e.code === "perm") throw new RpcError(`This account may not read everything on the device (${e.message}). Sign in as an admin.`);
    throw e;
  }
  for (const [k, v] of reg) if (settingKind(k, v) === "never") reg.delete(k);
  const pk = await installed(link);
  m.settings = reg.size; m.packages = pk.size;
  body.push({ type: bk.SETTINGS, data: settingsText(reg) });
  body.push({ type: bk.PACKAGES, data: enc.encode([...pk.keys()].sort().map((k) => `${k} ${pk.get(k)}\n`).join("")) });
  m.left = LEFT.map(([k]) => k).filter((k) => seen.has(k));
  const h = link.hello;
  const info = [["format", 1], ["by", "studio"], ["made", Math.floor(now / 1000)], ["os", h.os || ""], ["board", h.board || ""], ["device", h.id || ""], ["user", h.user || ""], ...m.left.map((k) => ["left", k])];
  m.entries = [{ type: bk.INFO, data: enc.encode(info.map(([k, v]) => `${k}=${String(v).replace(/\n/g, " ")}\n`).join("")) }, ...body];
  return m;
}

export async function openBackup(data, password) {
  const b = { info: {}, left: [], dirs: [], files: new Map(), settings: new Map(), packages: new Map() };
  for (const e of await bk.read(data, password)) {
    if (e.type === bk.INFO) {
      for (const l of dec.decode(e.data).split("\n")) {
        const i = l.indexOf("=");
        if (i < 0) continue;
        const k = l.slice(0, i), v = l.slice(i + 1);
        if (k === "left") b.left.push(v); else if (!(k in b.info)) b.info[k] = v;
      }
    } else if (e.type === bk.DIR) b.dirs.push(e.name);
    else if (e.type === bk.FILE) {
      if (b.files.has(e.name)) throw new bk.BackupError("shape", `The backup holds ${e.name} twice.`);
      b.files.set(e.name, e.data);
    } else if (e.type === bk.SETTINGS) for (const [k, v] of parseSettings(e.data)) b.settings.set(k, v);
    else if (e.type === bk.PACKAGES) for (const l of dec.decode(e.data).split("\n")) { const w = l.trim().split(/\s+/); if (w.length === 2 && /^[\w.-]+$/.test(w[0])) b.packages.set(w[0], w[1]); }
  }
  return b;
}

export const partOf = (path) => (path === "/etc" || path.startsWith("/etc/") ? "settings" : "files");

// What a restore would do; changes nothing. Each change: {part, what, path, source, size, why}, `what` one
// of new, changed, same, refused.
export async function plan(link, b, { onFile = () => {} } = {}) {
  const was = b.info.device || "", now = link.hello.id || "";
  const p = { changes: [], sameDevice: !!was && was === now, notes: [], dirs: b.dirs.filter(placeOk).sort() };
  const add = (part, what, path, size = 0, why = "") => p.changes.push({ part, what, path, size, why });
  for (const path of [...b.files.keys()].sort()) {
    const data = b.files.get(path), part = partOf(path);
    if (!placeOk(path) || isMessageFile(data)) { add(part, "refused", path, data.length, "a restore may not write there"); continue; }
    onFile(path);
    const st = await link.stat(path);
    if (st && isDir(st)) { add(part, "refused", path, data.length, "there is a folder of that name"); continue; }
    let what = st ? "changed" : "new";
    if (st && st.size === data.length && (await sha256hex(await link.get(path))) === (await sha256hex(data))) what = "same";
    add(part, what, path, data.length);
  }
  const have = parseSettings(await link.get(REGISTRY));
  for (const k of [...b.settings.keys()].sort()) {
    const v = b.settings.get(k), kind = settingKind(k, v);
    if (kind === "never") add("settings", "refused", k, 0, "a restore may not change it");
    else if (kind === "same" && !p.sameDevice) add("settings", "refused", k, 0, "it belongs to the other device's board");
    else add("settings", have.get(k) === v ? "same" : have.has(k) ? "changed" : "new", k);
  }
  const pk = await installed(link);
  for (const n of [...b.packages.keys()].sort()) add("packages", pk.has(n) ? "same" : "new", n);
  if (!p.sameDevice) p.notes.push(was && now ? "This backup is from another device." : "It cannot be told whether this backup is from this device.");
  const users = new Set((await link.ls("/home")).filter(isDir).map((e) => e.name));
  for (const u of new Set(p.changes.filter((c) => c.what !== "refused" && /^\/home\/[^/]+\//.test(c.path)).map((c) => c.path.split("/")[2]))) {
    if (!users.has(u)) p.notes.push(`There is no account ${u} on this device; its files would be there, and nobody's.`);
  }
  return p;
}

// By bytes, "/" the lowest: the order the device wants.
function byPath(a, b) {
  const x = enc.encode(a), y = enc.encode(b);
  for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i] === 47 ? -1 : y[i] === 47 ? 1 : x[i] - y[i];
  return x.length - y.length;
}

export async function planText(b, changes, dirs) {
  const staged = [], lines = ["rpc-restore 1"];
  const todo = changes.filter((c) => c.what === "new" || c.what === "changed");
  const sets = new Map(todo.filter((c) => c.part === "settings" && !c.path.startsWith("/")).map((c) => [c.path, b.settings.get(c.path)]));
  if (sets.size) {
    const data = settingsText(sets);
    if (data.length > SETTINGS_MAX) throw new RpcError("The backup holds more settings than the device takes.");
    staged.push([1, data, "settings"]);
    lines.push(`s 1 ${data.length} ${await sha256hex(data)}`);
  }
  const files = new Set(todo.filter((c) => c.path.startsWith("/")).map((c) => c.path));
  for (const path of [...new Set([...files, ...dirs])].sort(byPath)) {
    if (!files.has(path)) { lines.push("d " + path); continue; }
    const data = b.files.get(path), no = staged.length + 1;
    staged.push([no, data, path]);
    lines.push(`f ${no} ${data.length} ${await sha256hex(data)} ${path}`);
  }
  lines.push(`end ${lines.length - 1}`);
  return { staged, text: enc.encode(lines.join("\n") + "\n") };
}

// Put `changes` (some or all of a plan's) back. The device checks it all and takes it over in one step while
// it restarts; whatever goes wrong before that leaves it as it was. Resolves to {files, settings}, or null
// when there was nothing to do.
export async function apply(link, b, changes, dirs, { onStep = () => {} } = {}) {
  if (!canRestore(link)) throw new RpcError(whyNoRestore(link) + " Nothing was changed.");
  const { staged, text } = await planText(b, changes, dirs);
  if (!staged.length) {
    let all = true;
    for (const d of dirs) { const st = await link.stat(d); if (!st || !isDir(st)) all = false; }
    if (all) return null;
  }
  const req = async (what) => (await link._withSudo(() => link.request("RESTORE " + what, 60000))).final.kv();
  const need = staged.reduce((a, [, d]) => a + d.length, 0) + text.length + 4096 * (Math.floor(staged.length / 8) + 1) + SPARE;
  const free = Number((await req("begin")).free || 0);
  try {
    if (free < need) throw new RpcError(`There is not enough room on the device: ${Math.ceil(need / 1024)} KB are needed while it is put back, ${Math.floor(free / 1024)} KB are free. Nothing was changed.`);
    for (const [no, data, label] of staged) { onStep(label, no, staged.length); await link.put(data, `/os/restore/${no}`); }
    await link.put(text, "/os/restore/plan");
    onStep("the device checks it", staged.length, staged.length);
    await req("check");
  } catch (e) {
    try { await link.request("RESTORE drop", 5000); } catch (x) { /* gone: the device sweeps it away by itself */ }
    throw e;
  }
  const r = await req("commit");
  return { files: Number(r.files || 0), settings: Number(r.settings || 0) };
}
