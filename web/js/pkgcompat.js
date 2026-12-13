// Can this board run a package the repository lists, before anything is downloaded?
//
// os/core/pkgcompat.cpp in the firmware, step for step, with the same cases (os/host/
// pkgcompat_test.cpp, ported to test/pkgcompat.test.js). An entry can say three
// things about what it needs besides the processor (repo.js answers that):
//
//   minos  "2.0.1130"     the oldest RPCortex it runs on (MAJOR.MINOR.BUILD, as the
//                         board compares it: `deviceVersion(hello).cmp`)
//   needs  "tunnel,tabs"  firmware features it cannot work without, by the names
//                         `features` and `ver` use
//   abi    "1.37"         the package API its build was made against; a newer minor,
//                         or another major, is refused by the loader
//
// No DOM, so the tests run it in Node and Deno.

import { versionCmp } from "./version.js";

export const OK = "ok";
export const NEEDS_OS = "needs-os";
export const NEEDS_API = "needs-api";
export const NEEDS_FEATURE = "needs-feature";

// "1.37" -> { major: 1, minor: 37 }. Null for anything else ("rpc 1.0", a WebAssembly
// entry's). Digits only, each part at most 9999, exactly one dot.
export function parseAbi(s) {
  const m = /^([0-9]+)\.([0-9]+)$/.exec(String(s == null ? "" : s));
  if (!m) return null;
  const major = parseInt(m[1], 10), minor = parseInt(m[2], 10);
  return major > 9999 || minor > 9999 ? null : { major, minor };
}

// The words of a list separated by spaces or commas.
const words = (list) => String(list || "").split(/[ ,]+/).filter(Boolean);

// pkgcompat_check(). `host` is { os, apiMajor, apiMinor, features }: the board's
// version as the updater compares it ("2.0.1123"), its package API, and its features
// (an array, or a string separated by spaces or commas).
//
// What the board has not said is null, and a check that needs it is not made, since
// a refusal that cannot be shown is worse than the board's own, later one (the
// device installs it and the loader or the package refuses it, as before): `os` null
// skips minos, `apiMajor` null skips abi, `features` null skips needs.
//
// `basePicked`: the build this board would download is the entry's own url, the one
// `abi` describes. For another build in `builds` the loader checks the header and the
// index has no number for it.
//
// Resolves to { code, what }: what is missing (the version, the API or the feature).
export function check(entry, basePicked, host) {
  const e = entry, h = host;
  if (!e || !h) return { code: OK, what: "" };

  if (e.minos && h.os != null && versionCmp(e.minos, h.os) > 0) return { code: NEEDS_OS, what: e.minos };

  const abi = parseAbi(e.abi);
  if (basePicked && abi && h.apiMajor != null && (abi.major !== h.apiMajor || abi.minor > h.apiMinor)) {
    return { code: NEEDS_API, what: e.abi };
  }

  if (h.features != null) {
    const have = Array.isArray(h.features) ? h.features : words(h.features);
    for (const w of words(e.needs)) if (!have.includes(w)) return { code: NEEDS_FEATURE, what: w };
  }
  return { code: OK, what: "" };
}

// repo_compat_tag(): the short form, for a list.
export function tag(c) {
  if (c.code === NEEDS_OS) return "needs RPCortex " + c.what;
  if (c.code === NEEDS_API) return "needs newer firmware";
  if (c.code === NEEDS_FEATURE) return "needs the " + c.what + " feature";
  return "";
}

// repo_compat_explain(): what to do about it, for a person. `esp` is true on the
// ESP32-S3, where no image has the missing feature yet (so no `features add`).
export function explain(entry, c, host, { esp = false } = {}) {
  const name = `${entry.name} ${entry.ver}`.trim();
  if (c.code === NEEDS_OS) {
    return `${name} needs RPCortex ${c.what} or later; this board runs ${host && host.os != null ? host.os : "an older one"}. Update the firmware first, then install it.`;
  }
  if (c.code === NEEDS_API) {
    const have = host && host.apiMajor != null ? `${host.apiMajor}.${host.apiMinor}` : "an older one";
    return `${name} is built for package API ${c.what}; this firmware has ${have}. Update the firmware first, then install it.`;
  }
  if (c.code === NEEDS_FEATURE) {
    return `${entry.name} needs the '${c.what}' feature, which this image was built without. `
      + (esp ? "No ESP32-S3 image has it yet." : `On the board, 'sudo features add ${c.what}' switches to a published image with it.`);
  }
  return "";
}

// The features a board lists, from the text of `ver`: a line
// "Features: wifi ssh sd" or "Features: wifi ssh  (custom image: x)". "none" is an
// empty list. Null when there is no such line (firmware that does not say).
export function parseFeatures(verText) {
  const m = /^\s*Features:\s*(.*?)\s*$/m.exec(String(verText || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""));
  if (!m) return null;
  const list = words(m[1].replace(/\s*\(custom image:[^)]*\)\s*$/, ""));
  return list.length === 1 && list[0] === "none" ? [] : list;
}
