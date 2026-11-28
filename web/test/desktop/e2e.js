// See e2e.html. ?port=<path> names the board; the console must be logged in
// (or have no password), as `rpc` expects too.
import { tauriPresent, tauriSerial } from "../../js/tauriserial.js";
import { SerialLine } from "../../js/serial.js";
import { enterLink, sha256hex } from "../../js/link.js";
import { createTerminal } from "../../js/terminal.js";

const log = (s) => { document.getElementById("log").textContent += s + "\n"; };
// The runner reads the result from the URL's fragment (the app does not show the
// page's title anywhere it can read).
const done = (ok, msg) => {
  document.title = `e2e: ${ok ? "PASS" : "FAIL"} ${msg}`;
  log(document.title);
  location.hash = encodeURIComponent(document.title);
};
log("started");
location.hash = "e2e-started";

async function main() {
  if (!tauriPresent()) throw new Error("not inside the desktop app");
  const want = new URLSearchParams(location.search).get("port");
  const serial = tauriSerial();
  const ports = await serial.getPorts();
  log("ports: " + ports.map((p) => p.path).join(", "));
  const port = ports.find((p) => p.path === want);
  if (!port) throw new Error(`${want} is not listed`);
  if (port.getInfo().usbVendorId !== 0x2e8a) throw new Error("no Raspberry Pi vendor id: " + JSON.stringify(port.getInfo()));

  const line = new SerialLine(port);
  await line.open();
  const { mode, link } = await enterLink(line, {});
  if (mode !== "link") throw new Error("no link mode: " + mode);
  const ver = await link.exec("ver");
  if (!/RPCortex/.test(ver.text)) throw new Error("ver said: " + ver.text);
  log(ver.text.trim().split("\n")[0]);

  // 64 KB there and back, checked byte for byte.
  const data = new Uint8Array(65536);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7 + (i >> 8)) & 0xff;
  const t0 = performance.now();
  await link.put(data, "/tmp/e2e.bin");
  const back = await link.get("/tmp/e2e.bin");
  const ms = Math.round(performance.now() - t0);
  if ((await sha256hex(back)) !== (await sha256hex(data))) throw new Error("the file came back different");
  await link.exec("rm /tmp/e2e.bin");
  log(`64 KB put and get in ${ms} ms`);

  // The content policy: the release files are reachable, anything else is not.
  let blocked = false;
  try { await fetch("https://example.com/"); } catch (e) { blocked = true; }
  if (!blocked) throw new Error("the content policy let the page reach example.com");
  let reachable = "skipped";
  try { reachable = (await fetch("https://raw.githubusercontent.com/dash1101/RPCortex/main/releases/latest.json")).ok ? "yes" : "no"; } catch (e) { reachable = "offline"; }
  log("release files reachable: " + reachable);

  // The terminal: xterm from the copy in the app (the content policy refuses the CDN).
  const box = document.createElement("div");
  box.style.width = "600px"; box.style.height = "300px";
  document.body.append(box);
  await createTerminal(box, () => {});
  if (typeof window.Terminal !== "function") throw new Error("xterm did not load from vendor/xterm");
  log("xterm loaded from the app");

  // Opening a path that is not a listed serial port is refused.
  let refused = false;
  try { await window.__TAURI__.core.invoke("serial_open", { path: "/etc/passwd", baud: 115200, onData: new window.__TAURI__.core.Channel(), onState: new window.__TAURI__.core.Channel() }); } catch (e) { refused = /not a serial port/.test(String(e)); }
  if (!refused) throw new Error("serial_open opened a path that is not a serial port");

  await link.bye();
  await line.close();
  done(true, `${ms} ms, releases ${reachable}`);
}

main().catch((e) => done(false, (e && e.message) || String(e)));
