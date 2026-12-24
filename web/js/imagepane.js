// The Image pane: the board's flash as it is now (the firmware against its slot, the
// files), each feature in or out with what it costs, another image planned with switches,
// a backup, and a .uf2 written once there is one. The logic is image.js; this draws it.
//
// While the pane is open it reads `features` and `df` again every few seconds, and stops
// when the pane is left (hide), while a backup or a write is running, and while the page
// is not visible. Building an image takes the ARM toolchain and a checkout, so the page
// asks a build backend for it (buildclient.js: the desktop app's own commands, or
// `rpc web --build-source`): it sends a board and feature names, follows the log, and
// then offers the image for writing (behind the same backup) or saving. With no backend
// it shows the command to copy, and how to switch building on. A copy of the whole flash
// takes picotool or esptool, which a page cannot run: the pane says so and points at
// `rpc image apply`, which does both.
//
// With no board connected (a phone, say), a board is chosen from the build backend's
// list and its standard image is the starting point: no sizes, but the same switches.

import { RpcError, installPackage } from "./link.js";
import { readSnapshot, plan, bySize, buildCommand, requiresOf, backupBoard, verifyBackup, backupName,
  readZip, uf2Board, standardSnapshot, ALL_BOARDS } from "./image.js";
import { findBackend, runBuild, keptServer, keepServer, buildState } from "./buildclient.js";
import { uf2Chip, CHIP, BOARD_NAMES, isEsp } from "./updates.js";

export const POLL_MS = 4000;

