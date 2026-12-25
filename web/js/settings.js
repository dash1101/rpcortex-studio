// Studio's settings: the theme, the account to log in as, reconnecting to the last
// board at start, animations, and telling Dot on the desktop about devices (dot.js).
//
// In the desktop app they are kept in the file Studio shares with its terminal
// program and with Orbit (rpc-tui/config.json in the system's settings folder;
// desktop/src-tauri/src/config.rs), so a change made in Orbit's settings for RPCortex
// Studio reaches a running app: the page asks for them every few seconds and applies
// them when the file has changed. In a browser they are kept in this browser's own
// storage. Either way the page sees the same values.
//
// No password is ever kept: `account` is a name.

import { BUILTIN, customFrom, checkCustomThemes } from "./themes.js";
import { LOOKS, D2_COLORS } from "./looks.js";

const oneOf = (o, k) => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);

export const THEMES = BUILTIN;
export const THEME_NAMES = { tui: "dusk", phosphor: "phosphor", amber: "amber", ember: "ember", frost: "frost",
  lilac: "lilac", mono: "mono", ocean: "ocean", paper: "paper" };
export const DEFAULTS = Object.freeze({ theme: null, account: "", reconnect: true, motion: true, tell_dot: true, custom_theme: null, custom_themes: Object.freeze({}), look: null, scheme: null, d2_color: "red" });

const LOCAL_KEY = "rpc-studio-settings";
const OLD_THEME_KEY = "rpc-web-theme";       // the theme switch before Settings
const LAST_KEY = "rpc-studio-last";

/** An account name a board allows (sshserver.cpp name_sane), or empty. */
export function validAccount(a) {
  return typeof a === "string" && (a === "" || (a.length <= 24 && a !== "." && a !== ".." && /^[\x21-\x7e]+$/.test(a) && !/[/\\]/.test(a)));
}

/** The values out of whatever was stored, each one checked, with defaults. */
export function normalize(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const custom = customFrom(r.custom_themes);
  return {
    theme: THEMES.includes(r.theme) ? r.theme : null,
    account: validAccount(r.account) ? r.account : "",
    reconnect: typeof r.reconnect === "boolean" ? r.reconnect : true,
    motion: typeof r.motion === "boolean" ? r.motion : true,
    tell_dot: typeof r.tell_dot === "boolean" ? r.tell_dot : true,
    // A custom theme chosen has to be there; custom themes are described in themes.js.
    custom_theme: typeof r.custom_theme === "string" && Object.prototype.hasOwnProperty.call(custom, r.custom_theme) ? r.custom_theme : null,
    custom_themes: custom,
    look: oneOf(LOOKS, r.look) ? r.look : null,
    scheme: r.scheme === "dark" || r.scheme === "light" ? r.scheme : null,
    d2_color: D2_COLORS.includes(r.d2_color) ? r.d2_color : "red",
  };
}

/** A patch that may be written: only these keys, each a value it can have. */
export function checkPatch(patch) {
  for (const [k, v] of Object.entries(patch)) {
    const ok = k === "theme" ? (v === null || THEMES.includes(v))
      : k === "account" ? validAccount(v)
      : (k === "reconnect" || k === "motion" || k === "tell_dot") ? typeof v === "boolean"
      : k === "custom_theme" ? (v === null || typeof v === "string")
      : k === "look" ? v === null || oneOf(LOOKS, v)
      : k === "scheme" ? (v === null || v === "dark" || v === "light")
      : k === "d2_color" ? D2_COLORS.includes(v)
      : k === "custom_themes" ? !!safe(() => checkCustomThemes(v), false)
      : false;
    if (!ok) throw new Error(`${k}: that is not a value it can have`);
  }
  return patch;
}

/**
 * The theme to draw: the one the app was started with (Orbit's, `--theme`), until
 * the saved one changes; else the saved one; else the system's light or dark.
 */
export function pickTheme({ saved, launch, systemDark }) {
  if (launch && THEMES.includes(launch)) return launch;
  if (saved && THEMES.includes(saved)) return saved;
  return systemDark ? "tui" : "paper";
}

const safe = (f, d) => { try { return f(); } catch (e) { return d; } };

