// The Bluetooth link end to end, against a real board, from Linux: the same
// js/blechan.js the browser uses for the channel, and BlueZ (through its own
// D-Bus interface, with the system's gdbus and busctl) for the radio. Not one of
// the *.test.js files: it needs a board with the link on, a credential for it, and
// a Bluetooth adapter.
//
//   deno run --allow-run=gdbus,busctl,bluetoothctl --allow-read --allow-env=BLE_E2E_USER web/test/ble-e2e.js <AA:BB:CC:DD:EE:FF> <cred.json>
//
// BLE_E2E_USER names the account the credential was paired as (dash when unset).
//
// cred.json is {"id": hex, "secret": hex}, as BTPAIR gave them (LINK.md). It checks:
// a wrong secret is refused (REFUSED 1) and the board sends nothing else; the
// handshake with the right one; link mode's HELLO; EXEC ver; PING; a 2 KB command
// output across several records; BYE; and that a record changed in flight ends the
// connection.

import { HostChannel, Reader, importSecret, hexToBytes, T } from "../js/blechan.js";

const [mac, credPath] = Deno.args;
if (!mac || !credPath) { console.error("usage: ble-e2e.js <address> <cred.json>"); Deno.exit(2); }
const cred = JSON.parse(await Deno.readTextFile(credPath));
const dev = "/org/bluez/hci0/dev_" + mac.toUpperCase().replace(/:/g, "_");
const SVC = "de82d80e-6aa8-4de2-96bf-e3bf1102fae3";
const RX = "322d5cd6-5868-40e0-9a90-46c1c04b9ba1";
const TX = "89328886-14ca-4517-b446-eb33f03fa12b";
const dec = new TextDecoder(), enc = new TextEncoder();
let passed = 0, failed = 0;
const check = (c, what) => { if (c) { passed++; console.log("  ok   " + what); } else { failed++; console.log("  FAIL " + what); } };

async function sh(cmd, args, quiet = false) {
  const p = await new Deno.Command(cmd, { args, stdout: "piped", stderr: "piped" }).output();
  const out = dec.decode(p.stdout) + dec.decode(p.stderr);
  if (!p.success && !quiet) throw new Error(`${cmd} ${args.slice(0, 6).join(" ")}: ${out.trim()}`);
  return out;
}
const call = (path, method, ...a) => sh("gdbus", ["call", "--system", "--dest", "org.bluez", "--object-path", path, "--method", method, ...a]);
const prop = async (path, iface, name) => (await sh("busctl", ["get-property", "org.bluez", path, iface, name], true)).trim();

// BlueZ reports ServicesResolved from its cache even when no link is up, so a
// connection counts only when a real read (the device name) is answered. Setup
// fails often on a computer whose adapter is also scanning (a home automation
// service holding a discovery open makes it about 1 in 4 here), so it retries,
// as a browser's page should.
const NAME_UUID = "00002a00-0000-1000-8000-00805f9b34fb";
let namePath = null;
async function connect() {
  for (let i = 0; i < 12; i++) {
    await call(dev, "org.bluez.Device1.Disconnect").catch(() => {});
    await new Promise((r) => setTimeout(r, 1200));
    try { await call(dev, "org.bluez.Device1.Connect"); } catch (e) { continue; }
    if (!namePath) {
      const tree = await sh("busctl", ["tree", "--list", "org.bluez"]);
      for (const p of tree.split("\n").map((l) => l.trim()).filter((p) => p.startsWith(dev + "/service") && /char[0-9a-f]+$/.test(p)))
        if ((await prop(p, "org.bluez.GattCharacteristic1", "UUID")).includes(NAME_UUID)) namePath = p;
    }
    if (namePath && /0x52/.test(await call(namePath, "org.bluez.GattCharacteristic1.ReadValue", "{}").catch(() => ""))) {
      connects.push(i + 1);
      return;
    }
  }
  throw new Error("could not connect in 12 tries");
}
const connects = [];
async function disconnect() { await call(dev, "org.bluez.Device1.Disconnect").catch(() => {}); }

async function chars() {
  const tree = await sh("busctl", ["tree", "--list", "org.bluez"]);
  const paths = tree.split("\n").map((l) => l.trim()).filter((p) => p.startsWith(dev + "/service") && /char[0-9a-f]+$/.test(p));
  const found = {};
  for (const p of paths) {
    const u = (await prop(p, "org.bluez.GattCharacteristic1", "UUID")).replace(/^s "|"$/g, "");
    if (u === RX) found.rx = p;
    if (u === TX) found.tx = p;
  }
  if (!found.rx || !found.tx) throw new Error("the board does not offer the link's service " + SVC);
  const mtu = parseInt((await prop(found.rx, "org.bluez.GattCharacteristic1", "MTU")).replace(/^q /, ""), 10);
  found.mtu = Number.isFinite(mtu) ? mtu : 23;
  return found;
}

