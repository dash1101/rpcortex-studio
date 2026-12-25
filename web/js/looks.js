// The five looks: shape, letters, icons and motion as well as colour. One page of markup for all;
// css/style.css is the page and the TUI look, css/looks.css the other four. No DOM but <html>'s
// attributes and the small pictures in Settings.
//
//   data-look    rpc | phylax | d1 | d2 | tui
//   data-scheme  dark | light, for the looks that have both
//   data-d2      the D2's own theme, one of its seven
//   data-theme   the TUI look's colours (themes.js), as before there were looks
//   class "lk"   any look but TUI: what the four have in common hangs on it

export const LOOKS = {
  rpc: { name: "RPC", schemes: true, note: "Like rpc.phylaxlabs.app." },
  phylax: { name: "Phylax", schemes: true, note: "The same family in red, like phylaxlabs.app." },
  d1: { name: "D1", schemes: false, note: "The Phylax D1's screen: one color on black, with its own letters and icons." },
  d2: { name: "D2", schemes: true, note: "The Phylax D2's interface, in any of its seven colors." },
  tui: { name: "TUI", schemes: false, note: "" },
};
export const SCHEMES = { auto: "Follow the system", dark: "Dark", light: "Light" };
export const D2_COLORS = ["blue", "purple", "red", "orange", "yellow", "pink", "graphite"];

/**
 * The look in use. Somebody who never chose a look but did choose a theme (here, in Orbit or in the
 * terminal program) keeps it, and with it the TUI look it belongs to; so does an app that was
 * opened in a theme (Orbit's `--theme`). Everybody else gets RPC.
 */
export function chosenLook(settings, launch) {
  const s = settings || {};
  if (s.look && LOOKS[s.look]) return s.look;
  return launch || s.theme || s.custom_theme ? "tui" : "rpc";
}

export function drawLook(settings, { launch = null, systemDark = true } = {}, root = document.documentElement) {
  const look = chosenLook(settings, launch);
  const s = settings || {};
  const scheme = !LOOKS[look].schemes ? "dark" : s.scheme || (systemDark ? "dark" : "light");
  root.dataset.look = look;
  root.dataset.scheme = scheme;
  root.dataset.d2 = s.d2_color || "red";
  root.classList.toggle("lk", look !== "tui");
  return { look, scheme };
}

/** A look's card in Settings: a small window drawn in it, and its name. */
export function lookCard(el, look, s, systemDark) {
  const bar = (c) => el("i", { class: c });
  return [
    el("span", { class: "mini", "aria-hidden": "true", "data-look": look, "data-scheme": s.scheme || (systemDark ? "dark" : "light"), "data-d2": s.d2_color || "red", "data-theme": s.theme || (systemDark ? "tui" : "paper") },
      el("span", { class: "m-rail" }, bar("on"), bar(""), bar("")),
      el("span", { class: "m-page" }, el("b", {}, look === "tui" ? "home" : "Home"), el("span", { class: "m-card" }, bar("a"), bar("b")), el("span", { class: "m-btn" }))),
    el("span", { class: "look-name" }, LOOKS[look].name),
  ];
}
