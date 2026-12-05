// See wifi-e2e.html. ?port=<path> names the board's cable; its console must be
// logged in (as `rpc` expects too). ?keep=1 leaves this computer's key on the board
// afterwards (for `cargo test -- --ignored real_board`); otherwise it is taken off
// again, over the cable, and the board is left as it was found.
import { tauriPresent, tauriSerial } from "../../js/tauriserial.js";
import { SerialLine } from "../../js/serial.js";
import { enterLink, adoptRemoteLink, sha256hex } from "../../js/link.js";
import { SshLine, wifiKey, wifiBoards, wifiRemember, wifiForget, pairWifi, unpairWifi } from "../../js/wifi.js";

const log = (s) => { document.getElementById("log").textContent += s + "\n"; };
const done = (ok, msg) => {
  document.title = `e2e: ${ok ? "PASS" : "FAIL"} ${msg}`;
  log(document.title);
  location.hash = encodeURIComponent(document.title);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = new URLSearchParams(location.search);
log("started");
location.hash = "e2e-started";

async function cable() {
  const ports = await tauriSerial().getPorts();
  const port = ports.find((p) => p.path === q.get("port"));
  if (!port) throw new Error(`${q.get("port")} is not listed`);
  const line = new SerialLine(port);
  await line.open();
  const { mode, link } = await enterLink(line, {});
  if (mode !== "link") throw new Error("no link mode on the cable: " + mode);
  return { line, link };
}

async function main() {
  if (!tauriPresent()) throw new Error("not inside the desktop app");
  const key = await wifiKey();
  log("this computer's key: " + key.slice(0, 40) + "...");

  // 1. Pair over the cable.
  let c = await cable();
  const b = await pairWifi(c.link, key, { say: log });
  await wifiRemember(b);
  log(`paired: ${b.name} ${b.user}@${b.host}:${b.port} ${b.fingerprint}`);
  await c.link.bye();
  await c.line.close();
  if (!(await wifiBoards()).some((x) => x.fingerprint === b.fingerprint && x.user === b.user)) throw new Error("the pairing was not kept");

  // 2. Over Wi-Fi: HELLO, ver, 64 KB there and back.
  const t0 = performance.now();
  const ssh = new SshLine(b);
  await ssh.open();
  const link = await adoptRemoteLink(ssh, {});
  log(`over Wi-Fi in ${Math.round(performance.now() - t0)} ms: user=${link.hello.user} board=${link.hello.board} build=${link.hello.build} proto=${link.hello.proto}`);
  if (link.hello.user !== b.user) throw new Error("signed in as " + link.hello.user);
  const ver = await link.exec("ver");
  if (ver.rc !== 0 || !/RPCortex/.test(ver.text)) throw new Error("ver said: " + ver.text);
  log("ver: " + ver.text.trim().split("\n")[0]);
  const data = new Uint8Array(65536);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7 + (i >> 8)) & 0xff;
  const t1 = performance.now();
  await link.put(data, "/tmp/wifi-e2e.bin");
  const back = await link.get("/tmp/wifi-e2e.bin");
  const ms = Math.round(performance.now() - t1);
  if ((await sha256hex(back)) !== (await sha256hex(data))) throw new Error("the file came back different");
  await link.exec("rm /tmp/wifi-e2e.bin");
  log(`64 KB put and get over Wi-Fi in ${ms} ms, checked`);
  await link.ping();
  await link.bye();
  await ssh.close();

  // 3. The same address under another pin is refused, before anything runs.
  const wrong = { ...b, name: "wrong-pin", fingerprint: "SHA256:" + "A".repeat(43) };
  await wifiRemember(wrong);
  let refused = "";
  try { const l = new SshLine(wrong); await l.open(); await l.close(); } catch (e) { refused = e.message; }
  await wifiForget(wrong);
  if (!/not the one paired/.test(refused)) throw new Error("another host key was not refused: " + (refused || "it connected"));
  log("another pin: " + refused.split(":")[0] + ": refused");

  // 4. A board that is not paired cannot be opened at all.
  let unpaired = "";
  try { await window.__TAURI__.core.invoke("ssh_open", { fingerprint: "SHA256:" + "B".repeat(43), user: "dash", onData: new window.__TAURI__.core.Channel(), onState: new window.__TAURI__.core.Channel() }); } catch (e) { unpaired = String(e); }
  if (!/not paired/.test(unpaired)) throw new Error("ssh_open opened a board that is not paired: " + unpaired);
  log("an unpaired board: refused");

  // 5. Leave the board as it was found.
  if (q.get("keep") !== "1") {
    await sleep(500);
    c = await cable();
    const off = await unpairWifi(c.link, key);
    await c.link.bye();
    await c.line.close();
    await wifiForget(b);
    log(off ? "this computer's key is off the board again" : "the key was not on the board at the end");
  }
  done(true, `${b.name} over Wi-Fi, 64 KB in ${ms} ms`);
}

main().catch((e) => done(false, (e && e.message) || String(e)));