// Notifications: gdbus monitor prints each change of TX's Value.
function notifications(txPath, onBytes) {
  const child = new Deno.Command("gdbus", { args: ["monitor", "--system", "--dest", "org.bluez", "--object-path", txPath],
                                            stdout: "piped", stderr: "null" }).spawn();
  (async () => {
    let buf = "";
    for await (const chunk of child.stdout) {
      buf += dec.decode(chunk);
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        const m = line.match(/'Value': <\[byte ([^\]]*)\]>/) || line.match(/'Value': <@ay \[([^\]]*)\]>/);
        if (m) onBytes(new Uint8Array(m[1].split(",").map((x) => parseInt(x.replace("byte", "").trim(), 16))));
      }
    }
  })();
  return child;
}

async function write(rxPath, bytes, mtu) {
  const room = Math.max(20, Math.min(mtu - 3, 500));
  for (let i = 0; i < bytes.length; i += room) {
    const part = Array.from(bytes.slice(i, i + room), (b) => "0x" + b.toString(16).padStart(2, "0")).join(", ");
    await call(rxPath, "org.bluez.GattCharacteristic1.WriteValue", `[byte ${part}]`, "{'type': <'command'>}");
  }
}

// One session: connect, subscribe, and hand back a way to read whole messages.
async function session() {
  await connect();
  const c = await chars();
  const reader = new Reader();
  const waiters = [];
  const mon = notifications(c.tx, (b) => { reader.push(b); for (const w of waiters.splice(0)) w(); });
  await new Promise((r) => setTimeout(r, 300));                       // the monitor is listening
  // BlueZ keeps a subscription only while the D-Bus client that asked for it is
  // there: one `gdbus call` exits at once and BlueZ writes 0x0000 to the board
  // straight after the 0x0001 (seen on the board as "last CCC 0000"). bluetoothctl
  // stays, holding it, as a browser page does.
  const holder = new Deno.Command("bluetoothctl", { stdin: "piped", stdout: "null", stderr: "null" }).spawn();
  const say = async (t) => { const w = holder.stdin.getWriter(); await w.write(enc.encode(t + "\n")); w.releaseLock(); };
  await say("menu gatt"); await say(`select-attribute ${c.tx}`); await say("notify on");
  for (let i = 0; i < 30 && !/true/.test(await prop(c.tx, "org.bluez.GattCharacteristic1", "Notifying")); i++)
    await new Promise((r) => setTimeout(r, 100));
  const next = async (ms = 8000) => {
    const until = Date.now() + ms;
    for (;;) {
      const m = reader.next();
      if (m) return m;
      if (Date.now() > until) return null;
      await new Promise((r) => { waiters.push(r); setTimeout(r, 100); });
    }
  };
  const close = async () => {
    try { await say("notify off"); await say("quit"); } catch (e) { /* gone */ }
    try { holder.kill(); } catch (e) { /* gone */ }
    try { mon.kill(); } catch (e) { /* gone */ }
    await disconnect();
  };
  return { c, next, close };
}

// --- 1. a wrong secret
{
  const s = await session();
  check(s.c.mtu >= 23, `connected; GATT service found; MTU ${s.c.mtu}`);
  const wrong = hexToBytes(cred.secret); wrong[0] ^= 1;
  const ch = await HostChannel.start({ id: hexToBytes(cred.id), secret: await importSecret(wrong) });
  await write(s.c.rx, ch.hello(), s.c.mtu);
  const m = await s.next();
  check(m && m.type === T.ACCEPT, "a host with the right id and a wrong secret gets an ACCEPT");
  let refusedEarly = false;
  try { await ch.accept(m.body); } catch (e) { refusedEarly = /not the board/.test(e.message); }
  check(refusedEarly, "and the host sees the board's proof does not match its secret");
  // Pressing on with a made-up FINISH: the board refuses and hangs up.
  await write(s.c.rx, new Uint8Array([T.FINISH, 0, 32, ...new Uint8Array(32)]), s.c.mtu);
  const r = await s.next();
  check(r && r.type === T.REFUSED && r.body[0] === 1, "a wrong FINISH: REFUSED, not paired");
  await s.close();
  await new Promise((r) => setTimeout(r, 1500));
}

