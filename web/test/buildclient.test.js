// Building from the Image tab: the build server client and the desktop app's, finding
// one, following a build, and what the build box says in each state. Fakes only.
//
//   deno run web/test/buildclient.test.js

import { test, eq, ok, rejects, run } from "./harness.js";
import { normalizeUrl, keptServer, keepServer, serverBackend, desktopBackend, findBackend, progressOf,
  runBuild, buildState, BuildError, BUILD_KEY, TOKEN_HEADER } from "../js/buildclient.js";
import { standardSnapshot, plan } from "../js/image.js";

const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
};

const INFO = { api: 1, boards: { pico2: ["sd", "drivers"], pico2_w: ["wifi", "sd"] }, running: null, token: false };

// A build server in a function: records each request, answers like buildapi.py.
function fakeServer({ token = "", origin = "http://localhost:8765" } = {}) {
  const calls = [];
  let polls = 0;
  const f = async (url, opts = {}) => {
    calls.push({ url, ...opts });
    const h = opts.headers || {};
    const json = (status, obj) => ({ ok: status < 300, status, json: async () => obj, arrayBuffer: async () => new ArrayBuffer(0) });
    if (!url.startsWith(origin)) throw new TypeError("Failed to fetch");
    if (token && h[TOKEN_HEADER] !== token) return json(401, { error: "This build server needs its token (printed where it was started)." });
    const path = url.slice(origin.length);
    if (path === "/api/build" && (opts.method || "GET") === "GET") return json(200, INFO);
    if (path === "/api/build" && opts.method === "POST") {
      if (h["Content-Type"] !== "application/json") return json(415, { error: "json" });
      const b = JSON.parse(opts.body);
      if (!INFO.boards[b.board]) return json(400, { error: "board: one of pico2, pico2_w." });
      return json(202, { id: "abc123abc123" });
    }
    if (path.startsWith("/api/build/abc123abc123?from=")) {
      polls++;
      const from = +path.split("=")[1];
      const all = ["$ tools/release.py image pico2 --without sd", "[10/100] Building C object", "[100/100] Linking", "  out/rpcortex-v2-pico2-nosd.uf2  700 KB", "Built rpcortex-v2-pico2-nosd.uf2 (716800 bytes)."];
      const upto = Math.min(all.length, polls * 2);
      return json(200, { id: "abc123abc123", state: upto >= all.length ? "done" : "running", lines: all.slice(from, upto), next: upto,
        image: upto >= all.length ? { name: "rpcortex-v2-pico2-nosd.uf2", size: 4 } : null, seconds: 12 });
    }
    if (path === "/api/build/abc123abc123/image") return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer };
    return json(404, { error: "No such API." });
  };
  return { f, calls };
}

test("addresses: http(s) and a host, nothing else", () => {
  eq(normalizeUrl("localhost:8765"), "http://localhost:8765/");
  eq(normalizeUrl("http://192.168.1.5:8765/"), "http://192.168.1.5:8765/");
  eq(normalizeUrl(""), "");
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "http://u:p@host/", "http://host/?x=1", "ftp://host/"]) {
    let threw = false;
    try { normalizeUrl(bad); } catch (e) { threw = e instanceof BuildError; }
    ok(threw, bad);
  }
});

test("the server and token are kept in this browser, checked", () => {
  const st = memory();
  eq(keptServer(st), { url: "", token: "" });
  keepServer({ url: "localhost:8765", token: "abcdEFGH_1234-xyz" }, st);
  eq(keptServer(st), { url: "http://localhost:8765/", token: "abcdEFGH_1234-xyz" });
  ok(st.m.has(BUILD_KEY));
  let threw = false;
  try { keepServer({ url: "localhost", token: "has spaces in it" }, st); } catch (e) { threw = true; }
  ok(threw, "a token is letters, digits, - and _");
});

test("server: a build sends a board and names as JSON, with the token", async () => {
  const s = fakeServer({ token: "tok3n-tok3n" });
  const b = serverBackend({ url: "http://localhost:8765/", token: "tok3n-tok3n", fetch: s.f });
  eq((await b.info()).boards.pico2, ["sd", "drivers"]);
  eq(await b.start("pico2", [], ["sd"]), "abc123abc123");
  const post = s.calls.find((c) => c.method === "POST");
  eq(post.url, "http://localhost:8765/api/build");
  eq(JSON.parse(post.body), { board: "pico2", with: [], without: ["sd"] });
  eq(post.headers["Content-Type"], "application/json");
  eq(post.headers[TOKEN_HEADER], "tok3n-tok3n");
});

test("server: its refusals come back as what it said", async () => {
  const s = fakeServer({ token: "tok3n-tok3n" });
  const e = await rejects(serverBackend({ url: "http://localhost:8765/", fetch: s.f }).info(), BuildError);
  eq(e.status, 401);
  ok(/token/.test(e.message));
  const e2 = await rejects(serverBackend({ url: "http://localhost:8765/", token: "tok3n-tok3n", fetch: s.f }).start("pico9", [], []), BuildError);
  ok(/board: one of/.test(e2.message));
  const e3 = await rejects(serverBackend({ url: "http://nobody:1/", fetch: s.f }).info(), BuildError);
  ok(/No build server answered/.test(e3.message));
});