/** The store: `core` is the desktop app's (window.__TAURI__.core), else `storage`. */
export function settingsStore({ core = null, storage = globalThis.localStorage } = {}) {
  if (core) {
    return {
      kind: "file",
      async load() {
        const r = await core.invoke("studio_settings");
        return { settings: normalize(r.settings), stamp: r.stamp, path: r.path, dataDir: r.dataDir, launchTheme: r.launchTheme || null };
      },
      async save(patch) {
        const r = await core.invoke("studio_settings_set", { patch: checkPatch(patch) });
        return { settings: normalize(r.settings), stamp: r.stamp, path: r.path, dataDir: r.dataDir, launchTheme: r.launchTheme || null };
      },
    };
  }
  const read = () => {
    const raw = safe(() => JSON.parse(storage.getItem(LOCAL_KEY) || "null"), null);
    if (raw) return normalize(raw);
    // Before Settings, the theme switch kept just the theme ("light"/"dark" earlier still).
    const old = safe(() => storage.getItem(OLD_THEME_KEY), null);
    const theme = old === "light" ? "paper" : old === "dark" ? "tui" : old;
    return normalize({ theme });
  };
  return {
    kind: "browser",
    async load() { const s = read(); return { settings: s, stamp: JSON.stringify(s), path: null, dataDir: null, launchTheme: null }; },
    async save(patch) {
      const s = normalize({ ...read(), ...checkPatch(patch) });
      safe(() => storage.setItem(LOCAL_KEY, JSON.stringify(s)));
      return { settings: s, stamp: JSON.stringify(s), path: null, dataDir: null, launchTheme: null };
    },
  };
}

/**
 * Ask the store every `ms` and call `apply(next, prev)` when what is kept has
 * changed (Orbit, or the terminal program, wrote the file). Returns a stop function.
 */
export function watchSettings(store, first, apply, ms = 3000) {
  let last = first;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const next = await store.load();
      if (next.stamp !== last.stamp) { const prev = last; last = next; apply(next, prev); }
    } catch (e) { /* the next try */ } finally { busy = false; }
  };
  const t = setInterval(tick, ms);
  const focus = () => tick();
  if (globalThis.addEventListener) globalThis.addEventListener("focus", focus);
  return {
    seen(r) { last = r; },          // a save made here: not news
    stop() { clearInterval(t); if (globalThis.removeEventListener) globalThis.removeEventListener("focus", focus); },
  };
}

// --- the board used last, for reconnecting at start ------------------------------------

/** {kind: "usb", vid, pid, path?} or {kind: "wifi", fingerprint, user}, or null. `path`
 *  is the desktop app's name for the port, which tells two boards of a kind apart. */
export function lastBoard(storage = globalThis.localStorage) {
  const v = safe(() => JSON.parse(storage.getItem(LAST_KEY) || "null"), null);
  if (!v || typeof v !== "object") return null;
  if (v.kind === "usb" && Number.isInteger(v.vid) && Number.isInteger(v.pid)) {
    return typeof v.path === "string" && v.path ? { kind: "usb", vid: v.vid, pid: v.pid, path: v.path } : { kind: "usb", vid: v.vid, pid: v.pid };
  }
  if (v.kind === "wifi" && typeof v.fingerprint === "string" && typeof v.user === "string") return { kind: "wifi", fingerprint: v.fingerprint, user: v.user };
  return null;
}

/**
 * Which of `ports` is the board used last: the same port by name when that is
 * known; else the one port of that kind. Null when there is none, or several and
 * nothing to tell them apart (then it is not guessed).
 */
export function pickPort(ports, last) {
  if (!last || last.kind !== "usb") return null;
  const info = (p) => (p.getInfo ? p.getInfo() : {});
  const kind = ports.filter((p) => { const i = info(p); return i.usbVendorId === last.vid && i.usbProductId === last.pid; });
  if (last.path) { const same = kind.find((p) => p.path === last.path); if (same) return same; }
  return kind.length === 1 ? kind[0] : null;
}

export function rememberBoard(b, storage = globalThis.localStorage) {
  safe(() => (b ? storage.setItem(LAST_KEY, JSON.stringify(b)) : storage.removeItem(LAST_KEY)));
}
