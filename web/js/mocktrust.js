// The pretend device's half of protocol 5 (tests/mocktrust.py's twin, smaller): a restore staged,
// checked and taken over, and trusted computers. press() is the finger on the device; nothing a
// computer sends reaches it. `autoPress` (the demo): the device says yes by itself after so long.
import { sha256hex, b64decode } from "./link.js";
import { placeOk, settingKind, parseSettings } from "./devbackup.js";
import { message, unhex } from "./trust.js";

const STAGE = "/os/restore", dec = new TextDecoder(), enc = new TextEncoder();
const hex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
class No extends Error { constructor(code, why) { super(why); this.code = code; } }

export class MockTrust {
  constructor(dev) {
    this.dev = dev; this.peers = []; this.radiosOn = true; this.autoPress = 0; this.now = () => Date.now(); this.applied = 0;
    this.linkDown();
  }
  linkDown() {
    if (this.why === "on" || this.why === "asked") this.why = "link";
    this.why = this.why || "off"; this.who = this.challenge = this.ask = this.fresh = null; this.pair = "none"; this.tries = 0; this.sends = 0;
  }
  tick() {
    if (this.ask && this.now() - this.ask.at >= 60000) { if (this.ask.what === "pair") this.pair = "late"; else this.why = "late"; this.ask = null; }
    if (this.why === "on" && !this.radiosOn) this.why = "switch";
    if (this.why === "on" && this.now() >= this.until) this.why = "time";
  }
  press(yes = true) {
    this.tick();
    const a = this.ask;
    this.ask = null;
    if (!a) return false;
    if (a.what === "pair") {
      this.pair = yes ? "yes" : "no";
      if (yes) { this.fresh = { id: hex(16), secret: hex(32), name: a.name, since: Math.floor(Date.now() / 1000), messages: false }; this.peers.push(this.fresh); }
    } else if (yes && this.who && this.radiosOn) { this.why = "on"; this.until = this.now() + a.minutes * 60000; this.sends = 0; } else this.why = yes ? "switch" : "no";
    return true;
  }
  question(a) {
    if (this.ask) throw new No("busy", "the device is asking something already");
    this.ask = Object.assign(a, { at: this.now() });
    if (this.autoPress) setTimeout(() => this.press(true), this.autoPress);
  }
  async trust(rest) {
    const w = rest.split(" ");
    if (w[0] === "pair") {
      if (this.peers.length >= 8) throw new No("full", "8 computers are trusted already; remove one on the device");
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      this.question({ what: "pair", name: dec.decode(b64decode(w[1] || "")).slice(0, 32), code });
      this.pair = "wait";
      return ` code=${code} wait=60`;
    }
    if (w[0] === "poll") {
      const s = this.pair, f = this.fresh;
      if (s !== "wait") { this.pair = "none"; this.fresh = null; }
      return s === "yes" ? ` state=yes id=${f.id} secret=${f.secret}` : ` state=${s}`;
    }
    const key = (p) => crypto.subtle.importKey("raw", unhex(p.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    if (w[0] === "hello") {
      this.who = this.challenge = null;
      const p = this.peers.find((x) => x.id === w[1]);
      if (!p) throw new No("trust", "this computer is not trusted here");
      const nonce = hex(16), m = [unhex(p.id), unhex(w[2]), unhex(nonce)];
      this.challenge = { p, m };
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await key(p), message(true, this.dev.deviceSerial, ...m)));
      return ` nonce=${nonce} mac=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    }
    if (w[0] === "prove") {
      const c = this.challenge;
      this.challenge = null;
      if (!c || !(await crypto.subtle.verify("HMAC", await key(c.p), unhex(w[1]), message(false, this.dev.deviceSerial, ...c.m)))) throw new No("trust", "this computer is not trusted here");
      this.who = c.p;
      return ` name=${encodeURIComponent(c.p.name)} since=${c.p.since} messages=${c.p.messages ? 1 : 0}`;
    }
    throw new No("badreq", "TRUST pair|poll|hello|prove");
  }
  radio(rest) {
    const w = rest.split(" ");
    if (w[0] === "ask") {
      if (!this.who) throw new No("trust", "this computer has not shown that it is trusted here");
      if (!this.radiosOn) throw new No("switch", "the radios are switched off on the device");
      if (this.why !== "on") { this.question({ what: "radio", name: this.who.name, minutes: Math.min(60, Number(w[1]) || 15) }); this.why = "asked"; }
    } else if (w[0] === "off") { this.why = "stopped"; if (this.ask && this.ask.what === "radio") this.ask = null; }
    else if (w[0] === "send") {
      if (!this.who || this.why !== "on") throw new No("perm", "sending is not allowed now");
      this.sends++;
      throw new No("unsupported", "this device has no radio driver yet");
    } else if (w[0]) throw new No("badreq", "RADIO [ask <minutes>|off|send ...]");
    return ` radio=${this.why} left=${this.why === "on" ? Math.ceil((this.until - this.now()) / 1000) : 0} sends=${this.sends}`;
  }
  async restore(rest) {
    const d = this.dev, f = d.files, sweep = () => { for (const p of [...f.keys()]) if (p.startsWith(STAGE + "/")) f.delete(p); d.dirs.delete(STAGE); };
    if (!d.admins.has(d.user)) throw new No("perm", "only an admin may restore");
    if (!d.grace) throw new No("sudo", "a restore needs sudo: send AUTH first");
    if (rest === "begin") { sweep(); d.dirs.add(STAGE); return ` free=${Math.max(0, d.capacity - d.used())}`; }
    if (rest === "drop") { sweep(); return ""; }
    if (rest !== "check" && rest !== "commit") throw new No("badreq", "RESTORE begin|check|commit|drop");
    const lines = dec.decode(f.get(STAGE + "/plan") || new Uint8Array(0)).split("\n").slice(0, -1);
    if (lines[0] !== "rpc-restore 1" || lines[lines.length - 1] !== `end ${lines.length - 2}`) throw new No("badreq", "the plan is not one this device can follow");
    const put = [], n = { files: 0, dirs: 0, settings: 0, bytes: 0 };
    let sets = null;
    for (const l of lines.slice(1, -1)) {
      const m = /^(?:d (.+)|f (\d+) (\d+) ([0-9a-f]{64}) (.+)|s (\d+) (\d+) ([0-9a-f]{64}))$/.exec(l);
      if (!m) throw new No("badreq", "the plan is not one this device can follow");
      const path = m[1] || m[5];
      if (path && !placeOk(path)) throw new No("perm", "a restore may not write there: " + path);
      if (m[1]) { n.dirs++; put.push([path, null]); continue; }
      const data = f.get(`${STAGE}/${m[2] || m[6]}`);
      if (!data || data.length !== Number(m[3] || m[7])) throw new No("nofile", "it did not arrive whole: " + (path || "the settings"));
      if ((await sha256hex(data)) !== (m[4] || m[8])) throw new No("digest", "it arrived with other bytes: " + (path || "the settings"));
      n.bytes += data.length;
      if (path) { n.files++; put.push([path, data]); continue; }
      sets = parseSettings(data);
      for (const [k, v] of sets) if (settingKind(k, v) === "never") throw new No("perm", "a setting a restore may not change: " + k);
      n.settings = sets.size;
    }
    if (rest === "commit") {
      sweep();
      for (const [path, data] of put) {
        for (let up = data ? path.slice(0, path.lastIndexOf("/")) : path; up; up = up.slice(0, up.lastIndexOf("/"))) d.dirs.add(up);
        if (data) f.set(path, data);
      }
      const have = parseSettings(f.get("/os/registry.cfg"));
      for (const [k, v] of sets || []) have.set(k, v);
      f.set("/os/registry.cfg", enc.encode([...have].map(([k, v]) => `${k}=${v}\n`).join("")));
      this.applied++;
    }
    return Object.entries(n).map(([k, v]) => ` ${k}=${v}`).join("") + (rest === "commit" ? " restart=1" : "");
  }
  // One request; the frame's text.
  async request(verb, rest) {
    this.tick();
    try {
      if (verb === "RESTORE") return "OK" + await this.restore(rest);
      if (this.dev.board !== "phylax_d2") throw new No("unsupported", "this device keeps no trusted computers");
      return "OK" + (verb === "TRUST" ? await this.trust(rest) : this.radio(rest));
    } catch (e) {
      if (e instanceof No) return `ERR ${e.code} ${e.message}`;
      return "ERR badreq " + verb + " what?";
    }
  }
}
