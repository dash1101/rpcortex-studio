// Demo mode (index.html?demo): a pretend device behind a pretend Web Serial
// port, so the page can be tried, and tested, with no board attached.
//
// The pretend device runs v2.01-beta, so the Firmware tab shows the case of a
// device that needs --force once, and its update and restart can be watched
// end to end. It restarts as a board does: the port drops, and a moment later
// it can be opened again, running what it was updated to.

import { MockDevice } from "./mockdev.js";
import { RELEASES_DEFAULT } from "./updates.js";

const RESTART_MS = 2500;

// What the pretend device fetches for `update check`: the real latest.json
// when the page can reach it, and a stand-in when it cannot.
const FALLBACK = { packages: [{ name: "pico2_w", ver: "2.0.640", desc: "RPCortex v2.0.640-beta Vela II for pico2_w", size: 868604 }] };

class DemoPort {
  constructor(serial) { this.serial = serial; this.dev = null; this.readable = null; this.writable = null; this.downAt = 0; }

  async open({ baudRate }) {
    if (baudRate === 1200) {          // the BOOTSEL reset: the device goes away
      if (this.dev) this.dev.stop();
      this.dev = null;
      return;
    }
    if (this.dev && this.dev.gone) {
      // Still restarting: the browser cannot open it yet.
      if (Date.now() - this.downAt < RESTART_MS) throw new DOMException("Failed to open serial port.", "NetworkError");
      this.dev.revive();
    }
    if (!this.dev) {
      this.dev = sharedDevice();
      // What sudo asks for in the demo; the page says so when it asks.
      this.dev.users.root = "demo";
      this.dev.files.set("/home/root/hello.txt", new TextEncoder().encode("Hello from the demo device.\n"));
      const dev = this.dev;
      const base = new URLSearchParams(location.search).get("releases") || RELEASES_DEFAULT;
      fetch(base + "latest.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null))
        .then((j) => { if (j && Array.isArray(j.packages)) dev.manifest = j; }).catch(() => {});
    }
    const dev = this.dev;
    let ctl = null;
    dev.onReboot = () => {
      this.downAt = Date.now();
      setTimeout(() => { try { ctl.error(new Error("the device disconnected")); } catch (e) { /* closed */ } }, 50);
      setTimeout(() => this.serial.fire("connect", this), RESTART_MS + 100);
    };
    let cancelled = false;
    const from = dev.toHost, to = dev.fromHost;
    this.readable = new ReadableStream({
      start: (c) => { ctl = c; },
      pull: async (c) => {
        let b;
        try { b = await from.take(65536, null); } catch (e) {
          // The device went away. A real port's stream errors then (the
          // device was lost); it never just ends, and serial.js reads an
          // ended one as "open it again".
          try { c.error(new Error("the device disconnected")); } catch (e2) { /* errored */ }
          return;
        }
        // A read still waiting when the port was closed must not keep what
        // the next opening is owed.
        if (cancelled) from.unshift(b); else c.enqueue(b);
      },
      cancel: () => { cancelled = true; },
    });
    this.writable = new WritableStream({ write: (chunk) => to.push(new Uint8Array(chunk)) });
  }

  async setSignals() {}

  async close() {
    try { await this.readable.cancel(); } catch (e) { /* locked or gone */ }
    this.readable = null;
    this.writable = null;
  }

  getInfo() { return { usbVendorId: 0x2e8a, usbProductId: 0x0011 }; }
}

// One pretend board, whichever way the page reaches it (USB or Bluetooth), so a
// browser paired over the cable finds the same board over the air.
let shared = null;
function sharedDevice() {
  if (shared && !shared.gone) return shared;
  // ?demo&login starts it at its login prompt (root's password is demo).
  const login = new URLSearchParams(location.search).has("login");
  // ?demo&d2 is a Phylax D2, which can be asked to trust this computer and says yes by itself.
  const d2 = new URLSearchParams(location.search).has("d2");
  shared = new MockDevice({ noise: 0.03, manifest: FALLBACK, updateDelay: 4000, proto: 5, ble: true, login, board: d2 ? "phylax_d2" : "pico2_w" }).start();
  shared.trust.autoPress = 4000;
  return shared;
}

export function demoSerial() {
  const listeners = {};
  const serial = {
    requestPort: async () => port,
    getPorts: async () => [port],
    addEventListener: (k, f) => { (listeners[k] = listeners[k] || []).push(f); },
    fire: (k, target) => { for (const f of listeners[k] || []) f({ target }); },
  };
  const port = new DemoPort(serial);
  return serial;
}

// --- the pretend board over Bluetooth ---------------------------------------------
//
// navigator.bluetooth's shape, as far as bleline.js uses it, in front of the same
// pretend board. The board's half of the channel (LINK.md "Over Bluetooth") is
// worked out here from the spec on WebCrypto, apart from blechan.js, so a demo
// session checks the page's half against a second implementation.

const BLE_SVC = "de82d80e-6aa8-4de2-96bf-e3bf1102fae3";
const BLE_RX = "322d5cd6-5868-40e0-9a90-46c1c04b9ba1";
const BLE_TX = "89328886-14ca-4517-b446-eb33f03fa12b";
const subtle = globalThis.crypto.subtle;
const enc8 = new TextEncoder();
const cat = (...p) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const H = async (...p) => new Uint8Array(await subtle.digest("SHA-256", cat(...p)));
const HM = async (k, d) => new Uint8Array(await subtle.sign("HMAC", await subtle.importKey("raw", k, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), d));
const EX = async (prk, label, th, n) => (await HM(prk, cat(enc8.encode(label), th, new Uint8Array([1])))).slice(0, n);
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

class DemoBoard {
  constructor(device) { this.device = device; this.buf = new Uint8Array(0); this.state = "hello"; this.nIn = 0n; this.nOut = 0n; this.chain = Promise.resolve(); }

