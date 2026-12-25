// Dot, the cat that lives on the desktop: the desktop app tells him that a device came
// or went (desktop/src-tauri/src/dot.rs), and this decides when, and what kind it is.
//
// Two words at most go to the app: the kind of device, or none. No name, serial number
// or address. The app asks for nothing back and nothing here waits for it, so a
// connection is as quick as without him. A browser has no Dot.

/** "d2", "d1", "rpcortex" or "other", from what is known of a board so far. */
export function deviceKind(hello, packages = []) {
  const board = (hello && hello.board) || "";
  if (/^phylax_d2/.test(board)) return "d2";
  // A D1 is a Pico 2 W with the Phylax D1 package on it (novad1 before the rename).
  if (packages.some((p) => p.name === "phylaxd1" || p.name === "novad1")) return "d1";
  return board ? "rpcortex" : "other";
}

/** `invoke` is the desktop app's, or null: then all of this does nothing. */
export function dotLink(invoke) {
  let line = null;         // the connection he was told about
  let hello = null, packages = [];
  let told = null;
  const tell = (kind, again = false) => {
    if (!invoke || (kind === told && !again)) return;
    told = kind;
    // Not awaited, and a failure is nobody's concern.
    try { Promise.resolve(invoke("dot_device", { kind })).catch(() => {}); } catch (e) { /* the same */ }
  };
  return {
    /** The connection changed. `now` is the present line and the board's HELLO, each or both null. */
    connection(now) {
      if (now.line !== line) { line = now.line; hello = null; packages = []; }
      // Kept while the line is: in the Terminal there is no link, and the board is still the same.
      if (now.hello) hello = now.hello;
      tell(line ? deviceKind(hello, packages) : null);
    },
    /** What Home read from the board's `apps`: the way to know a D1. */
    packages(list) {
      if (!line) return;
      packages = list;
      tell(deviceKind(hello, packages));
    },
    /** The settings changed. The app reads the setting itself; it is only asked to look again. */
    settings() { if (line) tell(told, true); },
    /** Whether he is running: true, false, or null when that cannot be asked. */
    async here() {
      if (!invoke) return null;
      try { return !!(await invoke("dot_here")); } catch (e) { return null; }
    },
  };
}
