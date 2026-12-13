// The Files pane's logic (js/files.js) against the mock device: typed paths, what a
// double-click does, the right-click menu, and every write that could replace
// something (upload, new file, rename, save) asking first.
//
//   deno run web/test/files.test.js     (or node)

import { test, eq, ok, rejects, run } from "./harness.js";
import { enterLink, RpcError } from "../js/link.js";
import { MockDevice } from "../js/mockdev.js";
import {
  resolvePath, checkName, looksLikeText, openAction, EDIT_MAX, menuFor, openPath, writeText,
  newFile, newFolder, renameEntry, uploadInto, sortEntries, textToBytes,
} from "../js/files.js";

const FAST = { settle: 40, enter: 1500, request: 2000, transfer: 2000, abort: 2000, bye: 400 };
const enc = new TextEncoder();
const dec = new TextDecoder();

async function connected() {
  const dev = new MockDevice().start();
  const r = await enterLink(dev.stream(), { timing: FAST });
  return { dev, link: r.link };
}
// A confirm that answers as told and remembers what it was asked.
function asker(...answers) {
  const asked = [];
  const f = async (q) => { asked.push(q); return answers.length ? answers.shift() : false; };
  f.asked = asked;
  return f;
}

test("a typed path: absolute, relative to the folder, with .. and slashes tidied", () => {
  eq(resolvePath("/home/root", "/etc"), "/etc");
  eq(resolvePath("/home/root", "notes"), "/home/root/notes");
  eq(resolvePath("/home/root", "./notes/"), "/home/root/notes");
  eq(resolvePath("/home/root", ".."), "/home");
  eq(resolvePath("/home/root", "../guest/x.txt"), "/home/guest/x.txt");
  eq(resolvePath("/home/root", "../../../.."), "/", "cannot climb out of the root");
  eq(resolvePath("/home", "//tmp///a//b/"), "/tmp/a/b");
  eq(resolvePath("/home", "/"), "/");
  eq(resolvePath("/home", "  /tmp  "), "/tmp", "spaces around it are not part of it");
  eq(resolvePath("/home", ""), "/home", "nothing typed stays where it is");
  eq(resolvePath("/home", "/a b/c d"), "/a b/c d", "spaces inside a name are kept");
  for (const bad of ["/a\nb", "/a\0b", "/a\rb"]) {
    try { resolvePath("/", bad); throw new Error("took " + JSON.stringify(bad)); } catch (e) { ok(e instanceof RpcError, "an RpcError for " + JSON.stringify(bad)); }
  }
});

test("a name for a new file, folder or rename", () => {
  eq(checkName("notes.txt"), null);
  eq(checkName("a b"), null);
  ok(/Type a name/.test(checkName("")));
  ok(/Type a name/.test(checkName("   ")));
  ok(/cannot contain \//.test(checkName("a/b")));
  ok(/cannot be/.test(checkName(".")) && /cannot be/.test(checkName("..")));
  ok(/\*/.test(checkName("a*b")), "the device treats * as a wildcard");
  ok(/control/.test(checkName("a\nb")));
  ok(/too long/.test(checkName("x".repeat(129))));
  ok(/both kinds of quote/.test(checkName(`a"b'c`)), "the shell cannot be given it");
});

test("text or not: no NUL byte, valid UTF-8, and not too large", () => {
  ok(looksLikeText(enc.encode("hello\n\tworld é ✓")));
  ok(looksLikeText(new Uint8Array(0)), "an empty file is text");
  ok(!looksLikeText(new Uint8Array([0x68, 0, 0x69])), "a NUL byte");
  ok(!looksLikeText(new Uint8Array([0xff, 0xfe, 0x41])), "bytes that are not UTF-8");
  ok(!looksLikeText(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])), "an ELF header");
  eq(openAction({ type: "d", size: 0 }), "enter");
  eq(openAction({ type: "f", size: 100 }), "edit");
  eq(openAction({ type: "f", size: EDIT_MAX }), "edit");
  eq(openAction({ type: "f", size: EDIT_MAX + 1 }), "large");
});

