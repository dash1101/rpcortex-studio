// Building an OS image from the Image tab: the two places a build can run, behind one
// shape, and the loop that follows a build to its end.
//
//   the desktop app      its own commands (desktop/src-tauri/src/imagebuild.rs), from the
//                        checkout chosen in its folder picker
//   a build server       `rpc web --build-source <checkout>` (rpctool/buildapi.py), on this
//                        computer or, with --build-listen and its token, another one on
//                        the network (how a phone builds)
//
// Either way the page sends only a board and two lists of feature names; the folder and
// the command are the other side's, and so are the checks. Each backend has
//   info()                      {boards: {board: [features]}, running, source?}
//   start(board, w, wo)         the job's id
//   poll(id, from)              {state: running|done|failed, lines, next, image, seconds}
//   image(id)                   the image's bytes
// and a build server's address and token are kept in this browser (keptServer).

export const BUILD_KEY = "rpc-studio-build";
export const TOKEN_HEADER = "X-RPC-Token";
export const POLL_MS = 1500;

export class BuildError extends Error {}

/** The build server's address as it is kept: http(s), no path past "/", or "" for none. */
export function normalizeUrl(u) {
  const s = String(u || "").trim();
  if (!s) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:\/\//i.test(s) && !/^[^:/]+:\d+(\/|$)/.test(s)) throw new BuildError(`${s} is not a build server's address (http://host:port).`);
  let url;
  try { url = new URL(/^https?:\/\//i.test(s) ? s : "http://" + s); } catch (e) { throw new BuildError(`${s} is not an address.`); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) throw new BuildError(`${s} is not a build server's address (http://host:port).`);
  return url.origin + "/";
}

export function keptServer(storage = globalThis.localStorage) {
  try {
    const v = JSON.parse((storage && storage.getItem(BUILD_KEY)) || "{}");
    return { url: typeof v.url === "string" ? v.url : "", token: typeof v.token === "string" ? v.token : "" };
  } catch (e) {
    return { url: "", token: "" };
  }
}

export function keepServer(v, storage = globalThis.localStorage) {
  const kept = { url: normalizeUrl(v.url), token: String(v.token || "").trim() };
  if (kept.token && !/^[A-Za-z0-9_-]{8,128}$/.test(kept.token)) throw new BuildError("That is not a token a build server prints.");
  try { storage.setItem(BUILD_KEY, JSON.stringify(kept)); } catch (e) { /* a private window */ }
  return kept;
}

/** A build server at `url` ("" or "/" for the one that served this page). */
export function serverBackend({ url = "", token = "", label = "", fetch: f = globalThis.fetch.bind(globalThis) } = {}) {
  const base = (url ? url.replace(/\/$/, "") : "") + "/api/build";
  const headers = (json) => {
    const h = {};
    if (json) h["Content-Type"] = "application/json";
    if (token) h[TOKEN_HEADER] = token;
    return h;
  };
  const call = async (path, opts = {}) => {
    let r;
    try {
      r = await f(base + path, { cache: "no-store", ...opts });
    } catch (e) {
      throw new BuildError(`No build server answered at ${url || "this page's server"}.`);
    }
    if (!r.ok) {
      let why = `the build server answered ${r.status}`;
      try { why = (await r.json()).error || why; } catch (e) { /* not JSON */ }
      const err = new BuildError(why);
      err.status = r.status;
      throw err;
    }
    return r;
  };
  return {
    kind: "server",
    where: label || url || "this page's server",
    async info() {
      const v = await (await call("", { headers: headers(false) })).json();
      if (!v || v.api !== 1 || typeof v.boards !== "object") throw new BuildError("That is not an RPC Studio build server.");
      return v;
    },
    async start(board, w, wo) {
      const r = await call("", { method: "POST", headers: headers(true), body: JSON.stringify({ board, with: w, without: wo }) });
      return (await r.json()).id;
    },
    async poll(id, from) {
      return (await call(`/${encodeURIComponent(id)}?from=${from}`, { headers: headers(false) })).json();
    },
    async image(id) {
      return new Uint8Array(await (await call(`/${encodeURIComponent(id)}/image`, { headers: headers(false) })).arrayBuffer());
    },
  };
}

/** The desktop app's own builds. */
export function desktopBackend(invoke) {
  const wrap = async (cmd, args) => {
    try { return await invoke(cmd, args); } catch (e) { throw new BuildError(String((e && e.message) || e)); }
  };
  return {
    kind: "desktop",
    where: "this computer",
    info: () => wrap("image_build_info"),
    pickSource: () => wrap("image_build_pick_source"),
    async start(board, w, wo) { return (await wrap("image_build_start", { board, with: w, without: wo })).id; },
    poll: (id, from) => wrap("image_build_poll", { id, from }),
    async image(id) { return new Uint8Array(await wrap("image_build_image", { id })); },
  };
}

/**
 * Where this page can build, or null: the desktop app; else the build server kept in
 * Settings; else the server that served this page, when it is one.
 * Returns { backend, info } or { backend: null, why }.
 */
export async function findBackend({ invoke = null, storage = globalThis.localStorage, fetch: f, location: loc = globalThis.location } = {}) {
  if (invoke) {
    const b = desktopBackend(invoke);
    try {
      const info = await b.info();
      if (!info.source) return { backend: null, info, why: "no checkout chosen yet", desktop: true };
      return { backend: b, info };
    } catch (e) { return { backend: null, why: e.message, desktop: true }; }
  }
  const kept = keptServer(storage);
  const tries = [];
  if (kept.url) tries.push(serverBackend({ url: kept.url, token: kept.token, fetch: f }));
  if (loc && /^https?:$/.test(loc.protocol) && (!kept.url || new URL(kept.url).origin !== loc.origin)) {
    tries.push(serverBackend({ url: loc.origin + "/", label: "this page's server", token: kept.token, fetch: f }));
  }
  let why = null;
  for (const b of tries) {
    try { return { backend: b, info: await b.info() }; } catch (e) { if (!why || e.status === 401) why = e.message; }
  }
  return { backend: null, why };
}

/** How far a build is, from the [n/m] steps the compiler prints: 0 to 1, or null. */
export function progressOf(lines, last = null) {
  let p = last;
  for (const l of lines) {
    const m = /\[(\d+)\/(\d+)\]/.exec(l);
    if (m && +m[2] > 0) p = Math.min(1, +m[1] / +m[2]);
  }
  return p;
}

/**
 * Start a build and follow it to the end: onLines(new lines, progress) as they come, and
 * onPoll(answer, progress) at every look (a build's own output says how far it is only
 * when the compiler prints [n/m] steps; otherwise the time it has taken is what there is).
 * Returns the last answer, with `id`.
 */
export async function runBuild(backend, { board, with: w = [], without: wo = [] }, { onLines = () => {}, onPoll = () => {}, interval = POLL_MS, sleep, stopped = () => false } = {}) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const id = await backend.start(board, w, wo);
  let from = 0, progress = null, v;
  for (;;) {
    v = await backend.poll(id, from);
    if (v.lines && v.lines.length) {
      progress = progressOf(v.lines, progress);
      onLines(v.lines, progress);
    }
    onPoll(v, progress);
    from = v.next;
    if (v.state !== "running" || stopped()) break;
    await wait(interval);
  }
  return { ...v, id };
}

/**
 * What the Image tab's build box says and allows, from where it stands: the backend (or
 * why there is none, and whether this is the desktop app), the image planned (`snap` and
 * its `plan`), a build running, and the image made. Pure, so it is tested by itself.
 * Returns { how, canBuild, pick, chooseBoard, write, writeWhy }.
 */
export function buildState({ backend = null, info = null, why = null, desktop = false, kept = false,
  snap = null, plan = null, running = false, busy = false, linked = false, made = null,
  backedUp = false, names = (b) => b } = {}) {
  const boards = info && info.boards ? Object.keys(info.boards) : [];
  const can = !!(snap && info && info.boards && info.boards[snap.board]);
  let how;
  if (running) how = `Building on ${backend.where}...`;
  else if (backend) {
    how = !snap ? "Choose a board to build for."
      : !can ? `The build ${backend.kind === "desktop" ? "checkout" : "server"} cannot build for the ${names(snap.board)}.`
        : `Builds on ${backend.where}${info.source ? ` from ${info.source}` : ""}: the switches above, as rpcortex-v2-${snap.board}${plan && plan.variant ? "-" + plan.variant : ""}.uf2.` +
          (info.running ? " Another build is running there." : "");
  } else if (desktop) {
    how = "Building needs a checkout of the RPCortex repository, and the ARM toolchain and the pico-sdk on this computer. Choose the checkout (Settings, Building images, has it too)." + (why ? ` (${why})` : "");
  } else {
    how = "Building is not switched on for this page. On a computer with the ARM toolchain, the pico-sdk and a checkout of the RPCortex repository, rpc web --build-source path/to/RPCortex starts a build server; Settings, Building images, then names it (http://localhost:8765/)." +
      (why && kept ? ` (${why})` : "");
  }
  const canBuild = !!(backend && !running && !busy && snap && plan && !plan.errors.length && can);
  let write = false, writeWhy = "";
  if (made) {
    const esp = made.board === "esp32s3";
    writeWhy = esp ? "An ESP32-S3 is written with rpc image apply on a computer."
      : !made.name.endsWith(".uf2") ? "Only a .uf2 is written from here."
        : !linked ? "Connect the board to write it."
          : !snap || snap.synthetic || snap.board !== made.board ? `The board connected is not a ${names(made.board)}.`
            : !backedUp ? "Back the board up first."
              : "";
    write = !writeWhy && !busy && !running;
  }
  return { how, canBuild, pick: desktop && !backend, chooseBoard: !linked && boards.length > 0, write, writeWhy };
}
