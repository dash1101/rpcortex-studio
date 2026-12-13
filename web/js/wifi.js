// Wi-Fi: a board's link mode over SSH (LINK.md "Over SSH"), in the desktop app.
//
// A browser cannot open an SSH connection, so this works only inside the app,
// which makes the connection itself (desktop/src-tauri/src/ssh.rs) and hands the
// bytes to this page. The line below has the same shape as SerialLine and BleLine
// (read, write, setSink, discard, close, info, onLost), so link.js runs over it
// unchanged; link mode is already running when it opens (adoptRemoteLink).
//
// Pairing happens once, the way the phone app does it: this computer's public key
// goes into the account's ~/.ssh/authorized_keys, and the board's address, port and
// SSH host key fingerprint are kept by the app. The private key never comes to the
// page. It can happen over the cable, or over the network for a board found there
// (scanBoards): the app opens that one with the account's password, only if it shows
// the host key the person checked, and the same pairing runs over that session.

import { RpcError, stripAnsi, adoptRemoteLink } from "./link.js";

const tauri = () => (typeof window !== "undefined" && window.__TAURI__ && window.__TAURI__.core) || null;

/** Wi-Fi needs the desktop app: only it can open an SSH connection. */
export function wifiSupported() { return !!tauri(); }

// --- the paired boards, kept by the app -----------------------------------------------

/** { name, host, port, user, fingerprint, board } for each paired board. */
export async function wifiBoards(core = tauri()) {
  if (!core) return [];
  try { return (await core.invoke("ssh_boards")) || []; } catch (e) { return []; }
}
export const wifiRemember = (board, core = tauri()) => core.invoke("ssh_remember", { board });
export const wifiForget = (b, core = tauri()) => core.invoke("ssh_forget", { fingerprint: b.fingerprint, user: b.user });
/** This computer's public key, as an authorized_keys line (made the first time). */
export const wifiKey = (core = tauri()) => core.invoke("ssh_key");

/**
 * Boards on this computer's networks: [{host, port, version, fingerprint, paired}],
 * `paired` being this computer's pairings with the same host key. The app connects
 * to port 22 on every address of its own IPv4 networks; a browser cannot.
 */
export async function scanBoards(core = tauri()) {
  if (!core) throw new RpcError("Finding boards on the network needs RPC Studio for the desktop: a browser cannot open a connection to them.");
  try { return (await core.invoke("ssh_scan")) || []; } catch (e) { throw new RpcError(String((e && e.message) || e)); }
}

// --- an address typed by hand ----------------------------------------------------------
// The same rules as the app's check_target (desktop/src-tauri/src/scan.rs), which
// checks again: a typo is caught here before anything is sent.

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

/** The default SSH port of a board (`ssh server status` says it when it differs). */
export const SSH_PORT = 22;

/**
 * The address and port as typed in two boxes, checked and put in plain form: the
 * brackets off an IPv6 address, no trailing dot, lower case, and 22 when no port is
 * typed. Throws an RpcError saying what is wrong. A tailnet address (100.64.0.0/10)
 * is an ordinary IPv4 one here.
 */
export function parseAddress(hostText, portText) {
  let h = String(hostText == null ? "" : hostText).trim();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h) throw new RpcError("Type the board's address: an IP address (a tailnet one starts with 100.) or a name.");
  if (h.includes("://") || h.includes("/") || h.includes("@")) {
    throw new RpcError("Type the address only, with no account, scheme or path: the account is asked for when pairing.");
  }
  const t = String(portText == null ? "" : portText).trim();
  let port = SSH_PORT;
  if (t !== "") {
    port = /^\d{1,6}$/.test(t) ? parseInt(t, 10) : 0;
    if (port < 1 || port > 65535) throw new RpcError("The port is a number from 1 to 65535 (22 is the board's usual one).");
  }
  if (h.includes(":")) {
    // An IPv6 address, as the URL parser reads one (it knows every form).
    let v6 = /^[0-9a-f:.]+$/i.test(h);
    if (v6) { try { new URL(`http://[${h}]/`); } catch (e) { v6 = false; } }
    if (!v6) throw new RpcError("Type the port in the Port box, not after the address.");
    return { host: h.toLowerCase(), port };
  }
  h = h.replace(/\.$/, "").toLowerCase();
  if (/^[\d.]+$/.test(h)) {
    const m = IPV4.exec(h);
    if (!m || m.slice(1).some((n) => parseInt(n, 10) > 255)) {
      throw new RpcError(`${h} is not an IP address (four numbers from 0 to 255, like 100.101.102.103).`);
    }
    return { host: m.slice(1).map((n) => String(parseInt(n, 10))).join("."), port };
  }
  if (!h || h.length > 253 || !h.split(".").every((l) => LABEL.test(l))) {
    throw new RpcError(`${hostText.trim()} is not an address or a name a computer could look up.`);
  }
  return { host: h, port };
}

