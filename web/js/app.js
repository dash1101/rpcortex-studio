// The page: one serial port, a terminal on it, and link mode for everything
// else. Switching panes switches the device between the two.

import { adoptRemoteLink,
  enterLink, joinPath, parentPath, quote, LinkError, RpcError, Bridge, TermBridge,
} from "./link.js";
import { linkArch, packagesPane } from "./pkgs.js";
import { SerialLine, resetToBootsel, webSerialSupported } from "./serial.js";
import { tauriPresent, tauriSerial, fixSerialAccess } from "./tauriserial.js";
import { mark, watchPaint } from "./startup.js";
import { PERMISSION, FIX_ACCESS, openFailureText } from "./porterror.js";
import { BleLine, BLE_SERVICE } from "./bleline.js";
import { saveCred, listCreds, forgetCred } from "./blestore.js";
import { SshLine, wifiSupported, wifiBoards, wifiRemember, wifiForget, wifiKey, wifiCapable, pairWifi, unpairWifi, parseFingerprint,
  scanBoards, pairOverNetwork, shortFingerprint, probeAddress, parseAddress, followsScan } from "./wifi.js";
import { THEMES, THEME_NAMES, settingsStore, watchSettings, pickTheme, validAccount, lastBoard, rememberBoard, pickPort } from "./settings.js";
import { SYSTEM_DIRS, isSystem as isSystemPath, EDIT_MAX, resolvePath, checkName, menuFor, openAction, sortEntries, openPath, writeText, newFile, newFolder as makeFolder, renameEntry as moveEntry, uploadInto } from "./files.js";
import { ROLES, validThemeName, validColour, contrast, duplicateTheme, activeCustom, cssVars, CUSTOM_MAX } from "./themes.js";
import { toastLeave, STAY } from "./motion.js";
import { drawIcons, useIcons } from "./icons.js";
import { LOOKS, SCHEMES, D2_COLORS, chosenLook, drawLook, lookCard } from "./looks.js";
import { importSecret, hexToBytes } from "./blechan.js";
import { createTerminal } from "./terminal.js";
import { firmwarePane } from "./updates.js";
import { chooserFilters, usbName } from "./install.js";
import { homePane } from "./home.js";
import { dotLink } from "./dot.js";
import { imagePane } from "./imagepane.js";
import { companionPane } from "./companionpane.js";

const $ = (s) => document.querySelector(s);
const enc = new TextEncoder();
const LINK_PANES = new Set(["files", "run", "packages", "device", "image"]);
// Panes with an error line of their own (`<pane>-error`), where a failure is
// shown beside what it was about rather than in a toast.
const ERROR_PANES = new Set(["home", "files", "run", "packages", "firmware", "device", "image"]);
mark("page script running");
watchPaint();
document.addEventListener("DOMContentLoaded", () => mark("DOMContentLoaded"));
window.addEventListener("load", () => mark("load"));

const DEMO = new URLSearchParams(location.search).has("demo");

const S = {
  serial: null,       // navigator.serial, or the demo's stand-in
  port: null,         // the SerialPort last opened
  line: null,         // SerialLine while connected
  mode: "off",        // off | terminal | switching | link | legacy
  link: null,
  term: null,
  pane: "home",
  cwd: "/",
  sel: null,          // the path of the row selected in Files
  ed: null,           // the file open in the Files editor: {path, text (as saved), opened}
  runAbort: null,
  fw: null,           // the Firmware pane (updates.js)
  pk: null,           // the Packages pane (pkgs.js)
  home: null,         // the Home pane (home.js)
  img: null,          // the Image pane (imagepane.js)
  cred: null,         // {user, password} the board last accepted, kept while the page is open
  tb: null,           // the network bridge on this port (link.js TermBridge)
  remote: null,       // "ble" or "wifi" when there is no cable: link mode only
  wifiFp: null,       // the cabled board's SSH host key, read for "paired already"
  lastWifi: null,     // the board last reached over Wi-Fi, for Reconnect
  store: null,        // where the settings are kept (settings.js)
  kept: null,         // what the store last said: {settings, stamp, path, dataDir, launchTheme}
  launchTheme: null,  // the theme the app was started in, until the saved one changes
  watch: null,
  found: [],          // boards the last network scan found
};

// Dot, on the desktop (dot.js). Not for the made-up device.
const dot = dotLink(tauriPresent() && !DEMO ? window.__TAURI__.core.invoke : null);

const REMOTE_NAME = { ble: "Bluetooth", wifi: "Wi-Fi" };

// --- small helpers ----------------------------------------------------------------

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids) if (k != null) e.append(k);
  return e;
}

function human(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

// The status line along the bottom, as in Orbit: the last thing that happened.
function say(text, kind = "") {
  const m = $("#msg");
  if (!m) return;
  m.textContent = text;
  m.className = kind;
  void m.offsetWidth;            // start the flash again
  m.classList.add("fresh");
  clearTimeout(say.t);
  if (kind !== "err") say.t = setTimeout(() => { m.textContent = "ready"; m.className = ""; }, STAY.ready);
}

function toast(text, bad = false) {
  const t = el("div", { class: "toast" + (bad ? " bad" : "") }, text);
  $("#toasts").append(t);
  say(text, bad ? "err" : "");
  setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), toastLeave()); }, bad ? STAY.toastBad : STAY.toast);
}

function explain(e) {
  if (e instanceof LinkError) return e.detail ? `${e.detail} (${e.code})` : e.code;
  return (e && e.message) || String(e);
}

// A failure goes on the error line of the pane it happened in, which stays
// until it is dismissed or the pane is opened again; elsewhere, a toast.
function showError(pane, e) {
  const box = pane && ERROR_PANES.has(pane) ? $(`#${pane}-error`) : null;
  if (!box) { toast(explain(e), true); return; }
  box.textContent = "";
  box.append(el("span", {}, explain(e)), el("button", {
    class: "dismiss", "aria-label": "Dismiss", title: "Dismiss", onclick: () => { box.hidden = true; },
  }, "\u00d7"));
  box.hidden = false;
  box.scrollIntoView({ block: "nearest" });
}

// A port this account may not open, on Linux in the desktop app: offer the udev rule
// that fixes it, asked for through the system's password window. The Connect tab has
// no error line of its own, so this is a question in a dialog, with the reason in it.
async function offerFixAccess(e) {
  const yes = await ask({ title: "Serial access", body: explain(e), ok: "Fix access" });
  if (!yes) return;
  try { toast(await fixSerialAccess()); } catch (err) { toast(explain(err), true); }
}

function clearError(pane) { const box = $(`#${pane}-error`); if (box) box.hidden = true; }

function fail(e) {
  console.error(e);
  if (e && e.fix === FIX_ACCESS && tauriPresent() && onLinux()) { offerFixAccess(e); return; }
  showError(S.pane, e);
}

// A question in a dialog. Resolves to the typed text (or true), or null.
function ask({ title, body = "", input = null, ok = "OK", danger = false, secret = false }) {
  const d = $("#ask");
  $("#ask-title").textContent = title;
  $("#ask-body").textContent = body;
  const inp = $("#ask-input");
  inp.hidden = input === null;
  inp.value = input || "";
  // A password field for a password: masked, and offered to a password manager.
  inp.type = secret ? "password" : "text";
  inp.autocomplete = secret ? "current-password" : "off";
  const okBtn = $("#ask-ok");
  okBtn.textContent = ok;
  okBtn.className = danger ? "danger" : "primary";
  return new Promise((resolve) => {
    // Enter in the field means OK. Left to the form, it would press the first
    // button, which is Cancel.
    const enter = (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); d.close("ok"); } };
    inp.addEventListener("keydown", enter);
    d.addEventListener("close", () => {
      inp.removeEventListener("keydown", enter);
      const value = secret ? inp.value : inp.value.trim();
      // A password is handed over once and not left in the page.
      if (secret) inp.value = "";
      if (d.returnValue !== "ok") resolve(null);
      else resolve(input === null ? true : value || null);
    }, { once: true });
    d.returnValue = "";
    d.showModal();
    if (input !== null) { inp.focus(); inp.select(); } else okBtn.focus();
  });
}

// --- mode and the badge -------------------------------------------------------

const MODE_TEXT = {
  off: "Not connected", terminal: "Terminal", switching: "Switching", link: "Link mode",
  legacy: "Firmware without link mode",
};

function setMode(m) {
  if (m !== S.mode && m !== "switching") say(m === "off" ? "not connected" : MODE_TEXT[m].toLowerCase(), m === "legacy" ? "err" : m === "off" ? "" : "ok");
  S.mode = m;
  dot.connection({ line: S.line, hello: S.link && S.link.hello });
  document.body.dataset.mode = m;
  $("#conn-mode").textContent = MODE_TEXT[m];
  const on = m !== "off";
  if (!on) $("#wifi-pair-block").hidden = true;
  $("#btn-disconnect").disabled = !on;
  $("#btn-bootsel").disabled = !on || !!S.remote;
  $("#btn-ctrlc").disabled = !on || !!S.remote;
  renderPrompt();
}

function renderPrompt() {
  const p = $("#conn-prompt");
  p.textContent = "";
  if (S.mode === "off") { p.textContent = "no device"; return; }
  const h = S.link ? S.link.hello : null;
  if (!h || !h.user) { p.textContent = S.line ? portName() : ""; return; }
  p.append(el("span", { class: "u" }, h.user), el("span", { class: "h" }, "@" + (h.board || "device")),
    ":", el("span", { class: "p" }, h.cwd || "/"));
  p.title = `${h.os || ""} build ${h.build || "?"}`;
}

function portName() {
  const i = S.line ? S.line.info() : {};
  if (i.ble) return i.name + " (Bluetooth)";
  if (i.ssh) return i.name + " (Wi-Fi)";
  return usbName(i);
}

const pending = [];
function termWrite(bytes) {
  // The network bridge's frames are answered, not shown (link.js, TermBridge).
  if (S.tb) { bytes = S.tb.feed(bytes); if (!bytes.length) return; }
  if (S.term) S.term.write(bytes);
  else if (pending.length < 256) pending.push(bytes);
}

function noise(line) {
  const m = $("#messages");
  if (m.dataset.used !== "1") { m.textContent = ""; m.dataset.used = "1"; }
  m.textContent += line + "\n";
  m.scrollTop = m.scrollHeight;
}

// Switches run one after another, never two at once.
let switching = Promise.resolve();
function switchTo(target) {
  const run = switching.then(() => doSwitch(target));
  switching = run.catch(() => {});
  return run;
}

async function doSwitch(target) {
  if (!S.line) throw new RpcError("Not connected. Choose a device on the Connect tab.");
  // Over Bluetooth and Wi-Fi the board runs link mode and nothing else.
  if (S.remote) {
    if (target === "link" && S.link) return S.link;
    throw new RpcError(`Over ${REMOTE_NAME[S.remote]} there is no terminal: the board runs link mode only. Run takes commands.`);
  }
  if (target === "link") {
    if (S.mode === "link" && S.link && !S.link.dropped) return S.link;
    if (S.mode === "legacy") {
      throw new RpcError("This firmware is older than link mode. The Terminal works; Files, Run, Packages and Device need newer firmware.");
    }
    setMode("switching");
    S.line.setSink(null);
    S.line.discard();
    try {
      const r = await enterLink(S.line, { credentials, onNoise: noise, bridge: S.tb ? S.tb.bridge : undefined });
      if (r.mode === "legacy") {
        S.line.setSink(termWrite);
        setMode("legacy");
        throw new RpcError("This firmware is older than link mode. The Terminal works; Files, Run, Packages and Device need newer firmware.");
      }
      adoptLink(r.link);
      return S.link;
    } catch (e) {
      if (S.line && S.mode === "switching") { S.line.setSink(termWrite); setMode("terminal"); }
      throw e;
    }
  }
  // the terminal
  if (S.mode === "link" && S.link) {
    setMode("switching");
    await S.link.bye();
    // What came in behind the final frame ("Left link mode." and the prompt)
    // is the terminal's.
    const rest = S.link.r.buf;
    S.link = null;
    if (rest.length) termWrite(rest);
  }
  if (S.line) {
    S.line.setSink(termWrite);
    if (S.mode !== "legacy") setMode("terminal");
  }
  return null;
}

