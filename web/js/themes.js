// Themes made in Studio: a copy of a built-in (or of another custom one) with its
// colours changed. No DOM; the Settings pane (app.js) draws the editor.
//
// A theme is the fourteen colour roles every built-in theme has (bg, raise, line,
// line-hi, text, muted, legend, accent, accent-ink, ok, warn, down, off, sel:
// rpctool/tui/themes.py, css/themes.css), each `#rrggbb`. A custom one is kept in the
// settings file the terminal program and Orbit share (desktop/src-tauri/src/config.rs
// says how), as `custom_themes: { <name>: { base: <a built-in>, colors: { <role>: <colour> } } }`,
// and the chosen one as `custom_theme: <name>`, with `theme` then holding its `base`, so a
// program that does not know custom themes draws that built-in. The checks here are the
// ones config.rs makes, with the same cases in both tests.

export const ROLES = ["bg", "raise", "line", "line-hi", "text", "muted", "legend", "accent", "accent-ink", "ok", "warn", "down", "off", "sel"];
export const BUILTIN = ["tui", "phosphor", "amber", "ember", "frost", "lilac", "mono", "ocean", "paper"];
export const CUSTOM_MAX = 16;
export const NAME_MAX = 32;

export const validColour = (c) => typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c);

/** A name a custom theme may have: plain, not padded, and not a built-in's or "auto". */
export function validThemeName(n) {
  return typeof n === "string" && n.length > 0 && [...n].length <= NAME_MAX && n === n.trim() && !/[\x00-\x1f\x7f]/.test(n)
    && !BUILTIN.includes(n) && n !== "auto" && n !== "__proto__";
}

/** One custom theme: its built-in `base` and every role, each `#rrggbb`, and nothing else. */
export function validCustom(t) {
  if (!t || typeof t !== "object" || Array.isArray(t)) return false;
  if (Object.keys(t).length !== 2 || !BUILTIN.includes(t.base)) return false;
  const c = t.colors;
  if (!c || typeof c !== "object" || Array.isArray(c) || Object.keys(c).length !== ROLES.length) return false;
  return ROLES.every((r) => validColour(c[r]));
}

/** The good themes out of whatever was read from the file: another program may have written anything there. */
export function customFrom(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [n, t] of Object.entries(raw)) if (validThemeName(n) && validCustom(t)) out[n] = t;
  return out;
}

/** `themes` if every one is fine, else an error: what is written is refused whole. */
export function checkCustomThemes(themes) {
  if (!themes || typeof themes !== "object" || Array.isArray(themes)) throw new Error("custom_themes: that is not a value it can have");
  const names = Object.keys(themes);
  if (names.length > CUSTOM_MAX) throw new Error(`custom_themes: at most ${CUSTOM_MAX} themes are kept`);
  for (const n of names) if (!validThemeName(n) || !validCustom(themes[n])) throw new Error(`custom_themes: ${JSON.stringify(n)} is not a theme it can keep`);
  return themes;
}

const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/** Whether a ground colour is light (the terminal program's rule, themes.py is_light). */
export function isLight(bg) {
  const [r, g, b] = rgb(bg);
  return (r * 299 + g * 587 + b * 114) / 1000 > 128;
}

const lum = (h) => {
  const [r, g, b] = rgb(h).map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** WCAG contrast ratio of two colours, 1 to 21. */
export function contrast(a, b) {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** "<name> copy", then "<name> copy 2" and so on: one not taken (case aside) and short enough. */
export function copyName(name, taken) {
  const have = new Set(taken.map((t) => t.toLowerCase()));
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? " copy" : ` copy ${i}`;
    const n = [...name].slice(0, NAME_MAX - suffix.length).join("").trim() + suffix;
    if (!have.has(n.toLowerCase())) return n;
  }
}

/** A copy of a theme to edit: its name, and what is stored for it. `colors` is read off the theme being copied. */
export function duplicateTheme(shownName, base, colors, existing) {
  return { name: copyName(shownName, Object.keys(existing || {})), theme: { base, colors: { ...colors } } };
}

/**
 * The custom theme to draw, as {name, base, colors}, or null. It is the chosen one, unless a
 * program that does not know custom themes has chosen a built-in since (then `theme` is no
 * longer the chosen one's base), or the app was opened in a theme (Orbit's `--theme`).
 */
export function activeCustom(settings, launch) {
  if (launch || !settings || !settings.custom_theme) return null;
  const all = settings.custom_themes || {};
  const t = Object.prototype.hasOwnProperty.call(all, settings.custom_theme) ? all[settings.custom_theme] : null;
  if (!t || settings.theme !== t.base) return null;
  return { name: settings.custom_theme, base: t.base, colors: t.colors };
}

/** The CSS custom properties a custom theme sets on the page, and the colour scheme it is. */
export function cssVars(colors) {
  const v = {};
  for (const r of ROLES) v["--" + r] = colors[r];
  v["color-scheme"] = isLight(colors.bg) ? "light" : "dark";
  return v;
}
