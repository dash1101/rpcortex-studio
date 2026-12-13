// Wi-Fi (js/wifi.js): what boards print, pairing over a cable link, and the SSH
// line against a stand-in for the desktop app's commands.
//
//   deno run --allow-read --allow-net web/test/wifi.test.js     (or node)

import { test, eq, ok, rejects, sleep, run } from "./harness.js";
import {
  parseWifiAddress, parseSshStatus, parseFingerprint, parseDeviceId, wifiCapable,
  addKeyLine, removeKeyLine, pairWifi, unpairWifi, SshLine, pairOverNetwork, scanBoards, shortFingerprint,
  parseAddress, probeAddress, followsScan, isTailnetAddress,
} from "../js/wifi.js";
import { MockDevice } from "../js/mockdev.js";
import { adoptRemoteLink, RpcError } from "../js/link.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const FP = "SHA256:pvg060Zl4/G11MLDkIZvv9cqfjesFGhktH4+3qy+m60";
const KEY = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBHiw rpc-studio-desktop";

// Taken from a Pico 2 W (v2.0.782).
const WIFI = "  Radio  : on\n  Link   : connected\n  Network: dash_\n  Signal : ▂▄▆█  -30 dBm  (excellent)\n" +
  "  Address: 10.1.1.17\n  Gateway: 10.1.1.1\n  Netmask: 255.255.255.0\n";
const SSH_ON = "[@] [ssh] Server on, port 22, 0 of 2 sessions in use.\n  host key  ECDSA " + FP + "\n";
const SSH_FP = "256 " + FP + " (ECDSA)\n";
const SYSINFO = "[:] === RPCortex Vela II — System Info ===\n  OS Version  : v2.0.782-beta\n  Codename    : Vela II\n" +
  "  Device ID   : vela\n  Active User : dash\n  Platform    : pico2_w\n";

test("parsers: what a Pico 2 W prints", () => {
  eq(parseWifiAddress(WIFI), "10.1.1.17");
  eq(parseWifiAddress("  Radio  : on\n  Link   : down\n"), null);
  eq(parseSshStatus(SSH_ON), { on: true, port: 22 });
  eq(parseSshStatus("[:] [ssh] Server off.\n"), { on: false, port: 22 });
  eq(parseSshStatus("\x1b[32m[@]\x1b[0m [ssh] Server on, port 2222, 1 of 2 sessions in use."), { on: true, port: 2222 });
  eq(parseFingerprint(SSH_FP), FP);
  eq(parseFingerprint("no key yet"), null);
  eq(parseDeviceId(SYSINFO), "vela");
});

test("Wi-Fi needs a radio of its own and firmware v2.0.700 or later", () => {
  ok(wifiCapable({ build: "782", board: "pico2_w", bridge: "1" }).ok, "Wi-Fi images say bridge=1 too");
  ok(wifiCapable({ build: "782", board: "pico_w" }).ok);
  ok(!wifiCapable({ build: "782", board: "pico2", bridge: "1" }).ok, "a Pico 2 has no radio");
  ok(!wifiCapable({ build: "782", board: "pico" }).ok);
  ok(/too old/.test(wifiCapable({ build: "650" }).why));
  ok(!wifiCapable(null).ok);
});

test("authorized_keys: added once, compared by key, removed cleanly", () => {
  eq(addKeyLine("", KEY), KEY + "\n");
  const other = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOther laptop";
  eq(addKeyLine(other, KEY), other + "\n" + KEY + "\n", "a file with no newline at the end");
  const both = addKeyLine(other + "\n", KEY);
  eq(addKeyLine(both, KEY.replace("rpc-studio-desktop", "renamed")), both, "the same key with another comment");
  eq(removeKeyLine(both, KEY), other + "\n");
  eq(removeKeyLine(KEY + "\n", KEY), "");
  eq(removeKeyLine(other + "\n", KEY), null, "not there");
  try { addKeyLine("", "garbage"); throw new Error("took a malformed key"); } catch (e) { ok(e instanceof RpcError); }
});

