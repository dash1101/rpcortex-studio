// Packages: what the device has, against the v2 repository index, with the
// device's own version comparison (`pkg upgrade`'s), and installs, upgrades
// and removals with sudo.
//
// Everything is downloaded here, checked against the index's SHA-256 and sent
// to the device, so a board with no Wi-Fi is kept up to date the same way.
// The top half has no DOM and runs in the tests (test/pkgs.test.js); the pane
// at the bottom is the page's.

import { installPackage, quote, stripAnsi, RpcError } from "./link.js";
import { REPO_DEFAULT, boardArch, buildFor, choose, download, isMulti, loadIndex, pickBuild, runsOn } from "./repo.js";
import { thinFor } from "./fatapp.js";
import { versionCmp, deviceVersion } from "./version.js";
import { OK, check, tag, explain as explainCompat, parseFeatures } from "./pkgcompat.js";

// What the board runs: HELLO says (from v2.01-beta), or the board's name.
export function linkArch(hello) {
  const said = hello ? hello.arch : null;
  return said === "armv6m" || said === "armv8m" || said === "xtensa" ? said : boardArch(hello ? hello.board : null);
}

// `_pkgs` is the machine-readable list (pkg.cpp): PKGS_BEGIN, OS:<ver>:<board>,
// PKG:<name>:<ver>, PKGS_END. `pkg list` is the person's, read only when the
// firmware has no `_pkgs`.
export function parseInstalled(text) {
  const t = stripAnsi(text || "");
  const out = { os: null, board: null, list: [] };
  if (t.includes("PKGS_BEGIN")) {
    for (const raw of t.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.startsWith("OS:")) { const p = line.split(":"); out.os = p[1] || null; out.board = p[2] || null; }
      else if (line.startsWith("PKG:")) {
        const p = line.split(":");
        if (p[1]) out.list.push({ name: p[1], ver: p.slice(2).join(":") });
      }
    }
    return out;
  }
  for (const raw of t.split(/\r?\n/)) {
    const m = /^\s{2,}(\S+)\s+(\S+)\s*$/.exec(raw);
    if (m) out.list.push({ name: m[1], ver: m[2] });
  }
  return out;
}

export async function readInstalled(link) {
  const r = await link.exec("_pkgs");
  if (r.rc === 0 && r.text.includes("PKGS_BEGIN")) return parseInstalled(r.text);
  return parseInstalled((await link.exec("pkg list")).text);
}

// The index entry this board would install for `name`, or null. Names match
// case-insensitively, as on the device.
function entryFor(index, name, arch) {
  try { return choose(index, name, arch); } catch (e) { return null; }
}

// What the board says about itself that a package can need (pkgcompat.js): its
// version as the updater compares it, and its features from the `Features:` line of
// `ver`. The package API is not shown to a host by any firmware yet, so it stays
// unknown and the API check is not made (the device's own loader still makes it).
// Anything the board does not say is null, and no check needs it.
export async function readHost(link) {
  const v = deviceVersion(link.hello);
  let features = null;
  try {
    const r = await link.exec("ver");
    if (r.rc === 0) features = parseFeatures(r.text);
  } catch (e) { /* firmware that has no ver, or a busy link: not known */ }
  return { os: v ? v.cmp : null, apiMajor: null, apiMinor: null, features };
}

const ARCH_NAME = { armv6m: "the Pico and Pico W", armv8m: "the Pico 2 and Pico 2 W", xtensa: "the ESP32-S3" };

// Whether this board can run `e`, and if not, why, before anything is downloaded:
// the architecture first (repo.js: a build it runs), then what the entry needs of the
// firmware (pkgcompat.js), the order `pkg` uses. { ok, kind, why, tag }; `why` is the
// sentence, `tag` the short form for a list. Without `arch` nothing is known.
export function entryCompat(e, arch, host) {
  if (!arch) return { ok: false, kind: "unknown-arch", why: "Connect a board first, so what it runs is known.", tag: "connect first" };
  const build = isMulti(e) ? pickBuild(e, arch) : (runsOn(e, arch) ? { url: e.url } : null);
  if (!build) {
    const why = e.arch === "armv8m" && arch === "armv6m"
      ? "Needs an RP2350 (Pico 2 or Pico 2 W); this board is an RP2040."
      : `Not built for ${ARCH_NAME[arch] || arch}.`;
    return { ok: false, kind: "arch", why, tag: e.arch === "armv8m" && arch === "armv6m" ? "needs an RP2350" : "not for this board" };
  }
  const c = check(e, build.url === e.url, host);
  if (c.code === OK) return { ok: true, kind: "ok", why: "", tag: "" };
  return { ok: false, kind: c.code, what: c.what, why: explainCompat(e, c, host, { esp: arch === "xtensa" }), tag: tag(c) };
}

