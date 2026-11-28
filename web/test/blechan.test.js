// The Bluetooth link's host side (js/blechan.js) against the vectors the board's
// side is checked against too (os/host/blechan_test.cpp in the RPCortex repository),
// and the ways a board or the air can get it wrong.
//
//   deno run web/test/blechan.test.js
//   node web/test/blechan.test.js        (Node 20 or later)

import { test, eq, ok, run } from "./harness.js";
import { HostChannel, Reader, importSecret, hexToBytes, bytesToHex, message, T } from "../js/blechan.js";

import V from "./blechan-vectors.js";
const cred = async (secretHex = V.secret) => ({ id: hexToBytes(V.id), secret: await importSecret(hexToBytes(secretHex)) });
const fixed = { priv: V.host_jwk, nonce: hexToBytes(V.host_nonce) };

async function started() {
  const ch = await HostChannel.start(await cred(), fixed);
  return ch;
}

test("HELLO matches the vector", async () => {
  const ch = await started();
  eq(bytesToHex(ch.hello()), "010072" + V.hello);
});

test("the board's ACCEPT is checked and FINISH matches the vector", async () => {
  const ch = await started();
  const fin = await ch.accept(hexToBytes(V.accept));
  eq(bytesToHex(fin), "030020" + V.finish);
  ok(ch.open);
});

test("records each way match the vectors, the counter moving on", async () => {
  const ch = await started();
  await ch.accept(hexToBytes(V.accept));
  for (let i = 0; i < 2; i++) eq(bytesToHex(await ch.seal(hexToBytes(V.plain_hb[i]))), V.data_hb[i]);
  for (let i = 0; i < 2; i++) eq(bytesToHex(await ch.openData(hexToBytes(V.data_bh[i]).slice(3))), V.plain_bh[i]);
});

test("a board that does not hold the secret is refused", async () => {
  const wrong = V.secret.slice(0, -2) + (V.secret.endsWith("00") ? "01" : "00");
  const ch = await HostChannel.start(await cred(wrong), fixed);
  let err = null;
  try { await ch.accept(hexToBytes(V.accept)); } catch (e) { err = e; }
  ok(err && /not the board/.test(err.message), String(err));
  ok(!ch.open);
});

test("a board key that is not a point is refused", async () => {
  const ch = await started();
  const a = hexToBytes(V.accept); a[64] ^= 1;
  let err = null;
  try { await ch.accept(a); } catch (e) { err = e; }
  ok(err, "refused");
});

test("a tampered, replayed or reordered record fails and closes", async () => {
  let ch = await started(); await ch.accept(hexToBytes(V.accept));
  const r0 = hexToBytes(V.data_bh[0]).slice(3); r0[2] ^= 0x80;
  let err = null; try { await ch.openData(r0); } catch (e) { err = e; }
  ok(err && !ch.open, "tampered");
  ch = await started(); await ch.accept(hexToBytes(V.accept));
  err = null; try { await ch.openData(hexToBytes(V.data_bh[1]).slice(3)); } catch (e) { err = e; }
  ok(err, "out of order");
  ch = await started(); await ch.accept(hexToBytes(V.accept));
  await ch.openData(hexToBytes(V.data_bh[0]).slice(3));
  err = null; try { await ch.openData(hexToBytes(V.data_bh[0]).slice(3)); } catch (e) { err = e; }
  ok(err, "replayed");
});

test("the reader puts messages back together from any cut", () => {
  const all = new Uint8Array([...hexToBytes(V.data_bh[0]), ...hexToBytes(V.data_bh[1]), ...message(T.REFUSED, new Uint8Array([3]))]);
  for (const cut of [1, 7, 20, 185, 2000]) {
    const r = new Reader(); const got = [];
    for (let i = 0; i < all.length; i += cut) { r.push(all.slice(i, i + cut)); let m; while ((m = r.next())) got.push(m); }
    eq(got.map((m) => m.type).join(","), "4,4,127", `cut ${cut}`);
  }
  const r = new Reader(); r.push(new Uint8Array([4, 0x04, 0x11]));
  let err = null; try { r.next(); } catch (e) { err = e; }
  ok(err, "a header over 1040 bytes is refused");
});

test("the secret cannot be read back out of the key the page keeps", async () => {
  const k = await importSecret(hexToBytes(V.secret));
  eq(k.extractable, false);
  let err = null; try { await crypto.subtle.exportKey("raw", k); } catch (e) { err = e; }
  ok(err, "export refused");
});

run();
