// The Wi-Fi buttons in the real page (index.html), clicked as a person would:
// examples/e2e.rs with RPC_TEST_UI=1 runs this in the app with eval, after the page
// has loaded. Needs a board paired already (a run with RPC_TEST_WIFI=1 and
// RPC_TEST_KEEP=1, same RPC_TEST_SSH_DIR) whose cable is RPC_TEST_PORT.
// Reports in the URL fragment like e2e.html. With RPC_TEST_IDLE=1 it also sits
// idle for 100 s over Wi-Fi, past the board's 90 s limit, and runs a command after.
(async () => {
  const PORT = window.__E2E_PORT__;
  const $ = (s) => document.querySelector(s);
  const steps = [];
  const done = (ok, msg) => { location.hash = encodeURIComponent(`e2e: ${ok ? "PASS" : "FAIL"} ${msg} [${steps.join("; ")}]`); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(what, fn, ms = 30000) {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`waited for ${what}; status: ${$("#connect-status").textContent}; device: ${$("#wifi-pair-status").textContent}; errors: ${[...document.querySelectorAll(".pane-error:not([hidden]), .toast")].map((e) => e.textContent).join(" | ")}`);
      await sleep(100);
    }
  }
  const tab = (name) => $(`.tabs button[data-pane="${name}"]`).click();
  try {
    // Connect: the paired board is listed with its own button.
    tab("connect");
    const go = await until("the paired board on the Connect tab", () => $("#wifi-list button.wifi-go"));
    if ($("#wifi-part").hidden || !$("#wifi-browser").hidden) throw new Error("the Wi-Fi part is not the one shown");
    steps.push("listed: " + $("#wifi-list li").textContent.replace(/Connect over Wi-Fi.*/, "").trim());

    // The cable, through the page's own chooser.
    $("#btn-choose").click();
    const pick = await until("the port chooser", () => [...document.querySelectorAll(".port-picker button")].find((b) => b.textContent.includes(PORT)));
    pick.click();
    await until("the cable connected", () => /Connected to/.test($("#connect-status").textContent));
    steps.push("cable");

    // Device: the board is known as paired (its host key is read over the cable).
    tab("device");
    await until("the Wi-Fi block on Device", () => !$("#wifi-pair-block").hidden && /^Paired: /.test($("#wifi-pair-status").textContent));
    steps.push($("#wifi-pair-status").textContent.split(".")[0]);
    if ($("#btn-wifi-pair").textContent !== "Pair again" || $("#btn-wifi-forget").hidden) throw new Error("not offered Pair again and Forget");
    // Pair again, through the button: the same entry, the key not added twice.
    $("#btn-wifi-pair").click();
    await until("pairing again", () => /^Paired with /.test($("#wifi-pair-status").textContent));
    steps.push("paired again");

    // Connect over Wi-Fi: the cable lets go first, and no login is asked for.
    tab("connect");
    (await until("the button", () => $("#wifi-list button.wifi-go"))).click();
    await until("connected over Wi-Fi", () => /over Wi-Fi, as /.test($("#connect-status").textContent));
    if ($("#login").open) throw new Error("the login popup opened");
    steps.push($("#connect-status").textContent);
    if (!$("#btn-ctrlc").disabled || !$("#btn-bootsel").disabled) throw new Error("Ctrl+C or BOOTSEL offered over Wi-Fi");

    // Run a command over it, as a person would.
    tab("run");
    $("#run-input").value = "ver";
    $("#run-form").requestSubmit();
    const out = await until("ver's output", () => [...document.querySelectorAll("#pane-run pre, #pane-run .out")].map((e) => e.textContent).find((t) => /RPCortex/.test(t)));
    steps.push("ran: " + out.trim().split("\n").find((l) => /RPCortex/.test(l)).trim());
    if (window.__E2E_IDLE__) {
      // Past the board's 90 s without a request: the page's PING keeps it.
      await sleep(100000);
      $("#run-input").value = "whoami";
      $("#run-form").requestSubmit();
      await until("whoami after 100 s idle", () => /\bdash\b/.test($("#run-out").textContent));
      if (!/over Wi-Fi/.test($("#connect-status").textContent)) throw new Error("the connection did not last 100 s idle");
      steps.push("still connected after 100 s idle");
    }
    tab("device");
    await until("the connection fact", () => /Wi-Fi, SSH to/.test($("#facts").textContent));
    if (!$("#wifi-pair-block").hidden) throw new Error("pairing offered over Wi-Fi itself");
    steps.push("facts say Wi-Fi");

    $("#btn-disconnect").click();
    await until("disconnected", () => /Disconnected/.test($("#connect-status").textContent));
    try { localStorage.removeItem("rpc-studio-last"); } catch (e) { /* fine */ }
    done(true, "the Wi-Fi buttons work");
  } catch (e) {
    done(false, (e && e.message) || String(e));
  }
})();