/** Whether `host` is a tailnet address (Tailscale's 100.64.0.0/10). */
export function isTailnetAddress(host) {
  const m = IPV4.exec(String(host || ""));
  return !!m && parseInt(m[1], 10) === 100 && parseInt(m[2], 10) >= 64 && parseInt(m[2], 10) <= 127;
}

/**
 * Whether a paired board's address follows a network scan. A scan sees a board at
 * its address on this network and moves its pairing there. A board paired at a name,
 * a tailnet address or an IPv6 one was put there by hand, and stays: the LAN address
 * is no good from the other side of the world.
 */
export function followsScan(board) {
  const m = IPV4.exec(String((board && board.host) || ""));
  return !!m && !isTailnetAddress(board.host);
}

/**
 * "Add by address": look at the board at an address typed by hand, the way a scan
 * looks at each address, and get what a scan gives ({host, port, version,
 * fingerprint, paired}) for the same pairing. Needs the app: a browser cannot open a
 * connection to a board's SSH server.
 */
export async function probeAddress(hostText, portText, core = tauri()) {
  const { host, port } = parseAddress(hostText, portText);
  if (!core) throw new RpcError("Adding a board by its address needs RPC Studio for the desktop: a browser cannot open a connection to it.");
  try { return await core.invoke("ssh_probe", { host, port }); } catch (e) { throw new RpcError(String((e && e.message) || e)); }
}

/** "SHA256:pvg0...m60" for a list; the whole one is shown wherever it is checked. */
export function shortFingerprint(fp) {
  if (!fp) return "";
  const b = fp.replace(/^SHA256:/, "");
  return b.length > 12 ? `SHA256:${b.slice(0, 6)}…${b.slice(-4)}` : fp;
}

// --- what the board says ------------------------------------------------------------

/** `wifi status`: the board's address on its network, or null when it has none. */
export function parseWifiAddress(text) {
  const m = /Address:\s*(\d+\.\d+\.\d+\.\d+)/.exec(stripAnsi(text));
  return m && m[1] !== "0.0.0.0" ? m[1] : null;
}

/** `ssh server status`: { on, port }. */
export function parseSshStatus(text) {
  const t = stripAnsi(text);
  const m = /port (\d+)/.exec(t);
  return { on: /Server on/.test(t), port: m ? parseInt(m[1], 10) : 22 };
}

/** `ssh server fingerprint` (or status): the host key's SHA256:... form. */
export function parseFingerprint(text) {
  const m = /SHA256:[A-Za-z0-9+/]{43}/.exec(stripAnsi(text));
  return m ? m[0] : null;
}

/** `sysinfo`: the board's name (its Device ID, the host part of its prompt). */
export function parseDeviceId(text) {
  const m = /^\s*Device ID\s*:\s*(.+?)\s*$/m.exec(stripAnsi(text));
  return m ? m[1] : null;
}

// Boards with no radio. Not `bridge=1` in HELLO: Wi-Fi images say that too since
// v2.0.747 (LINK.md), and use the bridge only while Wi-Fi is not joined.
const NO_RADIO = new Set(["pico", "pico2"]);

/** Whether this board can be reached over Wi-Fi at all, from its HELLO: a radio
 *  of its own and firmware that runs link mode over SSH (v2.0.700). A board this
 *  does not know is let try; pairing says plainly if it has no Wi-Fi. */
export function wifiCapable(hello) {
  if (!hello) return { ok: false, why: "Not connected." };
  if (NO_RADIO.has(hello.board)) return { ok: false, why: "This board has no Wi-Fi of its own, so it connects over the cable only." };
  const build = parseInt(hello.build || "", 10);
  if (build && build < 700) return { ok: false, why: "This firmware is too old to be reached over Wi-Fi: v2.0.700 and later run link mode over SSH. Update it on the Firmware tab first." };
  return { ok: true, why: "" };
}

// authorized_keys lines compare by their key (the second field), not the comment.
const keyOf = (line) => (line.trim().split(/\s+/)[1] || "");

