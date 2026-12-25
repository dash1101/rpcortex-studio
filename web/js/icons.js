// The icons, in one place: stroke paths on a 24 by 24 grid, drawn with the page's own
// stroke rules (css/style.css: no fill, 1.7 wide, square caps and mitred joins), so each
// takes the colour of the text around it. Another app can take this file as it is, or just
// the path strings: they are plain SVG path data.
//
// Provenance: every path here was drawn for this project, in this repository (first committed
// 2026-12-06, "RPC Studio: Orbit's look"), as plain strokes of straight lines, arcs and
// squares. None comes from a third-party icon set, so none carries a licence of its own: they
// are under this repository's.

import { D1, D2 } from "./icons-devices.js";

export const ICONS = {
  home: "M4 11l8-7 8 7M6 9.5V20h12V9.5M10 20v-5h4v5",
  connect: "M9 3v5M15 3v5M7 8h10v4a5 5 0 0 1-10 0zM12 17v4",
  terminal: "M4 6l5 5-5 5M11 17h9",
  files: "M3 6h7l2 2h9v11H3z",
  run: "M7 4l12 8-12 8z",
  packages: "M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8",
  firmware: "M12 3v12M7 10l5 5 5-5M4 20h16",
  device: "M6 4h12v16H6zM9 8h6M9 12h6M9 16h3",
  image: "M7 7h10v10H7zM10 10h4v4h-4zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4",
  settings: "M12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6zM12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1",
};

// The looks named after a device use that device's own icons (icons-devices.js).
const SETS = { d1: { size: 31, paths: D1 }, d2: { size: 24, paths: D2 } };
let set = { size: 24, paths: ICONS };

const NS = "http://www.w3.org/2000/svg";

/** The path data of `name`; throws for one that is not in the set, so a typo is not a blank square. */
export function iconPath(name) {
  if (!Object.prototype.hasOwnProperty.call(ICONS, name)) throw new Error(`no icon called ${name}`);
  return ICONS[name];
}

/** A new <svg> for `name`, for a script to place. */
export function iconSvg(name) {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.dataset.icon = name;
  draw(svg);
  return svg;
}

/** Fill every `<svg data-icon="name">` under `root` with its path. */
export function drawIcons(root = document) {
  for (const svg of root.querySelectorAll("svg[data-icon]")) {
    if (!svg.firstChild) draw(svg);
  }
}

function draw(svg) {
  iconPath(svg.dataset.icon);                    // throws for one that no set has
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", set.paths[svg.dataset.icon]);
  svg.setAttribute("viewBox", `0 0 ${set.size} ${set.size}`);
  svg.replaceChildren(p);
}

/** Draw every icon on the page the way `look` has them, from now on. */
export function useIcons(look, root = document) {
  const next = SETS[look] || { size: 24, paths: ICONS };
  if (next.paths === set.paths) return;
  set = next;
  for (const svg of root.querySelectorAll("svg[data-icon]")) draw(svg);
}
