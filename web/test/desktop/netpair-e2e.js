// Pairing a board found on the network, with no cable, in the real page
// (index.html), clicked as a person would: examples/e2e.rs with RPC_TEST_NET=1 runs
// this in the app with eval. Finds the boards, pairs the one at
// window.__E2E_NET__.host through the dialog (its host key shown, the account and
// password typed), connects with this computer's key, runs a command, then takes
// the key off the board again over the network and checks the board now turns it
// away. Between the two it reloads the page, with "Reconnect to the last board" on,
// and checks the board comes back by itself. The password comes in through eval,
// never the URL. Reports in the URL fragment like e2e.html. e2e.rs evaluates this at
// every page load; sessionStorage says which part it is in.
(async () => {
  const NET = window.__E2E_NET__;
  const $ = (s) => document.querySelector(s);
  const phase = sessionStorage.getItem("e2e-phase") || "pair";
  const steps = JSON.parse(sessionStorage.getItem("e2e-steps") || "[]");
  if (phase === "done") return;
  const done = (ok, msg) => { location.hash = encodeURIComponent(`e2e: ${ok ? "PASS" : "FAIL"} ${msg} [${steps.join("; ")}]`); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(what, fn, ms = 40000) {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`waited for ${what}; scan: ${$("#scan-status").textContent}; status: ${$("#connect-status").textContent}; dialog: ${$("#np-error").hidden ? $("#np-status").textContent : $("#np-error").textContent}; errors: ${[...document.querySelectorAll(".pane-error:not([hidden]), .toast")].map((e) => e.textContent).join(" | ")}`);
      await sleep(100);
    }
  }
  const tab = (name) => $(`.tabs button[data-pane="${name}"]`).click();
  const row = () => [...document.querySelectorAll("#scan-list li")].find((li) => (li.querySelector(".ip") || {}).textContent === NET.host);
  try {
    // The page has read its settings (and so wired its buttons) once html says the motion setting.
    await until("the page to start", () => document.documentElement.dataset.motion);
    await sleep(300);
    if (phase === "pair") {
    sessionStorage.setItem("e2e-t0", String(Date.now()));
    tab("connect");
    $("#btn-scan").click();
    const li = await until(`${NET.host} in the scan`, () => /found in/.test($("#scan-status").textContent) && row());
    steps.push($("#scan-status").textContent + " " + [...document.querySelectorAll("#scan-list .ip")].map((e) => e.textContent).join(","));
    steps.push(`${NET.host}: ${li.querySelector(".what").textContent}`);
    const pair = [...li.querySelectorAll("button")].find((b) => /^Pair/.test(b.textContent));
    if (!pair) throw new Error("no Pair button");
    pair.click();
    await until("the pairing dialog", () => $("#netpair").open);
    const fp = $("#np-fp").textContent;
    if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fp)) throw new Error("no host key shown: " + fp);
    steps.push("dialog shows " + fp);
    $("#np-user").value = NET.user;
    $("#np-pass").value = NET.password;
    $("#np-form").requestSubmit();
    await until("connected over Wi-Fi", () => /over Wi-Fi, as /.test($("#connect-status").textContent), 60000);
    if ($("#netpair").open) throw new Error("the dialog stayed open");
    if ($("#np-pass").value) throw new Error("the password stayed in the field");
    steps.push($("#connect-status").textContent);
    const listed = [...document.querySelectorAll("#wifi-list li")].map((l) => l.textContent).find((t) => t.includes(NET.host));
    if (!listed) throw new Error("not listed as paired");

    tab("run");
    $("#run-input").value = "whoami";
    $("#run-form").requestSubmit();
    await until("whoami's answer", () => new RegExp("\\b" + NET.user + "\\b").test($("#run-out").textContent));
    steps.push("whoami: " + $("#run-out").textContent.trim());
    tab("device");
    await until("the connection fact", () => /Wi-Fi, SSH to/.test($("#facts").textContent));
    steps.push("facts say Wi-Fi");
    // Again from the start: the page reloads and reconnects by itself.
    sessionStorage.setItem("e2e-fp", fp);
    sessionStorage.setItem("e2e-steps", JSON.stringify(steps));
    sessionStorage.setItem("e2e-phase", "reconnect");
    location.reload();
    return;
    }
    const fp = sessionStorage.getItem("e2e-fp");
    await until("reconnected at start, with no click", () => /over Wi-Fi, as /.test($("#connect-status").textContent), 60000);
    steps.push("after a reload: " + $("#connect-status").textContent);

    // Clean up over the network: the page lets go, a key session takes this
    // computer's key off the account, and the board is forgotten here.
    tab("connect");
    $("#btn-disconnect").click();
    await until("disconnected", () => /Disconnected/.test($("#connect-status").textContent));
    const wifi = await import("./js/wifi.js");
    const linkjs = await import("./js/link.js");
    const b = (await wifi.wifiBoards()).find((x) => x.host === NET.host && x.user === NET.user);
    if (!b) throw new Error("the pairing was not kept");
    if (b.fingerprint !== fp) throw new Error("kept another host key than the one shown");
    let line = null;
    for (let i = 0; i < 4 && !line; i++) {
      try { const l = new wifi.SshLine(b); await l.open(); line = l; } catch (e) { if (!/already running/.test(e.message) || i === 3) throw e; await sleep(1500); }
    }
    const link = await linkjs.adoptRemoteLink(line);
    const removed = await wifi.unpairWifi(link, await wifi.wifiKey());
    await link.bye().catch(() => {});
    await line.close();
    if (!removed) throw new Error("this computer's key was not on the board");
    await wifi.wifiForget(b);
    steps.push("key taken off and forgotten");
    // The board takes six new connections from one address in 30 s; this run has
    // made about that many by now. One more, for the check, once the window is past.
    const t0 = +sessionStorage.getItem("e2e-t0");
    await sleep(Math.max(1500, t0 + 31000 - Date.now()));
    // Now the board turns the key away. Pinned host key still: the app refuses to
    // open an unpaired board, so name it again for this one check.
    await wifi.wifiRemember(b);
    try {
      const l = new wifi.SshLine(b); await l.open(); await l.close();
      throw new Error("the board still took this computer's key");
    } catch (e) {
      if (!/turned this computer's key away/.test(e.message)) throw e;
      steps.push("board now turns the key away");
    } finally {
      await wifi.wifiForget(b);
    }
    try { localStorage.removeItem("rpc-studio-last"); } catch (e) { /* fine */ }
    sessionStorage.setItem("e2e-phase", "done");
    done(true, "paired over the network, reconnected at start, and cleaned up");
  } catch (e) {
    sessionStorage.setItem("e2e-phase", "done");
    try { localStorage.removeItem("rpc-studio-last"); } catch (e2) { /* fine */ }
    done(false, (e && e.message) || String(e));
  }
})();