/** `have` with `line` added, unless the same key is there already (then unchanged). */
export function addKeyLine(have, line) {
  const k = keyOf(line);
  if (!k) throw new RpcError("This computer's SSH key is malformed.");
  if (have.split("\n").some((l) => keyOf(l) === k)) return have;
  return (have === "" || have.endsWith("\n") ? have : have + "\n") + line.trim() + "\n";
}

/** `have` without `line`'s key; null when it was not there. */
export function removeKeyLine(have, line) {
  const k = keyOf(line);
  const lines = have.split("\n").filter((l) => l.trim());
  const kept = lines.filter((l) => keyOf(l) !== k);
  if (kept.length === lines.length) return null;
  return kept.length ? kept.join("\n") + "\n" : "";
}

const dec = new TextDecoder();
const enc = new TextEncoder();

/**
 * Pair over a cable link: put `publicKey` in the signed-in account's
 * authorized_keys (once), and read the board's SSH host key fingerprint, address
 * and port. Switches the SSH server on if it is off (that needs sudo, which the
 * link asks for). Returns the board as the app keeps it.
 */
export async function pairWifi(link, publicKey, { say = () => {}, host: reached = null, port: reachedPort = null } = {}) {
  const h = link.hello || {};
  const user = h.user;
  if (!user) throw new RpcError("The board did not say which account is signed in.");
  const can = wifiCapable(h);
  if (!can.ok) throw new RpcError(can.why);

  // Over the network the address is the one it was reached at.
  say("Asking the board for its address...");
  const host = reached || parseWifiAddress((await link.exec("wifi status")).text);
  if (!host) throw new RpcError("The board is not on Wi-Fi. Join a network on it first ('wifi connect'), then pair. A board with no radio connects over the cable only.");

  let status = parseSshStatus((await link.exec("ssh server status")).text);
  if (!status.on) {
    say("Switching its SSH server on...");
    const r = await link.exec(link.sudoLine ? link.sudoLine("ssh server on") : "sudo ssh server on");
    if (r.rc !== 0) throw new RpcError(r.text.trim() || "The board's SSH server did not start.");
    status = parseSshStatus((await link.exec("ssh server status")).text);
    if (!status.on) throw new RpcError("The board's SSH server did not start.");
  }
  const fingerprint = parseFingerprint((await link.exec("ssh server fingerprint")).text);
  if (!fingerprint) throw new RpcError("The board did not give its SSH key's fingerprint.");

  say("Giving it this computer's key...");
  const dir = `/home/${user}/.ssh`;
  const file = `${dir}/authorized_keys`;
  const st = await link.stat(dir);
  if (!st) {
    if (!(await link.stat(`/home/${user}`))) {
      const r = await link.exec(`mkdir /home/${user}`);
      if (r.rc !== 0) throw new RpcError(r.text.trim() || `Could not make /home/${user}.`);
    }
    const r = await link.exec(`mkdir ${dir}`);
    if (r.rc !== 0) throw new RpcError(r.text.trim() || `Could not make ${dir}.`);
  } else if (st.type !== "d" && st.type !== "dir") {
    throw new RpcError(`${dir} is a file, not a folder.`);
  }
  const have = (await link.stat(file)) ? dec.decode(await link.get(file)) : "";
  const next = addKeyLine(have, publicKey);
  if (next !== have) await link.put(enc.encode(next), file);

  const name = parseDeviceId((await link.exec("sysinfo")).text) || h.board || host;
  return { name, host, port: reachedPort || status.port, user, fingerprint, board: h.board || "" };
}

/**
 * Pair a board found on the network, with no cable: sign in with the account's
 * password, only to the host key `found.fingerprint` (which the person checked on
 * the board), put this computer's key in that account's authorized_keys over that
 * session, and close it. Returns the board for wifiRemember; connect with the key
 * after. `core` and `publicKey` are the app's (tests give their own).
 */
export async function pairOverNetwork(found, { user, password }, { say = () => {}, core = tauri(), publicKey = null, onNoise } = {}) {
  if (!found || !found.fingerprint) throw new RpcError("The board's host key was not seen, so there is nothing to check it against. Find boards again.");
  if (!user) throw new RpcError("Type the account to pair as.");
  if (!password) throw new RpcError("Type the account's password: an account with no password cannot sign in over the network.");
  const key = publicKey || await wifiKey(core);
  say(`Signing in to ${found.host} as ${user}...`);
  const line = new SshLine({ name: found.host, host: found.host, port: found.port || 22, user, fingerprint: found.fingerprint }, core);
  await line.openWithPassword(password);
  let b;
  try {
    const link = await adoptRemoteLink(line, { onNoise });
    b = await pairWifi(link, key, { say, host: found.host, port: found.port || 22 });
    if (b.fingerprint !== found.fingerprint) {
      throw new RpcError(`The board says its host key is ${b.fingerprint}, not the ${found.fingerprint} that was checked. Nothing is kept: find boards again.`);
    }
    try { await link.bye(); } catch (e) { /* closing anyway */ }
  } finally {
    await line.close();
  }
  return b;
}