export function imagePane(ctx) {
  const { el, ask, human, explain } = ctx;
  const $ = (s) => document.querySelector(s);
  const I = { open: false, timer: null, busy: false, snap: null, toggles: {}, backup: null, reading: null, key: null, drawnOpen: null,
    // build: the backend found (or why none), the job running, and the image it made
    build: { backend: null, info: null, why: null, looked: false, running: false, progress: null, made: null },
    offlineBoard: null };

  const error = (e) => ctx.showError("image", e);
  const name = (b) => BOARD_NAMES[b] || b;

  // --- reading the board, while the pane is open -----------------------------------------

  async function refresh() {
    const link = ctx.link();
    if (!link) {
      I.key = null;
      const b = I.offlineBoard;
      if (!I.snap || !I.snap.synthetic || I.snap.board !== b) { I.snap = b ? standardSnapshot(b) : null; I.toggles = {}; }
      render();
      return;
    }
    if (!I.reading) I.reading = readSnapshot(link).finally(() => { I.reading = null; });
    const snap = await I.reading;
    if (!snap) throw new RpcError("This firmware has no 'features' command, which says what its image holds. The Firmware tab updates it.");
    if (I.snap && I.snap.board !== snap.board) I.toggles = {};
    // Drawn again only when the board says something new, so a switch keeps the focus.
    const key = JSON.stringify(snap);
    if (key === I.key && I.drawnOpen === I.open) return;
    I.key = key;
    I.drawnOpen = I.open;
    I.snap = snap;
    render();
  }

  function schedule() {
    clearTimeout(I.timer);
    if (!I.open) return;
    I.timer = setTimeout(async () => {
      if (I.open && !I.busy && !(globalThis.document && document.hidden)) await refresh().catch(() => {});
      schedule();
    }, POLL_MS);
  }

  async function show() {
    I.open = true;
    render();
    if (!I.build.looked) lookForBackend().catch(() => {});
    try { await refresh(); } finally { schedule(); }
  }

  function hide() {
    I.open = false;
    clearTimeout(I.timer);
    I.timer = null;
  }

  // --- drawing ---------------------------------------------------------------------------

  function gauge(label, used, total, extra) {
    const pct = used !== null && total ? Math.round((used * 100) / total) : 0;
    const fill = el("span", { style: "width:0%" });
    fill.dataset.level = pct > 100 ? "high" : pct >= 90 ? "mid" : "ok";
    const bar = el("div", { class: "gauge-bar", role: "meter", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.min(pct, 100)) }, fill);
    const later = globalThis.requestAnimationFrame || ((f) => setTimeout(f, 16));
    later(() => later(() => { fill.style.width = Math.min(pct, 100) + "%"; }));
    return el("div", { class: "gauge" },
      el("div", { class: "gauge-head" }, el("span", {}, label),
        el("span", { class: "gauge-num" }, used !== null && total ? `${used} / ${total} KB${extra || ""}` : "—")),
      bar);
  }

  const wantNow = () => {
    const w = [], wo = [];
    for (const [n, on] of Object.entries(I.toggles)) (on ? w : wo).push(n);
    return plan(I.snap, w, wo);
  };

  function toggle(row, on) {
    const isIn = row.in;
    if (on === isIn) delete I.toggles[row.name]; else I.toggles[row.name] = on;
    // Asking for a feature undoes leaving out what it needs; leaving one out undoes asking
    // for what needs it. The planner then brings or takes the rest.
    if (on) for (const r of requiresOf(row.name)) { if (I.toggles[r] === false) delete I.toggles[r]; }
    else for (const [n, v] of Object.entries(I.toggles)) if (v && requiresOf(n).includes(row.name)) delete I.toggles[n];
    render();
  }

  function render() {
    const s = I.snap;
    const g = $("#img-gauges"), rows = $("#img-rows"), meta = $("#img-meta"), pl = $("#img-plan");
    g.textContent = ""; rows.textContent = ""; meta.textContent = ""; pl.textContent = "";
    $("#img-live").textContent = I.open && s ? `live · every ${POLL_MS / 1000} s` : "";
    renderActions();
    if (!s) {
      meta.textContent = ctx.connected() ? "Reading the board..." : "Connect a board to see its flash and the features its image holds" +
        (I.build.backend ? ", or choose a board under Build to plan an image for one." : ".");
      $("#img-cmd").textContent = "";
      renderBuild(null);
      return;
    }
    const p = wantNow();
    g.append(
      gauge("Firmware", s.firmware_kb, s.slot_kb, s.slot_free_kb !== null ? `, ${s.slot_free_kb} KB free` : ""),
      gauge("Files", s.fs ? s.fs.used_kb : null, s.fs ? s.fs.total_kb : null),
    );
    if (s.firmware_kb === null) g.append(el("p", { class: "hint" }, "This firmware does not say how big it is; later builds do."));
    if (s.synthetic) meta.append(`The standard image of the ${name(s.board)}, with no board connected: the switches plan an image to build for one, and no sizes are known.`);
    else meta.append(`Image ${s.variant} on the ${name(s.board)}. Each figure was measured at ${s.measured || "no build"} against the board's standard image, and includes what needs it.`);
    if (s.pending) meta.append(el("span", { class: "sub" }, `The ${s.pending.variant} image (${s.pending.version}) waits for a restart; 'sudo features cancel' forgets it.`));

    const why = {};
    for (const n of p.brought) why[n] = `needed by ${p.added.find((g) => requiresOf(g).includes(n)) || "what is added"}`;
    for (const n of p.taken) why[n] = `goes with ${requiresOf(n).find((r) => p.removed.includes(r) && !p.taken.includes(r)) || "what it needs"}`;
    for (const r of bySize(s.features)) {
      const want = p.wanted.includes(r.name);
      const sw = el("button", { class: "chk" + (want !== r.in ? " changed" : ""), role: "switch", "aria-checked": String(want),
        "aria-label": `${r.name} in the image wanted`, onclick: () => toggle(r, !want) }, want ? "in" : "out");
      const note = [r.too_big ? "too big here" : null, why[r.name] || null].filter(Boolean).join("; ");
      rows.append(el("tr", { class: want !== r.in ? "here" : "" },
        el("td", {}, r.name, el("span", { class: "sub" }, r.title)),
        el("td", {}, r.in ? "in" : "out"),
        el("td", { class: "num" }, r.flash_kb === null ? "-" : `${r.flash_kb} KB`),
        el("td", { class: "num" }, r.ram_kb === null ? "-" : `${r.ram_kb} KB`),
        el("td", {}, sw),
        el("td", { class: "wide" }, note)));
    }
    for (const r of bySize(s.modules)) {
      rows.append(el("tr", {},
        el("td", {}, r.name, el("span", { class: "sub" }, r.title)),
        el("td", {}, r.in ? "in" : "out"),
        el("td", { class: "num" }, r.flash_kb === null ? "-" : `${r.flash_kb} KB`),
        el("td", { class: "num" }, r.ram_kb === null ? "-" : `${r.ram_kb} KB`),
        el("td", {}, "package"),
        el("td", { class: "wide" }, `a package, not firmware: sudo features ${r.in ? "remove" : "add"} ${r.name}`)));
    }

    const changed = p.added.length || p.removed.length;
    if (!changed) pl.append(el("p", { class: "hint" }, "Switch features above to plan another image. This one is shown as it is."));
    else {
      const facts = el("dl", { class: "facts" });
      const row = (k, v) => { if (v) facts.append(el("dt", {}, k), el("dd", {}, v)); };
      row("Adds", p.added.filter((n) => !p.brought.includes(n)).join(", ") + (p.brought.length ? ` (and what it needs: ${p.brought.join(", ")})` : ""));
      row("Removes", p.removed.filter((n) => !p.taken.includes(n)).join(", ") + (p.taken.length ? ` (and what needs it: ${p.taken.join(", ")})` : ""));
      row("Change", `${p.delta_kb >= 0 ? "+" : ""}${p.delta_kb} KB of firmware`);
      row("Image", `rpcortex-v2-${s.board}${p.variant ? "-" + p.variant : ""}.uf2`);
      pl.append(facts);
      if (p.predicted_kb !== null) pl.append(gauge("Firmware, estimated", p.predicted_kb, p.predicted_slot_kb, p.fits ? "" : ", over the slot"));
      for (const e of p.errors) pl.append(el("div", { class: "notice" }, e));
      for (const w of p.warnings) pl.append(el("div", { class: "notice warn" }, w));
      pl.append(el("p", { class: "hint" }, p.note));
    }
    $("#img-cmd").textContent = changed && !p.errors.length ? buildCommand(s.board, p.with_args, p.without_args) : "";
    $("#img-copy").disabled = !$("#img-cmd").textContent;
    renderBuild(p);
  }

  // --- building ------------------------------------------------------------------------

  async function lookForBackend() {
    I.build.looked = true;
    const invoke = ctx.invoke ? ctx.invoke() : null;
    const r = await (ctx.findBackend || findBackend)({ invoke });
    I.build.backend = r.backend;
    I.build.info = r.backend ? r.info : null;
    I.build.source = r.info ? r.info.source || null : null;
    I.build.why = r.why || null;
    I.build.desktop = !!invoke;
    renderSettings();
    if (!ctx.link() && !I.offlineBoard && r.info) {
      const boards = Object.keys(r.info.boards || {}).filter((b) => ALL_BOARDS.includes(b));
      if (boards.length) I.offlineBoard = boards[0];
      await refresh().catch(() => {});
      return;
    }
    render();
  }

  function renderBuild(p) {
    const B = I.build;
    const s = I.snap;
    const st = buildState({ backend: B.backend, info: B.info, why: B.why, desktop: B.desktop, kept: !!keptServer().url,
      snap: s, plan: p, running: B.running, busy: I.busy, linked: !!ctx.link(), made: B.made,
      backedUp: backupFresh(), names: name });
    const boards = B.info ? Object.keys(B.info.boards || {}).filter((b) => ALL_BOARDS.includes(b)) : [];
    // The board to build for: the one connected, or one chosen here.
    const sel = $("#img-build-board");
    $("#img-build-board-row").hidden = !st.chooseBoard;
    if (st.chooseBoard && sel.options.length !== boards.length) {
      sel.textContent = "";
      for (const b of boards) sel.append(el("option", { value: b }, name(b)));
    }
    if (I.offlineBoard) sel.value = I.offlineBoard;
    $("#img-build-pick").hidden = !st.pick;
    $("#img-build-how").textContent = st.how;
    const btn = $("#img-build");
    btn.disabled = !st.canBuild;
    btn.textContent = B.running ? "Building..." : "Build";
    $("#img-built").hidden = !B.made;
    if (B.made) {
      const w = $("#img-built-write");
      w.disabled = !st.write;
      w.title = st.writeWhy;
      $("#img-built-save").textContent = `Save ${B.made.name}`;
      $("#img-built-why").textContent = st.writeWhy;
    }
  }

  function setProgress(state, progress) {
    $("#img-build-progress").hidden = false;
    $("#img-build-state").textContent = state;
    $("#img-build-pct").textContent = progress === null ? "" : Math.round(progress * 100) + "%";
    $("#img-build-fill").style.width = (progress === null ? 0 : Math.round(progress * 100)) + "%";
    $("#img-build-fill").parentElement.setAttribute("aria-valuenow", String(progress === null ? 0 : Math.round(progress * 100)));
  }

  async function doBuild() {
    const B = I.build;
    const s = I.snap;
    if (!B.backend || !s) return;
    const p = wantNow();
    if (p.errors.length) throw new RpcError(p.errors[0]);
    const log = $("#img-build-log");
    $("#img-build-log-box").hidden = false;
    log.textContent = "";
    B.made = null;
    B.running = true;
    B.progress = null;
    setProgress("Starting the build...", null);
    renderBuild(p);
    try {
      const v = await runBuild(B.backend, { board: s.board, with: p.with_args, without: p.without_args }, {
        onLines: (lines) => {
          log.textContent += lines.join("\n") + "\n";
          log.scrollTop = log.scrollHeight;
        },
        onPoll: (v, progress) => setProgress(`Building... ${Math.round(v.seconds || 0)} s, ${v.next} lines of log`, progress),
      });
      if (v.state !== "done" || !v.image) {
        setProgress("The build failed: its log says why.", null);
        $("#img-build-log-box").open = true;
        return;
      }
      const data = await B.backend.image(v.id);
      B.made = { data, name: v.image.name, board: s.board };
      setProgress(`Built ${v.image.name} (${human(data.length)}) in ${Math.round(v.seconds)} s.`, 1);
      ctx.toast(`Built ${v.image.name}.`);
    } finally {
      B.running = false;
      render();
    }
  }

  async function saveBuilt() {
    const m = I.build.made;
    if (!m) return;
    const where = await ctx.saveFileWait(m.data, m.name);
    if (where) ctx.toast(ctx.desktop() ? `Saved ${m.name} to ${where}.` : `Downloaded ${m.name}.`);
  }

  // --- the build settings (Settings, Building images) -----------------------------------

  function renderSettings() {
    const desk = !!(ctx.invoke && ctx.invoke());
    $("#set-build-desktop").hidden = !desk;
    $("#set-build-web").hidden = desk;
    $("#set-build-web-token").hidden = desk;
    $("#set-build-check").hidden = desk;
    if (desk) {
      const src = I.build.source;
      $("#set-build-source").textContent = src
        ? `Images are built from ${src}. Choose another folder to change it. Building needs the ARM toolchain and the pico-sdk on this computer.`
        : "The RPCortex checkout the Image tab builds from, chosen here in the system's folder picker (a page cannot name one). Building needs the ARM toolchain and the pico-sdk on this computer.";
    } else {
      const k = keptServer();
      if (document.activeElement !== $("#set-build-url")) $("#set-build-url").value = k.url;
      if (document.activeElement !== $("#set-build-token")) $("#set-build-token").value = k.token;
    }
    $("#set-build-status").textContent = I.build.backend
      ? `Building on ${I.build.backend.where}${I.build.info && I.build.info.source ? ` from ${I.build.info.source}` : ""}.`
      : I.build.why ? `No build backend: ${I.build.why}` : "";
  }

  async function pickSource() {
    const invoke = ctx.invoke && ctx.invoke();
    if (!invoke) return;
    const dir = await invoke("image_build_pick_source");
    if (dir) ctx.toast(`Builds from ${dir}.`);
    await lookForBackend();
  }

  async function checkSettings() {
    if (!(ctx.invoke && ctx.invoke())) keepServer({ url: $("#set-build-url").value, token: $("#set-build-token").value });
    await lookForBackend();
    ctx.toast(I.build.backend ? "The build server answered." : "No build server answered.");
  }

  function renderActions() {
    const s = I.snap;
    const fresh = backupFresh();
    const st = $("#img-backup-state");
    st.textContent = !I.backup ? "No backup yet in this session." :
      fresh ? I.backup.said : "The backup taken was of another connection; take one of this board.";
    $("#img-backup").disabled = I.busy || !ctx.link();
    const esp = s && isEsp(s.board);
    $("#img-flash").disabled = I.busy || !fresh || esp;
    $("#img-flash-hint").textContent = esp
      ? "An ESP32-S3 is written with esptool, which a page cannot run: rpc image apply <image.bin> on this computer backs it up and writes it."
      : fresh ? "Choose a .uf2 for this board. It is checked against the board first, then written through BOOTSEL; files and settings stay."
        : "Back the board up first: writing an image here waits until a backup of this board has been taken, checked and saved in this session.";
  }

  const backupFresh = () => !!(I.backup && I.backup.line === ctx.line() && I.snap && I.backup.board === I.snap.board);

  // --- the backup ----------------------------------------------------------------------

  async function doBackup() {
    const link = await ctx.needLink();
    I.busy = true;
    renderActions();
    const log = $("#img-log");
    log.hidden = false;
    log.textContent = "Backing up...\n";
    try {
      const b = await backupBoard(link, { onFile: (p) => { log.textContent += "  " + p + "\n"; log.scrollTop = log.scrollHeight; } });
      if (b.skipped.length) {
        throw new RpcError(`The backup is not complete: ${b.skipped.map(([p, w]) => `${p} (${w})`).join(", ")}. Nothing was saved. The settings, accounts and keys need an admin account and its password.`);
      }
      const v = await verifyBackup(b.data);
      if (v.problems.length) throw new RpcError(`The backup did not read back: ${v.problems.slice(0, 3).join("; ")}. Nothing was saved.`);
      const file = backupName(link.hello.board);
      const where = await ctx.saveFileWait(b.data, file);
      if (!where) { log.textContent += "Not saved: the Save window was closed.\n"; return; }
      const said = ctx.desktop()
        ? `Saved ${file} (${b.count} files, ${human(b.data.length)}) to ${where}; read back, every file matches its SHA-256.`
        : `Downloaded ${file} (${b.count} files, ${human(b.data.length)}); read back, every file matches its SHA-256. A browser does not say where it put a download: check it is in the downloads folder before going on.`;
      I.backup = { line: ctx.line(), board: link.hello.board, data: b.data, manifest: b.manifest, name: file, said };
      if (b.left.length) log.textContent += `Left out, since this file is not encrypted: messages and their keys (${b.left.join(", ")}).\n`;
      log.textContent += said + `\nrpc restore ${file} puts it back.\n`;
      ctx.toast(`Backed up ${b.count} files.`);
    } finally {
      I.busy = false;
      render();
    }
  }

  // --- writing an image ----------------------------------------------------------------

  async function flashFile(f) {
    return flashBytes(new Uint8Array(await f.arrayBuffer()), f.name);
  }

  async function flashBytes(data, fname) {
    if (!backupFresh()) throw new RpcError("Back this board up first.");
    const f = { name: fname };
    const board = I.snap.board;
    const chip = uf2Chip(data);
    if (!chip) throw new RpcError(`${f.name} is not a UF2 image.`);
    if (CHIP[board] && chip !== CHIP[board]) throw new RpcError(`${f.name} is built for the ${chip}, and this board is a ${name(board)} (${CHIP[board]}). Nothing was written.`);
    const said = uf2Board(data);
    if (said && said !== board) throw new RpcError(`${f.name} is for a ${name(said)}, and this board is a ${name(board)}. Nothing was written.`);
    const go = await ask({
      title: `Write ${f.name}?`,
      body: `The ${name(board)} restarts into BOOTSEL and ${f.name} is written over its firmware. Its files and settings stay: the image does not cover the filesystem. The backup ${I.backup.name} was taken first.` +
        (said ? "" : " This image does not say which board it is for (images from before v2.0.706 do not)."),
      ok: "Write it", danger: true,
    });
    if (!go) return;
    const before = I.snap;
    const backup = I.backup;
    I.busy = true;
    renderActions();
    try {
      const ok = await ctx.writeImage({ data, name: f.name, board }, $("#img-steps"));
      if (!ok) return;
      await after(before, backup);
    } finally {
      I.busy = false;
      render();
    }
  }

  // The board back: its features against before, and its packages against the backup.
  async function after(before, backup) {
    const log = $("#img-log");
    log.hidden = false;
    const link = ctx.link();
    if (!link) { log.textContent = "When the board is back, connect to it: this tab then shows the new image.\n"; return; }
    await refresh().catch(() => {});
    const now = I.snap;
    const lines = [];
    if (now) {
      lines.push(`Now running the ${now.variant} image (was ${before.variant}).`);
      if (before.firmware_kb !== null && now.firmware_kb !== null) lines.push(`Firmware ${before.firmware_kb} KB -> ${now.firmware_kb} KB.`);
      const was = Object.fromEntries([...before.features, ...before.modules].map((r) => [r.name, r.in]));
      for (const r of [...now.features, ...now.modules]) if (was[r.name] !== undefined && was[r.name] !== r.in) lines.push(`  ${r.name}: ${was[r.name] ? "in" : "out"} -> ${r.in ? "in" : "out"}`);
    }
    const have = new Set((await link.ls("/os/pkg")).map((e) => e.name));
    const missing = (backup.manifest.packages || []).map((p) => p.name).filter((n) => !have.has(n));
    if (!missing.length) lines.push(`All ${(backup.manifest.packages || []).length} packages from before are installed.`);
    else {
      lines.push(`Not installed any more: ${missing.join(", ")}.`);
      if (await ask({ title: "Install them again?", body: `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} in the backup. Install ${missing.length === 1 ? "it" : "them"} from there?`, ok: "Install" })) {
        const z = readZip(backup.data);
        for (const n of missing) {
          const r = await installPackage(link, z["packages/" + n].data, n);
          lines.push(r.rc === 0 ? `  installed ${n} again from the backup` : `  could not install ${n}: ${r.text.trim()}`);
        }
      }
    }
    lines.push(`The backup ${backup.name} puts the files, packages and settings back (rpc restore ${backup.name}).`);
    log.textContent = lines.join("\n") + "\n";
  }

  // --- wiring ----------------------------------------------------------------------------

  const run = (fn) => () => { if (!I.busy) fn().catch(error); };
  $("#img-backup").addEventListener("click", run(doBackup));
  $("#img-flash").addEventListener("click", () => { if (!I.busy) $("#img-uf2").click(); });
  $("#img-uf2").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) run(() => flashFile(f))(); });
  $("#img-reset").addEventListener("click", () => { I.toggles = {}; render(); });
  $("#img-build").addEventListener("click", run(doBuild));
  $("#img-build-pick").addEventListener("click", run(pickSource));
  $("#set-build-pick").addEventListener("click", () => pickSource().catch((e) => ctx.toast(e.message || String(e))));
  $("#set-build-check").addEventListener("click", () => checkSettings().catch((e) => { $("#set-build-status").textContent = e.message || String(e); }));
  $("#img-build-board").addEventListener("change", (e) => { I.offlineBoard = e.target.value; refresh().catch(error); });
  $("#img-built-save").addEventListener("click", run(saveBuilt));
  $("#img-built-write").addEventListener("click", run(() => flashBytes(I.build.made.data, I.build.made.name)));
  $("#img-copy").addEventListener("click", async () => {
    const t = $("#img-cmd").textContent;
    if (!t) return;
    try { await navigator.clipboard.writeText(t); ctx.toast("Copied. Run it in a terminal, with path/to/RPCortex changed to a checkout of RPCortex."); }
    catch (e) { ctx.toast("Select the command and copy it."); }
  });

  renderSettings();
  return { show, hide, refresh, lookForBackend, state: I };
}
