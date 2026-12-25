// The terminal: xterm.js from the copy beside the page (vendor/xterm, the same
// files as the pinned CDN copy, checked against the same integrity hashes),
// then the CDN, and a plain terminal that needs nothing if neither loads. The
// desktop app's content policy allows only the local copy.

const CDN = "https://cdn.jsdelivr.net/npm/";
const XTERM = {
  js: [CDN + "@xterm/xterm@5.5.0/lib/xterm.js", "sha384-M169f14mRZOXm3hD/v2Ti0ThIT/RnAQagXA9nlE15yHAtrW19gdePJh/HaTzUOe/"],
  css: [CDN + "@xterm/xterm@5.5.0/css/xterm.css", "sha384-8Xk9wy/gzEDUKrXtrmCFa2bBuK3BpjpDuL/p0SeKQX19Khl/M+lHOgD/CyYf7efP"],
  fit: [CDN + "@xterm/addon-fit@0.10.0/lib/addon-fit.js", "sha384-iF+jqbuti4XlB64clWgFWYEscb+UnSRv3VgVikGYZu+otNFnSHr7y7NcKfBnGizn"],
};

const enc = new TextEncoder();

function load(tag, url, integrity) {
  return new Promise((resolve, reject) => {
    const el = document.createElement(tag);
    if (tag === "script") el.src = url;
    else { el.rel = "stylesheet"; el.href = url; }
    el.integrity = integrity;
    el.crossOrigin = "anonymous";
    el.onload = resolve;
    el.onerror = () => reject(new Error("could not load " + url));
    document.head.appendChild(el);
  });
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// The sixteen colours a program on the board asks for by number, in the look's own shades
// (--term-ansi in css/looks.css); the TUI look names none and keeps xterm's.
const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
export function ansi(list) {
  const c = String(list || "").trim().split(/\s+/);
  if (c.length !== 16) return {};
  return Object.fromEntries(c.map((v, i) => [i < 8 ? ANSI[i] : "bright" + ANSI[i - 8][0].toUpperCase() + ANSI[i - 8].slice(1), v]));
}

function theme() {
  return {
    ...ansi(cssVar("--term-ansi")),
    background: cssVar("--term-bg"), foreground: cssVar("--term-fg"),
    cursor: cssVar("--accent"), selectionBackground: cssVar("--term-sel"),
  };
}

const fontReady = async () => { try { await document.fonts.load("14px " + cssVar("--mono")); } catch (e) { /* the next in the list, then */ } };

// vendor/xterm/<file> first, the CDN second: one is the other's copy, checked
// against the same hash, so whichever arrives is the same bytes.
async function loadEither(tag, [url, integrity]) {
  const local = new URL("../vendor/xterm/" + url.split("/").pop(), import.meta.url).href;
  try { await load(tag, local, integrity); } catch (e) { await load(tag, url, integrity); }
}

async function xterm(container, onKeys) {
  await Promise.all([loadEither("script", XTERM.js), loadEither("link", XTERM.css)]);
  let fit = null;
  try { await loadEither("script", XTERM.fit); } catch (e) { /* fixed size then */ }
  const T = globalThis.Terminal;
  if (!T) throw new Error("xterm.js did not define Terminal");
  await fontReady();                              // xterm measures a letter once: it has to be the right font's
  const term = new T({
    cursorBlink: true, fontSize: 14, scrollback: 5000, theme: theme(),
    fontFamily: cssVar("--mono") || "monospace",
  });
  if (globalThis.FitAddon) {
    fit = new globalThis.FitAddon.FitAddon();
    term.loadAddon(fit);
  }
  term.open(container);
  term.onData((s) => onKeys(enc.encode(s)));
  const refit = () => { try { if (fit && container.offsetParent) fit.fit(); } catch (e) { /* hidden */ } };
  new ResizeObserver(refit).observe(container);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { term.options.theme = theme(); });
  return {
    kind: "xterm",
    write: (bytes) => term.write(bytes),
    clear: () => term.clear(),
    focus: () => term.focus(),
    fit: refit,
    retheme: () => {
      term.options.theme = theme();
      fontReady().then(() => { term.options.fontFamily = cssVar("--mono") || "monospace"; refit(); });
    },
  };
}

const KEYS = {
  Enter: "\r", Backspace: "\x7f", Tab: "\t", Escape: "\x1b",
  ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D",
  Home: "\x1b[H", End: "\x1b[F", Delete: "\x1b[3~", PageUp: "\x1b[5~", PageDown: "\x1b[6~",
};

// Enough of a terminal for a shell: text, carriage returns and backspaces,
// colour dropped.
function plain(container, onKeys) {
  const pre = document.createElement("pre");
  pre.className = "plain-term";
  pre.tabIndex = 0;
  pre.setAttribute("aria-label", "Device console");
  container.appendChild(pre);
  const dec = new TextDecoder();
  const lines = [""];
  let col = 0;
  let esc = "";
  const render = () => {
    pre.textContent = lines.join("\n");
    pre.scrollTop = pre.scrollHeight;
  };
  pre.addEventListener("keydown", (e) => {
    let s = null;
    if (e.ctrlKey && !e.altKey && e.key.length === 1) {
      const c = e.key.toUpperCase().charCodeAt(0);
      if (c >= 64 && c <= 95) s = String.fromCharCode(c - 64);
    } else if (KEYS[e.key]) s = KEYS[e.key];
    else if (e.key.length === 1 && !e.metaKey) s = e.key;
    if (s !== null) { e.preventDefault(); onKeys(enc.encode(s)); }
  });
  pre.addEventListener("paste", (e) => {
    e.preventDefault();
    onKeys(enc.encode(e.clipboardData.getData("text").replace(/\r?\n/g, "\r")));
  });
  return {
    kind: "plain",
    write(bytes) {
      for (const ch of dec.decode(bytes, { stream: true })) {
        if (esc) {
          esc += ch;
          if (esc.length > 1 && /[@-~]/.test(ch) && !(esc.length === 2 && ch === "[")) esc = "";
          continue;
        }
        if (ch === "\x1b") { esc = ch; continue; }
        let cur = lines[lines.length - 1];
        if (ch === "\n") { lines.push(""); col = 0; if (lines.length > 3000) lines.splice(0, 500); continue; }
        if (ch === "\r") { col = 0; continue; }
        if (ch === "\b") { col = Math.max(0, col - 1); continue; }
        if (ch < " " && ch !== "\t") continue;
        cur = cur.padEnd(col) ;
        lines[lines.length - 1] = cur.slice(0, col) + ch + cur.slice(col + 1);
        col++;
      }
      render();
    },
    clear() { lines.length = 0; lines.push(""); col = 0; render(); },
    focus() { pre.focus(); },
    fit() {},
  };
}

export async function createTerminal(container, onKeys) {
  try {
    return await xterm(container, onKeys);
  } catch (e) {
    container.textContent = "";
    const t = plain(container, onKeys);
    t.reason = e.message;
    return t;
  }
}
