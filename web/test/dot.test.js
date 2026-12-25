// Telling Dot about a device (js/dot.js): when, what kind, and never in the way.
//
//   deno run web/test/dot.test.js     (or node)

import { test, eq, ok, sleep, run } from "./harness.js";
import { deviceKind, dotLink } from "../js/dot.js";

function app() {
  const said = [];
  return { said, dot: dotLink((cmd, args) => { said.push(cmd === "dot_device" ? args.kind : cmd); return Promise.resolve(true); }) };
}
const D2 = { board: "phylax_d2", user: "dash", id: "E6614" }, PICO = { board: "pico2_w" };

test("the kind of device", () => {
  eq(deviceKind(null), "other");
  eq(deviceKind({}), "other");
  eq(deviceKind(D2), "d2");
  eq(deviceKind(PICO), "rpcortex");
  eq(deviceKind(PICO, [{ name: "ntp" }, { name: "phylaxd1" }]), "d1");
  eq(deviceKind(PICO, [{ name: "novad1" }]), "d1");
  eq(deviceKind(D2, [{ name: "phylaxd1" }]), "d2");
});

test("a visit: said once each, and the kind stays while the cable is in", () => {
  const { said, dot } = app(), line = {};
  dot.connection({ line: null, hello: null });
  eq(said, [], "nothing at start");
  dot.connection({ line, hello: null });          // the port is open
  dot.connection({ line, hello: null });          // switching to link mode
  dot.connection({ line, hello: D2 });
  dot.connection({ line, hello: null });          // the Terminal: no link, the same board
  dot.connection({ line: null, hello: null });    // out
  dot.connection({ line: null, hello: null });
  eq(said, ["other", "d2", null]);
  dot.connection({ line: {}, hello: null });      // another board: nothing left of the last one
  eq(said.slice(3), ["other"]);
});

test("a D1 is known once Home has read its packages", () => {
  const { said, dot } = app(), line = {};
  dot.packages([{ name: "phylaxd1" }]);           // late, after the cable came out
  dot.connection({ line, hello: PICO });
  dot.packages([{ name: "phylaxd1" }]);
  dot.connection({ line, hello: null });
  eq(said, ["rpcortex", "d1"]);
});

test("only the kind is handed over, and a changed setting is looked at again", () => {
  const calls = [];
  const dot = dotLink((cmd, args) => { calls.push([cmd, args]); });
  dot.settings();
  eq(calls, [], "no device: nothing to look at");
  dot.connection({ line: { info: { serial: "E6614", path: "/dev/ttyACM0" } }, hello: D2 });
  dot.settings();
  eq(calls, [["dot_device", { kind: "d2" }], ["dot_device", { kind: "d2" }]]);
});

test("an app that fails or never answers changes nothing", async () => {
  for (const invoke of [() => { throw new Error("no"); }, () => Promise.reject(new Error("no")), () => new Promise(() => {})]) {
    const dot = dotLink(invoke);
    eq(dot.connection({ line: {}, hello: D2 }), undefined, "nothing to wait for");
  }
  await sleep(10);                                // an unhandled rejection would end the run
  eq(await dotLink(() => Promise.reject(new Error("no"))).here(), null);
});

test("in a browser: nothing at all", async () => {
  const dot = dotLink(null);
  dot.connection({ line: {}, hello: D2 }); dot.packages([]); dot.settings();
  eq(await dot.here(), null);
  ok(true);
});

await run();