function adoptLink(link) {
  S.link = link;
  // sudo (firmware with link protocol 2): installing a package or changing
  // /os or /etc asks for the account's password once, and again if wrong.
  S.link.sudoPassword = (who, wrong) => (!wrong && S.cred && S.cred.user === who && S.cred.password) ? Promise.resolve(S.cred.password) : ask({
    title: wrong ? `Wrong password. Password for ${who}` : `Password for ${who}`,
    body: "This needs sudo on the device. It counts for a few minutes." +
          (DEMO ? " (The demo device's password is demo.)" : ""),
    input: "", ok: "Continue", secret: true,
  });
  S.cwd = S.link.hello.cwd || "/";
  setMode("link");
  renderFacts();
  if (S.pk) S.pk.render();
  if (S.fw) S.fw.refresh();
}

const needLink = () => switchTo("link");

// The board is at its login prompt: ask for an account, in a popup. Closing it,
// or leaving the account empty, logs in as guest (no password, no sudo).
// `why` is what went wrong with the last try, shown above the fields.
function askLogin(why) {
  const d = $("#login");
  const user = $("#login-user"), pass = $("#login-pass"), err = $("#login-error");
  const account = S.kept ? S.kept.settings.account : "";
  // Settings' "Log in as" guest: no question at all, unless guest was just refused.
  if (account === "guest" && !why) return Promise.resolve({ user: "guest", password: "" });
  err.hidden = !why;
  err.textContent = why || "";
  user.value = (S.cred && S.cred.user !== "guest" && S.cred.user) || (account !== "guest" && account) || user.value || "";
  pass.value = "";
  return new Promise((resolve) => {
    const enter = (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); d.close("ok"); } };
    user.addEventListener("keydown", enter);
    pass.addEventListener("keydown", enter);
    d.addEventListener("close", () => {
      user.removeEventListener("keydown", enter);
      pass.removeEventListener("keydown", enter);
      const name = user.value.trim(), pw = pass.value;
      pass.value = "";
      resolve(d.returnValue === "ok" && name ? { user: name, password: pw } : { user: "guest", password: "" });
    }, { once: true });
    d.returnValue = "";
    d.showModal();
    // The account is known: straight to its password.
    if (user.value) pass.focus(); else { user.focus(); user.select(); }
  });
}

// For enterLink: the account the board accepted before (after a restart it asks
// for a login again), else the popup; after a refusal, always the popup.
async function credentials(why) {
  if (S.cred && !why) return S.cred;
  S.cred = await askLogin(why);
  return S.cred;
}

// Home's "Change account": back to the board's login prompt, then the popup.
async function changeAccount() {
  if (!S.line || S.remote) throw new RpcError(`Changing account needs the cable: over ${REMOTE_NAME[S.remote] || "this connection"} the board keeps the account it was paired as.`);
  await switchTo("terminal");
  const bytes = new TextEncoder().encode("logout\r");
  await (S.tb ? S.tb.key(bytes) : S.line.write(bytes));
  await sleep(600);
  S.cred = null;
  if (S.pane === "home") await showPane("home");
  else await needLink();
}

// --- connecting ------------------------------------------------------------------

function onLinux() {
  const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
  return /linux/i.test(p) && !/android/i.test(navigator.userAgent || "");
}

// What the browser says when it cannot open a port, in words that say what
// to do about it. DEVICE-UNCONFIRMED: NetworkError for a port another program holds is
// Chrome's documented behaviour, not yet seen through this page.
function openError(e) {
  const n = e && e.name;
  if (n === PERMISSION) {
    const err = new RpcError(openFailureText(n, { linux: onLinux(), canFix: tauriPresent() }));
    err.fix = FIX_ACCESS;
    return err;
  }
  if (n === "NetworkError") return new RpcError(openFailureText(n));
  if (n === "InvalidStateError") return new RpcError("That port is already open in this page. Disconnect first.");
  if (n === "SecurityError") return new RpcError("The browser did not allow this page to open the port.");
  return e;
}

async function openPort(port) {
  const line = new SerialLine(port);
  line.onLost = lost;
  try { await line.open(); } catch (e) { throw openError(e); }
  S.port = port;
  S.lastWifi = null;
  S.line = line;
  const pi = port.getInfo ? port.getInfo() : {};
  if (Number.isInteger(pi.usbVendorId) && Number.isInteger(pi.usbProductId)) {
    rememberBoard({ kind: "usb", vid: pi.usbVendorId, pid: pi.usbProductId, ...(typeof port.path === "string" ? { path: port.path } : {}) });
  }
  // The network bridge (LINK.md protocol 3): a board with no network of its
  // own can fetch through this page. The offer is two control bytes that any
  // firmware without the bridge ignores.
  S.tb = new TermBridge(new Bridge({ log: noise }), (b) => line.write(b), { onNote: noise });
  line.setSink(termWrite);
  setMode("terminal");
  S.tb.offer().catch(() => {});
  $("#btn-reconnect").hidden = true;
  $("#connect-status").textContent = `Connected to ${portName()}.`;
  // Connected from the Connect pane (or Home's button): the board's home screen next.
  if (S.pane === "connect" || S.pane === "home") await showPane("home");
  else if (LINK_PANES.has(S.pane)) await showPane(S.pane);
}

// Open the Terminal and type a command into it, for Home's app tiles: the apps are
// full-screen and interactive, so they belong in the terminal, not in Run.
async function runInTerminal(cmd) {
  await showPane("terminal");
  if (!S.line || S.mode !== "terminal") throw new RpcError("The Terminal is not ready.");
  const bytes = new TextEncoder().encode(cmd + "\r");
  await (S.tb ? S.tb.key(bytes) : S.line.write(bytes));
}

async function choosePort() {
  try {
    // Raspberry Pi boards, and the ESP32 ones (Espressif's own USB and the adapters boards use).
    const filters = $("#show-all").checked ? [] : chooserFilters();
    const port = await S.serial.requestPort({ filters });
    if (S.line) await disconnect();
    await openPort(port);
  } catch (e) {
    if (e && e.name === "NotFoundError") return;           // the picker was closed
    $("#connect-status").textContent = explain(openError(e));
    fail(openError(e));
  }
}

async function disconnect() {
  const line = S.line;
  if (!line) return;
  // A command still running is stopped first, so the device is not left
  // waiting in the middle of it.
  if (S.runAbort) S.runAbort.abort();
  try { if (S.mode === "link" && S.link) await S.link.bye(); } catch (e) { /* closing anyway */ }
  stopKeepalive();
  S.remote = null;
  S.wifiFp = null;
  S.line = null;
  S.link = null;
  S.cred = null;      // the next board may have other accounts
  await line.close();
  setMode("off");
  $("#connect-status").textContent = "Disconnected. The device is back at its own prompt.";
  if (S.fw) S.fw.refresh();
  if (S.pk) S.pk.render();
}

function lost() {
  stopKeepalive();
  const was = S.remote;
  S.remote = null;
  S.wifiFp = null;
  S.line = null;
  S.link = null;
  setMode("off");
  // Reconnect reopens the cable, or the Wi-Fi board; Bluetooth needs the browser's chooser.
  $("#btn-reconnect").hidden = was === "ble";
  if (S.fw) S.fw.refresh();
  if (S.pk) S.pk.render();
  // A firmware update drops the port on purpose; the Firmware tab says so.
  if (S.fw && S.fw.expectingRestart()) {
    $("#connect-status").textContent = "The device is restarting with its new firmware.";
    return;
  }
  if (was === "wifi") {
    $("#connect-status").textContent = "The Wi-Fi connection to the board ended: it restarted, or one of the two left the network.";
    toast("The Wi-Fi connection ended. When the board is back, choose Reconnect on the Connect tab.");
    renderWifi();
    return;
  }
  $("#connect-status").textContent = "The device disconnected: it restarted, or the cable came out.";
  toast("The device disconnected. When it is back, choose Reconnect on the Connect tab.");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function samePort(p) {
  const want = S.port && S.port.getInfo ? S.port.getInfo() : {};
  const i = p.getInfo ? p.getInfo() : {};
  return i.usbVendorId === want.usbVendorId && i.usbProductId === want.usbProductId;
}

// After a restart: wait for the board to come back on USB and open it again.
// The port can be listed before it can be opened, so opening is retried.
// DEVICE-UNCONFIRMED: that Chrome lists the re-enumerated board in getPorts()
// with the same VID/PID after an update; shown with the demo port only.
async function waitForDevice(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (S.line) return true;
    if (S.port && S.serial) {
      let ports = [];
      try { ports = await S.serial.getPorts(); } catch (e) { ports = []; }
      const port = ports.find(samePort);
      if (port) {
        try { await openPort(port); return true; } catch (e) { /* still enumerating */ }
      }
    }
    await sleep(1500);
  }
  return !!S.line;
}

// The raw console, for a step that has to be typed at the prompt: link mode
// ends, and what the device prints is read here and passed to the Terminal.
async function consoleFor() {
  await switchTo("terminal");
  if (!S.line) throw new RpcError("Not connected.");
  const line = S.line;
  setMode("switching");          // the Terminal's keys stay out of it meanwhile
  line.setSink(null);
  return {
    stream: line,
    echo: termWrite,
    release: () => { if (S.line === line) { line.setSink(termWrite); setMode("terminal"); } },
  };
}

// saveFile, waiting for the answer: where the desktop app saved it, or null when its Save
// window was closed. A browser does not say whether or where a download landed, so there
// it resolves to the file's name once the download has been started.
async function saveFileWait(data, name) {
  if (tauriPresent()) {
    return (await window.__TAURI__.core.invoke("save_file", data instanceof Uint8Array ? data : new Uint8Array(data),
      { headers: { "x-name": encodeURIComponent(name) } })) || null;
  }
  saveFile(data, name);
  return name;
}