test("the right-click menu: what each kind of thing offers", () => {
  const ids = (m) => m.filter((x) => !x.sep).map((x) => x.id);
  eq(ids(menuFor({ type: "f", path: "/home/root/a.txt" })), ["open", "edit", "download", "rename", "delete", "new-file", "new-folder", "upload", "refresh"]);
  eq(ids(menuFor({ type: "d", path: "/home/root/docs" })), ["open", "rename", "delete", "new-file", "new-folder", "upload", "refresh"]);
  eq(ids(menuFor(null)), ["new-file", "new-folder", "upload", "refresh"], "empty space in the folder");
  // the device keeps these where they are
  for (const p of ["/os", "/etc", "/home", "/tmp", "/usb", "/os/pkg"]) {
    const m = menuFor({ type: "d", path: p });
    ok(m.find((x) => x.id === "rename").disabled && m.find((x) => x.id === "delete").disabled, p + " is fixed");
    ok(!m.find((x) => x.id === "open").disabled);
  }
  ok(!menuFor({ type: "f", path: "/home/root/a.txt" }).find((x) => x.id === "delete").disabled);
  ok(menuFor({ type: "f", path: "/home/root/a.txt" }).find((x) => x.id === "delete").danger);
  // a name with * cannot be deleted from here: rm would take it as a wildcard
  ok(menuFor({ type: "f", path: "/home/root/a*" }).find((x) => x.id === "delete").disabled);
});

test("opening a path: a folder, text, a file that is not text, too large, missing", async () => {
  const { dev, link } = await connected();
  dev.files.set("/home/root/a.txt", enc.encode("one\ntwo\n"));
  dev.files.set("/home/root/bin.dat", new Uint8Array([1, 2, 0, 3]));
  dev.files.set("/home/root/big.log", new Uint8Array(EDIT_MAX + 1).fill(65));
  eq((await openPath(link, "/home/root")).kind, "dir");
  const t = await openPath(link, "/home/root/a.txt");
  eq([t.kind, t.text, t.size], ["text", "one\ntwo\n", 8]);
  eq((await openPath(link, "/home/root/bin.dat")).kind, "binary");
  const big = await openPath(link, "/home/root/big.log");
  eq([big.kind, big.size], ["large", EDIT_MAX + 1], "a large file is not fetched to look at");
  eq((await openPath(link, "/home/root/nope")).kind, "missing");
});

test("saving: nothing asked when the file is as it was opened; asked when it changed on the board", async () => {
  const { dev, link } = await connected();
  dev.files.set("/home/root/a.txt", enc.encode("one\n"));
  const confirm = asker(true);
  const opened = await openPath(link, "/home/root/a.txt");
  await writeText(link, "/home/root/a.txt", "one\ntwo\n", opened, confirm);
  eq(dec.decode(dev.files.get("/home/root/a.txt")), "one\ntwo\n");
  eq(confirm.asked.length, 0, "unchanged on the board: no question");
  // someone else (a program on the board) changed it since it was opened
  dev.files.set("/home/root/a.txt", enc.encode("changed on the board\n"));
  const no = asker(false);
  eq(await writeText(link, "/home/root/a.txt", "mine\n", opened, no), false, "declined: not saved");
  eq(dec.decode(dev.files.get("/home/root/a.txt")), "changed on the board\n");
  ok(/changed on the device/.test(no.asked[0].body) && no.asked[0].danger, "says why, and is a warning");
  const yes = asker(true);
  eq(await writeText(link, "/home/root/a.txt", "mine\n", opened, yes), true);
  eq(dec.decode(dev.files.get("/home/root/a.txt")), "mine\n");
  // removed since it was opened
  dev.files.delete("/home/root/a.txt");
  const gone = asker(true);
  eq(await writeText(link, "/home/root/a.txt", "again\n", opened, gone), true);
  ok(/removed/.test(gone.asked[0].body), gone.asked[0].body);
  eq(dec.decode(dev.files.get("/home/root/a.txt")), "again\n");
  eq(textToBytes("é").length, 2, "saved as UTF-8");
});

test("a new file: made empty; never replaces one that is there", async () => {
  const { dev, link } = await connected();
  await newFile(link, "/home/root/new.txt");
  eq(dev.files.get("/home/root/new.txt").length, 0);
  dev.files.set("/home/root/keep.txt", enc.encode("precious"));
  const e = await rejects(newFile(link, "/home/root/keep.txt"), RpcError);
  ok(/already exists/.test(e.message), e.message);
  eq(dec.decode(dev.files.get("/home/root/keep.txt")), "precious");
  dev.dirs.add("/home/root/d");
  ok(/already exists/.test((await rejects(newFile(link, "/home/root/d"), RpcError)).message), "a folder of that name");
});

test("a new folder: made; never over something that is there", async () => {
  const { dev, link } = await connected();
  await newFolder(link, "/home/root/docs");
  ok(dev.dirs.has("/home/root/docs"));
  ok(/already exists/.test((await rejects(newFolder(link, "/home/root/docs"), RpcError)).message));
  dev.files.set("/home/root/f", enc.encode("x"));
  ok(/already exists/.test((await rejects(newFolder(link, "/home/root/f"), RpcError)).message));
});