test("desktop: the app's commands, with the same arguments", async () => {
  const calls = [];
  const invoke = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "image_build_info") return { ...INFO, source: "/src/RPCortex" };
    if (cmd === "image_build_start") return { id: "d1" };
    if (cmd === "image_build_image") return new Uint8Array([9, 9]).buffer;
    throw "No build d2.";
  };
  const b = desktopBackend(invoke);
  eq((await b.info()).source, "/src/RPCortex");
  eq(await b.start("pico2", ["drivers"], []), "d1");
  eq(calls[1], ["image_build_start", { board: "pico2", with: ["drivers"], without: [] }]);
  eq([...(await b.image("d1"))], [9, 9]);
  const e = await rejects(b.poll("d2", 0), BuildError);
  eq(e.message, "No build d2.");
});

test("finding one: the desktop app, else the kept server, else this page's server", async () => {
  const st = memory();
  const unset = await findBackend({ invoke: async () => ({ ...INFO, source: null, boards: {} }), storage: st });
  eq([unset.backend, unset.desktop], [null, true], "the desktop app with no checkout chosen cannot build yet");
  const desk = await findBackend({ invoke: async () => ({ ...INFO, source: "/src/RPCortex" }), storage: st });
  eq(desk.backend.kind, "desktop");
  const s = fakeServer();
  const none = await findBackend({ storage: st, fetch: s.f, location: { protocol: "https:", origin: "https://rpc.novalabs.app" } });
  eq(none.backend, null, "the RPCortex site has no build server");
  keepServer({ url: "http://localhost:8765/" }, st);
  const kept = await findBackend({ storage: st, fetch: s.f, location: { protocol: "https:", origin: "https://rpc.novalabs.app" } });
  eq(kept.backend.where, "http://localhost:8765/");
  const same = await findBackend({ storage: memory(), fetch: s.f, location: { protocol: "http:", origin: "http://localhost:8765" } });
  eq(same.backend.where, "this page's server");
  const tok = fakeServer({ token: "tok3n-tok3n" });
  const locked = await findBackend({ storage: st, fetch: tok.f, location: { protocol: "http:", origin: "http://elsewhere:1" } });
  eq(locked.backend, null);
  ok(/token/.test(locked.why), "says the token is what is missing");
});

test("progress from the compiler's [n/m] steps", () => {
  eq(progressOf(["cmake ...", "[3/12] Building"]), 0.25);
  eq(progressOf(["nothing"], 0.5), 0.5, "keeps the last one");
  eq(progressOf(["nothing"]), null);
});

test("a build followed to the end, the log arriving as it comes", async () => {
  const s = fakeServer();
  const b = serverBackend({ url: "http://localhost:8765/", fetch: s.f });
  const seen = [];
  const v = await runBuild(b, { board: "pico2", without: ["sd"] }, { onLines: (l, p) => seen.push([l.length, p]), sleep: async () => {} });
  eq(v.state, "done");
  eq(v.id, "abc123abc123");
  eq(v.image.name, "rpcortex-v2-pico2-nosd.uf2");
  eq(seen.map((x) => x[0]), [2, 2, 1], "no line twice");
  eq(seen[1][1], 1);
});

test("the build box in each state", () => {
  const snap = standardSnapshot("pico2");
  const p = plan(snap, [], ["sd"]);
  const server = { kind: "server", where: "http://localhost:8765/" };
  let st = buildState({});
  ok(/rpc web --build-source/.test(st.how), "no backend: how to switch it on");
  eq([st.canBuild, st.pick, st.chooseBoard], [false, false, false]);
  st = buildState({ desktop: true, why: "no checkout" });
  ok(st.pick && /Choose the checkout/.test(st.how), "the desktop app with no checkout offers the picker");
  st = buildState({ backend: server, info: INFO, snap, plan: p });
  ok(st.canBuild && st.chooseBoard, "no board connected: one is chosen, and it builds");
  ok(/rpcortex-v2-pico2-nosd\.uf2/.test(st.how), st.how);
  eq(buildState({ backend: server, info: INFO, snap, plan: p, running: true }).canBuild, false, "one at a time");
  eq(buildState({ backend: server, info: INFO, snap: standardSnapshot("pico"), plan: plan(standardSnapshot("pico")) }).canBuild, false,
    "a board the server does not list");
  const bad = plan(snap, ["wifi"], []);
  eq(buildState({ backend: server, info: INFO, snap, plan: bad }).canBuild, false, "a plan with errors");
  const made = { name: "rpcortex-v2-pico2-nosd.uf2", board: "pico2" };
  st = buildState({ backend: server, info: INFO, snap, plan: p, made });
  eq([st.write, st.writeWhy], [false, "Connect the board to write it."]);
  const real = { ...snap, synthetic: false };
  st = buildState({ backend: server, info: INFO, snap: real, plan: p, made, linked: true });
  eq([st.write, st.writeWhy], [false, "Back the board up first."], "the backup gate");
  st = buildState({ backend: server, info: INFO, snap: real, plan: p, made, linked: true, backedUp: true });
  eq(st.write, true);
  st = buildState({ backend: server, info: INFO, snap: { ...real, board: "pico" }, plan: p, made, linked: true, backedUp: true });
  eq(st.write, false, "not onto another board");
  st = buildState({ backend: server, info: INFO, snap: real, plan: p, made: { name: "x.bin", board: "esp32s3" }, linked: true, backedUp: true });
  ok(!st.write && /rpc image apply/.test(st.writeWhy));
});

test("standard snapshot: the board's features, standard ones in", () => {
  const s = standardSnapshot("pico2");
  ok(s.synthetic);
  eq(s.features.filter((r) => r.in).map((r) => r.name), ["sd", "peripherals", "tabs"]);
  ok(!s.features.some((r) => r.name === "wifi"), "only what the board can have");
  const p = plan(s, [], ["sd"]);
  eq([p.without_args, p.variant, p.predicted_kb], [["sd"], "nosd", null]);
});

await run();