function saveFile(data, name) {
  // The desktop app saves through the system's own Save dialog: its webview does
  // not download links.
  if (tauriPresent()) {
    window.__TAURI__.core.invoke("save_file", data instanceof Uint8Array ? data : new Uint8Array(data),
      { headers: { "x-name": encodeURIComponent(name) } })
      .then((where) => { if (where) toast(`Saved ${name}.`); })
      .catch((e) => fail(new RpcError(`Could not save ${name}: ${e}`)));
    return;
  }
  const url = URL.createObjectURL(new Blob([data]));
  const a = el("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function bootselNow() {
  const port = S.port;
  if (!port) return;
  await disconnect();
  await resetToBootsel(port);
  $("#connect-status").textContent = "The board is restarting into BOOTSEL. Look for a drive named RP2350 or RPI-RP2.";
}

async function reconnect() {
  if (!S.port && S.lastWifi) {
    try { await connectWifi(S.lastWifi); } catch (e) { $("#connect-status").textContent = explain(e); fail(e); }
    return;
  }
  try {
    const ports = await S.serial.getPorts();
    const want = S.port && S.port.getInfo ? S.port.getInfo() : {};
    const port = ports.find((p) => {
      const i = p.getInfo ? p.getInfo() : {};
      return i.usbVendorId === want.usbVendorId && i.usbProductId === want.usbProductId;
    }) || S.port;
    await openPort(port);
  } catch (e) {
    const why = e instanceof RpcError ? e : new RpcError(`Could not reopen the port (${explain(e)}). Choose the device again.`);
    $("#connect-status").textContent = explain(why);
    fail(why);
  }
}

async function bootsel() {
  const yes = await ask({
    title: "Reset to BOOTSEL?",
    body: "The board restarts into its bootloader and this connection closes. A drive appears; copy a .uf2 onto it, or unplug and replug the board to go back. Files on the device are not touched.",
    ok: "Reset to BOOTSEL", danger: true,
  });
  if (!yes) return;
  await bootselNow();
}

// --- panes ------------------------------------------------------------------------

async function showPane(name) {
  S.pane = name;
  // The Image pane reads the board every few seconds while it is open, and no longer.
  if (S.img && name !== "image") S.img.hide();
  for (const b of document.querySelectorAll(".tabs button")) {
    const on = b.dataset.pane === name;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  for (const p of document.querySelectorAll(".pane")) p.hidden = p.id !== "pane-" + name;
  clearError(name);
  try {
    if (name === "home") { await S.home.show(); return; }
    if (name === "settings") { renderSettings(); lookForDot(); return; }
    // These two show the release and the index with no device at all.
    if (name === "firmware" && !S.line) { await S.fw.show(); return; }
    if (name === "packages" && !S.line) { await S.pk.show(); return; }
    if (name === "image" && !S.line) { await S.img.show(); return; }
    if (!S.line) return;
    if (name === "terminal") {
      await switchTo("terminal");
      if (S.term) { S.term.fit(); S.term.focus(); }
    } else if (name === "firmware") {
      S.fw.refresh();
      await needLink().catch((e) => showError("firmware", e));
      await S.fw.show();
    } else if (LINK_PANES.has(name)) {
      await needLink();
      if (name === "files") await loadDir(S.cwd);
      if (name === "packages") await S.pk.show();
      if (name === "device") renderFacts();
      if (name === "image") await S.img.show();
      if (name === "run") $("#run-input").focus();
    }
  } catch (e) {
    showError(name, e);
  }
}

// Arrow keys, Home and End move between the tabs (the ARIA tabs pattern);
// Tab moves on into the pane.
function tabKeys(e) {
  const tabs = [...document.querySelectorAll(".tabs button")];
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  let j = null;
  if (e.key === "ArrowDown" || e.key === "ArrowRight") j = (i + 1) % tabs.length;
  else if (e.key === "ArrowUp" || e.key === "ArrowLeft") j = (i - 1 + tabs.length) % tabs.length;
  else if (e.key === "Home") j = 0;
  else if (e.key === "End") j = tabs.length - 1;
  if (j === null) return;
  e.preventDefault();
  tabs[j].focus();
  showPane(tabs[j].dataset.pane);
}

// --- colours and settings -----------------------------------------------------------

// Orbit's themes (css/themes.css). With none chosen, the system's light or dark:
// paper or tui. Chosen in Settings (or with t, or the tag at the top), kept with
// the other settings (settings.js): in the desktop app, in the file Orbit and the
// terminal program use too.
function systemDark() { return !window.matchMedia || window.matchMedia("(prefers-color-scheme: dark)").matches; }

// The theme drawn: a custom one's colours go on the page as its own properties (set
// through the style object, so a strict content policy does not matter), over the
// built-in it was copied from, which is also what data-theme says.
function drawTheme(builtin, custom) {
  const root = document.documentElement;
  root.dataset.theme = builtin;
  for (const r of ROLES) root.style.removeProperty("--" + r);
  root.style.removeProperty("color-scheme");
  if (custom) for (const [k, v] of Object.entries(cssVars(custom.colors))) root.style.setProperty(k, v);
}

// What is chosen, as a dropdown value: "auto", a built-in's key, or "c:<name>".
function themeChoice() {
  const k = S.kept ? S.kept.settings : null;
  if (S.launchTheme) return S.launchTheme;
  const c = k && activeCustom(k, null);
  if (c) return "c:" + c.name;
  return (k && k.theme) || "auto";
}

const choiceLabel = (v) => (v === "auto" ? "auto" : v.startsWith("c:") ? v.slice(2) : THEME_NAMES[v]);

function applyLook() {
  const saved = S.kept ? S.kept.settings.theme : null;
  const t = pickTheme({ saved, launch: S.launchTheme, systemDark: systemDark() });
  const l = drawLook(S.kept ? S.kept.settings : {}, { launch: S.launchTheme, systemDark: systemDark() });
  // The themes are the TUI look's: the others have colours of their own.
  if (l.look === "tui") drawTheme(t, S.kept ? activeCustom(S.kept.settings, S.launchTheme) : null);
  else drawTheme("tui", null);
  useIcons(l.look);
  dot.settings();
  document.documentElement.dataset.motion = S.kept && S.kept.settings.motion === false ? "off" : "on";
  const chosen = themeChoice();
  const b = $("#btn-theme");
  const kind = variantLabel(l.look, chosen);
  b.textContent = LOOKS[l.look].name + (kind ? " · " + kind : "");
  b.setAttribute("aria-label", `Look: ${LOOKS[l.look].name}${kind ? ", " + (kind === "auto" ? "follows the system" : kind) : ""}. The next variant.`);
  if (S.term && S.term.retheme) S.term.retheme();
  if (S.pane === "settings") renderSettings();
}

// Save a change to the settings, and draw what the store then holds.
async function saveSettings(patch, what) {
  try {
    const r = await S.store.save(patch);
    if (S.watch) S.watch.seen(r);
    S.kept = r;
    applyLook();
    if (what) say(what, "ok");
  } catch (e) {
    say(`Could not save the settings: ${explain(e)}`, "err");
    toast(`Could not save the settings: ${explain(e)}`, true);
  }
}

// Choose by dropdown value. A custom theme is kept with the built-in it was copied from
// as `theme`, so the terminal program and Orbit, which draw `theme`, draw that one.
// The look is written too: "follow the system" leaves no theme behind, and without a look that
// would read as never having chosen anything.
function chooseTheme(v) {
  S.launchTheme = null;        // a choice made here is the one from now on
  const all = (S.kept && S.kept.settings.custom_themes) || {};
  if (v.startsWith("c:") && all[v.slice(2)]) return saveSettings({ look: "tui", theme: all[v.slice(2)].base, custom_theme: v.slice(2) }, "theme · " + v.slice(2));
  return saveSettings({ look: "tui", theme: v === "auto" ? null : v, custom_theme: null }, "theme · " + choiceLabel(v));
}

const choices = () => ["auto", ...THEMES, ...Object.keys((S.kept && S.kept.settings.custom_themes) || {}).map((n) => "c:" + n)];

// What the t key and the tag at the top step through: the variants of the look in use.
const variantLabel = (look, theme) => (look === "tui" ? choiceLabel(theme) : look === "d1" ? "" : look === "d2" && S.kept ? S.kept.settings.d2_color : S.kept ? S.kept.settings.scheme || "auto" : "auto");

function nextTheme() {
  const look = chosenLook(S.kept.settings, S.launchTheme), s = S.kept.settings;
  const after = (list, v) => list[(list.indexOf(v) + 1) % list.length];
  if (look === "tui") return chooseTheme(after(choices(), themeChoice()));
  if (look === "d2") { const c = after(D2_COLORS, s.d2_color); return saveSettings({ d2_color: c }, "D2 · " + c); }
  if (!LOOKS[look].schemes) { say("this look has one color only", ""); return Promise.resolve(); }
  const v = after(Object.keys(SCHEMES), s.scheme || "auto");
  return saveSettings({ scheme: v === "auto" ? null : v }, `${LOOKS[look].name} · ${v}`);
}

// Settings changed elsewhere (Orbit, the terminal program): take them as they are.
function settingsChanged(next, prev) {
  if (next.settings.theme !== prev.settings.theme) S.launchTheme = null;
  // A second launch of the app with --theme (Orbit opening it again): that theme wins.
  if (next.launchTheme && next.launchTheme !== prev.launchTheme) S.launchTheme = next.launchTheme;
  S.kept = next;
  applyLook();
  say("settings changed in Orbit or the terminal program: applied", "ok");
}

// A built-in theme's colours, read off the page's own style sheet.
function builtinColours(t) {
  const probe = el("div", { "data-theme": t, style: "display:none" });
  document.body.append(probe);
  const cs = getComputedStyle(probe);
  const c = {};
  for (const r of ROLES) c[r] = cs.getPropertyValue("--" + r).trim();
  probe.remove();
  return c;
}

const coloursOf = (v) => (v.startsWith("c:") ? ((S.kept.settings.custom_themes || {})[v.slice(2)] || {}).colors : builtinColours(v));

// A small picture of a theme: ground, accent, the good light, three lines of text.
function paintPreview(pv, tk, x0 = 0, w = 100) {
  const i = (style) => { const e = el("i"); e.setAttribute("style", style); pv.append(e); };
  i(`left:${x0}%;top:0;width:${w}%;height:100%;background:${tk.bg}`);
  i(`left:calc(${x0}% + 8px);top:9px;width:26px;height:26px;background:${tk.accent}`);
  i(`left:calc(${x0}% + 28px);top:29px;width:9px;height:9px;background:${tk.ok};outline:2px solid ${tk.bg}`);
  i(`left:calc(${x0}% + 44px);top:11px;width:calc(${w}% - 54px);height:5px;background:${tk.text};opacity:.85`);
  i(`left:calc(${x0}% + 44px);top:23px;width:calc(${w * 0.6}% - 30px);height:5px;background:${tk.line}`);
  i(`left:calc(${x0}% + 44px);top:35px;width:calc(${w * 0.35}% - 16px);height:5px;background:${tk.accent}`);
}

function showPreview(pv, v) {
  pv.replaceChildren();
  if (v === "auto") { paintPreview(pv, builtinColours("tui"), 0, 50); paintPreview(pv, builtinColours("paper"), 50, 50); pv.style.borderColor = "var(--line)"; return; }
  const c = coloursOf(v);
  if (c) { paintPreview(pv, c); pv.style.borderColor = c.line; }
}

// --- custom themes: Duplicate and edit -----------------------------------------------------

const ROLE_NAMES = { bg: "Background", raise: "Raised surface", line: "Border", "line-hi": "Border, lit", text: "Text", muted: "Muted text", legend: "Box titles",
  accent: "Accent", "accent-ink": "Text on accent", ok: "Good", warn: "Warning", down: "Error", off: "Off", sel: "Selected text" };

// The editor: a copy of the theme chosen, its colours changed with the page showing each one as it
// is made. `existing` is the custom theme being edited (its name), or null for a new copy. Resolves
// when it is saved or cancelled.
function editTheme(start, existing) {
  const d = $("#theme-edit"), form = $("#te-form"), nameIn = $("#te-name"), err = $("#te-error"), box = $("#te-roles");
  const colours = { ...start.theme.colors };
  const base = start.theme.base;
  nameIn.value = start.name;
  err.hidden = true;
  $("#te-title").textContent = existing ? "edit " + existing : "duplicate and edit";
  box.replaceChildren();
  const rows = {};
  const refresh = () => {
    const bad = ROLES.filter((r) => !validColour(colours[r]));
    for (const r of ROLES) rows[r].text.classList.toggle("bad", !validColour(colours[r]));
    if (bad.length) return;
    drawTheme(base, { colors: colours });
    const pv = $("#te-pv"); pv.replaceChildren(); paintPreview(pv, colours); pv.style.borderColor = colours.line;
    const notes = [];
    const t = contrast(colours.text, colours.bg), m = contrast(colours.muted, colours.bg), a = contrast(colours["accent-ink"], colours.accent);
    if (t < 4.5) notes.push(`Text on the background is hard to read (contrast ${t.toFixed(1)}; 4.5 or more reads well).`);
    if (m < 3) notes.push(`Muted text is faint on the background (contrast ${m.toFixed(1)}).`);
    if (a < 3) notes.push(`Text on the accent is faint (contrast ${a.toFixed(1)}).`);
    $("#te-contrast").textContent = notes.join(" ");
  };
  for (const r of ROLES) {
    const picker = el("input", { type: "color", "aria-label": ROLE_NAMES[r] + " colour", value: colours[r] });
    const text = el("input", { class: "inp", spellcheck: "false", maxlength: "7", "aria-label": ROLE_NAMES[r] + " as #rrggbb", value: colours[r] });
    picker.addEventListener("input", () => { colours[r] = picker.value; text.value = picker.value; refresh(); });
    text.addEventListener("input", () => {
      colours[r] = text.value.trim();
      if (validColour(colours[r])) picker.value = colours[r].toLowerCase();
      refresh();
    });
    rows[r] = { picker, text };
    box.append(el("label", {}, picker, el("span", {}, ROLE_NAMES[r]), text));
  }
  refresh();
  return new Promise((resolve) => {
    const end = (v) => { form.removeEventListener("submit", submit); $("#te-cancel").removeEventListener("click", cancel); d.removeEventListener("cancel", esc); d.close(); applyLook(); resolve(v); };
    const cancel = () => end(null);
    const esc = (e) => { e.preventDefault(); end(null); };
    const submit = async (e) => {
      e.preventDefault();
      const name = nameIn.value.trim();
      const taken = Object.keys((S.kept.settings.custom_themes) || {}).filter((n) => n !== existing);
      const why = !validThemeName(name) ? "A name is up to 32 characters, and not one of the built-in themes' names or \"auto\"."
        : taken.some((n) => n.toLowerCase() === name.toLowerCase()) ? `There is a theme called ${name} already.`
        : !existing && taken.length >= CUSTOM_MAX ? `At most ${CUSTOM_MAX} themes are kept: delete one first.`
        : ROLES.some((r) => !validColour(colours[r])) ? "Every colour is #rrggbb: six hexadecimal digits after the #."
        : null;
      if (why) { err.textContent = why; err.hidden = false; return; }
      const all = { ...(S.kept.settings.custom_themes || {}) };
      if (existing) delete all[existing];
      all[name] = { base, colors: Object.fromEntries(ROLES.map((r) => [r, colours[r].toLowerCase()])) };
      S.launchTheme = null;
      await saveSettings({ look: "tui", custom_themes: all, custom_theme: name, theme: base }, `theme · ${name}`);
      end(name);
    };
    form.addEventListener("submit", submit);
    $("#te-cancel").addEventListener("click", cancel);
    d.addEventListener("cancel", esc);
    d.showModal();
    nameIn.focus();
    nameIn.select();
  });
}

function duplicateChosen() {
  const v = $("#set-theme").value;
  const effective = v === "auto" ? (systemDark() ? "tui" : "paper") : v;
  const all = S.kept.settings.custom_themes || {};
  const shown = effective.startsWith("c:") ? effective.slice(2) : THEME_NAMES[effective];
  const base = effective.startsWith("c:") ? all[effective.slice(2)].base : effective;
  return editTheme(duplicateTheme(shown, base, coloursOf(effective), all), null);
}

async function deleteChosen() {
  const name = $("#set-theme").value.slice(2);
  const yes = await ask({ title: `Delete ${name}?`, body: "The theme is removed from the settings file. The built-in theme it was copied from stays.", ok: "Delete", danger: true });
  if (!yes) return;
  const all = { ...(S.kept.settings.custom_themes || {}) };
  delete all[name];
  const chosen = S.kept.settings.custom_theme === name;
  await saveSettings({ custom_themes: all, ...(chosen ? { custom_theme: null } : {}) }, `deleted ${name}`);
}

function setSwitch(btn, on) {
  const was = btn.getAttribute("aria-checked") === "true";
  btn.setAttribute("aria-checked", String(on));
  btn.textContent = on ? "on" : "off";
  if (was !== on) { btn.classList.remove("ticked"); void btn.offsetWidth; btn.classList.add("ticked"); }
}

// The theme dropdown: following the system, the built-in themes, and the custom ones.
function renderThemePicker() {
  const sel = $("#set-theme");
  const custom = Object.keys(S.kept.settings.custom_themes || {});
  const opt = (v, label) => el("option", { value: v }, label);
  sel.replaceChildren(
    opt("auto", "Follow the system"),
    el("optgroup", { label: "Built in" }, ...THEMES.map((t) => opt(t, THEME_NAMES[t]))),
    ...(custom.length ? [el("optgroup", { label: "Custom" }, ...custom.map((n) => opt("c:" + n, n)))] : []));
  sel.value = themeChoice();
  const v = sel.value;
  $("#th-edit").hidden = !v.startsWith("c:");
  $("#th-del").hidden = !v.startsWith("c:");
  showPreview($("#set-pv"), v);
  $("#th-note").textContent = v === "auto" ? "Follows the system: dusk when it is dark, paper when it is light."
    : v.startsWith("c:") ? `A custom theme, copied from ${THEME_NAMES[S.kept.settings.custom_themes[v.slice(2)].base]}. It is kept in the settings file; a program that does not know custom themes shows ${THEME_NAMES[S.kept.settings.custom_themes[v.slice(2)].base]} instead.`
    : "";
}

// The five looks as cards, and under them what the chosen one can change.
function renderLooks() {
  const s = S.kept.settings, now = chosenLook(s, S.launchTheme);
  const radio = (on, attrs, ...kids) => el("button", { type: "button", role: "radio", "aria-checked": String(on), tabindex: on ? "0" : "-1", ...attrs }, ...kids);
  const fill = (box, kids) => { const had = box.contains(document.activeElement); box.replaceChildren(...kids); if (had) box.querySelector("[aria-checked=true]").focus(); };
  fill($("#looks"), Object.entries(LOOKS).map(([k, l]) => radio(k === now, { class: "look", onclick: () => saveSettings({ look: k }, "look · " + l.name) }, ...lookCard(el, k, s, systemDark()))));
  $("#look-scheme").hidden = !LOOKS[now].schemes;
  fill($("#look-scheme"), Object.entries(SCHEMES).map(([k, n]) => radio(k === (s.scheme || "auto"), { onclick: () => saveSettings({ scheme: k === "auto" ? null : k }, n) }, n)));
  $("#look-d2").hidden = now !== "d2";
  fill($("#look-d2"), D2_COLORS.map((c) => radio(c === s.d2_color, { "data-look": "d2", "data-d2": c, "data-scheme": "dark", title: c, "aria-label": c, onclick: () => saveSettings({ d2_color: c }, "the D2's color · " + c) })));
  $("#look-note").textContent = LOOKS[now].note;
  $("#tui-themes").hidden = now !== "tui";
}

// Only the desktop app can tell Dot anything, so only it has the setting. The one line
// about him not being there is looked up when Settings opens.
async function lookForDot() {
  const here = await dot.here();
  $("#dot-box").hidden = here === null;
  $("#dot-none").hidden = here !== false;
}

// Settings: the theme, the account, reconnecting, animations, and where it all is.
function renderSettings() {
  if (!S.kept) return;
  const k = S.kept.settings;
  renderLooks();
  renderThemePicker();
  const acc = $("#set-account");
  if (document.activeElement !== acc) acc.value = k.account;
  setSwitch($("#set-reconnect"), k.reconnect);
  setSwitch($("#set-motion"), k.motion);
  setSwitch($("#set-dot"), k.tell_dot);
  const dl = $("#set-where");
  dl.textContent = "";
  const row = (a, b) => dl.append(el("dt", {}, a), el("dd", {}, b));
  if (S.store.kind === "file") {
    row("Settings", S.kept.path || "");
    if (S.kept.dataDir) row("Wi-Fi key and paired boards", S.kept.dataDir);
    row("Bluetooth pairings, last board, Run history", "the app's own web storage");
    $("#set-shared").textContent = "The settings file is shared with the terminal program (rpc tui) and with Orbit: RPCortex Studio's settings in Orbit change it too, and a change made there reaches this window within a few seconds." +
      (S.launchTheme && chosenLook(k, S.launchTheme) === "tui" ? ` Opened in Orbit's theme (${THEME_NAMES[S.launchTheme]}); choosing one here keeps that one instead.` : "");
  } else {
    row("Settings, Bluetooth pairings, last board, Run history", "this browser's own storage, for this page");
    $("#set-shared").textContent = "Nothing leaves this browser. RPC Studio for the desktop keeps its settings in a file it shares with Orbit and the terminal program.";
  }
}

// --- keys ------------------------------------------------------------------------------

// Orbit's keys, wherever typing does not go somewhere else: a text field, the
// Terminal, an open dialog.
const PANE_ORDER = () => [...document.querySelectorAll(".tabs button[data-pane]")].map((b) => b.dataset.pane);

function typingInto(t) {
  if (!t || !t.closest) return false;
  if (document.querySelector("dialog[open]")) return true;
  return !!(t.isContentEditable || t.closest("input, textarea, select, #term, .term"));
}

function doKey(k) {
  const order = PANE_ORDER();
  const i = order.indexOf(S.pane);
  if (k === "j" || k === "k") {
    const j = (i + (k === "j" ? 1 : -1) + order.length) % order.length;
    showPane(order[j]);
    const b = document.querySelector(`.tabs [data-pane="${order[j]}"]`);
    if (b) b.focus();
  } else if (/^[1-9]$/.test(k)) showPane(order[+k - 1]);
  else if (k === ",") showPane("settings");
  else if (k === "t") nextTheme();
  else if (k === "?") showKeys();
}

function showKeys() {
  ask({ title: "keys", ok: "Close",
    body: "j / k: the next or previous pane\n1 to 9: Home, Connect, Terminal, Files, Run, Packages, Firmware, Device, Image\n,: Settings\nt: the next theme\n?: this list\n\nArrow keys move along the rail when it has the focus. In a text field or the Terminal, keys are typed there instead." });
}

// --- files ------------------------------------------------------------------------

async function loadDir(path) {
  const link = await needLink();
  const ents = sortEntries(await link.ls(path));
  S.cwd = path;
  S.sel = null;
  closeMenu();
  $("#path-input").value = path;
  const crumbs = $("#crumbs");
  crumbs.textContent = "";
  crumbs.append(el("button", { onclick: () => loadDir("/").catch(fail) }, "/"));
  let acc = "";
  for (const part of path.split("/").filter(Boolean)) {
    acc += "/" + part;
    const to = acc;
    crumbs.append(el("button", { onclick: () => loadDir(to).catch(fail) }, part), el("span", {}, "/"));
  }
  const rows = $("#file-rows");
  rows.textContent = "";
  if (!ents.length) rows.append(el("tr", {}, el("td", { colspan: "3", class: "empty" }, "This folder is empty.")));
  for (const e of ents) {
    const full = joinPath(path, e.name);
    // The device refuses to move or remove these; no point offering it.
    const fixed = SYSTEM_DIRS.has(full);
    const dir = e.type === "d";
    rows.append(el("tr", { tabindex: "0", "data-path": full, "data-type": e.type, "data-size": String(e.size), "aria-selected": "false" },
      el("td", {}, el("span", { class: "name" + (dir ? " dir" : "") }, e.name)),
      el("td", { class: "num" }, dir ? "" : human(e.size)),
      el("td", { class: "acts" },
        dir ? null : el("button", { onclick: () => downloadFile(full, e.size).catch(fail), title: "Download to this computer" }, "Download"),
        " ",
        fixed ? null : el("button", { onclick: () => renameEntry(full).catch(fail) }, "Rename"),
        " ",
        fixed ? null : el("button", { class: "danger", onclick: () => deleteEntry(full, dir).catch(fail) }, "Delete"))));
  }
  renderPrompt();
}

// The row a thing in the listing is: {type, path, size}, from its data.
const entryOf = (tr) => (tr ? { type: tr.dataset.type, path: tr.dataset.path, size: parseInt(tr.dataset.size || "0", 10) } : null);

function select(tr) {
  for (const r of document.querySelectorAll("#file-rows tr.sel")) { r.classList.remove("sel"); r.setAttribute("aria-selected", "false"); }
  S.sel = tr ? tr.dataset.path : null;
  if (tr) { tr.classList.add("sel"); tr.setAttribute("aria-selected", "true"); }
}

// Double-click, Enter, or Open: a folder is entered; a text file opens in the editor;
// anything else (too large, or not text) is offered as a download.
async function openEntry(e) {
  clearError("files");
  if (openAction(e) === "enter") { await loadDir(e.path); return; }
  await openFile(e.path);
}

async function openFile(path) {
  if (!(await leaveEditor())) return;
  const link = await needLink();
  const name = path.split("/").pop();
  const r = await openPath(link, path);
  if (r.kind === "missing") throw new RpcError(`There is no file or folder at ${path}.`);
  if (r.kind === "dir") { await loadDir(path); return; }
  if (r.kind === "large" || r.kind === "binary") {
    const why = r.kind === "large"
      ? `${name} is ${human(r.size)}, more than the ${human(EDIT_MAX)} that opens here for editing.`
      : `${name} does not look like text, so it is not opened for editing.`;
    if (await ask({ title: `Download ${name}?`, body: why + " Download it to this computer instead?", ok: "Download" })) await downloadFile(path, r.size);
    return;
  }
  showEditor(r);
}

// --- the editor under the listing ---------------------------------------------------------

const dirty = () => !!(S.ed && $("#ed-text").value !== S.ed.text);

function showEditor(r) {
  S.ed = { path: r.path, text: r.text, opened: r };
  $("#editor").hidden = false;
  $("#ed-title").textContent = "editing " + r.path;
  $("#ed-text").value = r.text;
  edState();
  $("#editor").scrollIntoView({ block: "nearest" });
  $("#ed-text").focus();
}

function edState() {
  const d = dirty();
  const st = $("#ed-status");
  st.textContent = d ? "Unsaved changes." : S.ed ? `${human(S.ed.opened.size)}, saved as it is.` : "";
  st.classList.toggle("dirty", d);
  $("#ed-save").disabled = !d;
}

// Opening another file or closing with unsaved changes asks first; true to go on.
async function leaveEditor() {
  if (!dirty()) return true;
  return !!(await ask({ title: "Discard the changes?", body: `${S.ed.path} has changes that are not saved.`, ok: "Discard", danger: true }));
}

function closeEditor() {
  S.ed = null;
  $("#editor").hidden = true;
  $("#ed-text").value = "";
}

async function saveEditor() {
  if (!S.ed || !dirty()) return;
  const link = await needLink();
  const text = $("#ed-text").value;
  if (await writeText(link, S.ed.path, text, S.ed.opened, ask)) {
    const bytes = new TextEncoder().encode(text);
    S.ed = { path: S.ed.path, text, opened: { ...S.ed.opened, bytes, size: bytes.length, text } };
    edState();
    toast(`Saved ${S.ed.path}.`);
    if (S.cwd === parentPath(S.ed.path)) await loadDir(S.cwd);
  }
}

// --- a typed path --------------------------------------------------------------------------

async function goToPath(typed) {
  clearError("files");
  const link = await needLink();
  const path = resolvePath(S.cwd, typed);
  const r = await openPath(link, path);
  if (r.kind === "missing") { $("#path-input").value = S.cwd; throw new RpcError(`There is no file or folder at ${path}.`); }
  if (r.kind === "dir") { await loadDir(path); return; }
  // A file: its folder is shown, and the file opened as a double-click would.
  await loadDir(parentPath(path));
  const row = [...document.querySelectorAll("#file-rows tr[data-path]")].find((x) => x.dataset.path === path);
  if (row) { select(row); row.scrollIntoView({ block: "nearest" }); }
  await openFile(path);
}

// --- the right-click menu ------------------------------------------------------------------

let menuReturn = null;

function closeMenu(refocus = false) {
  const m = $("#ctx");
  if (m.hidden) return;
  m.hidden = true;
  m.textContent = "";
  if (refocus && menuReturn && menuReturn.isConnected) menuReturn.focus();
  menuReturn = null;
}

const FILE_ACTIONS = {
  open: (e) => openEntry(e),
  edit: (e) => openFile(e.path),
  download: (e) => downloadFile(e.path, e.size),
  rename: (e) => renameEntry(e.path),
  delete: (e) => deleteEntry(e.path, e.type === "d"),
  "new-file": () => newFileHere(),
  "new-folder": () => newFolderHere(),
  upload: () => $("#upload-input").click(),
  refresh: () => loadDir(S.cwd),
};

function openMenu(entry, x, y, from) {
  const m = $("#ctx");
  closeMenu();
  menuReturn = from;
  m.textContent = "";
  for (const it of menuFor(entry)) {
    if (it.sep) { m.append(el("li", { class: "sep", role: "separator" })); continue; }
    m.append(el("li", { role: "none" }, el("button", {
      role: "menuitem", tabindex: "-1", class: it.danger ? "danger" : "", disabled: it.disabled || null, title: it.why || null,
      onclick: () => { closeMenu(); Promise.resolve(FILE_ACTIONS[it.id](entry)).catch(fail); },
    }, it.label)));
  }
  m.hidden = false;
  // Kept inside the window.
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(4, Math.min(x, innerWidth - w - 4)) + "px";
  m.style.top = Math.max(4, Math.min(y, innerHeight - h - 4)) + "px";
  const first = m.querySelector("button:not(:disabled)");
  if (first) first.focus();
}

function menuKeys(e) {
  const m = $("#ctx");
  if (m.hidden) return;
  const items = [...m.querySelectorAll("button:not(:disabled)")];
  const i = items.indexOf(document.activeElement);
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
  else if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  else if (e.key === "Home") { e.preventDefault(); items[0].focus(); }
  else if (e.key === "End") { e.preventDefault(); items[items.length - 1].focus(); }
  else if (e.key === "Tab") { e.preventDefault(); closeMenu(true); }
}

// Wired once: the listing's clicks, keys and drops, by delegation, since the rows are redrawn.
function wireFiles() {
  const rows = $("#file-rows"), drop = $("#drop");
  rows.addEventListener("click", (e) => { const tr = e.target.closest("tr[data-path]"); if (tr && !e.target.closest("button")) select(tr); });
  rows.addEventListener("dblclick", (e) => {
    const tr = e.target.closest("tr[data-path]");
    if (tr && !e.target.closest("button")) openEntry(entryOf(tr)).catch(fail);
  });
  rows.addEventListener("keydown", (e) => {
    const tr = e.target.closest("tr[data-path]");
    if (!tr || e.target !== tr) return;
    const all = [...rows.querySelectorAll("tr[data-path]")];
    const i = all.indexOf(tr);
    const ent = entryOf(tr);
    if (e.key === "Enter") { e.preventDefault(); openEntry(ent).catch(fail); }
    else if (e.key === "ArrowDown" && all[i + 1]) { e.preventDefault(); all[i + 1].focus(); select(all[i + 1]); }
    else if (e.key === "ArrowUp" && all[i - 1]) { e.preventDefault(); all[i - 1].focus(); select(all[i - 1]); }
    else if (e.key === "F2" && !menuFor(ent).find((m) => m.id === "rename").disabled) { e.preventDefault(); renameEntry(ent.path).catch(fail); }
    else if (e.key === "Delete" && !menuFor(ent).find((m) => m.id === "delete").disabled) { e.preventDefault(); deleteEntry(ent.path, ent.type === "d").catch(fail); }
    else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      const r = tr.getBoundingClientRect();
      select(tr);
      openMenu(ent, r.left + 24, r.bottom, tr);
    }
  });
  rows.addEventListener("focusin", (e) => { const tr = e.target.closest("tr[data-path]"); if (tr && e.target === tr) select(tr); });
  drop.addEventListener("contextmenu", (e) => {
    if (S.mode !== "link") return;
    e.preventDefault();
    const tr = e.target.closest("tr[data-path]");
    if (tr) select(tr);
    openMenu(entryOf(tr), e.clientX, e.clientY, tr || $("#path-input"));
  });
  // The menu closes on any press outside it, on scrolling, and on leaving the pane.
  document.addEventListener("pointerdown", (e) => { if (!e.target.closest("#ctx")) closeMenu(); }, true);
  document.addEventListener("keydown", menuKeys, true);
  addEventListener("resize", () => closeMenu());
  addEventListener("blur", () => closeMenu());
  document.addEventListener("scroll", () => closeMenu(), true);

  // Drops: files on the listing go into this folder; on a folder's row, into that folder.
  const target = (e) => e.target.closest("tr[data-type='d']");
  drop.addEventListener("dragover", (e) => {
    e.preventDefault();
    drop.classList.add("over");
    for (const r of rows.querySelectorAll("tr.drop-target")) r.classList.remove("drop-target");
    const t = target(e);
    if (t) t.classList.add("drop-target");
  });
  drop.addEventListener("dragleave", (e) => {
    if (drop.contains(e.relatedTarget)) return;
    drop.classList.remove("over");
    for (const r of rows.querySelectorAll("tr.drop-target")) r.classList.remove("drop-target");
  });
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    const t = target(e);
    for (const r of rows.querySelectorAll("tr.drop-target")) r.classList.remove("drop-target");
    const items = [...(e.dataTransfer.items || [])];
    const folders = items.filter((i) => i.webkitGetAsEntry && i.webkitGetAsEntry() && i.webkitGetAsEntry().isDirectory).length;
    if (folders) toast("Folders are not uploaded from here; drop the files inside them, or use rpc put -r.");
    const files = [...e.dataTransfer.files].filter((f) => f.size > 0 || f.type);
    if (files.length) uploadFiles(files, t ? t.dataset.path : S.cwd).catch(fail);
  });

  $("#pathbar").addEventListener("submit", (e) => { e.preventDefault(); goToPath($("#path-input").value).catch(fail); });
  $("#btn-newfile").addEventListener("click", () => newFileHere().catch(fail));
  $("#ed-text").addEventListener("input", edState);
  $("#ed-text").addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveEditor().catch(fail); } });
  $("#ed-save").addEventListener("click", () => saveEditor().catch(fail));
  $("#ed-close").addEventListener("click", async () => { if (await leaveEditor()) closeEditor(); });
  // Ctrl+L: the path bar, as in a file manager.
  document.addEventListener("keydown", (e) => {
    if (S.pane === "files" && (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "l" && !document.querySelector("dialog[open]")) {
      e.preventDefault();
      $("#path-input").focus();
      $("#path-input").select();
    }
  });
  addEventListener("beforeunload", (e) => { if (dirty()) { e.preventDefault(); e.returnValue = ""; } });
}