/** Take `publicKey` out of the account's authorized_keys again. True if it was there. */
export async function unpairWifi(link, publicKey) {
  const user = link.hello && link.hello.user;
  if (!user) return false;
  const file = `/home/${user}/.ssh/authorized_keys`;
  if (!(await link.stat(file))) return false;
  const next = removeKeyLine(dec.decode(await link.get(file)), publicKey);
  if (next === null) return false;
  await link.put(enc.encode(next), file);
  return true;
}

// --- the line -------------------------------------------------------------------------

export class SshLine {
  constructor(board, core = tauri()) {
    this.board = board;
    this.core = core;
    this.id = null;
    this.queue = [];
    this.waiters = [];
    this.sink = null;
    this.closed = true;
    this.closing = false;
    this.why = null;
    this.onLost = null;
    this.lastWrite = Date.now();
  }

  /** Connect to the paired board, by its pinned host key and account. */
  open() {
    return this._open("ssh_open", { fingerprint: this.board.fingerprint, user: this.board.user });
  }

  /** Pairing over the network: the account's password, to the checked host key only. */
  openWithPassword(password) {
    const b = this.board;
    return this._open("ssh_open_password", { host: b.host, port: b.port || 22, user: b.user, password, fingerprint: b.fingerprint });
  }

  async _open(cmd, args) {
    const { Channel } = this.core;
    const data = new Channel();
    const state = new Channel();
    data.onmessage = (buf) => this._push(new Uint8Array(buf));
    // The app says the board ended the session (restarted, left the network, or
    // would not run link mode, with its words).
    state.onmessage = (why) => this._gone(why);
    try {
      this.id = await this.core.invoke(cmd, { ...args, onData: data, onState: state });
    } catch (e) {
      throw new RpcError(String((e && e.message) || e));
    }
    this.closed = false;
  }

  _push(bytes) {
    if (this.sink) this.sink(bytes);
    else { this.queue.push(bytes); this._wake(); }
  }

  _wake() { const w = this.waiters; this.waiters = []; for (const f of w) f(); }

  _gone(why) {
    if (this.closed) return;
    this.closed = true;
    this.why = why || "The connection to the board ended.";
    this._wake();
    this._release();
    if (!this.closing && this.onLost) this.onLost(new RpcError(this.why));
  }

  // The app's end of it, gone or not: its slot is given back.
  _release() {
    const id = this.id;
    this.id = null;
    if (id !== null) return this.core.invoke("ssh_close", { id }).catch(() => {});
    return Promise.resolve();
  }

  setSink(fn) {
    this.sink = fn;
    if (fn && this.queue.length) { const q = this.queue; this.queue = []; for (const b of q) fn(b); }
  }

  discard() { this.queue = []; }

  async read(ms) {
    if (!this.queue.length && !this.closed) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(t); resolve(); };
        const t = setTimeout(() => { const i = this.waiters.indexOf(done); if (i >= 0) this.waiters.splice(i, 1); resolve(); }, ms);
        this.waiters.push(done);
      });
    }
    if (!this.queue.length) {
      if (this.closed) throw new RpcError(this.why || "the Wi-Fi connection is closed");
      return new Uint8Array(0);
    }
    const q = this.queue; this.queue = [];
    let n = 0; for (const b of q) n += b.length;
    const out = new Uint8Array(n); let o = 0;
    for (const b of q) { out.set(b, o); o += b.length; }
    return out;
  }

  async write(bytes) {
    if (this.closed) throw new RpcError(this.why || "the Wi-Fi connection is closed");
    // 0x03 goes only where link.js sends it, to stop a running EXEC: measured on a
    // Pico 2 W (v2.0.782) over SSH, that ends the command (OK rc=1) and link mode
    // carries on. Outside a command it would end link mode, and link.js never sends it then.
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    try {
      await this.core.invoke("ssh_write", b, { headers: { "x-conn": String(this.id) } });
    } catch (e) {
      throw new RpcError(String((e && e.message) || e));
    }
    this.lastWrite = Date.now();
  }

  async close() {
    this.closing = true;
    this.closed = true;
    this._wake();
    await this._release();
  }

  info() { return { ssh: true, name: this.board.name || this.board.host }; }
}