// A cable link's commands, with a filesystem, enough for pairing.
function fakeLink({ server = true, files = {}, hello = { user: "dash", board: "pico2_w", build: "782", proto: "4" } } = {}) {
  const fs = new Map(Object.entries(files));
  const ran = [];
  let on = server;
  return {
    hello, ran, fs,
    sudoLine: (l) => "sudo " + l,
    async exec(line) {
      ran.push(line);
      const r = (text, rc = 0) => ({ rc, text });
      if (line === "wifi status") return r(WIFI);
      if (line === "ssh server status") return r(on ? SSH_ON : "[:] [ssh] Server off.\n");
      if (line === "sudo ssh server on") { on = true; return r("[@] [ssh] Server on, port 22.\n"); }
      if (line === "ssh server fingerprint") return r(SSH_FP);
      if (line === "sysinfo") return r(SYSINFO);
      const m = /^mkdir (\S+)$/.exec(line);
      if (m) { fs.set(m[1], null); return r(""); }
      return r(`'${line}' is not a command`, 1);
    },
    async stat(p) { return fs.has(p) ? { type: fs.get(p) === null ? "d" : "f", size: 0 } : null; },
    async get(p) { return enc.encode(fs.get(p)); },
    async put(data, p) { fs.set(p, dec.decode(data)); },
  };
}

test("pairing: the key goes in, the address, port and host key come back", async () => {
  const link = fakeLink({ files: { "/home/dash": null } });
  const said = [];
  const b = await pairWifi(link, KEY, { say: (t) => said.push(t) });
  eq(b, { name: "vela", host: "10.1.1.17", port: 22, user: "dash", fingerprint: FP, board: "pico2_w" });
  eq(link.fs.get("/home/dash/.ssh/authorized_keys"), KEY + "\n");
  ok(said.length >= 2, "it says what it is doing");
  ok(!link.ran.includes("sudo ssh server on"), "the server was on already");
  // Again: the file is not touched a second time.
  link.fs.set("/home/dash/.ssh/authorized_keys", "ssh-ed25519 AAAAother x\n" + KEY + "\n");
  await pairWifi(link, KEY);
  eq(link.fs.get("/home/dash/.ssh/authorized_keys"), "ssh-ed25519 AAAAother x\n" + KEY + "\n");
});

test("pairing: switches the SSH server on, with sudo, when it is off", async () => {
  const link = fakeLink({ server: false, files: { "/home/dash": null, "/home/dash/.ssh": null } });
  await pairWifi(link, KEY);
  ok(link.ran.includes("sudo ssh server on"));
});

test("pairing: refused plainly without Wi-Fi, on a bridge board, or old firmware", async () => {
  const link = fakeLink();
  link.exec = async (line) => ({ rc: 0, text: line === "wifi status" ? "  Radio  : on\n  Link   : down\n" : "" });
  const e = await rejects(pairWifi(link, KEY), RpcError);
  ok(/not on Wi-Fi/.test(e.message), e.message);
  ok(/no Wi-Fi of its own/.test((await rejects(pairWifi(fakeLink({ hello: { user: "dash", board: "pico", bridge: "1", build: "782" } }), KEY), RpcError)).message));
  ok(/too old/.test((await rejects(pairWifi(fakeLink({ hello: { user: "dash", build: "600" } }), KEY), RpcError)).message));
});

test("unpairing takes this computer's key off and leaves the others", async () => {
  const link = fakeLink({ files: { "/home/dash/.ssh/authorized_keys": "ssh-ed25519 AAAAother x\n" + KEY + "\n" } });
  ok(await unpairWifi(link, KEY));
  eq(link.fs.get("/home/dash/.ssh/authorized_keys"), "ssh-ed25519 AAAAother x\n");
  ok(!(await unpairWifi(link, KEY)), "not there the second time");
});

// --- the line, against a stand-in for the app's ssh_* commands -----------------------

class FakeChannel { constructor() { this.onmessage = null; } }

function fakeCore({ refuse = null, onWrite = null } = {}) {
  const core = {
    Channel: FakeChannel, calls: [], data: null, state: null, written: [],
    async invoke(cmd, args, opts) {
      core.calls.push(cmd);
      if (cmd === "ssh_open") {
        if (refuse) throw refuse;
        core.data = args.onData; core.state = args.onState; core.opened = args;
        return 7;
      }
      if (cmd === "ssh_write") {
        eq(opts.headers["x-conn"], "7", "the connection is named");
        core.written.push(dec.decode(args));
        if (onWrite) onWrite(dec.decode(args), core);
        return null;
      }
      if (cmd === "ssh_close") { eq(args, { id: 7 }); return null; }
      throw new Error("unexpected " + cmd);
    },
    send(text) { core.data.onmessage(enc.encode(text).buffer); },
  };
  return core;
}

const BOARD = { name: "vela", host: "10.1.1.17", port: 22, user: "dash", fingerprint: FP, board: "pico2_w" };