function transferRow(label, list = "#transfers") {
  const prog = el("progress", { max: "1", value: "0" });
  const state = el("span", { class: "state" }, "waiting");
  const ctl = new AbortController();
  const cancel = el("button", { onclick: () => ctl.abort() }, "Cancel");
  const li = el("li", {}, el("span", { class: "what" }, label), el("span", {}, state, " ", cancel), prog);
  $(list).prepend(li);
  return {
    signal: ctl.signal,
    progress: (done, total) => {
      prog.max = total || 1;
      prog.value = done;
      state.textContent = `${human(done)} of ${human(total)}`;
    },
    finish: (text, bad = false) => {
      state.textContent = text;
      state.className = "state" + (bad ? " bad" : "");
      cancel.remove();
      setTimeout(() => li.remove(), bad ? STAY.rowBad : STAY.rowDone);
    },
  };
}

// Send files into `dir` (the folder shown, or the folder they were dropped on). A name
// that is there already is asked about, each one, before it is replaced.
async function uploadFiles(files, dir = S.cwd) {
  const link = await needLink();
  const list = files.map((f) => ({ name: f.name, bytes: async () => new Uint8Array(await f.arrayBuffer()) }));
  await uploadInto(link, dir, list, { confirm: ask, track: (name) => transferRow(`${name} to ${dir}`) });
  if (S.pane === "files") await loadDir(S.cwd);
}

