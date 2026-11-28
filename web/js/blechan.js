// The Bluetooth link's secure channel, host side (LINK.md "Over Bluetooth" in the
// RPCortex repository): message framing, the handshake and sealed records, on
// WebCrypto only. The board's half is os/core/blechan.cpp there; the two are
// checked against the same vectors (test/blechan.test.js and blechan_test.cpp).
//
// The pairing secret is held as a non-extractable HMAC key: the one thing the
// handshake does with it is HKDF-Extract, which is HMAC keyed with it, so the
// page never needs the bytes after pairing.

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

export const T = { HELLO: 0x01, ACCEPT: 0x02, FINISH: 0x03, DATA: 0x04, REFUSED: 0x7f };
export const REFUSED_WHY = {
  1: "This board does not know this browser any more: pair it again over USB.",
  2: "The board is busy with another Bluetooth connection.",
  3: "Too many attempts in the last minute. Wait a minute and try again.",
  4: "The board runs a different version of the Bluetooth link. Update the board or this page.",
};
export const PLAIN_MAX = 1024;
const BODY_MAX = PLAIN_MAX + 16;
const LABEL = "RPCortex BLE link v1";

function cat(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function sha256(...parts) { return new Uint8Array(await subtle.digest("SHA-256", cat(...parts))); }
async function hmacKey(raw) { return subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); }
async function hmac(key, data) { return new Uint8Array(await subtle.sign("HMAC", key, data)); }
async function expand(prkKey, label, th, n) {
  return (await hmac(prkKey, cat(enc.encode(label), th, new Uint8Array([1])))).slice(0, n);
}
async function macOf(prkKey, label, th) { return hmac(await hmacKey(await expand(prkKey, label, th, 32)), th); }

/** A pairing secret as the key the page keeps (non-extractable, HMAC-SHA256). */
export async function importSecret(raw) {
  return subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export function hexToBytes(h) {
  if (!/^([0-9a-f]{2})*$/i.test(h)) throw new Error("not hex");
  return new Uint8Array(h.match(/../g)?.map((x) => parseInt(x, 16)) || []);
}
export function bytesToHex(b) { return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); }

/** One message, header and body. */
export function message(type, body) {
  if (body.length > BODY_MAX) throw new Error("message too long");
  return cat(new Uint8Array([type, body.length >> 8, body.length & 0xff]), body);
}

/** Bytes in, whole messages out. */
export class Reader {
  constructor() { this.buf = new Uint8Array(0); }
  push(bytes) { this.buf = cat(this.buf, bytes); }
  /** The next whole message as {type, body}, or null. Throws on a body over the limit. */
  next() {
    if (this.buf.length < 3) return null;
    const len = (this.buf[1] << 8) | this.buf[2];
    if (len > BODY_MAX) throw new Error("the board sent a message over the size limit");
    if (this.buf.length < 3 + len) return null;
    const m = { type: this.buf[0], body: this.buf.slice(3, 3 + len) };
    this.buf = this.buf.slice(3 + len);
    return m;
  }
}

class Direction {
  constructor(key, iv) { this.key = key; this.iv = iv; this.n = 0n; }
  nonce() {
    const out = this.iv.slice();
    for (let i = 0; i < 8; i++) out[4 + i] ^= Number((this.n >> BigInt(56 - 8 * i)) & 0xffn);
    return out;
  }
}

/** The host's side of one connection. */
export class HostChannel {
  /**
   * cred: { id: Uint8Array(16), secret: CryptoKey from importSecret }.
   * fixed (test vectors only): { priv: JWK of the ephemeral key, nonce: Uint8Array(32) }.
   */
  static async start(cred, fixed = null) {
    const ch = new HostChannel();
    let pair;
    if (fixed && fixed.priv) {
      const priv = await subtle.importKey("jwk", fixed.priv, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
      const pubJwk = { kty: "EC", crv: "P-256", x: fixed.priv.x, y: fixed.priv.y };
      const pub = await subtle.importKey("jwk", pubJwk, { name: "ECDH", namedCurve: "P-256" }, true, []);
      pair = { privateKey: priv, publicKey: pub };
    } else {
      pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    }
    const pub = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
    const nonce = fixed && fixed.nonce ? fixed.nonce : globalThis.crypto.getRandomValues(new Uint8Array(32));
    ch.priv = pair.privateKey;
    ch.secret = cred.secret;
    ch.helloBody = cat(new Uint8Array([1]), cred.id, pub, nonce);
    ch.open = false;
    return ch;
  }

  /** The HELLO message to send first. */
  hello() { return message(T.HELLO, this.helloBody); }

  /** The board's ACCEPT body: checks the board holds the secret, and returns FINISH. */
  async accept(body) {
    if (body.length !== 129) throw new Error("the board's answer is the wrong length");
    const pubB = body.slice(0, 65), nonceB = body.slice(65, 97), macB = body.slice(97);
    let peer;
    try {
      peer = await subtle.importKey("raw", pubB, { name: "ECDH", namedCurve: "P-256" }, false, []);
    } catch (e) {
      throw new Error("the board's key is not a valid point");
    }
    const dh = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: peer }, this.priv, 256));
    const prk = await hmac(this.secret, dh);                     // HKDF-Extract(salt = secret, ikm = dh)
    const prkKey = await hmacKey(prk);
    const th1 = await sha256(enc.encode(LABEL), this.helloBody, pubB, nonceB);
    const want = await macOf(prkKey, "board finished", th1);
    let diff = 0;
    for (let i = 0; i < 32; i++) diff |= want[i] ^ macB[i];
    if (diff) throw new Error("This is not the board this browser was paired with (its proof is wrong).");
    const th2 = await sha256(th1, macB);
    const macH = await macOf(prkKey, "host finished", th2);
    const th3 = await sha256(th2, macH);
    const aes = (raw, use) => subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [use]);
    this.out = new Direction(await aes(await expand(prkKey, "host to board key", th3, 32), "encrypt"),
                             await expand(prkKey, "host to board iv", th3, 12));
    this.in = new Direction(await aes(await expand(prkKey, "board to host key", th3, 32), "decrypt"),
                            await expand(prkKey, "board to host iv", th3, 12));
    this.priv = null;
    this.open = true;
    return message(T.FINISH, macH);
  }

  /** Seal up to PLAIN_MAX bytes into one DATA message. */
  async seal(plain) {
    if (!this.open || !plain.length || plain.length > PLAIN_MAX) throw new Error("cannot seal that");
    if (this.out.n >= 0xffffffffn) throw new Error("the connection has sent all it may; reconnect");
    const hdr = new Uint8Array([T.DATA, (plain.length + 16) >> 8, (plain.length + 16) & 0xff]);
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: this.out.nonce(), additionalData: hdr, tagLength: 128 },
                                                   this.out.key, plain));
    this.out.n++;
    return cat(hdr, ct);
  }

  /** Open a DATA body from the board. Throws (and the channel is finished) on a bad tag. */
  async openData(body) {
    if (!this.open || body.length <= 16 || body.length > BODY_MAX) throw new Error("bad record");
    const hdr = new Uint8Array([T.DATA, body.length >> 8, body.length & 0xff]);
    try {
      const pt = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: this.in.nonce(), additionalData: hdr, tagLength: 128 },
                                                     this.in.key, body));
      this.in.n++;
      return pt;
    } catch (e) {
      this.open = false;
      throw new Error("a message from the board failed its check; the connection is closed");
    }
  }
}