  receive(bytes) {
    this.buf = cat(this.buf, bytes);
    while (this.buf.length >= 3) {
      const len = (this.buf[1] << 8) | this.buf[2];
      if (this.buf.length < 3 + len) break;
      const type = this.buf[0], body = this.buf.slice(3, 3 + len);
      this.buf = this.buf.slice(3 + len);
      this.chain = this.chain.then(() => this.message(type, body)).catch(() => this.device._drop());
    }
  }

  send(type, body) { this.device._notify(cat(new Uint8Array([type, body.length >> 8, body.length & 0xff]), body)); }

  nonce(iv, n) { const o = iv.slice(); for (let i = 0; i < 8; i++) o[4 + i] ^= Number((n >> BigInt(56 - 8 * i)) & 0xffn); return o; }

  async message(type, body) {
    if (this.state === "hello" && type === 1 && body.length === 114) {
      const dev = sharedDevice();
      const id = Array.from(body.slice(1, 17), (b) => b.toString(16).padStart(2, "0")).join("");
      const cred = dev.bleCreds.find((c) => c.id === id);
      if (!cred) { this.send(0x7f, new Uint8Array([1])); setTimeout(() => this.device._drop(), 100); return; }
      const pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
      const pub = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
      const nonce = globalThis.crypto.getRandomValues(new Uint8Array(32));
      const peer = await subtle.importKey("raw", body.slice(17, 82), { name: "ECDH", namedCurve: "P-256" }, false, []);
      const dh = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: peer }, pair.privateKey, 256));
      this.prk = await HM(unhex(cred.secret), dh);
      const th1 = await H(enc8.encode("RPCortex BLE link v1"), body, pub, nonce);
      const macB = await HM(await EX(this.prk, "board finished", th1, 32), th1);
      this.th2 = await H(th1, macB);
      this.cred = cred;
      this.state = "finish";
      this.send(2, cat(pub, nonce, macB));
    } else if (this.state === "finish" && type === 3 && body.length === 32) {
      const want = await HM(await EX(this.prk, "host finished", this.th2, 32), this.th2);
      if (want.some((b, i) => b !== body[i])) { this.send(0x7f, new Uint8Array([1])); setTimeout(() => this.device._drop(), 100); return; }
      const th3 = await H(this.th2, body);
      const key = async (l) => subtle.importKey("raw", await EX(this.prk, l, th3, 32), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
      this.kIn = await key("host to board key"); this.ivIn = await EX(this.prk, "host to board iv", th3, 12);
      this.kOut = await key("board to host key"); this.ivOut = await EX(this.prk, "board to host iv", th3, 12);
      this.state = "open";
      this.startSession();
    } else if (this.state === "open" && type === 4) {
      const hdr = new Uint8Array([4, body.length >> 8, body.length & 0xff]);
      const pt = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: this.nonce(this.ivIn, this.nIn), additionalData: hdr, tagLength: 128 }, this.kIn, body));
      this.nIn++;
      if (pt.includes(3)) throw new Error("0x03 over the Bluetooth link ends it");
      this.dev.fromHost.push(pt);
    } else {
      throw new Error("out of turn");
    }
  }

  async seal(pt) {
    const hdr = new Uint8Array([4, (pt.length + 16) >> 8, (pt.length + 16) & 0xff]);
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: this.nonce(this.ivOut, this.nOut), additionalData: hdr, tagLength: 128 }, this.kOut, pt));
    this.nOut++;
    return cat(hdr, ct);
  }

  // Link mode on the pretend board, as the session task runs it: started at once,
  // as the paired account.
  async startSession() {
    const dev = this.dev = sharedDevice();
    dev.overBle = true;
    dev.user = this.cred.user;
    dev.fromHost.push(enc8.encode("link\r"));
    this.running = true;
    while (this.running) {
      let b;
      try { b = await dev.toHost.take(1024, 500); } catch (e) { break; }
      if (!this.running) { if (b && b.length) dev.toHost.unshift(b); break; }
      if (b && b.length) this.device._notify(await this.seal(b));
    }
  }

  stop() {
    this.running = false;
    if (this.dev) { this.dev.overBle = false; if (this.dev.inLink) this.dev.fromHost.push(enc8.encode("BYE\n")); }
  }
}

