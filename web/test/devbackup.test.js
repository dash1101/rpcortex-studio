// The encrypted whole-device backup and the trusted computer, in the page: the same cases as
// tests/test_devbackup.py and test_trust.py, against the pretend device.
import { test, eq, ok, rejects, run } from "./harness.js";
import { MockDevice } from "../js/mockdev.js";
import { enterLink, LinkError, RpcError } from "../js/link.js";
import * as bk from "../js/bkfile.js";
import { collect, openBackup, plan, apply } from "../js/devbackup.js";
import { pair, signIn, radio, importTrust, message, unhex } from "../js/trust.js";
import { PASSWORD, PLAIN, PACKED } from "./bkfile-vector.js";

const FAST = { enter: 1500, settle: 40, request: 2000, abort: 500, resync: 500, prompt: 1500 };
const PW = "a good password", E = new TextEncoder(), D = new TextDecoder("latin1");
const raw = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const quick = { iterations: bk.ITER_MIN };

async function device(opts = {}) {
  const dev = new MockDevice({ board: "phylax_d2", proto: 5, ...opts }).start();
  for (const d of ["/home/root/messages", "/home/root/.ssh"]) dev.dirs.add(d);
  for (const [p, s] of [["/home/root/messages/base.a", "PXTALK keys"], ["/home/root/copy", "PXTALK keys"], ["/home/root/.ssh/id", "PRIVATE"], ["/home/root/long.txt", "milk\n".repeat(900)], ["/os/trust.cfg", "TRUSTED"],
    ["/os/registry.cfg", "System.Setup=true\nShell.Colour=red\nBoard.I2C=4,5\nWiFi.Net0_PW=~1x\nSSH.Server=on\n"]]) dev.files.set(p, E.encode(s));
  const { link } = await enterLink(dev.stream(), { timing: FAST });
  link.sudoPassword = () => Promise.resolve("rootpw");
  return { dev, link };
}
const snap = (dev) => JSON.stringify([[...dev.files].map(([k, v]) => [k, D.decode(v)]).sort(), [...dev.dirs].sort()]);

test("the same file as the device and Python", async () => {
  for (const f of [PLAIN, PACKED]) {
    const e = await bk.read(raw(f), PASSWORD);
    eq(e.map((x) => [x.type, x.name, x.data.length]), [[1, "", 31], [2, "/home/me", 0], [3, "/home/me/a.txt", 6], [3, "/home/me/big", 5000], [3, "/home/me/empty", 0], [4, "", 18], [5, "", 10]]);
  }
  const random = Uint8Array.from({ length: 23 }, (_, i) => 0xa0 + i);
  const back = await bk.write(PASSWORD, await bk.read(raw(PLAIN), PASSWORD), { ...quick, compress: false, random });
  eq(D.decode(back), D.decode(raw(PLAIN)), "to the byte");
});

test("a wrong password, a changed file, a cut one, a later one, lying sizes", async () => {
  const good = await bk.write(PW, [{ type: bk.INFO, data: E.encode("a=1\n") }, { type: bk.FILE, name: "/x", data: crypto.getRandomValues(new Uint8Array(9000)) }], quick);
  eq((await rejects(bk.read(good, PW + "x"), bk.BackupError)).code, "password");
  for (const at of [0, 9, 21, 37, 44, bk.HEAD, 5000, good.length - 1]) { const b = good.slice(); b[at] ^= 1; await rejects(bk.read(b, PW), bk.BackupError, "byte " + at); }
  eq((await rejects(bk.read(good.slice(0, bk.HEAD + 2 * (bk.REC + bk.TAG)), PW), bk.BackupError)).code, "damaged");
  const later = good.slice(); later[8] = 2;
  eq((await rejects(bk.read(later, PW), bk.BackupError)).code, "newer");
  const slow = good.slice(); slow.fill(255, 12, 16);
  eq((await rejects(bk.read(slow, PW), bk.BackupError)).code, "notone");
  await rejects(bk.write("short", [{ type: bk.INFO }]), RpcError);
});

test("a backup holds no message, no key and no secret, and goes back whole", async () => {
  const { dev, link } = await device();
  const m = await collect(link);
  const file = await bk.write(PW, m.entries, quick);
  const all = (await bk.read(file, PW)).map((e) => e.name + "\n" + D.decode(e.data)).join("\n");
  for (const no of ["PXTALK", "PRIVATE", "TRUSTED", "~1x", "SSH.Server", "salted"]) ok(!all.includes(no), no);
  eq(m.left, ["messages", "keys", "wifi", "ssh", "card", "firmware"]);
  eq(dev.auths, []);
  dev.files.set("/home/root/long.txt", E.encode("other"));
  dev.files.delete("/home/root/notes.txt");
  dev.files.set("/os/registry.cfg", E.encode("System.Setup=true\nShell.Colour=blue\n"));
  const b = await openBackup(file, PW), before = snap(dev), p = await plan(link, b);
  eq(snap(dev), before, "looking changes nothing");
  eq(p.changes.filter((c) => c.what !== "same").map((c) => [c.what, c.path]), [["changed", "/home/root/long.txt"], ["new", "/home/root/notes.txt"], ["new", "Board.I2C"], ["changed", "Shell.Colour"]]);
  const r = await apply(link, b, p.changes, p.dirs);
  eq(r, { files: 2, settings: 2 });
  eq(D.decode(dev.files.get("/home/root/long.txt")).length, 4500);
  ok(D.decode(dev.files.get("/os/registry.cfg")).includes("Shell.Colour=red"));
  ok(!dev.dirs.has("/os/restore"));
  dev.stop();
});

