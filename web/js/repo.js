// The package repository, read in the browser: the same index the device's
// `pkg` reads (os/shell/pkgrepo.cpp), the same rule for which architecture
// runs where, and the same check before anything is installed.

import { sha256hex, DigestError, RpcError } from "./link.js";
import { rank } from "./fatapp.js";

export const REPO_DEFAULT = "https://raw.githubusercontent.com/dash1101/RPCortex-repo/main/repo-v2/index.json";

const BOARD_ARCH = { pico2_w: "armv8m", pico2: "armv8m", phylax_d2: "armv8m", pico_w: "armv6m", pico: "armv6m" };

export function boardArch(board) {
  if (!board) return null;
  const b = board.toLowerCase();
  if (BOARD_ARCH[b]) return BOARD_ARCH[b];
  if (b.includes("rp2350") || b.startsWith("pico2")) return "armv8m";
  if (b.includes("rp2040") || b.startsWith("pico")) return "armv6m";
  return null;
}

// arch_runs_here() in pkgrepo.cpp: a comma-separated list, unstated means
// allowed, ARMv8-M Baseline runs ARMv6-M code but not the reverse, and a
// WebAssembly app ("wasm") runs on every board, through the wasm package.
export function archRunsHere(arch, mine) {
  if (!arch || !arch.trim()) return true;
  return arch.split(",").map((a) => a.trim()).filter(Boolean)
    .some((a) => a === mine || a === "wasm" || (mine === "armv8m" && a === "armv6m"));
}

export function parseIndex(doc, base) {
  const list = doc && Array.isArray(doc.packages) ? doc.packages : null;
  if (!list) throw new RpcError("that is not a package index (no package list)");
  return list.filter((p) => p && p.name && p.url).map((p) => ({
    name: String(p.name), ver: String(p.ver || p.version || ""), desc: String(p.desc || ""),
    url: base ? new URL(p.url, base).href : String(p.url),
    sha256: String(p.sha256 || "").toLowerCase(), arch: String(p.arch || ""),
    kind: String(p.kind || ""), size: Number(p.size || 0), abi: String(p.abi || ""),
    // Index format 3: url/sha256/size are the build for `base`, and `builds`
    // lists the others ("target:sha256:size,..."). A base too long for the
    // device's buffer is dropped there, so it is here.
    base: String(p.base || "").length > TARGET_MAX ? "" : String(p.base || ""),
    builds: String(p.builds || ""),
    // What a package needs of the firmware (pkgcompat.js): the oldest RPCortex, the
    // features it cannot work without; and what installing it retires.
    minos: String(p.minos || ""), needs: String(p.needs || ""), replaces: String(p.replaces || ""),
  }));
}

const TARGET_MAX = 7;       // RepoBuild.target is char[8] on the device

// An entry in format 3: one package, a build per target.
export const isMulti = (e) => !!(e.builds || e.base);

// <directory of url>/<target>/<file name of url>, .app, or .wasm for wasm.
export function buildUrl(url, target) {
  const cut = url.lastIndexOf("/") + 1;
  const file = url.slice(cut), dot = file.lastIndexOf(".");
  return `${url.slice(0, cut)}${target}/${dot >= 0 ? file.slice(0, dot) : file}${target === "wasm" ? ".wasm" : ".app"}`;
}

// repo_pick_build() in os/core/repoindex.cpp: the build of `e` a board whose
// processor is `arch` installs ({ target, url, sha256, size }), or null when
// none runs there. Its own processor's first, then armv6m on an armv8m board,
// then WebAssembly. The entry's own url counts only when the package is offered
// to this board (`arch` in the index); on a tie it wins, then the earlier build.
// A malformed item in `builds` is skipped and the rest still count.
export function pickBuild(e, arch, baseOffered = archRunsHere(e.arch, arch)) {
  let best = null, score = 0;
  if (baseOffered) {
    const base = e.base || (e.arch === "wasm" ? "wasm" : "armv6m");
    const r = rank(base, arch);
    if (r > 0) { best = { target: base, url: e.url, sha256: e.sha256, size: e.size }; score = r; }
  }
  for (const item of (e.builds || "").split(",")) {
    const c1 = item.indexOf(":"), c2 = c1 < 0 ? -1 : item.indexOf(":", c1 + 1);
    if (c2 < 0) continue;
    const target = item.slice(0, c1), sha256 = item.slice(c1 + 1, c2);
    if (!target || target.length > TARGET_MAX || !/^[0-9a-f]{64}$/.test(sha256)) continue;
    const r = rank(target, arch);
    if (r > score) {
      const m = /^[0-9]*/.exec(item.slice(c2 + 1));
      best = { target, url: buildUrl(e.url, target), sha256, size: Number(m[0] || 0) };
      score = r;
    }
  }
  return best;
}

// Whether `e` has a build a board running `arch` can install.
export function runsOn(e, arch) {
  return isMulti(e) ? !!pickBuild(e, arch) : archRunsHere(e.arch, arch);
}

// The entry to download for this board: a format-1 entry is its own url, as
// before; a format-3 one, the build pickBuild chose, under the entry's name
// and version. Throws the device's refusal when nothing runs here.
export function buildFor(e, arch) {
  if (!isMulti(e) || !arch) return e;
  const b = pickBuild(e, arch);
  if (!b) throw new RpcError(`${e.name} is built for ${e.arch}; this board is ${arch}.`);
  return { ...e, ...b, entry: e };
}

export async function loadIndex(url = REPO_DEFAULT, fetchFn = globalThis.fetch) {
  let r;
  try {
    r = await fetchFn(url, { cache: "no-store" });
  } catch (e) {
    throw new RpcError(`could not fetch the package index: ${e.message}`);
  }
  if (!r.ok) throw new RpcError(`the package index answered HTTP ${r.status}`);
  return parseIndex(await r.json(), url);
}

// Names match case-insensitively, as on the device. An entry built for this
// architecture is preferred, then any entry that runs here.
export function choose(packages, name, arch) {
  const same = packages.filter((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!same.length) throw new RpcError(`No package called '${name}'.`);
  if (!arch) return same[0];
  const exact = same.find((p) => p.arch.split(",").map((a) => a.trim()).includes(arch) && runsOn(p, arch));
  if (exact) return exact;
  const runs = same.find((p) => runsOn(p, arch));
  if (runs) return runs;
  throw new RpcError(`${same[0].name} is built for ${same[0].arch}; this board is ${arch}.`);
}

// The package's bytes, refused unless they match the index. Resolves to
// { data, verified }.
export async function download(pkg, fetchFn = globalThis.fetch) {
  const r = await fetchFn(pkg.url, { cache: "no-store" });
  if (!r.ok) throw new RpcError(`${pkg.name}: HTTP ${r.status}`);
  const data = new Uint8Array(await r.arrayBuffer());
  if (!pkg.sha256) return { data, verified: false };
  const have = await sha256hex(data);
  if (have !== pkg.sha256) {
    throw new DigestError(`Checksum mismatch: the download does not match the index (expected ${pkg.sha256}, received ${have}). Nothing was installed.`);
  }
  return { data, verified: true };
}
