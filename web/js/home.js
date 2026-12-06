// Home: the board at a glance and everything Studio does, as a launcher.
//
// Laid out the way a handheld's home screen is: the device first (what it is, how
// it is doing), then large tiles for what can be done with it, then the apps on the
// board itself, each one click away. The tabs are still there for keyboards and
// screen readers; this is the way in for everyone else.
//
// Everything shown comes from two link commands, `fetch` (uptime, memory, storage,
// network) and `apps` (what is installed), so one refresh is two requests.

const TOOLS = [
  { pane: "terminal", title: "Terminal", note: "the console, as on a serial cable", icon: "M4 6l5 5-5 5M11 17h9" },
  { pane: "files", title: "Files", note: "browse, send and fetch files", icon: "M3 6h7l2 2h9v11H3z" },
  { pane: "run", title: "Run", note: "a command, and whether it worked", icon: "M7 4l12 8-12 8z" },
  { pane: "packages", title: "Packages", note: "install from the repository", icon: "M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8" },
  { pane: "firmware", title: "Firmware", note: "the latest release, and updating", icon: "M12 3v12M7 10l5 5 5-5M4 20h16" },
  { pane: "device", title: "Device", note: "memory, storage, tasks, log, restart", icon: "M6 4h12v16H6zM9 8h6M9 12h6M9 16h3" },
];

