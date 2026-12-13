// The Files pane's logic, with no DOM: what a typed path means, what a double-click
// does with a thing, what the right-click menu offers, and the writes that could
// replace something (an upload, a new file, a rename, a save), each of which asks
// first. Everything goes through the link's own file calls (LS, STAT, GET, PUT) and
// EXEC of mv, rm and mkdir; the pane (app.js) draws and wires it. The tests are
// test/files.test.js, against the mock device.

import { RpcError, joinPath, parentPath, quote } from "./link.js";

/** The device keeps these where they are: they cannot be renamed or removed. */
export const SYSTEM_DIRS = new Set(["/os", "/os/pkg", "/etc", "/home", "/tmp", "/usb"]);

/** The largest file opened for editing. A bigger one is offered as a download. */
export const EDIT_MAX = 256 * 1024;

/** The longest name made from here (the device's own limit is looser). */
const NAME_MAX = 128;

const enc = new TextEncoder();
export const textToBytes = (text) => enc.encode(text);

// A file command in /os or /etc runs with sudo, as a PUT there does.
export const isSystem = (p) => p === "/os" || p === "/etc" || p.startsWith("/os/") || p.startsWith("/etc/");

/** An absolute path from what was typed in the path bar, relative to `cwd`. */
export function resolvePath(cwd, typed) {
  const t = String(typed == null ? "" : typed).trim();
  if (/[\x00-\x1f\x7f]/.test(t)) throw new RpcError("A path cannot hold control characters.");
  if (t === "") return cwd;
  const parts = [];
  for (const p of (t.startsWith("/") ? t : cwd + "/" + t).split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  return "/" + parts.join("/");
}

/** Why `name` cannot be a new file, folder or rename target; null when it can. */
export function checkName(name) {
  const n = String(name == null ? "" : name);
  if (!n.trim()) return "Type a name.";
  if (n.includes("/")) return "A name cannot contain /.";
  if (n === "." || n === "..") return `"${n}" cannot be a name.`;
  if (/[\x00-\x1f\x7f]/.test(n)) return "A name cannot hold control characters.";
  if (n.length > NAME_MAX) return `That name is too long (${NAME_MAX} characters at most).`;
  if (n.includes("*")) return "A name with * in it cannot be handled here: the device's rm and mv take * as a wildcard.";
  if (n.includes('"') && n.includes("'")) return "A name with both kinds of quote cannot be given to the device's shell.";
  return null;
}

/** Whether these bytes are text an editor can show: valid UTF-8, no NUL, no stray control codes. */
export function looksLikeText(bytes) {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13 && b !== 27) return false;
    if (b === 127) return false;
  }
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch (e) { return false; }
  return true;
}

/** What a double-click does with an entry of the listing: enter | edit | large. */
export function openAction(entry) {
  if (entry.type === "d" || entry.type === "dir") return "enter";
  return entry.size > EDIT_MAX ? "large" : "edit";
}

/** Folders first, then by name without regard to case. The list given is not changed. */
export function sortEntries(ents) {
  const dir = (e) => (e.type === "d" || e.type === "dir" ? 0 : 1);
  return [...ents].sort((a, b) => dir(a) - dir(b) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || (a.name < b.name ? -1 : 1));
}

/**
 * The right-click menu for `entry` ({type, path}), or for empty space in the folder
 * (null): [{id, label, danger?, disabled?, why?} | {sep: true}].
 */
export function menuFor(entry) {
  const m = [];
  const item = (id, label, extra = {}) => m.push({ id, label, ...extra });
  if (entry) {
    const isDir = entry.type === "d" || entry.type === "dir";
    const fixed = SYSTEM_DIRS.has(entry.path);
    const wild = entry.path.includes("*");
    const lock = fixed ? { disabled: true, why: "The device keeps this where it is." }
      : wild ? { disabled: true, why: "A name with * in it cannot be handled here: rm and mv take * as a wildcard." } : {};
    item("open", isDir ? "Open" : "Open");
    if (!isDir) { item("edit", "Edit"); item("download", "Download"); }
    m.push({ sep: true });
    item("rename", "Rename", lock);
    item("delete", "Delete", { danger: true, ...lock });
    m.push({ sep: true });
  }
  item("new-file", "New file");
  item("new-folder", "New folder");
  item("upload", "Upload files");
  item("refresh", "Refresh");
  return m;
}

async function runChecked(link, line, ...paths) {
  const l = paths.some(isSystem) ? link.sudoLine(line) : line;
  const r = await link.exec(l);
  if (r.rc !== 0) throw new RpcError(r.text.trim() || `${line} failed`);
  return r;
}

const isDir = (st) => !!st && (st.type === "d" || st.type === "dir");

/**
 * Look at a path to open it: {kind: "missing"}, {kind: "dir"}, {kind: "large", size}
 * (too big to fetch for a look), {kind: "binary", size}, or {kind: "text", text,
 * size, bytes}: `bytes` is what was read, which a save compares the board's file
 * against.
 */