async function downloadFile(path, size) {
  const link = await needLink();
  const t = transferRow(`${path} to this computer`);
  try {
    const data = await link.get(path, { progress: t.progress, signal: t.signal });
    const url = URL.createObjectURL(new Blob([data]));
    const a = el("a", { href: url, download: path.split("/").pop() });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    t.finish("received, SHA-256 checked");
  } catch (e) {
    t.finish(t.signal.aborted ? "cancelled" : explain(e), true);
  }
}

async function deleteEntry(path, isDir) {
  if (path.includes("*")) throw new RpcError("rm on the device treats * as a wildcard, so this page will not remove a name that has one. Use the Terminal.");
  const open = S.ed && (S.ed.path === path || S.ed.path.startsWith(path + "/"));
  const yes = await ask({
    title: `Delete ${path.split("/").pop()}?`,
    body: (isDir ? `${path} and everything in it will be removed from the device.` : `${path} will be removed from the device.`)
      + (open && dirty() ? " It is open in the editor with changes that are not saved." : ""),
    ok: "Delete", danger: true,
  });
  if (!yes) return;
  const link = await needLink();
  const line = `rm ${isDir ? "-r " : ""}${quote(path)}`;
  const r = await link.exec(isSystemPath(path) ? link.sudoLine(line) : line);
  if (r.rc !== 0) throw new RpcError(r.text.trim() || `${line} failed`);
  if (open) closeEditor();
  await loadDir(S.cwd);
}