// The entries of `index` that install over `name` (their `replaces` lists it).
function replacedBy(index, name, have) {
  const n = name.toLowerCase();
  for (const e of index) {
    if (have.has(e.name.toLowerCase())) continue;
    if ((e.replaces || "").split(/[ ,]+/).filter(Boolean).some((r) => r.toLowerCase() === n)) return e;
  }
  return null;
}

// One row per installed package, and the rest of the index after them:
//
//   upgrade      the index has a newer version this board can run
//   waits        the index has a newer version this board cannot run yet (it needs
//                a newer RPCortex, or a feature this image lacks): `row.compat` says
//   current      the same version
//   newer        the device has a newer one than the index (a build of its own)
//   elsewhere    the index has it, but not for this board's architecture
//   unlisted     the index does not have it (a built-in package, or another repo)
//   available    not installed, and can be
//   blocked      not installed, and this board cannot run it for a reason other
//                than its processor: `compat` says
//   notforboard  not installed, and built for another architecture
//
// `host` is what readHost() found; without it only the processor is checked. A row
// has `replacedBy` (an index entry) when installing that entry retires this package.
export function plan(installed, index, arch, host = null) {
  const idx = index || [];
  const have = new Map();
  const rows = [];
  for (const p of installed || []) have.set(p.name.toLowerCase(), true);
  for (const p of installed || []) {
    const entry = arch ? entryFor(idx, p.name, arch) : null;
    const any = idx.find((e) => e.name.toLowerCase() === p.name.toLowerCase()) || null;
    let state, compat = null;
    if (!any) state = "unlisted";
    else if (!entry) state = "elsewhere";
    else {
      const c = versionCmp(entry.ver, p.ver);
      state = c > 0 ? "upgrade" : c === 0 ? "current" : "newer";
      if (state === "upgrade") {
        compat = entryCompat(entry, arch, host);
        if (!compat.ok) state = "waits";
      }
    }
    rows.push({ name: p.name, installed: p.ver, entry: entry || any, state, compat, replacedBy: replacedBy(idx, p.name, have) });
  }
  const seen = new Set();
  const available = [];
  for (const e of idx) {
    const k = e.name.toLowerCase();
    if (have.has(k) || seen.has(k)) continue;
    seen.add(k);
    const entry = arch ? entryFor(idx, e.name, arch) : null;
    const compat = entryCompat(entry || e, arch, host);
    const state = compat.ok ? "available" : compat.kind === "arch" || compat.kind === "unknown-arch" ? "notforboard" : "blocked";
    available.push({ name: e.name, installed: null, entry: entry || e, state, compat });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  available.sort((a, b) => a.name.localeCompare(b.name));
  return { rows, available };
}

// Download one package (the build this board runs best, when the index lists
// several), check it against the index, and install it. Resolves to
// { rc, text, verified, target }; rc is the device's, target the build's
// (null for an entry with one build).
export async function installEntry(link, entry, { fetchFn, progress, signal } = {}) {
  const build = buildFor(entry, linkArch(link.hello));
  const { data, verified } = await download(build, fetchFn);
  const r = await installPackage(link, data, entry.name + ".app", { progress, signal });
  return { rc: r.rc, text: r.text, verified, target: isMulti(entry) ? build.target : null };
}

// Install a package file the person picked. A fat package sends only the slice
// this board runs best; a thin one built for another processor is refused
// before anything is sent. Resolves to { rc, text, note }.
export async function installFile(link, bytes, name, { progress, signal } = {}) {
  const { data, note } = await thinFor(bytes, name, linkArch(link.hello));
  const r = await installPackage(link, data, name, { progress, signal });
  return { rc: r.rc, text: r.text, note };
}

// Every row in `rows` that can be upgraded, one after another. sudo is asked
// for first, so a long run does not stop half way for a password, and the
// link keeps it if the device's five minutes run out. A package that fails
// is reported and the rest still go. `onStep(row, phase, detail)` follows it:
// phase is "start", "done", "failed" or "skipped".
export async function upgradeAll(link, rows, { fetchFn, onStep = () => {}, signal } = {}) {
  const todo = rows.filter((r) => r.state === "upgrade");
  if (!todo.length) return { done: [], failed: [] };
  if (link.hasSudo) await link.authenticate();
  const done = [], failed = [];
  for (const row of todo) {
    if (signal && signal.aborted) { onStep(row, "skipped", "stopped"); continue; }
    onStep(row, "start", `${row.installed} to ${row.entry.ver}`);
    try {
      const r = await installEntry(link, row.entry, { fetchFn, signal });
      if (r.rc === 0) { done.push(row.name); onStep(row, "done", r.text.trim()); }
      else { failed.push(row.name); onStep(row, "failed", r.text.trim()); }
    } catch (e) {
      failed.push(row.name);
      onStep(row, "failed", e.message || String(e));
    }
  }
  return { done, failed };
}

export function removeLine(link, name) { return link.sudoLine("pkg remove " + quote(name)); }

export async function removePackage(link, name) {
  const r = await link.exec(removeLine(link, name));
  if (r.rc !== 0) throw new RpcError(r.text.trim() || `pkg remove ${name} failed`);
  return r;
}

// --- the pane -----------------------------------------------------------------------

const STATE_TEXT = {
  upgrade: "Update available", current: "Up to date", newer: "Newer than the index",
  elsewhere: "Not built for this board", unlisted: "Not in the index",
};

const ARCH_TEXT = { armv8m: "RP2350 only", armv6m: "any board" };

export function packagesPane(ctx) {
  const { el, ask, explain } = ctx;
  const $ = (s) => document.querySelector(s);
  const P = { index: null, url: null, installed: null, host: null, busy: false, loading: null };
  const error = (e) => ctx.showError("packages", e);
  const hello = () => (ctx.link() ? ctx.link().hello : null);

  function log(text) {
    const box = $("#pkg-log");
    box.hidden = false;
    box.textContent += text.replace(/\s+$/, "") + "\n";
    box.scrollTop = box.scrollHeight;
  }

  function busy(on) {
    P.busy = on;
    for (const b of document.querySelectorAll("#pane-packages [data-pk]")) b.disabled = on || b.dataset.off === "1";
  }

  async function loadRepo(force) {
    const url = $("#repo-url").value.trim() || REPO_DEFAULT;
    if (P.index && P.url === url && !force) return P.index;
    if (!P.loading) {
      $("#repo-state").textContent = "Loading the index...";
      P.loading = loadIndex(url).then((idx) => { P.index = idx; P.url = url; return idx; },
        (e) => { $("#repo-state").textContent = `The index could not be read: ${explain(e)}`; throw e; })
        .finally(() => { P.loading = null; });
    }
    return P.loading;
  }

  // What the board has, and what it says it is (its features, for the compatibility checks).
  async function readDevice() {
    const link = await ctx.needLink();
    P.installed = await readInstalled(link);
    P.host = await readHost(link);
    return P.installed;
  }

  function archCell(e) {
    if (!e) return el("td", { class: "mono" }, "");
    const a = e.arch || "any";
    // Format 2: the other builds the index lists, by target.
    const more = (e.builds || "").split(",").map((b) => b.split(":")[0]).filter(Boolean);
    return el("td", { class: "mono", title: ARCH_TEXT[e.arch] || "" }, a,
      more.length ? el("span", { class: "sub" }, " + " + more.join(", ")) : null,
      e.abi ? el("span", { class: "sub" }, " ABI " + e.abi) : null);
  }

  const thePlan = () => plan(P.installed ? P.installed.list : [], P.index, linkArch(hello()), P.host);

  // What is on the board, each with Update and Remove.
  function render() {
    const arch = linkArch(hello());
    const p = thePlan();
    const upgrades = p.rows.filter((r) => r.state === "upgrade");
    const all = $("#pkg-upgrade-all");
    all.dataset.off = upgrades.length ? "0" : "1";
    all.textContent = upgrades.length ? `Update all (${upgrades.length})` : "Update all";
    const waiting = p.rows.filter((r) => r.state === "waits").length;
    $("#pkg-summary").textContent = !P.installed ? (ctx.connected() ? "Reading the device..." : "Connect a device to see what it has.")
      : !P.index ? `${p.rows.length} installed. Load the index to compare them.`
      : upgrades.length ? `${upgrades.length} of ${p.rows.length} can be updated.` : `${p.rows.length} installed, all up to date.`;
    if (P.installed && P.index && waiting) $("#pkg-summary").textContent += ` ${waiting} newer ${waiting === 1 ? "one is" : "ones are"} waiting for something this board lacks.`;
    $("#pkg-arch").textContent = arch ? `This board runs ${arch} packages${arch === "armv8m" ? " (and armv6m ones)" : ""}.` : hello() ? "This page does not know what this board runs, so it offers nothing to install." : "";
    $("#btn-pkg-install").dataset.off = "0";

    const rows = $("#pkg-rows");
    rows.textContent = "";
    if (!p.rows.length) rows.append(el("tr", {}, el("td", { colspan: "5", class: "empty" }, P.installed ? "Nothing installed yet. Install adds a package from the repository, or a file." : "")));
    for (const r of p.rows) {
      const e = r.entry;
      const note = P.index ? (r.state === "waits" ? `${e.ver} waits: ${r.compat.tag}` : STATE_TEXT[r.state]) : "";
      rows.append(el("tr", { class: "state-" + r.state },
        el("td", {}, el("span", { class: "name" }, r.name),
          r.replacedBy ? el("span", { class: "sub" }, `${r.replacedBy.name} replaces this one`) : null),
        el("td", { class: "mono" }, r.installed, r.state === "upgrade" ? el("span", { class: "arrow" }, ` to ${e.ver}`) : null,
          el("div", { class: "sub", title: r.state === "waits" ? r.compat.why : "" }, note)),
        archCell(e),
        el("td", { class: "wide" }, e ? e.desc : ""),
        el("td", { class: "acts" },
          r.state === "upgrade" ? el("button", { class: "primary", "data-pk": "", onclick: () => go(() => installOne(r)) }, "Update") : null,
          " ",
          el("button", { class: "danger", "data-pk": "", onclick: () => go(() => remove(r.name)), title: `Remove ${r.name}` }, "Remove"))));
    }
    busy(P.busy);
    if ($("#pkg-picker").open) renderPicker();
  }

  // The picker: the repository, searchable, each package with whether this board can
  // run it and, if not, why. What it cannot run is greyed out.
  function renderPicker() {
    const arch = linkArch(hello());
    const p = thePlan();
    const list = $("#repo-rows");
    list.textContent = "";
    const q = $("#repo-filter").value.trim().toLowerCase();
    const shown = p.available.filter((r) => !q || (r.name + " " + (r.entry.desc || "")).toLowerCase().includes(q));
    // What can be installed first, then what cannot, each by name.
    shown.sort((a, b) => (b.compat.ok - a.compat.ok) || a.name.localeCompare(b.name));
    const h = P.host;
    $("#repo-hint").textContent = !arch ? "" : h && h.features === null
      ? "This board did not list its features, so what packages need of them is not checked here; the board checks when one is installed."
      : "";
    if (P.index) $("#repo-state").textContent = `${p.available.length} not installed yet, of ${P.index.length} in the index.`;
    if (!P.index) list.append(el("li", { class: "empty" }, $("#repo-state").textContent || "Loading the index..."));
    else if (!shown.length) list.append(el("li", { class: "empty" }, q ? "Nothing matches." : "Everything in the index is installed."));
    for (const r of shown) {
      const e = r.entry, c = r.compat;
      list.append(el("li", { class: c.ok ? "" : "off" },
        el("div", { class: "pk-main" },
          el("div", {}, el("span", { class: "name" }, r.name), " ", el("span", { class: "mono" }, e.ver),
            e.kind && e.kind !== "app" ? el("span", { class: "tag" }, e.kind) : null),
          el("div", { class: "sub" }, e.desc),
          e.replaces ? el("div", { class: "sub" }, `Replaces ${e.replaces.split(/[ ,]+/).filter(Boolean).join(", ")} if installed.`) : null,
          c.ok ? null : el("div", { class: "why" }, c.why)),
        el("button", {
          "data-pk": "", "data-off": c.ok ? "0" : "1", disabled: !c.ok || P.busy, class: c.ok ? "primary" : "",
          title: c.ok ? `Install ${r.name} ${e.ver}` : c.why,
          onclick: () => { $("#pkg-picker").close(); go(() => installOne(r)); },
        }, c.ok ? "Install" : c.tag ? c.tag[0].toUpperCase() + c.tag.slice(1) : "Not for this board")));
    }
  }

  function go(fn) { if (!P.busy) fn().catch(error).finally(() => busy(false)); }

  async function refresh() {
    try { await loadRepo(false); } catch (e) { /* shown in place */ }
    if (ctx.connected()) await readDevice();
    render();
  }

  async function installOne(row) {
    busy(true);
    const link = await ctx.needLink();
    const b = isMulti(row.entry) ? buildFor(row.entry, linkArch(link.hello)) : null;
    log(`${row.name} ${row.entry.ver} (${b ? b.target + " build" : row.entry.arch || "any architecture"}), downloading...`);
    const t = ctx.transferRow(`${row.name} ${row.entry.ver}`, "#pkg-transfers");
    try {
      const r = await installEntry(link, row.entry, { progress: t.progress, signal: t.signal });
      log(r.verified ? "Checksum matches the index." : "The index publishes no checksum for this package; it was installed unverified.");
      log(r.text.trim());
      t.finish(r.rc === 0 ? "installed" : "refused", r.rc !== 0);
    } catch (e) {
      t.finish(t.signal.aborted ? "cancelled" : explain(e), true);
      throw e;
    }
    await readDevice();
    render();
  }

  async function upgradeEvery() {
    busy(true);
    const link = await ctx.needLink();
    await loadRepo(false);
    await readDevice();
    const p = thePlan();
    const n = p.rows.filter((r) => r.state === "upgrade").length;
    if (!n) { render(); return; }
    const r = await upgradeAll(link, p.rows, {
      onStep: (row, phase, detail) => {
        if (phase === "start") log(`${row.name}: ${detail}...`);
        else log(`${row.name}: ${phase === "done" ? "" : phase + ". "}${detail}`);
      },
    });
    log(r.failed.length ? `Updated ${r.done.length}; ${r.failed.length} did not: ${r.failed.join(", ")}.` : `Updated ${r.done.length}.`);
    await readDevice();
    render();
  }

  async function remove(name) {
    const yes = await ask({
      title: `Remove ${name}?`,
      body: `${name} is uninstalled from the device. Its settings and files elsewhere stay where they are.`,
      ok: "Remove", danger: true,
    });
    if (!yes) return;
    busy(true);
    const link = await ctx.needLink();
    const r = await removePackage(link, name);
    log(r.text.trim());
    await readDevice();
    render();
  }

  async function installPicked() {
    const f = $("#pkg-file").files[0];
    if (!f) return;
    $("#pkg-picker").close();
    busy(true);
    const link = await ctx.needLink();
    const t = ctx.transferRow(`${f.name} to /tmp`, "#pkg-transfers");
    try {
      const r = await installFile(link, new Uint8Array(await f.arrayBuffer()), f.name, { progress: t.progress, signal: t.signal });
      if (r.note) log(r.note);
      t.finish(r.rc === 0 ? "installed" : "refused", r.rc !== 0);
      log(r.text.trim());
    } catch (e) {
      t.finish(t.signal.aborted ? "cancelled" : explain(e), true);
      throw e;
    }
    $("#pkg-file").value = "";
    $("#btn-pkg-file").dataset.off = "1";
    await readDevice();
    render();
  }

  // Install...: the board is read first (what it runs and has), so the picker can say
  // what it can take; then the repository.
  async function openPicker() {
    await readDevice();
    $("#repo-filter").value = "";
    $("#pkg-picker").showModal();
    render();
    renderPicker();
    $("#repo-filter").focus();
    loadRepo(false).catch(() => {}).finally(() => { render(); });
  }

  $("#repo-url").value = REPO_DEFAULT;
  $("#btn-pkg-list").addEventListener("click", () => go(async () => { busy(true); await loadRepo(true).catch(() => {}); if (ctx.connected()) await readDevice(); render(); }));
  $("#btn-pkg-install").addEventListener("click", () => go(async () => { busy(true); try { await openPicker(); } finally { busy(false); } }));
  $("#btn-repo-load").addEventListener("click", () => go(async () => { busy(true); await loadRepo(true).catch(() => {}); render(); }));
  $("#repo-filter").addEventListener("input", renderPicker);
  $("#pkg-picker-close").addEventListener("click", () => $("#pkg-picker").close());
  $("#pkg-upgrade-all").addEventListener("click", () => go(upgradeEvery));
  $("#pkg-file").addEventListener("change", () => { $("#btn-pkg-file").dataset.off = $("#pkg-file").files.length ? "0" : "1"; $("#btn-pkg-file").disabled = !$("#pkg-file").files.length; });
  $("#btn-pkg-file").addEventListener("click", () => go(installPicked));

  return {
    show: async () => { render(); await refresh(); },
    render,
  };
}
