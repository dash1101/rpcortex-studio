// What Dot is told by the real page in the real app, with pretend boards (js/mockdev.js) in
// place of the serial port and the SSH connection. Everything from the click on Connect to
// Dot's socket is the app's own. Evaluated into the page by the screenshot example, with a
// receiver listening at RPC_TEST_DOT (Dot's own test receiver, or any that prints lines):
//
//     RPC_TEST_DOT=<its socket> RPC_SHOT_PANES=$(seq -s, 1 18),settings \
//       RPC_SHOT_JS="$(cat web/test/desktop/dot-e2e.js)" xvfb-run cargo run --example shots
//
// It should hear: other, d2, gone; other, rpcortex, d1, gone; d2, gone (over Wi-Fi); other,
// d2, gone (the setting switched off), d2 (on again), and the hang-up when the app closes.
(async () => {
  const { MockDevice } = await import("./js/mockdev.js");
  const $ = (s) => document.querySelector(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (what, f) => {
    for (let i = 0; i < 200; i++) { if (f()) return; await sleep(50); }
    document.title = "dot-e2e: FAIL waiting for " + what;
    throw new Error(what);
  };
  const real = window.__TAURI__.core;
  let dev = null, state = null, id = 100;

  function board(kind) {
    dev = new MockDevice({ board: kind === "d2" ? "phylax_d2" : "pico2_w", proto: 4 });
    const command = dev.command.bind(dev);
    dev.command = (a) => {
      if (a[0] !== "apps") return command(a);
      if (kind === "d1") dev.out("  phylaxd1         loads when used: phylaxd1\n");
      return 0;
    };
    dev.start();
    return dev;
  }
  async function pump(d, to) {
    for (;;) {
      const b = await d.toHost.take(65536, null).catch(() => null);
      if (!b || !b.length) return;
      to.onmessage(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    }
  }
  const PORT = { path: "/dev/pretend", vid: 0x2e8a, pid: 0x0011, serial: "SECRET-SERIAL", product: "RPCortex" };
  const WIFI = { name: "SECRET-NAME", host: "203.0.113.9", port: 22, user: "secret-user", fingerprint: "SHA256:x", board: "phylax_d2" };
  const pretend = {
    serial_list: () => [PORT],
    serial_open: (a) => { state = a.onState; pump(dev, a.onData); return ++id; },
    serial_write: (b) => { dev.fromHost.push(b); },
    serial_signals: () => {}, serial_close: () => { dev.stop(); },
    ssh_boards: () => [WIFI], ssh_scan: () => [],
    ssh_open: (a) => { state = a.onState; dev.fromHost.push(new TextEncoder().encode("link\r")); pump(dev, a.onData); return ++id; },
    ssh_write: (b) => { dev.fromHost.push(b); }, ssh_close: () => { dev.stop(); },
  };
  window.__TAURI__ = Object.assign({}, window.__TAURI__, {
    core: Object.assign({}, real, { invoke: async (cmd, args, o) => (pretend[cmd] ? pretend[cmd](args) : real.invoke(cmd, args, o)) }),
  });
  const linked = () => document.body.dataset.mode === "link";
  const off = () => document.body.dataset.mode === "off";
  const pane = (p) => $(`.tabs [data-pane="${p}"]`).click();
  async function cable(kind) {
    board(kind);
    pane("connect");
    $("#btn-choose").click();
    await until("the port chooser", () => $(".port-list button"));
    $(".port-list button").click();
    await until("link mode", linked);
    await sleep(1500);
  }

  await cable("d2");
  pane("terminal"); await sleep(1200);          // no link here, and still a D2
  pane("home"); await until("link mode again", linked);
  $("#btn-disconnect").click(); await until("the end", off); await sleep(500);

  await cable("d1");
  state.onmessage("the device disconnected");   // the cable comes out
  await until("the loss", off); await sleep(500);

  board("d2");
  pane("home"); pane("connect");
  // The list is drawn from the paired boards at start; forgetting is not needed to draw it again.
  $("#btn-scan").click();
  await until("the paired board", () => $("#wifi-list .wifi-go"));
  $("#wifi-list .wifi-go").click();
  await until("Wi-Fi", linked); await sleep(800);
  state.onmessage("the board left the network");
  await until("the loss", off); await sleep(500);

  await cable("d2");
  pane("settings"); $("#set-dot").click(); await sleep(1200);
  $("#set-dot").click();
  document.title = "dot-e2e: done";
})().catch((e) => { document.title = "dot-e2e: FAIL " + (e && e.message); });