test("the line opens by host key and account, and link mode is adopted from HELLO", async () => {
  const core = fakeCore({ onWrite: (w, c) => { if (w === "PING\n") setTimeout(() => c.send("\x1eOK\n"), 5); } });
  const line = new SshLine(BOARD, core);
  await line.open();
  eq({ fingerprint: core.opened.fingerprint, user: core.opened.user }, { fingerprint: FP, user: "dash" });
  ok(!("host" in core.opened) && !("key" in core.opened), "the page names the board; the app keeps where it is and the key");
  setTimeout(() => core.send("\x1eHELLO os=RPCortex build=782 board=pico2_w user=dash cwd=/home/dash proto=4\n"), 20);
  const link = await adoptRemoteLink(line, { timing: { enter: 2000 } });
  eq(link.hello.user, "dash");
  eq(core.written, [], "nothing is sent before HELLO, and never 0x03");
  await link.ping();
  eq(core.written, ["PING\n"]);
  ok(Date.now() - line.lastWrite < 1000);
  eq(line.info(), { ssh: true, name: "vela" });
  await line.close();
  eq(core.calls.filter((c) => c === "ssh_close").length, 1);
  await line.close();
  eq(core.calls.filter((c) => c === "ssh_close").length, 1, "closed once");
});

test("the board ending the session is a loss, with its words", async () => {
  const core = fakeCore();
  const line = new SshLine(BOARD, core);
  let lost = null;
  line.onLost = (e) => { lost = e; };
  await line.open();
  setTimeout(() => core.state.onmessage("The board ended the session: Link mode is already running (one host tool at a time)."), 20);
  const e = await rejects(adoptRemoteLink(line, { timing: { enter: 2000 } }), RpcError);
  ok(/one host tool at a time/.test(e.message), e.message);
  ok(lost && /one host tool/.test(lost.message), "onLost heard it");
  ok(core.calls.includes("ssh_close"), "the app's slot is given back");
  await rejects(line.write(enc.encode("PING\n")), RpcError, "writes after the end fail");
});

test("closing is not a loss", async () => {
  const core = fakeCore();
  const line = new SshLine(BOARD, core);
  let lost = false;
  line.onLost = () => { lost = true; };
  await line.open();
  await line.close();
  core.state.onmessage("late");
  await sleep(10);
  ok(!lost);
});

test("a refused connection comes back as the app's words", async () => {
  const core = fakeCore({ refuse: "The board at 10.1.1.17 is not the one paired: its SSH key is SHA256:x." });
  const e = await rejects(new SshLine(BOARD, core).open(), RpcError);
  ok(/not the one paired/.test(e.message), e.message);
});

test("bytes queue for read, or go straight to a sink", async () => {
  const core = fakeCore();
  const line = new SshLine(BOARD, core);
  await line.open();
  core.send("ab"); core.send("cd");
  eq(dec.decode(await line.read(10)), "abcd");
  eq((await line.read(10)).length, 0, "nothing more: empty, not an error");
  const got = [];
  core.send("held");
  line.setSink((b) => got.push(dec.decode(b)));
  core.send("live");
  eq(got, ["held", "live"]);
  await line.close();
});

// --- pairing over the network, with no cable ---------------------------------------------

// A board on the network: the mock device, with what a Pico 2 W answers to the
// commands pairing runs, behind a stand-in for the app's ssh_open_password. Signing
// in runs `link` at once, as the board's SSH server does for that session.
class NetBoard extends MockDevice {
  async command(a) {
    const j = a.join(" ");
    if (j === "wifi status") { this.out(WIFI); return 0; }
    if (j === "ssh server status") { this.out(SSH_ON); return 0; }
    if (j === "ssh server fingerprint") { this.out(SSH_FP); return 0; }
    if (j === "sysinfo") { this.out(SYSINFO); return 0; }
    return super.command(a);
  }
}

