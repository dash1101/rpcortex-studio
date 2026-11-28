// A line to a board over the Bluetooth link (LINK.md "Over Bluetooth"): Web
// Bluetooth for the radio, blechan.js for the secure channel, and the same shape as
// SerialLine (read, write, setSink, discard, close, info, onLost) so link.js runs
// over it unchanged. Link mode is already running when it opens (adoptRemoteLink).

import { HostChannel, Reader, hexToBytes, T, REFUSED_WHY, PLAIN_MAX } from "./blechan.js";
import { RpcError } from "./link.js";

export const BLE_SERVICE = "de82d80e-6aa8-4de2-96bf-e3bf1102fae3";
const RX = "322d5cd6-5868-40e0-9a90-46c1c04b9ba1";
const TX = "89328886-14ca-4517-b446-eb33f03fa12b";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function bleSupported(bt = globalThis.navigator && navigator.bluetooth) { return !!bt; }

export class BleLine {
  constructor(device) {
    this.device = device;
    this.queue = [];
    this.waiters = [];
    this.msgs = [];
    this.sink = null;
    this.closed = true;
    this.closing = false;
    this.onLost = null;
    this.reader = new Reader();
    this.inChain = Promise.resolve();
    this.outChain = Promise.resolve();
    this.piece = 180;                  // bytes per GATT write: fits any MTU of 183 or more
    this.lastWrite = Date.now();
  }

  /** Ask the browser for the board (its chooser lists boards with the link on), connect, handshake. */
  static async connect(bluetooth, cred) {
    const device = await bluetooth.requestDevice({ filters: [{ services: [BLE_SERVICE] }] });
    const line = new BleLine(device);
    await line.open(cred);
    return line;
  }

  async open(cred) {
    const d = this.device;
    d.addEventListener("gattserverdisconnected", () => this._gone(new RpcError("The Bluetooth connection ended.")));
    let server = null, last = null;
    // Setting up a connection fails now and then on a busy radio; a retry is the
    // normal answer (it was 1 in 4 on a computer whose adapter was also scanning).
    for (let i = 0; i < 4 && !server; i++) {
      try { server = await d.gatt.connect(); } catch (e) { last = e; await sleep(400 * (i + 1)); }
    }
    if (!server) throw new RpcError(`Could not connect to ${d.name || "the board"} over Bluetooth (${(last && last.message) || "no answer"}). Bring it closer and try again.`);
    let svc;
    try { svc = await server.getPrimaryService(BLE_SERVICE); } catch (e) {
      throw new RpcError("That device does not offer the RPCortex Bluetooth link. Is it on ('sudo bt link on')?");
    }
    this.rx = await svc.getCharacteristic(RX);
    this.tx = await svc.getCharacteristic(TX);
    this.tx.addEventListener("characteristicvaluechanged", (e) => {
      const v = e.target.value;
      this._notified(new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice());
    });
    await this.tx.startNotifications();
    this.closed = false;

    this.ch = await HostChannel.start({ id: hexToBytes(cred.id), secret: cred.key });
    await this._send(this.ch.hello());
    const a = await this._nextMsg(12000);
    if (!a) { await this.close(); throw new RpcError("The board did not answer the Bluetooth handshake."); }
    if (a.type === T.REFUSED) { await this.close(); throw new RpcError(REFUSED_WHY[a.body[0]] || "The board refused this connection."); }
    if (a.type !== T.ACCEPT) { await this.close(); throw new RpcError("The board answered the handshake with something else."); }
    let fin;
    try { fin = await this.ch.accept(a.body); } catch (e) { await this.close(); throw new RpcError(e.message); }
    await this._send(fin);
    // Records that arrived with the handshake's last message are the session's.
    for (const m of this.msgs.splice(0)) this._handle(m);
  }

  _notified(bytes) {
    this.reader.push(bytes);
    let m;
    try {
      while ((m = this.reader.next())) {
        if (!this.ch || !this.ch.open) { this.msgs.push(m); this._wake(); }
        else this._handle(m);
      }
    } catch (e) { this._fail(e); }
  }

  _handle(m) {
    if (m.type !== T.DATA) { this._fail(new RpcError("The board ended the session.")); return; }
    // In order: each record's counter is the one after the last.
    this.inChain = this.inChain.then(async () => {
      if (this.closed) return;
      try { this._push(await this.ch.openData(m.body)); } catch (e) { this._fail(new RpcError(e.message)); }
    });
  }

  _push(bytes) {
    if (this.sink) this.sink(bytes);
    else { this.queue.push(bytes); this._wake(); }
  }

  _wake() { const w = this.waiters; this.waiters = []; for (const f of w) f(); }

  async _nextMsg(ms) {
    const until = Date.now() + ms;
    while (!this.msgs.length && !this.closed && Date.now() < until) {
      await new Promise((r) => { this.waiters.push(r); setTimeout(r, Math.min(200, until - Date.now())); });
    }
    return this.msgs.shift() || null;
  }

  // Whole messages out, a GATT write at a time, in order.
  _send(msg) {
    const run = this.outChain.then(async () => {
      for (let i = 0; i < msg.length;) {
        const part = msg.slice(i, i + this.piece);
        try {
          if (this.rx.writeValueWithoutResponse) await this.rx.writeValueWithoutResponse(part);
          else await this.rx.writeValue(part);
          i += part.length;
        } catch (e) {
          if (this.piece > 20) { this.piece = 20; continue; }      // a small MTU: the smallest pieces
          throw e;
        }
      }
      this.lastWrite = Date.now();
    });
    this.outChain = run.catch(() => {});
    return run;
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
      if (this.closed) throw new RpcError("the Bluetooth connection is closed");
      return new Uint8Array(0);
    }
    const q = this.queue; this.queue = [];
    let n = 0; for (const b of q) n += b.length;
    const out = new Uint8Array(n); let o = 0;
    for (const b of q) { out.set(b, o); o += b.length; }
    return out;
  }

  async write(bytes) {
    if (this.closed) throw new RpcError("the Bluetooth connection is closed");
    // Never 0x03 here: on this link it is not an interrupt, it ends link mode.
    for (let i = 0; i < bytes.length; i += PLAIN_MAX) {
      const sealed = await this.ch.seal(bytes.slice(i, i + PLAIN_MAX));
      await this._send(sealed);
    }
  }

  _fail(e) {
    if (this.closed) return;
    try { this.device.gatt.disconnect(); } catch (x) { /* gone */ }
    this._gone(e);
  }

  _gone(e) {
    if (this.closed && !this.ch) return;
    const was = !this.closed;
    this.closed = true;
    this._wake();
    if (was && !this.closing && this.onLost) this.onLost(e);
  }

  async close() {
    this.closing = true;
    this.closed = true;
    this._wake();
    try { this.device.gatt.disconnect(); } catch (e) { /* gone */ }
  }

  info() { return { ble: true, name: this.device.name || "RPCortex" }; }
}