class DemoChar extends EventTarget {
  constructor(device, uuid) { super(); this.device = device; this.uuid = uuid; this.value = null; }
  async startNotifications() { this.notifying = true; return this; }
  async writeValueWithoutResponse(v) {
    if (!this.device.gatt.connected) throw new DOMException("GATT Server is disconnected.", "NetworkError");
    const b = new Uint8Array(v.buffer ? v.buffer.slice(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength) : v);
    if (b.length > 244) throw new DOMException("Value too long.", "NotSupportedError");
    await pause(2);
    this.device.board.receive(b);
  }
}

class DemoBleDevice extends EventTarget {
  constructor() {
    super();
    this.name = "RPC vela";
    this.rx = new DemoChar(this, BLE_RX);
    this.tx = new DemoChar(this, BLE_TX);
    const svc = { getCharacteristic: async (u) => (u === BLE_RX ? this.rx : u === BLE_TX ? this.tx : Promise.reject(new DOMException("No characteristic", "NotFoundError"))) };
    const server = { getPrimaryService: async (u) => { if (u !== BLE_SVC) throw new DOMException("No service", "NotFoundError"); return svc; } };
    this.gatt = {
      connected: false,
      connect: async () => { await pause(200); this.gatt.connected = true; this.board = new DemoBoard(this); return server; },
      disconnect: () => this._drop(),
    };
  }
  _notify(bytes) {
    if (!this.gatt.connected || !this.tx.notifying) return;
    for (let i = 0; i < bytes.length; i += 244) {
      const part = bytes.slice(i, i + 244);
      this.tx.value = new DataView(part.buffer, part.byteOffset, part.byteLength);
      this.tx.dispatchEvent(new Event("characteristicvaluechanged"));
    }
  }
  _drop() {
    if (!this.gatt.connected) return;
    this.gatt.connected = false;
    if (this.board) this.board.stop();
    this.dispatchEvent(new Event("gattserverdisconnected"));
  }
}

export function demoBluetooth() {
  return { requestDevice: async () => { await pause(300); return new DemoBleDevice(); } };
}
