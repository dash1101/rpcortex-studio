// Makes the Bluetooth link's test vectors (LINK.md "Over Bluetooth"): fixed
// credentials, ephemeral keys and nonces, and every byte both sides must produce,
// worked out here on WebCrypto from the spec. The board's half below is written
// from the spec on its own, not with blechan.js, so the vectors check that file
// as well as the firmware's blechan.cpp.
//
//   deno run --allow-write=. test/make-blechan-vectors.js test/blechan-vectors.js <RPCortex>/os/host/blechan_vectors.h
//
// Run once; the outputs are checked in. Running it again makes new keys, so both
// files change together.

const subtle = crypto.subtle;
const enc = new TextEncoder();
const cat = (...p) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));
const H = async (...p) => new Uint8Array(await subtle.digest("SHA-256", cat(...p)));
const HM = async (k, d) => new Uint8Array(await subtle.sign("HMAC", await subtle.importKey("raw", k, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), d));
const EX = async (prk, label, th, n) => (await HM(prk, cat(enc.encode(label), th, new Uint8Array([1])))).slice(0, n);
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - s.length % 4) % 4)), (c) => c.charCodeAt(0));

async function ecPair() {
  const p = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const jwk = await subtle.exportKey("jwk", p.privateKey);
  const pub = new Uint8Array(await subtle.exportKey("raw", p.publicKey));
  return { priv: p.privateKey, jwk, d: b64u(jwk.d), pub };
}
async function shared(priv, peerRaw) {
  const peer = await subtle.importKey("raw", peerRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
  return new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: peer }, priv, 256));
}
async function gcm(key, iv, n, aad, data, decrypt) {
  const nonce = iv.slice();
  for (let i = 0; i < 8; i++) nonce[4 + i] ^= Number((BigInt(n) >> BigInt(56 - 8 * i)) & 0xffn);
  const k = await subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  const f = decrypt ? subtle.decrypt : subtle.encrypt;
  return new Uint8Array(await f.call(subtle, { name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 }, k, data));
}
const dataMsg = async (key, iv, n, plain) => {
  const hdr = new Uint8Array([4, (plain.length + 16) >> 8, (plain.length + 16) & 0xff]);
  return cat(hdr, await gcm(key, iv, n, hdr, plain, false));
};

const id = rnd(16), secret = rnd(32);
const host = await ecPair(), board = await ecPair();
const nonceH = rnd(32), nonceB = rnd(32);

const hello = cat(new Uint8Array([1]), id, host.pub, nonceH);
// The board's half, from the spec.
const dh = await shared(board.priv, host.pub);
const dh2 = await shared(host.priv, board.pub);
if (hex(dh) !== hex(dh2)) throw new Error("ECDH disagrees with itself");
const prk = await HM(secret, dh);
const th1 = await H(enc.encode("RPCortex BLE link v1"), hello, board.pub, nonceB);
const macB = await HM(await EX(prk, "board finished", th1, 32), th1);
const th2 = await H(th1, macB);
const macH = await HM(await EX(prk, "host finished", th2, 32), th2);
const th3 = await H(th2, macH);
const k = {
  key_hb: await EX(prk, "host to board key", th3, 32), iv_hb: await EX(prk, "host to board iv", th3, 12),
  key_bh: await EX(prk, "board to host key", th3, 32), iv_bh: await EX(prk, "board to host iv", th3, 12),
};
const accept = cat(board.pub, nonceB, macB);

// Records: two each way, the second of each showing the counter moving on, and a
// full 1024-byte one.
const p1 = enc.encode("EXEC ver\n"), p2 = enc.encode("PING\n");
const q1 = enc.encode("\x1eOK\n"), q2 = new Uint8Array(1024).map((_, i) => (i * 7) & 0xff);
const rec = {
  hb: [await dataMsg(k.key_hb, k.iv_hb, 0, p1), await dataMsg(k.key_hb, k.iv_hb, 1, p2)],
  bh: [await dataMsg(k.key_bh, k.iv_bh, 0, q1), await dataMsg(k.key_bh, k.iv_bh, 1, q2)],
};

const v = {
  note: "LINK.md Over Bluetooth. Made by test/make-blechan-vectors.js; hex throughout.",
  id: hex(id), secret: hex(secret),
  host_priv: hex(host.d), host_jwk: host.jwk, host_pub: hex(host.pub), host_nonce: hex(nonceH),
  board_priv: hex(board.d), board_pub: hex(board.pub), board_nonce: hex(nonceB),
  hello: hex(hello), dh: hex(dh), prk: hex(prk), th1: hex(th1), accept: hex(accept), th2: hex(th2),
  finish: hex(macH), th3: hex(th3),
  key_hb: hex(k.key_hb), iv_hb: hex(k.iv_hb), key_bh: hex(k.key_bh), iv_bh: hex(k.iv_bh),
  plain_hb: [hex(p1), hex(p2)], data_hb: rec.hb.map(hex),
  plain_bh: [hex(q1), hex(q2)], data_bh: rec.bh.map(hex),
};

const [jsOut, hOut] = Deno.args;
await Deno.writeTextFile(jsOut, "// Made by make-blechan-vectors.js. Do not edit: run it again.\nexport default " + JSON.stringify(v, null, 1) + ";\n");
const cstr = (name, h) => `static const char ${name}[] = "${h}";`;
const lines = [
  "// The Bluetooth link's test vectors (LINK.md \"Over Bluetooth\"), made on WebCrypto by",
  "// rpcortex-studio's web/test/make-blechan-vectors.js; the same values are its",
  "// web/test/blechan-vectors.js. Hex strings. Do not edit: run the generator.",
  "#ifndef BLECHAN_VECTORS_H",
  "#define BLECHAN_VECTORS_H",
];
for (const key of ["id", "secret", "host_priv", "host_pub", "host_nonce", "board_priv", "board_pub", "board_nonce",
                   "hello", "dh", "prk", "th1", "accept", "th2", "finish", "th3", "key_hb", "iv_hb", "key_bh", "iv_bh"]) {
  lines.push(cstr("V_" + key, v[key]));
}
lines.push(cstr("V_plain_hb0", v.plain_hb[0]), cstr("V_plain_hb1", v.plain_hb[1]),
           cstr("V_data_hb0", v.data_hb[0]), cstr("V_data_hb1", v.data_hb[1]),
           cstr("V_plain_bh0", v.plain_bh[0]), cstr("V_plain_bh1", v.plain_bh[1]),
           cstr("V_data_bh0", v.data_bh[0]), cstr("V_data_bh1", v.data_bh[1]));
lines.push("#endif", "");
await Deno.writeTextFile(hOut, lines.join("\n"));
console.log(`wrote ${jsOut} and ${hOut}`);