async function renameEntry(path) {
  const old = path.split("/").pop();
  const name = await ask({ title: `Rename ${old}`, input: old, ok: "Rename" });
  if (!name || name === old) return;
  const link = await needLink();
  if (!(await moveEntry(link, path, name, ask))) return;
  if (S.ed && S.ed.path === path) { S.ed.path = joinPath(parentPath(path), name); $("#ed-title").textContent = "editing " + S.ed.path; }
  await loadDir(S.cwd);
}

async function newFolderHere() {
  const name = await ask({ title: "New folder", body: `In ${S.cwd}`, input: "", ok: "Create" });
  if (!name) return;
  const bad = checkName(name);
  if (bad) throw new RpcError(bad);
  await makeFolder(await needLink(), joinPath(S.cwd, name));
  await loadDir(S.cwd);
}

// A new, empty file, opened in the editor straight away.
async function newFileHere() {
  const name = await ask({ title: "New file", body: `In ${S.cwd}`, input: "", ok: "Create" });
  if (!name) return;
  const bad = checkName(name);
  if (bad) throw new RpcError(bad);
  const link = await needLink();
  const path = joinPath(S.cwd, name);
  await newFile(link, path);
  await loadDir(S.cwd);
  await openFile(path);
}

// --- run --------------------------------------------------------------------------

const HISTORY_KEY = "rpc-web-history";
let history = [];
try { history = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]"); } catch (e) { history = []; }
let histPos = -1;

function renderHistory() {
  const ul = $("#run-history");
  ul.textContent = "";
  for (const h of history.slice(0, 30)) {
    ul.append(el("li", {}, el("button", { onclick: () => { $("#run-input").value = h; $("#run-input").focus(); } }, h)));
  }
}

async function runCommand(line) {
  if (!line.trim()) return;
  history = [line, ...history.filter((h) => h !== line)].slice(0, 50);
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history)); } catch (e) { /* private window */ }
  histPos = -1;
  renderHistory();
  const status = $("#run-status");
  const out = $("#run-out");
  status.textContent = "Running...";
  out.textContent = "";
  const ctl = new AbortController();
  S.runAbort = ctl;
  $("#run-stop").disabled = false;
  $("#run-go").disabled = true;
  try {
    const link = await needLink();
    const r = await link.exec(line, { signal: ctl.signal });
    out.textContent = r.text;
    status.textContent = "";
    status.append(el("span", { class: "rc " + (r.rc === 0 ? "good" : "bad") }, `rc ${r.rc}`), " ",
      r.rc === 0 ? "succeeded" : "reported an error",
      r.stopped ? ", stopped with Ctrl+C" : "",
      r.truncated ? `; output cut off at ${human(link.execMax)}` : "");
  } catch (e) {
    status.textContent = explain(e);
  } finally {
    S.runAbort = null;
    $("#run-stop").disabled = true;
    $("#run-go").disabled = false;
  }
}

// --- device -----------------------------------------------------------------------

function renderFacts() {
  const dl = $("#facts");
  dl.textContent = "";
  const h = S.link ? S.link.hello : {};
  const rows = [["Firmware", h.os ? `${h.os} (build ${h.build})` : null], ["Board", h.board],
    ["Packages", S.link ? linkArch(h) : null], ["Account", h.user], ["Folder", h.cwd], ["Link protocol", h.proto]];
  for (const [k, v] of rows) if (v) dl.append(el("dt", {}, k), el("dd", {}, v));
  if (S.remote === "ble") dl.append(el("dt", {}, "Connection"), el("dd", {}, "Bluetooth, encrypted (LINK.md)"));
  if (S.remote === "wifi") dl.append(el("dt", {}, "Connection"), el("dd", {}, `Wi-Fi, SSH to ${S.line.board.host}, host key pinned`));
  renderPrompt();
  renderPair();
  if (S.comp) S.comp.render().catch((e) => showError("device", e));
  renderWifiPair().catch(() => {});
}

async function deviceCommand(cmd) {
  const link = await needLink();
  const r = await link.exec(cmd);
  $("#device-out").textContent = r.text;
}

async function reboot() {
  const yes = await ask({ title: "Restart the device?", body: "The connection drops while it restarts. Files are kept.", ok: "Restart", danger: true });
  if (!yes) return;
  const link = await needLink();
  try {
    const r = await link.exec("reboot", { timeout: 6000 });
    $("#device-out").textContent = r.text;      // still here: it was refused
  } catch (e) {
    if (S.line) throw e;                        // gone, which is what a restart looks like
  }
}

// --- Bluetooth (LINK.md "Over Bluetooth") ---------------------------------------------

// The board ends a Bluetooth or SSH session after 90 s with no request; a PING
// when the line has been quiet for 30 keeps it.
function startKeepalive(line) {
  stopKeepalive();
  S.keep = setInterval(() => {
    if (S.remote && S.link && !S.link.busy && Date.now() - line.lastWrite > 30000) S.link.ping().catch(() => {});
  }, 5000);
}
function stopKeepalive() { if (S.keep) clearInterval(S.keep); S.keep = null; }

async function renderBle() {
  const block = $("#ble-block");
  if (!S.bluetooth) { block.hidden = true; return; }
  block.hidden = false;
  const creds = await listCreds();
  const list = $("#ble-list");
  list.textContent = "";
  for (const c of creds) {
    list.append(el("li", {}, el("span", {}, `${c.name}`), el("span", { class: "hint" }, ` as ${c.user}`),
      el("button", { class: "link-btn", onclick: async () => {
        const yes = await ask({ title: `Forget ${c.name}?`, body: "This browser will need pairing again to connect to it. The board keeps its record until 'bt link revoke' removes it.", ok: "Forget", danger: true });
        if (yes) { await forgetCred(c.id); renderBle(); }
      } }, "Forget")));
  }
  $("#btn-ble").disabled = !creds.length;
  if (!creds.length) $("#btn-ble").title = "Pair this browser over the cable first (Device tab).";
}

async function connectBle() {
  const creds = await listCreds();
  if (!creds.length) throw new RpcError("This browser is not paired with a board yet. Connect over the cable, then pair it on the Device tab.");
  $("#connect-status").textContent = "Choose the board in the browser's list.";
  let device;
  try {
    device = await S.bluetooth.requestDevice({ filters: [{ services: [BLE_SERVICE] }] });
  } catch (e) {
    if (e && e.name === "NotFoundError") { $("#connect-status").textContent = "No board chosen."; return; }
    throw e;
  }
  // The board's advertised name says which credential is its; with one, it is that one.
  const cred = creds.find((c) => c.name === device.name) || (creds.length === 1 ? creds[0] : null);
  if (!cred) throw new RpcError(`This browser has no pairing for ${device.name || "that board"}. Pair it over the cable first.`);
  if (S.line) await disconnect();
  $("#connect-status").textContent = `Connecting to ${device.name || "the board"} over Bluetooth...`;
  const line = new BleLine(device);
  await line.open(cred);
  line.onLost = lost;
  S.port = null;
  S.line = line;
  S.remote = "ble";
  S.tb = null;
  try {
    adoptLink(await adoptRemoteLink(line, { onNoise: noise }));
  } catch (e) {
    S.line = null; S.remote = null; await line.close(); setMode("off"); throw e;
  }
  startKeepalive(line);
  $("#btn-reconnect").hidden = true;
  $("#connect-status").textContent = `Connected to ${device.name || "the board"} over Bluetooth, as ${S.link.hello.user}.`;
  if (S.pane === "connect" || S.pane === "home") await showPane("home");
  else if (LINK_PANES.has(S.pane)) await showPane(S.pane);
}

function renderPair() {
  const block = $("#ble-pair-block");
  const h = S.link ? S.link.hello : null;
  block.hidden = !(S.bluetooth && h && h.ble === "1" && !S.remote);
}

async function pairBle() {
  const h = S.link.hello;
  const pw = await ask({ title: `Password for ${h.user}`, body: "Pairing proves it is you. The password goes to the board over this cable, and is not kept.",
                         input: "", ok: "Pair", secret: true });
  if (pw == null) return;
  const b64 = (t) => btoa(String.fromCharCode(...new TextEncoder().encode(t)));
  const ua = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "a computer";
  const { final } = await S.link.request(`BTPAIR ${b64(pw)} ${b64(`RPC Studio on ${ua}`)}`);
  const kv = final.kv();
  const key = await importSecret(hexToBytes(kv.secret));
  const name = decodeURIComponent(kv.name || "RPCortex");
  await saveCred({ id: kv.id, key, name, user: h.user, board: h.board, at: Date.now() });
  $("#ble-pair-status").textContent = `Paired with ${name} as ${h.user}. ` + (kv.on === "1"
    ? "Its Bluetooth link is on: Connect over Bluetooth on the Connect tab."
    : "Its Bluetooth link is off; turn it on (it needs sudo), then Connect over Bluetooth on the Connect tab.");
  $("#btn-ble-on").hidden = kv.on === "1";
  renderBle();
}

async function bleOn() {
  const r = await S.link.exec("sudo bt link on");
  $("#device-out").textContent = r.text;
  if (r.rc === 0) $("#btn-ble-on").hidden = true;
}

// --- Wi-Fi (LINK.md "Over SSH"), in the desktop app ---------------------------------

// Connect: the boards this computer is paired with, or, in a browser, why not.
async function renderWifi() {
  const part = $("#wifi-part"), note = $("#wifi-browser");
  if (!wifiSupported()) { part.hidden = true; note.hidden = false; return; }
  note.hidden = true;
  part.hidden = false;
  const boards = await wifiBoards();
  const list = $("#wifi-list");
  list.textContent = "";
  if (!boards.length) list.append(el("li", { class: "empty" }, "No board is paired yet. Find one on the network above, or connect one over the cable and pair it on the Device tab."));
  for (const b of boards) {
    const where = `${b.user}@${b.host}` + (b.port !== 22 ? `:${b.port}` : "");
    list.append(el("li", {}, el("span", {}, b.name), el("span", { class: "hint" }, where),
      el("button", { class: "primary wifi-go", onclick: () => connectWifi(b).catch((e) => {
        $("#connect-status").textContent = explain(e);
        fail(e);
      }) }, "Connect over Wi-Fi"),
      el("button", { class: "link-btn", onclick: () => changeAddress(b).catch(fail) }, "Change address"),
      el("button", { class: "link-btn", onclick: () => forgetWifi(b).catch(fail) }, "Forget")));
  }
}