export async function openPath(link, path) {
  const st = await link.stat(path);
  if (!st) return { kind: "missing", path };
  if (isDir(st)) return { kind: "dir", path };
  if (openAction({ type: st.type, size: st.size }) === "large") return { kind: "large", path, size: st.size };
  const bytes = await link.get(path);
  if (!looksLikeText(bytes)) return { kind: "binary", path, size: bytes.length };
  return { kind: "text", path, size: bytes.length, bytes, text: new TextDecoder().decode(bytes) };
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Save an edited file. Saving the file that was opened is what Save means, so it is
 * not asked about; but when the board's copy is no longer the one that was opened
 * (a program there changed it) or is gone, `confirm` is asked first. Returns whether
 * it was written.
 */
export async function writeText(link, path, text, opened, confirm) {
  const name = path.split("/").pop();
  const st = await link.stat(path);
  if (isDir(st)) throw new RpcError(`${path} is a folder now.`);
  if (!st) {
    const yes = await confirm({ title: `Recreate ${name}?`, body: `${path} was removed from the device after it was opened. Saving makes it again.`, ok: "Save" });
    if (!yes) return false;
  } else {
    const changed = st.size !== opened.bytes.length || !same(await link.get(path), opened.bytes);
    if (changed) {
      const yes = await confirm({ title: `Replace the changed ${name}?`, ok: "Replace", danger: true,
        body: `${path} changed on the device after it was opened here. Saving replaces what is there now with what is in the editor.` });
      if (!yes) return false;
    }
  }
  await link.put(textToBytes(text), path);
  return true;
}

/** An empty file, made through PUT. Never replaces anything. */
export async function newFile(link, path) {
  const name = path.split("/").pop();
  if (await link.stat(path)) throw new RpcError(`${name} already exists here.`);
  await link.put(new Uint8Array(0), path);
}

/** A folder. Never over anything that is there. */
export async function newFolder(link, path) {
  const name = path.split("/").pop();
  if (await link.stat(path)) throw new RpcError(`${name} already exists here.`);
  await runChecked(link, "mkdir " + quote(path), path);
}

/**
 * Rename `path` to `newName` in the same folder. A name that is a file already is
 * asked about (`confirm`); one that is a folder is refused, since the device's mv
 * would move the thing inside it. Returns whether anything moved.
 */
export async function renameEntry(link, path, newName, confirm) {
  const old = path.split("/").pop();
  const bad = checkName(newName);
  if (bad) throw new RpcError(bad);
  if (newName === old) return false;
  const dest = joinPath(parentPath(path), newName);
  const there = await link.stat(dest);
  if (isDir(there)) throw new RpcError(`${newName} is a folder here already. Pick another name; the device would move this inside it.`);
  if (there) {
    const src = await link.stat(path);
    if (isDir(src)) throw new RpcError(`${newName} is a file here already, which a folder cannot replace.`);
    const yes = await confirm({ title: `Replace ${newName}?`, ok: "Replace", danger: true,
      body: `${dest} is already on the device. Renaming ${old} to it replaces that file.` });
    if (!yes) return false;
  }
  await runChecked(link, `mv ${quote(path)} ${quote(dest)}`, path, dest);
  return true;
}

/**
 * Send `files` ({name, bytes(): Promise<Uint8Array>}) into the folder `dir`. A name
 * that is a file there already is asked about, each one on its own (`confirm`); a
 * folder of that name is in the way and no answer fixes it. `track(name)` may give
 * {progress, signal, finish(text, bad)} to show each one's progress.
 * Returns {sent, skipped, failed: [{name, why}]}.
 */
export async function uploadInto(link, dir, files, { confirm, track = null } = {}) {
  const out = { sent: [], skipped: [], failed: [] };
  for (const f of files) {
    const dest = joinPath(dir, f.name);
    const t = track ? track(f.name) : null;
    const stop = (text, bad) => { if (t && t.finish) t.finish(text, bad); };
    try {
      if (/[\x00-\x1f\x7f/]/.test(f.name)) throw new RpcError(`${f.name} is not a name the device can take.`);
      const there = await link.stat(dest);
      if (isDir(there)) throw new RpcError(`A folder named ${f.name} is in the way.`);
      if (there) {
        const yes = await confirm({ title: `Replace ${f.name}?`, ok: "Replace", danger: true,
          body: `${dest} is already on the device. Sending this file replaces it.` });
        if (!yes) { out.skipped.push(f.name); stop("not sent: it was there already", false); continue; }
      }
      await link.put(await f.bytes(), dest, t ? { progress: t.progress, signal: t.signal } : {});
      out.sent.push(f.name);
      stop("sent, SHA-256 checked", false);
    } catch (e) {
      const why = (e && e.message) || String(e);
      out.failed.push({ name: f.name, why });
      stop(t && t.signal && t.signal.aborted ? "cancelled" : why, true);
    }
  }
  return out;
}
