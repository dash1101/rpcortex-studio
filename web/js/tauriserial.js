// The desktop app's serial ports: the same shape as navigator.serial (requestPort,
// getPorts, connect/disconnect events, and ports with open, readable, writable,
// setSignals, close, getInfo), carried by the app's own commands (desktop/src-tauri)
// instead of Web Serial, which the desktop webviews do not have. serial.js and
// everything above it run unchanged.
//
// The app opens only a path its own port list returned, so the page cannot use
// this to open anything else on the computer.

import { openFailureName } from "./porterror.js";
import { mark } from "./startup.js";

export function tauriPresent() {
  return typeof window !== "undefined" && !!(window.__TAURI__ && window.__TAURI__.core);
}

const core = () => window.__TAURI__.core;

// Linux: install the udev rule that lets the logged in account open the boards'
// serial ports, through the system's password window (desktop/src-tauri/src/access.rs).
// Resolves to a line to show; rejects with what went wrong.
export async function fixSerialAccess() {
  return core().invoke("fix_serial_access");
}

function notFound(msg) { return new DOMException(msg, "NotFoundError"); }

class TauriPort {
  constructor(serial, info) {
    this.serial = serial;
    this.path = info.path;
    this.info = info;
    this.id = null;
    this.readable = null;
    this.writable = null;
  }

  async open({ baudRate = 115200 } = {}) {
    if (this.id !== null) throw new DOMException("The port is already open.", "InvalidStateError");
    const { Channel, invoke } = core();
    let ctl = null;
    let closedByUs = false;
    const data = new Channel();
    const state = new Channel();
    data.onmessage = (buf) => {
      try { ctl.enqueue(new Uint8Array(buf)); } catch (e) { /* cancelled */ }
    };
    // "end" is the app saying the port is gone (unplugged, or the board restarted).
    state.onmessage = (msg) => {
      if (closedByUs) return;
      this.id = null;
      try { ctl.error(new Error(msg || "the device disconnected")); } catch (e) { /* closed */ }
      this.serial.fire("disconnect", this);
    };
    let id;
    try {
      id = await invoke("serial_open", { path: this.path, baud: baudRate, onData: data, onState: state });
    } catch (e) {
      // A port this account may not open is told apart from one another program
      // holds (the page explains a NetworkError as "another program has this port open").
      const s = String(e);
      throw new DOMException(s, openFailureName(s));
    }
    this.id = id;
    this.readable = new ReadableStream({
      start: (c) => { ctl = c; },
      cancel: () => { closedByUs = true; },
    });
    this.writable = new WritableStream({
      write: async (chunk) => {
        if (this.id === null) throw new Error("the port is closed");
        await invoke("serial_write", chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk),
                     { headers: { "x-port": String(this.id) } });
      },
    });
    this._closedByUs = () => { closedByUs = true; };
  }

  async setSignals({ dataTerminalReady, requestToSend } = {}) {
    if (this.id === null) return;
    await core().invoke("serial_signals", {
      id: this.id,
      dtr: dataTerminalReady === undefined ? null : !!dataTerminalReady,
      rts: requestToSend === undefined ? null : !!requestToSend,
    });
  }

  async close() {
    const id = this.id;
    this.id = null;
    if (this._closedByUs) this._closedByUs();
    try { if (this.readable && !this.readable.locked) await this.readable.cancel(); } catch (e) { /* gone */ }
    this.readable = null;
    this.writable = null;
    if (id !== null) await core().invoke("serial_close", { id });
  }

  getInfo() {
    const i = {};
    if (this.info.vid !== null && this.info.vid !== undefined) i.usbVendorId = this.info.vid;
    if (this.info.pid !== null && this.info.pid !== undefined) i.usbProductId = this.info.pid;
    return i;
  }
}

// The chooser a browser draws for requestPort(), drawn by the page.
function choose(ports) {
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "port-picker";
    const h = document.createElement("h2");
    h.textContent = "Choose a device";
    d.append(h);
    const list = document.createElement("div");
    list.className = "port-list";
    if (!ports.length) {
      const p = document.createElement("p");
      p.textContent = "No serial ports found. Plug the board in, or tick \"List every serial port\".";
      list.append(p);
    }
    for (const port of ports) {
      const b = document.createElement("button");
      b.type = "button";
      const name = document.createElement("span");
      name.textContent = port.info.product || "Serial port";
      const where = document.createElement("code");
      where.textContent = port.path + (port.info.serial ? "  " + port.info.serial : "");
      b.append(name, where);
      b.addEventListener("click", () => { d.close(); resolve(port); });
      list.append(b);
    }
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "port-cancel";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => { d.close(); resolve(null); });
    d.append(list, cancel);
    d.addEventListener("close", () => { d.remove(); resolve(null); });
    document.body.append(d);
    d.showModal();
  });
}

export function tauriSerial() {
  const listeners = {};
  let firstScan = false;
  const known = new Map();      // path -> TauriPort, so getPorts() hands back the same objects
  const serial = {
    async _list() {
      if (!firstScan) { firstScan = true; mark("first port scan started"); }
      const infos = await core().invoke("serial_list");
      return infos.map((info) => {
        let p = known.get(info.path);
        if (!p) { p = new TauriPort(serial, info); known.set(info.path, p); } else p.info = info;
        return p;
      });
    },
    async requestPort({ filters = [] } = {}) {
      let ports = await serial._list();
      if (filters.length) {
        ports = ports.filter((p) => filters.some((f) =>
          (f.usbVendorId === undefined || p.info.vid === f.usbVendorId) &&
          (f.usbProductId === undefined || p.info.pid === f.usbProductId)));
      }
      const port = await choose(ports);
      if (!port) throw notFound("No port selected.");
      return port;
    },
    async getPorts() { return serial._list(); },
    addEventListener(k, f) { (listeners[k] = listeners[k] || []).push(f); },
    fire(k, target) { for (const f of listeners[k] || []) f({ target }); },
  };
  // A board that restarts comes back as the same path a moment later: say so, the
  // way Web Serial's "connect" event does, so the page can offer Reconnect.
  let seen = new Set();
  setInterval(async () => {
    let ports;
    try { ports = await serial._list(); } catch (e) { return; }
    const now = new Set(ports.map((p) => p.path));
    for (const p of ports) if (!seen.has(p.path)) serial.fire("connect", p);
    seen = now;
  }, 1500);
  serial._list().then((ps) => { mark("first port scan done"); seen = new Set(ps.map((p) => p.path)); }).catch(() => {});
  return serial;
}