async function connectWifi(b) {
  // One host tool at a time, across the cable and SSH: the cable lets go first.
  if (S.line) await disconnect();
  $("#connect-status").textContent = `Connecting to ${b.name} over Wi-Fi (${b.host})...`;
  say(`connecting to ${b.name} over Wi-Fi (${b.host})`);
  // A session that just ended (pairing's, or the cable's) can hold link mode for a
  // moment: "already running" is waited out, a few times.
  for (let tries = 0; ; tries++) {
    try { return await connectWifiOnce(b); } catch (e) {
      // "reset": a board turns a connection away at once while both its sessions are taken
      if (tries >= 3 || !/already running|reset by peer/.test(explain(e))) throw e;
      await sleep(1500);
    }
  }
}

async function connectWifiOnce(b) {
  const line = new SshLine(b);
  await line.open();
  S.port = null;
  S.lastWifi = b;
  S.line = line;
  S.remote = "wifi";
  S.tb = null;
  try {
    // The key signs in as the paired account: no login to ask for. A board that
    // ends the session here (one host tool at a time) says why, through the error.
    adoptLink(await adoptRemoteLink(line, { onNoise: noise }));
  } catch (e) {
    S.line = null; S.remote = null; await line.close(); setMode("off"); throw e;
  }
  line.onLost = lost;
  if (line.closed) { lost(); return; }
  startKeepalive(line);
  rememberBoard({ kind: "wifi", fingerprint: b.fingerprint, user: b.user });
  $("#btn-reconnect").hidden = true;
  $("#connect-status").textContent = `Connected to ${b.name} over Wi-Fi, as ${S.link.hello.user}.`;
  say(`connected to ${b.name} over Wi-Fi, as ${S.link.hello.user}`, "ok");
  if (S.pane === "connect" || S.pane === "home") await showPane("home");
  else if (LINK_PANES.has(S.pane)) await showPane(S.pane);
}

async function changeAddress(b) {
  const host = await ask({ title: `Address of ${b.name}`, input: b.host, ok: "Save",
    body: "Where the board is on this network: 'wifi status' on it shows the address. Pairing again over the cable updates it too." });
  if (!host || host === b.host) return;
  await wifiRemember({ ...b, host });
  await renderWifi();
}

// The cabled board this is: same SSH host key and same account.
function cabledIs(b) {
  return !!(S.link && !S.remote && S.wifiFp && S.wifiFp === b.fingerprint && S.link.hello.user === b.user);
}

async function forgetWifi(b) {
  const here = cabledIs(b);
  const yes = await ask({ title: `Forget ${b.name}?`, danger: true, ok: "Forget",
    body: here ? "This computer's key comes off the board, and it is no longer reachable over Wi-Fi until it is paired again."
      : "To connect over Wi-Fi again it has to be paired again over the cable. Its copy of this computer's key stays on the board until it is removed there (~/.ssh/authorized_keys), or until Forget is chosen with the board on the cable." });
  if (!yes) return;
  if (here) await unpairWifi(S.link, await wifiKey());
  await wifiForget(b);
  await renderWifi();
  await renderWifiPair();
  toast(here ? `Forgotten, and this computer's key is off ${b.name}.` : `Forgotten here. ${b.name} keeps this computer's key until it is removed there.`);
}

// Device: pair the cabled board, or say it is paired. Reads the board's SSH host key
// once per connection, while the Device tab is open, to know which board it is.
async function renderWifiPair() {
  const block = $("#wifi-pair-block");
  const h = S.link ? S.link.hello : null;
  if (!wifiSupported() || !h || S.remote || S.mode !== "link") { block.hidden = true; return; }
  block.hidden = false;
  const btn = $("#btn-wifi-pair"), forget = $("#btn-wifi-forget"), st = $("#wifi-pair-status");
  const can = wifiCapable(h);
  btn.disabled = !can.ok;
  forget.hidden = true;
  if (!can.ok) { st.textContent = can.why; return; }
  if (S.wifiFp === null && S.pane === "device") {
    S.wifiFp = "";
    try { S.wifiFp = parseFingerprint((await S.link.exec("ssh server fingerprint")).text) || ""; } catch (e) { S.wifiFp = ""; }
  }
  const known = S.wifiFp ? (await wifiBoards()).find((b) => cabledIs(b)) : null;
  if (known) {
    st.textContent = `Paired: ${known.user}@${known.host}. It is on the Connect tab under Without a cable. Pair again if its address changed.`;
    btn.textContent = "Pair again";
    forget.hidden = false;
    forget.onclick = () => forgetWifi(known).catch((e) => showError("device", e));
  } else {
    btn.textContent = "Pair this computer for Wi-Fi";
  }
}

async function pairWifiNow() {
  const link = await needLink();
  const st = $("#wifi-pair-status");
  const b = await pairWifi(link, await wifiKey(), { say: (t) => { st.textContent = t; } });
  await wifiRemember(b);
  S.wifiFp = b.fingerprint;
  await renderWifi();
  await renderWifiPair();
  st.textContent = `Paired with ${b.name} at ${b.host}, as ${b.user}. Connect over Wi-Fi on the Connect tab, with the cable or without it.`;
}

// --- boards on the network (desktop app) ------------------------------------------------

async function findBoards() {
  const btn = $("#btn-scan"), st = $("#scan-status"), list = $("#scan-list");
  btn.disabled = true;
  st.textContent = "Looking at port 22 across this computer's networks";
  st.classList.add("busy");
  say("looking for boards on this network");
  const t0 = Date.now();
  try {
    const scanned = await scanBoards();
    // Boards added by their address stay in the list when the scan does not see them.
    S.found = [...scanned, ...S.found.filter((x) => x.manual && !scanned.some((f) => f.host === x.host && f.port === x.port))];
  } catch (e) {
    st.textContent = explain(e);
    st.classList.remove("busy");
    btn.disabled = false;
    throw e;
  }
  st.classList.remove("busy");
  btn.disabled = false;
  btn.textContent = "Look again";
  const n = S.found.filter((f) => !f.busy && !f.manual).length;
  st.textContent = `${n === 0 ? "No board" : n === 1 ? "One board" : n + " boards"} found in ${((Date.now() - t0) / 1000).toFixed(1)} s.`;
  say(st.textContent.toLowerCase(), n ? "ok" : "");
  renderFound();
  // A paired board found at a new address: its pairing follows it.
  for (const f of S.found) for (const p of f.paired || []) {
    if (p.host !== f.host && followsScan(p)) { await wifiRemember({ ...p, host: f.host, port: f.port }); toast(`${p.name} is at ${f.host} now; its pairing follows it.`); }
  }
  renderWifi();
  list.focus && list.querySelector("button") && list.querySelector("button").focus();
}

const shown = (f) => (f.port && f.port !== 22 ? `${f.host}:${f.port}` : f.host);

function renderFound() {
  const list = $("#scan-list");
  list.textContent = "";
  if (!S.found.length) {
    list.append(el("li", { class: "empty" }, "Nothing on this network answered as an RPCortex board. A board needs Wi-Fi joined ('wifi connect') and its SSH server on ('sudo ssh server on'), on the same network as this computer."));
    return;
  }
  for (const f of S.found) {
    if (f.busy) {
      list.append(el("li", {}, el("span", { class: "ip" }, shown(f)),
        el("span", { class: "what" }, "took the connection and closed it at once: a board with both its SSH sessions in use does that. Look again in a moment."), el("span")));
      continue;
    }
    const paired = f.paired || [];
    const what = el("span", { class: "what" }, f.version.replace(/^SSH-2\.0-/, ""), " · key ", el("b", { title: f.fingerprint || "" }, shortFingerprint(f.fingerprint) || "not seen"),
      paired.length ? ` · paired as ${paired.map((p) => p.user).join(", ")}` : "");
    const go = el("span", { class: "go" });
    for (const p of paired) {
      go.append(el("button", { class: "primary", onclick: () => connectWifi({ ...p, host: f.host, port: f.port }).catch((e) => {
        $("#connect-status").textContent = explain(e); fail(e); }) }, paired.length > 1 ? `Connect as ${p.user}` : "Connect"));
    }
    go.append(el("button", { class: paired.length ? "" : "primary", disabled: !f.fingerprint,
      title: f.fingerprint ? "" : "Its host key was not seen: look again", onclick: () => pairFound(f).catch(fail) },
      paired.length ? "Pair another account" : "Pair"));
    list.append(el("li", {}, el("span", { class: "ip" }, shown(f)), what, go));
  }
}

// "Add by address": a board a scan does not reach (another network, a tailnet). It is
// looked at the way a scanned one is, and handed to the same pairing; a board already
// paired is offered its Connect button instead.
async function addByAddress(e) {
  e.preventDefault();
  const btn = $("#btn-addr"), err = $("#addr-error"), st = $("#addr-status");
  err.hidden = true;
  let f;
  btn.disabled = true;
  st.classList.add("busy");
  try {
    const t = parseAddress($("#addr-host").value, $("#addr-port").value);
    st.textContent = `Looking at ${t.host}:${t.port}...`;
    say(`looking at ${t.host}:${t.port}`);
    f = await probeAddress($("#addr-host").value, $("#addr-port").value);
  } catch (e2) {
    err.textContent = explain(e2);
    err.hidden = false;
    st.textContent = "";
    return;
  } finally {
    btn.disabled = false;
    st.classList.remove("busy");
  }
  f = { ...f, manual: true };
  S.found = [f, ...S.found.filter((x) => !(x.host === f.host && x.port === f.port))];
  renderFound();
  const paired = f.paired || [];
  st.textContent = `${shown(f)} is an RPCortex board.` + (paired.length ? ` This computer is paired with it as ${paired.map((p) => p.user).join(", ")}.` : "");
  say(st.textContent.toLowerCase(), "ok");
  if (!paired.length) await pairFound(f).catch(fail);
}

// Pair a board found on the network: show its host key for the person to check
// against the board's own, ask for the account and its password, then pair over a
// password session and connect with this computer's key.
function pairFound(f) {
  const d = $("#netpair"), form = $("#np-form"), user = $("#np-user"), pass = $("#np-pass");
  const err = $("#np-error"), st = $("#np-status"), ok = $("#np-ok");
  $("#np-host").textContent = shown(f);
  $("#np-fp").textContent = f.fingerprint;
  err.hidden = true;
  st.textContent = "";
  const account = S.kept ? S.kept.settings.account : "";
  user.value = account && account !== "guest" ? account : "";
  pass.value = "";
  return new Promise((resolve) => {
    let busy = false;
    const end = (v) => { form.removeEventListener("submit", submit); $("#np-cancel").removeEventListener("click", cancel); d.removeEventListener("cancel", esc); pass.value = ""; d.close(); resolve(v); };
    const cancel = () => { if (!busy) end(null); };
    const esc = (e) => { if (busy) e.preventDefault(); else { e.preventDefault(); end(null); } };
    const submit = async (e) => {
      e.preventDefault();
      if (busy) return;
      const who = user.value.trim(), pw = pass.value;
      if (!validAccount(who) || !who) { err.textContent = "That is not an account name."; err.hidden = false; return; }
      busy = true; ok.disabled = true; err.hidden = true; st.classList.add("busy");
      try {
        const b = await pairOverNetwork(f, { user: who, password: pw }, { say: (t) => { st.textContent = t; }, onNoise: noise });
        pass.value = "";
        await wifiRemember(b);
        st.textContent = `Paired with ${b.name}. Connecting with this computer's key...`;
        end(b);
        toast(`Paired with ${b.name} at ${b.host}, as ${b.user}. From now on it connects with this computer's key.`);
        S.found = S.found.map((x) => x.host === f.host ? { ...x, paired: [...(x.paired || []).filter((p) => p.user !== b.user), b] } : x);
        renderFound();
        await renderWifi();
        await connectWifi(b).catch((e2) => { $("#connect-status").textContent = explain(e2); fail(e2); });
      } catch (e2) {
        err.textContent = explain(e2);
        err.hidden = false;
        st.textContent = "";
        pass.select();
      } finally {
        busy = false; ok.disabled = false; st.classList.remove("busy");
      }
    };
    form.addEventListener("submit", submit);
    $("#np-cancel").addEventListener("click", cancel);
    d.addEventListener("cancel", esc);
    d.showModal();
    if (user.value) pass.focus(); else user.focus();
  });
}