test("rename: onto a file asks first; onto a folder is refused, since mv would move it inside", async () => {
  const { dev, link } = await connected();
  dev.files.set("/home/root/a.txt", enc.encode("A"));
  dev.files.set("/home/root/b.txt", enc.encode("B"));
  dev.dirs.add("/home/root/d");
  // free name: no question
  const c0 = asker();
  eq(await renameEntry(link, "/home/root/a.txt", "c.txt", c0), true);
  ok(dev.files.has("/home/root/c.txt") && !dev.files.has("/home/root/a.txt"));
  eq(c0.asked.length, 0);
  // onto a file: asked, declined, nothing moves
  const no = asker(false);
  eq(await renameEntry(link, "/home/root/c.txt", "b.txt", no), false);
  eq(dec.decode(dev.files.get("/home/root/b.txt")), "B");
  ok(dev.files.has("/home/root/c.txt"));
  ok(/b\.txt/.test(no.asked[0].title) && no.asked[0].danger);
  // accepted
  eq(await renameEntry(link, "/home/root/c.txt", "b.txt", asker(true)), true);
  eq(dec.decode(dev.files.get("/home/root/b.txt")), "A");
  // onto a folder: refused outright
  const e = await rejects(renameEntry(link, "/home/root/b.txt", "d", asker(true)), RpcError);
  ok(/folder/.test(e.message), e.message);
  ok(dev.files.has("/home/root/b.txt") && !dev.files.has("/home/root/d/b.txt"));
  // the same name: nothing to do; a bad name is refused before the device hears of it
  eq(await renameEntry(link, "/home/root/b.txt", "b.txt", asker()), false);
  await rejects(renameEntry(link, "/home/root/b.txt", "x/y", asker(true)), RpcError);
  // a space in the new name reaches the device whole
  eq(await renameEntry(link, "/home/root/b.txt", "my notes.txt", asker()), true);
  ok(dev.files.has("/home/root/my notes.txt"));
});

test("upload: a name that is there is asked about, each one; the rest go", async () => {
  const { dev, link } = await connected();
  dev.files.set("/home/root/a.txt", enc.encode("old a"));
  dev.files.set("/home/root/b.txt", enc.encode("old b"));
  const file = (name, text) => ({ name, bytes: async () => enc.encode(text) });
  const say = [];
  const confirm = asker(false, true);      // keep a.txt, replace b.txt
  const r = await uploadInto(link, "/home/root", [file("a.txt", "new a"), file("b.txt", "new b"), file("c.txt", "new c")], {
    confirm, progress: (n, s) => say.push([n, s]) });
  eq(r, { sent: ["b.txt", "c.txt"], skipped: ["a.txt"], failed: [] });
  eq(dec.decode(dev.files.get("/home/root/a.txt")), "old a");
  eq(dec.decode(dev.files.get("/home/root/b.txt")), "new b");
  eq(dec.decode(dev.files.get("/home/root/c.txt")), "new c");
  eq(confirm.asked.length, 2, "asked for each name that was there, and only those");
  ok(/a\.txt/.test(confirm.asked[0].title) && confirm.asked[0].danger);
  // into a folder other than the one shown
  dev.dirs.add("/home/root/docs");
  const r2 = await uploadInto(link, "/home/root/docs", [file("a.txt", "in docs")], { confirm: asker() });
  eq(r2.sent, ["a.txt"]);
  eq(dec.decode(dev.files.get("/home/root/docs/a.txt")), "in docs");
  eq(dec.decode(dev.files.get("/home/root/a.txt")), "old a", "the other folder's file is not the conflict");
  // a folder of that name is in the way, which no confirmation fixes
  dev.dirs.add("/home/root/x");
  const r3 = await uploadInto(link, "/home/root", [file("x", "data")], { confirm: asker(true) });
  eq(r3.failed.length, 1);
  ok(/folder/.test(r3.failed[0].why), r3.failed[0].why);
});

test("the listing: folders first, then by name without regard to case", () => {
  const ents = [{ type: "f", name: "b" }, { type: "d", name: "Zed" }, { type: "f", name: "A" }, { type: "d", name: "alpha" }];
  eq(sortEntries(ents).map((e) => e.name), ["alpha", "Zed", "A", "b"]);
  eq(ents.map((e) => e.name), ["b", "Zed", "A", "alpha"], "the list given is not changed");
});

run();