function netCore(board, { fp = FP } = {}) {
  const core = {
    Channel: FakeChannel, calls: [], opened: null, closed: 0,
    async invoke(cmd, args, opts) {
      core.calls.push(cmd);
      if (cmd === "ssh_key") return KEY;
      if (cmd === "ssh_open_password") {
        core.opened = { ...args, onData: undefined, onState: undefined };
        // The app refuses, before the password is sent, a board showing another key.
        if (args.fingerprint !== fp) throw `The board at ${args.host} showed another SSH key (${fp}) than the one checked (${args.fingerprint}), so the password was not sent.`;
        if (board.users[args.user] !== args.password) throw `The board at ${args.host} turned the password away for ${args.user}.`;
        board.user = args.user;
        board.cwd = "/home/" + args.user;
        core.live = true;
        (async () => {
          const s = board.stream();
          while (core.live) {
            const b = await s.read(50).catch(() => new Uint8Array(0));
            if (b.length) args.onData.onmessage(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
          }
        })();
        board.fromHost.push(enc.encode("link\r"));
        return 9;
      }
      if (cmd === "ssh_write") { board.fromHost.push(new Uint8Array(args)); return null; }
      if (cmd === "ssh_close") { core.live = false; core.closed++; return null; }
      throw new Error("unexpected " + cmd);
    },
  };
  return core;
}

const FOUND = { host: "10.1.1.17", port: 22, version: "SSH-2.0-RPCortex_2", fingerprint: FP, busy: false, paired: [] };

test("pairing over the network: the key goes in over a password session, which is then closed", async () => {
  const board = new NetBoard({ user: "guest", proto: 4, build: "814", board: "pico2_w" }).start();
  board.users.dash = "dash-pw";
  board.dirs.add("/home/dash");
  const core = netCore(board);
  const said = [];
  const b = await pairOverNetwork(FOUND, { user: "dash", password: "dash-pw" }, { core, say: (t) => said.push(t) });
  eq(b, { name: "vela", host: "10.1.1.17", port: 22, user: "dash", fingerprint: FP, board: "pico2_w" });
  eq(dec.decode(board.files.get("/home/dash/.ssh/authorized_keys")), KEY + "\n");
  eq({ host: core.opened.host, port: core.opened.port, user: core.opened.user, fingerprint: core.opened.fingerprint },
     { host: "10.1.1.17", port: 22, user: "dash", fingerprint: FP }, "signed in to the checked key only");
  eq(core.closed, 1, "the password session is closed");
  ok(board.byes >= 1, "and link mode was left with BYE");
  ok(said.some((t) => /Signing in to 10\.1\.1\.17 as dash/.test(t)), said.join(" | "));
  ok(!core.calls.includes("ssh_open"), "nothing signs in with the key here: that comes after");
  board.stop();
});

test("pairing over the network: root's keys go in /home/root, and pairing twice adds nothing", async () => {
  const board = new NetBoard({ user: "guest", proto: 4, build: "814", board: "pico_w" }).start();
  await pairOverNetwork(FOUND, { user: "root", password: "rootpw" }, { core: netCore(board) });
  await pairOverNetwork(FOUND, { user: "root", password: "rootpw" }, { core: netCore(board) });
  eq(dec.decode(board.files.get("/home/root/.ssh/authorized_keys")), KEY + "\n");
  board.stop();
});

test("pairing over the network: a wrong password, another key, or nothing checked, and nothing is kept", async () => {
  const board = new NetBoard({ user: "guest", proto: 4, build: "814" }).start();
  const e1 = await rejects(pairOverNetwork(FOUND, { user: "root", password: "nope" }, { core: netCore(board) }), RpcError);
  ok(/turned the password away/.test(e1.message), e1.message);
  const e2 = await rejects(pairOverNetwork({ ...FOUND, fingerprint: "SHA256:" + "A".repeat(43) }, { user: "root", password: "rootpw" }, { core: netCore(board) }), RpcError);
  ok(/password was not sent/.test(e2.message), e2.message);
  const e3 = await rejects(pairOverNetwork({ ...FOUND, fingerprint: null }, { user: "root", password: "rootpw" }, { core: netCore(board) }), RpcError);
  ok(/host key was not seen/.test(e3.message), e3.message);
  await rejects(pairOverNetwork(FOUND, { user: "root", password: "" }, { core: netCore(board) }), RpcError);
  ok(!board.files.has("/home/root/.ssh/authorized_keys"), "no key went in");
  board.stop();
});

test("pairing over the network: a board whose key is not the one checked is refused after signing in too", async () => {
  // The app pinned what it was told; this board then names another key itself.
  const board = new NetBoard({ user: "guest", proto: 4, build: "814" }).start();
  const other = "SHA256:" + "B".repeat(43);
  board.command = async function (a) { if (a.join(" ") === "ssh server fingerprint") { this.out("256 " + other + " (ECDSA)\n"); return 0; } return NetBoard.prototype.command.call(this, a); };
  const e = await rejects(pairOverNetwork({ ...FOUND, fingerprint: FP }, { user: "root", password: "rootpw" }, { core: netCore(board) }), RpcError);
  ok(/not the .* that was checked/.test(e.message), e.message);
  board.stop();
});

test("the scan comes from the app, and a browser says it cannot", async () => {
  const core = { async invoke(cmd) { eq(cmd, "ssh_scan"); return [FOUND]; } };
  eq(await scanBoards(core), [FOUND]);
  const e = await rejects(scanBoards(null), RpcError);
  ok(/needs RPC Studio for the desktop/.test(e.message), e.message);
  eq(shortFingerprint(FP), "SHA256:pvg060…+m60");
  eq(shortFingerprint(null), "");
});

test("add by address: what is typed is checked before anything is sent", () => {
  eq(parseAddress("100.101.102.103", ""), { host: "100.101.102.103", port: 22 }, "the board's usual port when none is typed");
  eq(parseAddress(" 10.1.1.17 ", "2222"), { host: "10.1.1.17", port: 2222 });
  eq(parseAddress("Vela.tail1234.ts.net.", "22"), { host: "vela.tail1234.ts.net", port: 22 });
  eq(parseAddress("[fd7a:115c:a1e0::1]", "22"), { host: "fd7a:115c:a1e0::1", port: 22 });
  eq(parseAddress("fd7a:115c:a1e0::1", "22").host, "fd7a:115c:a1e0::1");
  eq(parseAddress("::1", "22").host, "::1");
  eq(parseAddress("fd7a:115c:a1e0:ab12:4843:cd96:6265:1b2a", "22").host, "fd7a:115c:a1e0:ab12:4843:cd96:6265:1b2a");
  eq(parseAddress("1.2.3.4", "65535").port, 65535);
  eq(parseAddress("1.2.3.4", 22).port, 22, "a number as well as text");
  const bad = (h, p, re) => { try { parseAddress(h, p); } catch (e) { ok(e instanceof RpcError, "an RpcError"); ok(re.test(e.message), `${h}|${p}: ${e.message}`); return; } throw new Error(`took ${h}|${p}`); };
  bad("", "22", /Type the board's address/);
  bad("   ", "22", /Type the board's address/);
  bad("1.2.3.4", "0", /1 to 65535/);
  bad("1.2.3.4", "65536", /1 to 65535/);
  bad("1.2.3.4", "-1", /1 to 65535/);
  bad("1.2.3.4", "22.5", /1 to 65535/);
  bad("1.2.3.4", "ssh", /1 to 65535/);
  bad("1.2.3.4", "1e2", /1 to 65535/);
  bad("300.1.1.1", "22", /not an IP address/);
  bad("1.2.3", "22", /not an IP address/);
  bad("1.2.3.4:22", "22", /Port box/);
  bad("fd7a::1::2", "22", /Port box/);
  bad("1:2:3", "22", /Port box/);
  bad("vela:22", "", /Port box/);
  bad("ssh://1.2.3.4", "22", /address only/);
  bad("1.2.3.4/24", "22", /address only/);
  bad("dash@1.2.3.4", "22", /address only/);
  bad("my board", "22", /not an address or a name/);
  bad("-vela", "22", /not an address or a name/);
  bad("vela..net", "22", /not an address or a name/);
  bad("a".repeat(64), "22", /not an address or a name/);
});

test("a tailnet address is recognised, and only an address on this network follows a scan", () => {
  ok(isTailnetAddress("100.64.0.1") && isTailnetAddress("100.101.102.103") && isTailnetAddress("100.127.255.254"));
  ok(!isTailnetAddress("100.63.255.255") && !isTailnetAddress("100.128.0.1") && !isTailnetAddress("10.1.1.17") && !isTailnetAddress("vela"));
  ok(followsScan({ host: "10.1.1.17" }), "a board paired on this network moves with its address");
  ok(followsScan({ host: "192.168.1.9" }));
  ok(!followsScan({ host: "100.101.102.103" }), "a tailnet address is not moved to the LAN one a scan sees");
  ok(!followsScan({ host: "vela.tail1234.ts.net" }), "a name is not replaced by a number");
  ok(!followsScan({ host: "fd7a::1" }));
});

test("add by address: the app looks, the answer is what a scan gives, a browser says it cannot", async () => {
  const calls = [];
  const core = { async invoke(cmd, args) { calls.push([cmd, args]); return { ...FOUND, host: args.host, port: args.port }; } };
  const f = await probeAddress("100.101.102.103", "", core);
  eq(calls, [["ssh_probe", { host: "100.101.102.103", port: 22 }]]);
  eq(f.host, "100.101.102.103");
  ok(f.fingerprint, "ready for the pairing a scanned board gets");
  // a typo never reaches the app
  await rejects(probeAddress("1.2.3.4", "99999", core), RpcError);
  eq(calls.length, 1);
  // the app's reason is shown as it is
  const refused = { async invoke() { throw "10.1.1.9 refused the connection on port 22: the board's SSH server may be off"; } };
  const e = await rejects(probeAddress("10.1.1.9", "22", refused), RpcError);
  ok(/refused the connection/.test(e.message), e.message);
  const e2 = await rejects(probeAddress("10.1.1.9", "22", null), RpcError);
  ok(/needs RPC Studio for the desktop/.test(e2.message), e2.message);
});

run();