// At start, with "Reconnect to the last board" on: the cable if that board is
// plugged in (and this browser or app may open it), else the Wi-Fi board.
async function reconnectAtStart() {
  if (!S.kept || !S.kept.settings.reconnect || DEMO) return;
  const last = lastBoard();
  if (!last) return;
  try {
    if (last.kind === "usb" && S.serial) {
      const port = pickPort(await S.serial.getPorts(), last);
      if (!port) { say("the last board is not plugged in, or more than one like it is: choose one on Connect"); return; }
      say("reconnecting to the last board");
      await openPort(port);
    } else if (last.kind === "wifi" && wifiSupported()) {
      const b = (await wifiBoards()).find((x) => x.fingerprint === last.fingerprint && x.user === last.user);
      if (!b) return;
      await connectWifi(b);
    }
  } catch (e) {
    $("#connect-status").textContent = `Could not reconnect to the last board: ${explain(e)}`;
    say(`could not reconnect to the last board: ${explain(e)}`, "err");
  }
}

// --- start ------------------------------------------------------------------------

async function start() {
  drawIcons();
  if (DEMO) {
    const { demoSerial, demoBluetooth } = await import("./demo.js");
    S.serial = demoSerial();
    S.bluetooth = demoBluetooth();
    $("#connect-status").textContent = "Demo mode: a pretend device stands in for a real one. Choose device to connect to it.";
  } else if (tauriPresent()) {
    // The desktop app: its own serial ports, in Web Serial's shape.
    S.serial = tauriSerial();
    S.serial.addEventListener("connect", () => { if (!S.line && S.port) $("#btn-reconnect").hidden = false; });
  } else if (webSerialSupported()) {
    S.serial = navigator.serial;
    S.serial.addEventListener("connect", () => { if (!S.line && S.port) $("#btn-reconnect").hidden = false; });
  } else {
    $("#unsupported").hidden = false;
    $("#btn-choose").disabled = true;
    const phone = (navigator.userAgentData && navigator.userAgentData.mobile) || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
    if (phone) $("#unsupported-why").textContent = navigator.bluetooth
      ? "Phones and tablets cannot open serial ports from a browser. A board this browser has been paired with can be reached over Bluetooth, below."
      : "Phones and tablets cannot open serial ports from a browser.";
    else if (!isSecureContext) $("#unsupported-why").textContent = "Serial ports are offered only to a secure page: open this one over https, or as http://localhost.";
  }

  // The settings: the desktop app's file, or this browser's storage.
  S.store = settingsStore({ core: tauriPresent() ? window.__TAURI__.core : null });
  try { S.kept = await S.store.load(); } catch (e) { S.kept = await settingsStore({ core: null }).load(); S.store = settingsStore({ core: null }); }
  S.launchTheme = S.kept.launchTheme;
  mark("settings read");
  applyLook();
  S.watch = watchSettings(S.store, S.kept, settingsChanged);
  $("#btn-theme").addEventListener("click", () => nextTheme());
  $("#set-theme").addEventListener("change", (e) => chooseTheme(e.target.value));
  $("#th-dup").addEventListener("click", () => duplicateChosen().catch(fail));
  $("#th-edit").addEventListener("click", () => {
    const name = $("#set-theme").value.slice(2);
    editTheme({ name, theme: S.kept.settings.custom_themes[name] }, name).catch(fail);
  });
  $("#th-del").addEventListener("click", () => deleteChosen().catch(fail));
  const mq = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
  if (mq && mq.addEventListener) mq.addEventListener("change", applyLook);
  const acc = $("#set-account");
  const saveAccount = () => {
    const v = acc.value.trim();
    if (!validAccount(v)) { say("That is not an account name: up to 24 letters, digits and signs, no spaces or slashes.", "err"); return; }
    if (S.kept && v !== S.kept.settings.account) saveSettings({ account: v }, v ? (v === "guest" ? "log in as guest, without asking" : `log in as ${v}`) : "ask for the account each time");
  };
  acc.addEventListener("change", saveAccount);
  acc.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveAccount(); } });
  // The arrow keys move between choices, as in any group of radio buttons.
  for (const g of ["#looks", "#look-scheme", "#look-d2"]) $(g).addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const all = [...$(g).children];
    const next = all[(all.indexOf(document.activeElement) + step + all.length) % all.length];
    next.focus(); next.click();
  });
  $("#set-reconnect").addEventListener("click", () => { const v = !S.kept.settings.reconnect; saveSettings({ reconnect: v }, "reconnect to the last board · " + (v ? "on" : "off")); });
  $("#set-motion").addEventListener("click", () => { const v = !S.kept.settings.motion; saveSettings({ motion: v }, "animations · " + (v ? "on" : "off")); });
  $("#set-dot").addEventListener("click", () => { const v = !S.kept.settings.tell_dot; saveSettings({ tell_dot: v }, "tell Dot about my devices · " + (v ? "on" : "off")); });
  $("#set-keys").addEventListener("click", showKeys);
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || typingInto(e.target)) return;
    if (!/^[jkt,?1-9]$/.test(e.key)) return;
    e.preventDefault();
    doKey(e.key);
  });
  for (const b of document.querySelectorAll("#keys [data-key]")) b.addEventListener("click", () => doKey(b.dataset.key));
  $("#btn-scan").addEventListener("click", () => findBoards().catch(fail));
  $("#addr-form").addEventListener("submit", (e) => addByAddress(e).catch(fail));

  // What the Firmware and Packages panes borrow from the page.
  const ctx = {
    el, ask, human, explain, toast, showError, transferRow, saveFile, demo: DEMO,
    releasesBase: new URLSearchParams(location.search).get("releases") || undefined,
    link: () => (S.mode === "link" && S.link && !S.link.dropped ? S.link : null),
    line: () => S.line,
    connected: () => !!S.line,
    knownPort: () => !!S.port,
    needLink,
    waitForDevice,
    console: consoleFor,
    bootsel: bootselNow,
    showPane,
    // For the install box: what is plugged in, and the BOOTSEL drives the desktop app can see.
    ports: async () => (await S.serial.getPorts()).map((p) => {
      const i = p.getInfo ? p.getInfo() : {};
      return { vid: i.usbVendorId, pid: i.usbProductId };
    }),
    drives: async () => (tauriPresent() ? window.__TAURI__.core.invoke("bootsel_drives") : []),
  };
  S.fw = firmwarePane(ctx);
  S.pk = packagesPane(ctx);
  S.img = imagePane(Object.assign({}, ctx, {
    saveFileWait,
    desktop: tauriPresent,
    invoke: () => (tauriPresent() ? window.__TAURI__.core.invoke : null),
    writeImage: (u, ol) => S.fw.writeImage(u, ol),
  }));
  S.comp = companionPane(Object.assign({}, ctx, { saveFileWait }));
  S.home = homePane(Object.assign({}, ctx, {
    showPane, runInTerminal, changeAccount, sawPackages: dot.packages,
    toastError: (e) => toast(explain(e), true),
  }));

  for (const b of document.querySelectorAll(".tabs button")) {
    b.tabIndex = b.getAttribute("aria-selected") === "true" ? 0 : -1;
    b.addEventListener("click", () => showPane(b.dataset.pane));
  }
  $(".tabs").addEventListener("keydown", tabKeys);
  $("#btn-choose").addEventListener("click", choosePort);
  // Web Bluetooth: Chromium browsers, on a secure page (LINK.md "Over Bluetooth").
  if (!DEMO && globalThis.navigator && navigator.bluetooth) S.bluetooth = navigator.bluetooth;
  $("#btn-ble").addEventListener("click", () => connectBle().catch((e) => {
    $("#connect-status").textContent = explain(e);
    fail(e);
  }));
  $("#btn-ble-pair").addEventListener("click", () => pairBle().catch((e) => showError("device", e)));
  $("#btn-ble-on").addEventListener("click", () => bleOn().catch((e) => showError("device", e)));
  renderBle();
  $("#btn-wifi-pair").addEventListener("click", () => pairWifiNow().catch((e) => showError("device", e)));
  renderWifi();
  $("#btn-reconnect").addEventListener("click", reconnect);
  $("#btn-disconnect").addEventListener("click", () => disconnect().catch(fail));
  $("#btn-bootsel").addEventListener("click", () => bootsel().catch(fail));
  $("#btn-ctrlc").addEventListener("click", () => { if (S.line && S.mode !== "link") S.line.write(new Uint8Array([3])).catch(fail); });
  $("#btn-clear").addEventListener("click", () => { if (S.term) S.term.clear(); });

  $("#btn-up").addEventListener("click", () => loadDir(parentPath(S.cwd)).catch(fail));
  $("#btn-refresh").addEventListener("click", () => loadDir(S.cwd).catch(fail));
  $("#btn-mkdir").addEventListener("click", () => newFolderHere().catch(fail));
  $("#btn-upload").addEventListener("click", () => $("#upload-input").click());
  $("#upload-input").addEventListener("change", (e) => { const f = [...e.target.files]; e.target.value = ""; uploadFiles(f).catch(fail); });
  wireFiles();

  $("#run-form").addEventListener("submit", (e) => { e.preventDefault(); runCommand($("#run-input").value); });
  $("#run-stop").addEventListener("click", () => { if (S.runAbort) S.runAbort.abort(); });
  $("#run-input").addEventListener("keydown", (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    histPos = Math.max(-1, Math.min(history.length - 1, histPos + (e.key === "ArrowUp" ? 1 : -1)));
    $("#run-input").value = histPos < 0 ? "" : history[histPos];
  });
  renderHistory();

  for (const b of document.querySelectorAll("#pane-device [data-cmd]")) b.addEventListener("click", () => deviceCommand(b.dataset.cmd).catch(fail));
  $("#btn-reboot").addEventListener("click", () => reboot().catch(fail));

  // Leaving the page: say goodbye if we can. If not, the device leaves link
  // mode on its own three seconds after the port closes.
  addEventListener("pagehide", () => { if (S.line && S.mode === "link") S.line.write(enc.encode("BYE\n")).catch(() => {}); });
  setMode("off");

  // Last, because it may wait on the CDN; until it is ready the device's
  // output is held for it (see termWrite).
  const term = await createTerminal($("#term"), (bytes) => { if (S.line && S.mode !== "link" && S.mode !== "switching") (S.tb ? S.tb.key(bytes) : S.line.write(bytes)).catch(fail); });
  if (term.kind === "plain") $("#term-note").textContent = `A plain terminal is in use: xterm.js could not be loaded (${term.reason}).`;
  S.term = term;
  mark("terminal ready");
  if (pending.length) { for (const b of pending) term.write(b); pending.length = 0; }
  await showPane(S.pane);          // Home, drawn with or without a board
  mark("home drawn");
  await reconnectAtStart();
  mark("start finished");
}

start().catch(fail);
