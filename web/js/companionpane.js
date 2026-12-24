// The Device tab's two boxes for a whole device: the encrypted backup (devbackup.js) and, on a Phylax D2,
// this computer as one it trusts and may let use its radios (trust.js). This draws them.
import { RpcError } from "./link.js";
import { write, PASSWORD_MIN, FILE_MAX } from "./bkfile.js";
import { LEFT, collect, openBackup, plan, apply, canRestore } from "./devbackup.js";
import { canTrust, pair, signIn, radio, RADIO_WORDS, keepTrust, forgetTrust, trustFor } from "./trust.js";

export function backupFileName(board, now = new Date()) {
  const p = (x) => String(x).padStart(2, "0");
  return `${String(board || "device").replace(/[^A-Za-z0-9_.-]/g, "_")}-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.rpcbackup`;
}

export function companionPane(ctx) {
  const { el, ask, human, explain, toast } = ctx;
  const $ = (s) => document.querySelector(s);
  const C = { link: null, cred: null, me: null, state: null, code: null, note: "", timer: null, busy: false, open: null, asked: 0 };
  const error = (e) => ctx.showError("device", e);
  const say = (t) => { $("#bk-state").textContent = t; };

  // --- the backup --------------------------------------------------------------------------------

  async function passwordTwice() {
    const body = `At least ${PASSWORD_MIN} letters. It is kept nowhere: without it nobody opens the backup, you neither.`;
    const a = await ask({ title: "A password for this backup", body, input: "", ok: "Continue", secret: true });
    if (a == null) return null;
    if (a.length < PASSWORD_MIN) throw new RpcError(`A backup's password has at least ${PASSWORD_MIN} letters.`);
    const b = await ask({ title: "The same password again", body: "", input: "", ok: "Back up", secret: true });
    if (b == null) return null;
    if (a !== b) throw new RpcError("The two passwords are not the same. Nothing was saved.");
    return a;
  }
  async function busily(fn) {
    if (C.busy) return;
    C.busy = true; draw();
    try { await fn(); } catch (e) { say(""); error(e); } finally { C.busy = false; draw(); }
  }
  const backUp = () => busily(async () => {
    const link = await ctx.needLink();
    const pw = await passwordTwice();
    if (pw == null) return;
    const m = await collect(link, { onFile: (p) => say("Reading " + p) });
    say("Encrypting...");
    const data = await write(pw, m.entries);
    await openBackup(data, pw);                       // it opens, and every file in it is whole
    const name = backupFileName(link.hello.board);
    const where = await ctx.saveFileWait(data, name);
    if (!where) { say("Not saved: the Save window was closed."); return; }
    say(`Saved ${name}: ${m.files} files, ${m.settings} settings and the names of ${m.packages} packages, ${human(data.length)}, encrypted.`
      + (canRestore(link) ? "" : " This device's firmware cannot take it back yet: update it before a restore."));
  });

  const chooseFile = (file) => busily(async () => {
    const link = await ctx.needLink();
    if (file.size > FILE_MAX + 1024 * 1024) throw new RpcError("That file is too big to be a backup.");
    const data = new Uint8Array(await file.arrayBuffer());
    const pw = await ask({ title: "Password of this backup", body: file.name, input: "", ok: "Open", secret: true });
    if (pw == null) return;
    say("Opening...");
    const b = await openBackup(data, pw);
    const p = await plan(link, b, { onFile: (x) => say("Comparing " + x) });
    say("");
    C.open = { name: file.name, b, p, off: new Set() };
  });

  const chosen = () => C.open.p.changes.filter((c) => (c.what === "new" || c.what === "changed") && !C.open.off.has(c.part + c.path));
  function drawPlan() {
    const box = $("#bk-plan");
    box.textContent = "";
    box.hidden = !C.open;
    if (!C.open) return;
    const { b, p, name, off } = C.open;
    const made = Number(b.info.made) ? new Date(Number(b.info.made) * 1000).toLocaleString() : "at an unknown time";
    box.append(el("p", {}, el("strong", {}, name), ` from ${b.info.board || "a device"} (${b.info.os || "?"}), made ${made}. Nothing has been changed yet.`));
    for (const n of p.notes) box.append(el("div", { class: "notice warn" }, n));
    const words = { new: "add", changed: "replace", refused: "leave" };
    const rows = p.changes.filter((c) => c.what !== "same");
    const same = p.changes.length - rows.length;
    const tick = (list, on) => { for (const c of list) { const k = c.part + c.path; if (on) off.delete(k); else off.add(k); } drawPlan(); };
    for (const [part, title] of [["files", "Files"], ["settings", "Settings"], ["packages", "Packages"]]) {
      const mine = rows.filter((c) => c.part === part), can = mine.filter((c) => c.what !== "refused");
      if (!mine.length) continue;
      const all = el("input", { type: "checkbox", onchange: (e) => tick(can, e.target.checked) });
      all.checked = can.some((c) => !off.has(c.part + c.path)); all.disabled = !can.length;
      box.append(el("label", { class: "check bk-part" }, all, ` ${title}: ${can.filter((c) => c.what === "new").length} to add, ${can.filter((c) => c.what === "changed").length} to replace`));
      const list = el("ul", { class: "bk-list" });
      for (const c of mine) {
        const i = el("input", { type: "checkbox", onchange: (e) => tick([c], e.target.checked) });
        i.checked = c.what !== "refused" && !off.has(c.part + c.path); i.disabled = c.what === "refused";
        list.append(el("li", { class: c.what }, el("label", { class: "check" }, i, el("span", { class: "bk-what" }, words[c.what]), el("span", { class: "bk-path" }, c.path)), c.why ? el("span", { class: "hint" }, c.why) : ""));
      }
      box.append(list);
    }
    if (same) box.append(el("p", { class: "hint" }, `${same} are the same already.`));
    if (!rows.length) box.append(el("p", {}, "The device has everything in this backup already."));
    const go = el("button", { class: "primary", onclick: putBack }, "Put it back and restart");
    go.disabled = C.busy || !chosen().length || !canRestore(C.link);
    box.append(el("div", { class: "row" }, go, el("button", { onclick: () => { C.open = null; draw(); } }, "Cancel")));
    if (!canRestore(C.link)) box.append(el("p", { class: "hint" }, "This device's firmware cannot take a backup back safely. Update it on the Firmware tab first."));
  }
  const putBack = () => busily(async () => {
    const link = await ctx.needLink(), { b, p } = C.open, list = chosen();
    const n = list.filter((c) => c.part !== "packages").length, packages = list.filter((c) => c.part === "packages").map((c) => c.path);
    const yes = await ask({ title: "Put the backup back?", body: `${n} files and settings go onto the device, over what is there. It checks all of them first and restarts; if anything goes wrong before that, nothing changes.`, ok: "Put it back", danger: true });
    if (!yes) return;
    const files = list.filter((c) => c.part === "files").map((c) => c.path);
    const dirs = p.dirs.filter((d) => files.some((f) => f.startsWith(d + "/")) || !p.changes.some((c) => c.path.startsWith(d + "/")));
    const r = n ? await apply(link, b, list, dirs, { onStep: (what, i, of) => say(`Sending ${i} of ${of}: ${what}`) }) : null;
    C.open = null;
    say((r ? `${r.files} files and ${r.settings} settings are on the device. It takes them over while it restarts.` : "Nothing had to be put back.")
      + (packages.length ? ` Install these again on the Packages tab: ${packages.join(", ")}.` : ""));
  });

  // --- this computer, trusted -------------------------------------------------------------------------

  const myName = () => {
    const d = globalThis.navigator || {};
    return `RPC Studio on ${(d.userAgentData && d.userAgentData.platform) || d.platform || "a computer"}`.slice(0, 32);
  };
  async function look() {                                   // while the tab is open and something may change
    if (!C.link || C.link !== ctx.link() || C.busy || !C.me) return;
    const was = JSON.stringify(C.state);
    try { C.state = await radio(C.link); } catch (e) { C.state = null; }
    if (JSON.stringify(C.state) !== was) drawTrust();         // else a choice being made would be lost
  }
  function drawTrust() {
    const box = $("#trust-body"), link = C.link;
    $("#trust-block").hidden = !(link && canTrust(link));
    if ($("#trust-block").hidden) return;
    box.textContent = "";
    const row = (...x) => el("div", { class: "row" }, ...x);
    const btn = (text, fn, cls = "") => { const b = el("button", { class: cls, onclick: fn }, text); b.disabled = C.busy; return b; };
    if (C.code) {
      box.append(el("p", {}, "The device is asking whether to trust this computer. Say yes there only if it shows the same number:"), el("p", { class: "bk-code", "aria-label": C.code.split("").join(" ") }, C.code.slice(0, 3) + " " + C.code.slice(3)));
      return;
    }
    if (C.note) box.append(el("div", { class: "notice warn" }, C.note));
    if (!C.me) {
      box.append(el("p", { class: "hint" }, "Not trusted yet. Pairing shows a number here and on the device, and somebody has to say yes on the device itself."),
        row(btn(C.cred ? "Pair it again" : "Pair this computer", pairNow, "primary")));
      return;
    }
    const s = C.state || { radio: "off", left: 0, sends: 0 }, on = s.radio === "on";
    box.append(el("p", {}, `Trusted as "${C.me.name}". `, el("span", { class: "hint" }, C.me.messages ? "Copies of messages may come here." : "Copies of messages stay off until they are switched on at the device.")));
    if (on) {
      box.append(el("div", { class: "notice warn" }, el("strong", {}, "This computer may send. "), `${Math.floor(s.left / 60)}:${String(s.left % 60).padStart(2, "0")} left, ${s.sends} sent. The device shows it the whole time, and Back on it stops it.`), row(btn("Stop", stopNow, "danger")));
    } else {
      box.append(el("p", { class: "hint" }, RADIO_WORDS[s.radio] || RADIO_WORDS.off));
      const min = el("select", { class: "inp", id: "trust-min", "aria-label": "For how long" }, ...[5, 15, 30, 60].map((m) => { const o = el("option", { value: String(m) }, `${m} minutes`); o.selected = m === 15; return o; }));
      const go = btn("Ask to use its radios", () => askRadio(Number(min.value)), "primary");
      if (s.radio === "asked") go.disabled = min.disabled = true;
      box.append(row(min, go, btn("Forget this device", forget)));
    }
    box.append(el("p", { class: "hint" }, "Asked anew each session. It ends with the connection, when the time is up, when the device locks, or when somebody stops it. This device has no radio drivers yet, so nothing is sent."));
  }
  const pairNow = () => busily(async () => {
    const link = await ctx.needLink();
    C.note = "";
    try {
      C.cred = await pair(link, myName(), { onCode: (c) => { C.code = c; drawTrust(); } });
      await keepTrust(C.cred);
      C.me = await signIn(link, C.cred);
      C.state = await radio(link);
    } finally { C.code = null; }
  });
  const askRadio = (minutes) => busily(async () => { C.state = await radio(await ctx.needLink(), `ask ${minutes}`); });
  const stopNow = () => busily(async () => { C.state = await radio(await ctx.needLink(), "off"); });
  const forget = () => busily(async () => {
    if (!await ask({ title: "Forget this device?", body: "This computer can no longer show that it is trusted. Take it off the device's own list too, under Settings, Computers.", ok: "Forget", danger: true })) return;
    await forgetTrust(C.link.hello.id);
    C.cred = C.me = C.state = null;
  });

  function draw() {
    const link = C.link;
    $("#backup-block").hidden = !link;
    $("#bk-make").disabled = $("#bk-choose").disabled = C.busy;
    drawPlan();
    drawTrust();
  }
  // The Device tab is shown, or drawn again.
  async function render() {
    const link = ctx.link();
    if (link !== C.link) Object.assign(C, { link, cred: null, me: null, state: null, code: null, note: "", open: null });
    draw();
    if (!link || !canTrust(link) || C.me || C.busy || C.cred) return;
    C.cred = await trustFor(link.hello.id);
    if (!C.cred || C.link !== link) return;
    try { C.me = await signIn(link, C.cred); C.state = await radio(link); C.note = ""; } catch (e) { C.note = "The device no longer trusts this computer: " + explain(e); }
    draw();
  }

  const left = $("#bk-left");
  for (const [, text] of LEFT) left.append(el("li", {}, text));
  $("#bk-make").addEventListener("click", backUp);
  $("#bk-choose").addEventListener("click", () => $("#bk-file").click());
  $("#bk-file").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) chooseFile(f); });
  C.timer = setInterval(() => { if (!document.hidden && !$("#pane-device").hidden) look(); }, 1000);
  return { render };
}
