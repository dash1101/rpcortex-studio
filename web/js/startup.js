// Start-up timing marks. In the desktop app, each one is a line on the program's
// standard error when it was started with RPC_STUDIO_TIMING set (and nothing
// otherwise); in a browser it is a User Timing mark, which the browser's
// own tools list. Never any text of the person's, only the names used below.

export function mark(name) {
  try { if (globalThis.performance && performance.mark) performance.mark("rpc:" + name); } catch (e) { /* no timing here */ }
  const t = globalThis.window && window.__TAURI__ && window.__TAURI__.core;
  if (t) t.invoke("startup_mark", { name }).catch(() => {});
}

// The first frame the browser draws after the page asked for one: two animation
// frames on, the first has been painted. (The Paint Timing entry says the same where
// the web view offers it; it is marked too.)
export function watchPaint() {
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) mark(e.name);
    }).observe({ type: "paint", buffered: true });
  } catch (e) { /* not offered */ }
  if (globalThis.requestAnimationFrame) requestAnimationFrame(() => requestAnimationFrame(() => mark("second animation frame")));
}
