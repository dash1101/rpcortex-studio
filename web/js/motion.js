// How long things last on the page, kept beside the CSS that moves them: the durations
// are read from the page's own tokens (css/tokens.css), so a script waiting for an
// animation to end waits as long as the animation is, and nothing writes a number twice.

/** A CSS time ("0.26s", ".4s", "150ms") in milliseconds; NaN when it is not one. */
export function ms(text) {
  const m = /^\s*(\d*\.?\d+)\s*(ms|s)\s*$/.exec(String(text));
  return m ? Math.round(parseFloat(m[1]) * (m[2] === "s" ? 1000 : 1)) : NaN;
}

/** The token `name` ("--dur-mid") in milliseconds, or `fallback` when the page has none (a test, say). */
export function tokenMs(name, fallback, root = globalThis.document && globalThis.document.documentElement) {
  if (!root || !globalThis.getComputedStyle) return fallback;
  const v = ms(globalThis.getComputedStyle(root).getPropertyValue(name));
  return Number.isNaN(v) ? fallback : v;
}

/** How long a toast's leaving takes: the slide-out is --dur-mid, and with motion off it is already over. */
export const toastLeave = () => tokenMs("--dur-mid", 300) + 10;

/** How long things stay, which no stylesheet knows about: a notice, a finished transfer's row. */
export const STAY = { toast: 4500, toastBad: 9000, ready: 8000, rowDone: 4000, rowBad: 15000 };