test("another device, one that is full, one that is old, and a backup that reaches outside", async () => {
  const { dev, link } = await device();
  const b = await openBackup(await bk.write(PW, (await collect(link)).entries, quick), PW);
  dev.deviceSerial = "ffff000011112222"; await link.helloRequest();
  let p = await plan(link, b);
  ok(!p.sameDevice && p.changes.some((c) => c.path === "Board.I2C" && c.what === "refused"));
  for (const bad of ["/os/users.cfg", "/home/root/../../os/x", "/home/root/.ssh/authorized_keys", "/home/root/messages/base.a", "/etc/backups/x"]) b.files.set(bad, E.encode("mine"));
  p = await plan(link, b);
  eq(p.changes.filter((c) => c.why === "a restore may not write there").length, 5);
  const before = snap(dev);
  // Studio's own rules taken away: the device has to say no.
  const e = await rejects(apply(link, b, [{ part: "files", what: "new", path: "/os/users.cfg" }], []), LinkError);
  eq(e.code, "perm"); eq(snap(dev), before);
  b.files.set("/home/root/new", new Uint8Array(200000)); dev.capacity = 150000;
  ok(/not enough room/.test((await rejects(apply(link, b, [{ part: "files", what: "new", path: "/home/root/new" }], []), RpcError)).message));
  eq(snap(dev), before);
  await link.bye(); dev.stop();
  const old = await device({ proto: 4 });
  ok(/Update it first/.test((await rejects(apply(old.link, b, [], []), RpcError)).message));
  await old.link.bye(); old.dev.stop();
});

test("the proof is the one the device computes", async () => {
  const seq = (a, n) => Uint8Array.from({ length: n }, (_, i) => a + i), key = await importTrust(seq(0, 32));
  const mac = async (d) => Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, message(d, "a1b2c3d4e5f60718", seq(0x40, 16), seq(0x80, 16), seq(0xc0, 16)))), (b) => b.toString(16).padStart(2, "0")).join("");
  eq(await mac(true), "04d3efccbb7d9413aec3f5abf452da66fe7fe109ae43a81ec058cfbdccc97824");
  eq(await mac(false), "4f5b6f8d5849bae43f7329deb99d901bf6776cfecdd3c03b00e2a85ceeaf593e");
});

test("paired on the device, proved, allowed there, and over with the link", async () => {
  const { dev, link } = await device();
  const fast = { wait: () => new Promise((r) => setTimeout(r, 5)) };
  await rejects(pair(link, "Laptop", { ...fast, onCode: () => dev.trust.press(false) }), RpcError, "no on the device");
  let code = null;
  const cred = await pair(link, "Laptop", { ...fast, onCode: (c) => { code = c; eq(dev.trust.ask.code, c); dev.trust.press(true); } });
  ok(/^\d{6}$/.test(code) && !cred.key.extractable);
  eq((await rejects(radio(link, "ask 15"), LinkError)).code, "trust");
  eq((await signIn(link, cred)).name, "Laptop");
  eq((await radio(link, "ask 15")).radio, "asked");
  eq((await rejects(radio(link, "send x"), LinkError)).code, "perm");
  dev.trust.press(true);
  const on = await radio(link); eq([on.radio, on.left], ["on", 900]);
  eq((await rejects(radio(link, "send x"), LinkError)).code, "unsupported", "no driver behind the gate");
  await link.bye();
  const again = (await enterLink(dev.stream(), { timing: FAST })).link;
  eq((await rejects(radio(again, "send x"), LinkError)).code, "perm");
  // A device that only says it is this one: it cannot answer, and learns nothing.
  dev.trust.peers[0].secret = "00".repeat(32); dev.requests.length = 0;
  await rejects(signIn(again, cred), RpcError);
  ok(!dev.requests.some((r) => r.startsWith("TRUST prove")), "no proof is sent to it");
  dev.deviceSerial = "ffff000011112222"; await again.helloRequest();
  await rejects(signIn(again, cred), RpcError, "another device");
  await again.bye(); dev.stop();
});

run();