// What `fetch` says, read out of its text (colours removed first).
export function parseFetch(text) {
  const t = String(text || "").replace(/\x1b\[[0-9;]*m/g, "");
  const pair = (label) => {
    const m = t.match(new RegExp(label + "\\s+(\\d+)\\s*/\\s*(\\d+)\\s*KB"));
    return m ? { used: +m[1], total: +m[2] } : null;
  };
  const line = (label) => {
    const m = t.match(new RegExp("\\b" + label + "\\s{2,}([^\\n]+)"));
    return m ? m[1].trim() : null;
  };
  return { memory: pair("Memory"), disk: pair("Disk"), uptime: line("Uptime"),
           network: line("Network"), cpu: line("CPU") };
}

// The packages `apps` lists: [{name, commands, resident}]. A resident one is a name and a
// size; one that loads when used names its commands.
export function parseApps(text) {
  const out = [];
  for (const raw of String(text || "").replace(/\x1b\[[0-9;]*m/g, "").split("\n")) {
    const l = raw.trim();
    if (!l || l.startsWith("(")) continue;
    let m = l.match(/^(\S+)\s+loads when used:\s*(.+)$/);
    if (m) { out.push({ name: m[1], commands: m[2].split(",").map((c) => c.trim()).filter(Boolean), resident: false }); continue; }
    m = l.match(/^(\S+)\s+\d+\s*B$/);
    if (m) out.push({ name: m[1], commands: [m[1]], resident: true });
  }
  return out;
}

export function homePane(ctx) {
  const { el } = ctx;
  const $ = (s) => document.querySelector(s);

  function icon(path) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", path);
    svg.append(p);
    return svg;
  }

  // A gauge starts empty and fills to its value (the width is set a frame later,
  // so it moves; with animations off it is simply there).
  function gauge(label, v) {
    const pct = v && v.total ? Math.round((v.used * 100) / v.total) : 0;
    const fill = el("span", { style: "width:0%" });
    const bar = el("div", { class: "gauge-bar", role: "meter", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct) }, fill);
    fill.dataset.level = pct >= 90 ? "high" : pct >= 75 ? "mid" : "ok";
    const later = globalThis.requestAnimationFrame || ((f) => setTimeout(f, 16));
    later(() => later(() => { fill.style.width = pct + "%"; }));
    return el("div", { class: "gauge" },
      el("div", { class: "gauge-head" }, el("span", {}, label),
         el("span", { class: "gauge-num" }, v ? `${v.used} / ${v.total} KB` : "—")),
      bar);
  }

  function renderTools() {
    const grid = $("#home-tools");
    grid.replaceChildren();
    for (const t of TOOLS) {
      grid.append(el("button", { type: "button", onclick: () => ctx.showPane(t.pane) },
        icon(t.icon), el("span", { class: "launch-title" }, t.title), el("span", { class: "launch-note" }, t.note)));
    }
  }

  function renderDevice(hello, facts, why) {
    const card = $("#home-device");
    card.replaceChildren();
    if (!hello && why) {
      // Connected, but it would not talk link mode: firmware from before it, a v1
      // board, or a link that failed. The Terminal still works.
      card.append(el("div", { class: "home-empty" },
        el("p", {}, `A board is connected, but it did not answer in link mode (${why}). The Terminal still works.`),
        el("button", { class: "primary", type: "button", onclick: () => ctx.showPane("terminal") }, "Open the Terminal")));
      return;
    }
    if (!hello) {
      const unsupported = document.querySelector("#unsupported");
      const why2 = unsupported && !unsupported.hidden ? document.querySelector("#unsupported-why") : null;
      card.append(el("div", { class: "home-empty" },
        el("p", {}, why2 ? why2.textContent + " The Connect page says what works instead." : "No board connected."),
        el("button", { class: "primary", type: "button", onclick: () => ctx.showPane("connect") },
           why2 ? "Why, and what works" : "Connect a board")));
      return;
    }
    const f = facts || {};
    card.append(
      el("div", { class: "home-id" },
        el("div", { class: "home-board" }, el("span", { class: "dot live", "aria-hidden": "true" }), hello.board || "board"),
        el("div", { class: "home-os" }, hello.os ? `${hello.os}${hello.build ? " · build " + hello.build : ""}` : ""),
        el("div", { class: "home-meta" }, [hello.user && `signed in as ${hello.user}`, f.uptime && `up ${f.uptime}`,
                                           f.network && (f.network === "offline" ? "offline" : `on ${f.network}`)]
          .filter(Boolean).join("  ·  ")),
        hello.user && ctx.changeAccount ? el("button", { class: "link-btn", type: "button",
          title: hello.user === "guest" ? "Log in with an account that can use sudo" : "Log out and log in as someone else",
          onclick: () => ctx.changeAccount().catch(ctx.toastError) },
          hello.user === "guest" ? "Log in" : "Change account") : null),
      el("div", { class: "home-gauges" }, gauge("Memory", f.memory), gauge("Storage", f.disk)));
  }

  function renderApps(apps) {
    const grid = $("#home-apps");
    grid.replaceChildren();
    const runnable = [];
    for (const a of apps) for (const c of a.commands) runnable.push({ pkg: a.name, cmd: c });
    if (!runnable.length) {
      grid.append(el("p", { class: "hint" }, "No packages on the board yet. Packages has the repository."));
      return;
    }
    for (const r of runnable) {
      grid.append(el("button", { type: "button", title: `Open ${r.cmd} in the Terminal`,
                                 onclick: () => ctx.runInTerminal(r.cmd).catch(ctx.toastError) },
        el("span", { class: "launch-glyph", "aria-hidden": "true" }, r.cmd.slice(0, 2)),
        el("span", { class: "launch-title" }, r.cmd),
        el("span", { class: "launch-note" }, r.pkg === r.cmd ? "package" : r.pkg)));
    }
  }

  async function show() {
    renderTools();
    if (!ctx.connected()) { renderDevice(null); renderApps([]); return; }
    let link = null, why = null;
    try { link = await ctx.needLink(); } catch (e) { why = (e && e.message) || String(e); }
    if (!link) { renderDevice(null, null, why || "no answer"); renderApps([]); return; }
    renderDevice(link.hello, null);
    try {
      const [f, a] = [await link.exec("fetch"), await link.exec("apps")];
      renderDevice(link.hello, parseFetch(f.text));
      renderApps(parseApps(a.text));
    } catch (e) {
      ctx.showError("home", e);
    }
  }

  return { show };
}