// --- 2. the real thing
{
  const s = await session();
  const t0 = Date.now();
  const ch = await HostChannel.start({ id: hexToBytes(cred.id), secret: await importSecret(hexToBytes(cred.secret)) });
  await write(s.c.rx, ch.hello(), s.c.mtu);
  const a = await s.next();
  check(a && a.type === T.ACCEPT, "ACCEPT");
  await write(s.c.rx, await ch.accept(a.body), s.c.mtu);
  check(ch.open, `handshake done in ${Date.now() - t0} ms`);

  let text = "";
  const frames = [];
  const readFrame = async (ms = 10000) => {
    const until = Date.now() + ms;
    for (;;) {
      const i = text.indexOf("\n");
      if (i >= 0) {
        const line = text.slice(0, i); text = text.slice(i + 1);
        if (line.startsWith("\x1e")) { frames.push(line.slice(1)); return line.slice(1); }
        continue;                                    // "Link mode, for host tools..." and other noise
      }
      const m = await s.next(Math.max(100, until - Date.now()));
      if (!m) return null;
      if (m.type !== T.DATA) return "(non-DATA message " + m.type + ")";
      text += dec.decode(await ch.openData(m.body));
    }
  };
  const send = async (line) => write(s.c.rx, await ch.seal(enc.encode(line + "\n")), s.c.mtu);

  const hello = await readFrame();
  // The account the credential was paired as: BLE_E2E_USER, dash when unset.
  const asUser = Deno.env.get("BLE_E2E_USER") || "dash";
  check(hello && hello.startsWith("HELLO ") && hello.includes(" user=" + asUser + " ") && /ble=1/.test(hello),
        "link mode's HELLO, as " + asUser + ": " + (hello || "").slice(0, 60));
  await send("EXEC ver");
  let out = "", fin = null;
  for (;;) { const f = await readFrame(); if (!f) break; if (f.startsWith("OUT ")) out += atob(f.slice(4)); else { fin = f; break; } }
  check(fin && fin.startsWith("OK rc=0") && /RPCortex v2/.test(out), "EXEC ver: " + (out.split("\n")[0] || "").trim());
  await send("PING");
  check((await readFrame()) === "OK", "PING");
  const t1 = Date.now();
  await send("EXEC hex /os/btlink.cfg");
  let o2 = ""; for (;;) { const f = await readFrame(); if (!f) break; if (f.startsWith("OUT ")) o2 += atob(f.slice(4)); else { fin = f; break; } }
  check(/sudo|permission|not allowed|admin/i.test(o2) || /rc=1/.test(fin || ""), "the credential file is not readable from the session without sudo");
  await send("EXEC help; help; help");
  let o3 = ""; for (;;) { const f = await readFrame(); if (!f) break; if (f.startsWith("OUT ")) o3 += atob(f.slice(4)); else { fin = f; break; } }
  check(o3.length > 2000 && fin.startsWith("OK"), `a ${o3.length}-byte answer across several records in ${Date.now() - t1} ms`);
  await send("BTPAIR eA== eA==");
  check(/^ERR perm/.test(await readFrame() || ""), "BTPAIR is refused over the Bluetooth link itself");
  await send("BYE");
  check((await readFrame()) === "OK", "BYE");
  await s.close();
  await new Promise((r) => setTimeout(r, 1500));
}

// --- 3. a record changed in flight
{
  const s = await session();
  const ch = await HostChannel.start({ id: hexToBytes(cred.id), secret: await importSecret(hexToBytes(cred.secret)) });
  await write(s.c.rx, ch.hello(), s.c.mtu);
  const a = await s.next();
  await write(s.c.rx, await ch.accept(a.body), s.c.mtu);
  await s.next();                                       // link mode starting
  const rec = await ch.seal(enc.encode("EXEC ver\n"));
  rec[5] ^= 0x40;
  await write(s.c.rx, rec, s.c.mtu);
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) {
    gone = !/true/.test(await prop(dev, "org.bluez.Device1", "Connected"));
    await new Promise((r) => setTimeout(r, 250));
  }
  check(gone, "a record with one bit changed: the board hangs up");
  await s.close();
}

console.log(`\nconnection tries needed: ${connects.join(", ")}`);
console.log(`${passed} passed, ${failed} failed`);
Deno.exit(failed ? 1 : 0);
