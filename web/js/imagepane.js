// The Image pane: the board's flash as it is now (the firmware against its slot, the
// files), each feature in or out with what it costs, another image planned with switches,
// a backup, and a .uf2 written once there is one. The logic is image.js; this draws it.
//
// While the pane is open it reads `features` and `df` again every few seconds, and stops
// when the pane is left (hide), while a backup or a write is running, and while the page
// is not visible. Building an image takes the ARM toolchain, so the page shows the
// command for the switches set rather than running it, and a copy of the whole flash takes
// picotool or esptool, which a page cannot run: the pane says so and points at
// `rpc image apply`, which does both.

import { RpcError, installPackage } from "./link.js";
import { readSnapshot, plan, bySize, buildCommand, requiresOf, backupBoard, verifyBackup, backupName,
  readZip, uf2Board } from "./image.js";
import { uf2Chip, CHIP, BOARD_NAMES, isEsp } from "./updates.js";

export const POLL_MS = 4000;

export function imagePane(ctx) {
  const { el, ask, human, explain } = ctx;
  const $ = (s) => document.querySelector(s);
  const I = { open: false, timer: null, busy: false, snap: null, toggles: {}, backup: null, reading: null, key: null, drawnOpen: null };

  const error = (e) => ctx.showError("image", e);
  const name = (b) => BOARD_NAMES[b] || b;

  // --- reading the board, while the pane is open -----------------------------------------

  async function refresh() {
    const link = ctx.link();
    if (!link) { I.snap = null; I.key = null; render(); return; }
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
      meta.textContent = ctx.connected() ? "Reading the board..." : "Connect a board to see its flash and the features its image holds.";
      $("#img-cmd").textContent = "";
      return;
    }
    const p = wantNow();
    g.append(
      gauge("Firmware", s.firmware_kb, s.slot_kb, s.slot_free_kb !== null ? `, ${s.slot_free_kb} KB free` : ""),
      gauge("Files", s.fs ? s.fs.used_kb : null, s.fs ? s.fs.total_kb : null),
    );
    if (s.firmware_kb === null) g.append(el("p", { class: "hint" }, "This firmware does not say how big it is; later builds do."));
    meta.append(`Image ${s.variant} on the ${name(s.board)}. Each figure was measured at ${s.measured || "no build"} against the board's standard image, and includes what needs it.`);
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
      log.textContent += said + `\nrpc restore ${file} puts it back.\n`;
      ctx.toast(`Backed up ${b.count} files.`);
    } finally {
      I.busy = false;
      render();
    }
  }

  // --- writing an image ----------------------------------------------------------------

  async function flashFile(f) {
    if (!backupFresh()) throw new RpcError("Back this board up first.");
    const data = new Uint8Array(await f.arrayBuffer());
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
  $("#img-copy").addEventListener("click", async () => {
    const t = $("#img-cmd").textContent;
    if (!t) return;
    try { await navigator.clipboard.writeText(t); ctx.toast("Copied. Run it in a terminal, with path/to/RPCortex changed to a checkout of RPCortex."); }
    catch (e) { ctx.toast("Select the command and copy it."); }
  });

  return { show, hide, refresh };
}
