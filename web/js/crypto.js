// Tether Post-Quantum Hybrid E2EE Cryptographic Engine ("TH03")
// - Post-Quantum Hybrid X-Wing KEM: FIPS 203 ML-KEM-768 + RFC 7748 X25519 (works on HTTPS, localhost, AND plain-HTTP LAN)
// - Dual AEAD Sealed Frames ("TH03"): Hardware WebCrypto AES-256-GCM when both peers have `crypto.subtle`,
//   automatic pure-JS ChaCha20-Poly1305 (RFC 8439) fallback when either peer is on plain-HTTP LAN
// - Streaming SHA-256, HMAC-SHA-256, HKDF-SHA-256, PBKDF2-SHA-256 (210,000 iterations)
// - WebRTC SDP DTLS Fingerprint MAC binding & Zero-Knowledge X25519 Sealed LAN Radar Invites

import {
  xwingKeyGen,
  xwingEncapsulate,
  xwingDecapsulate,
  XWING_PK_BYTES,
  XWING_CT_BYTES,
} from './pq.js?v=1.5.2';

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = globalThis.crypto?.subtle ?? null;

export const PROTO_VERSION = 3;
export const FRAME_TYPE = {
  HEADER: 1,
  CHUNK: 2,
  END: 3,
  ACK: 4,
  DONE: 5,
  CANCEL: 6,
  PREVIEW_REQ: 7,
  PREVIEW_DATA: 8,
  CONTROL: 10,
};

const FRAME_MAGIC = new Uint8Array([0x54, 0x48, 0x30, 0x33]); // "TH03"
const HEADER_BYTES = 21; // 4 magic + 1 type + 4 seq + 8 offset + 4 payloadLen
const TAG_BYTES = 16;
const MAX_FRAME_PAYLOAD = 8 * 1024 * 1024;

export function utf8Encode(str) {
  return enc.encode(str);
}

export function utf8Decode(bytes) {
  return dec.decode(bytes);
}

export function randomBytes(len) {
  const out = new Uint8Array(len);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function randomId(byteLen = 12) {
  return toBase64Url(randomBytes(byteLen));
}

export function generateRoomSlug() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = randomBytes(10);
  const pick = (i) => alphabet[b[i] % alphabet.length];
  return `${pick(0)}${pick(1)}${pick(2)}-${pick(3)}${pick(4)}${pick(5)}${pick(6)}-${pick(7)}${pick(8)}${pick(9)}`;
}

export function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

export function toHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += bytes[i].toString(16).padStart(2, '0');
  }
  return s;
}

export function fromHex(hex) {
  const clean = hex.trim();
  const out = new Uint8Array(clean.length >>> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(str) {
  const norm = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function constantTimeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function constantTimeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ============================================================================
// 1. Streaming SHA-256 + HMAC-SHA-256 + HKDF-SHA-256 + PBKDF2-SHA-256
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class StreamingSha256 {
  #h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  #w = new Uint32Array(64);
  #buf = new Uint8Array(64);
  #bufLen = 0;
  #totalBytes = 0;
  #finished = false;

  update(chunk) {
    if (this.#finished) throw new Error('SHA-256 already finalized');
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    this.#totalBytes += bytes.length;
    let offset = 0;

    if (this.#bufLen > 0) {
      const need = Math.min(64 - this.#bufLen, bytes.length);
      this.#buf.set(bytes.subarray(0, need), this.#bufLen);
      this.#bufLen += need;
      offset += need;
      if (this.#bufLen === 64) {
        this.#compress(this.#buf, 0);
        this.#bufLen = 0;
      }
    }
    while (offset + 64 <= bytes.length) {
      this.#compress(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      this.#buf.set(bytes.subarray(offset), 0);
      this.#bufLen = bytes.length - offset;
    }
    return this;
  }

  digest() {
    if (this.#finished) throw new Error('SHA-256 digest called twice');
    this.#finished = true;
    const bitLen = this.#totalBytes * 8;
    const padLen = ((this.#bufLen < 56 ? 56 : 120) - this.#bufLen) + 8;
    const pad = new Uint8Array(padLen);
    pad[0] = 0x80;
    const dv = new DataView(pad.buffer);
    dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(padLen - 4, bitLen >>> 0, false);

    this.#finished = false;
    this.update(pad);
    this.#finished = true;

    const out = new Uint8Array(32);
    const outDv = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) outDv.setUint32(i * 4, this.#h[i], false);
    return out;
  }

  digestHex() {
    return toHex(this.digest());
  }

  #compress(block, off) {
    const w = this.#w;
    const h = this.#h;
    for (let i = 0; i < 16; i++) {
      const j = off + (i << 2);
      w[i] = (block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3));
      const s1 = (((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10));
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = h[0] | 0, b = h[1] | 0, c = h[2] | 0, d = h[3] | 0;
    let e = h[4] | 0, f = h[5] | 0, g = h[6] | 0, hh = h[7] | 0;

    for (let i = 0; i < 64; i++) {
      const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7)));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10)));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      hh = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }

    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
}

export function sha256(...parts) {
  const h = new StreamingSha256();
  for (const p of parts) {
    h.update(typeof p === 'string' ? utf8Encode(p) : p);
  }
  return h.digest();
}

export function hmacSha256Sync(keyBytes, ...msgParts) {
  let k = keyBytes instanceof Uint8Array ? keyBytes : utf8Encode(String(keyBytes));
  if (k.length > 64) k = sha256(k);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const kb = i < k.length ? k[i] : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }
  const inner = new StreamingSha256();
  inner.update(ipad);
  for (const p of msgParts) inner.update(typeof p === 'string' ? utf8Encode(p) : p);
  return sha256(opad, inner.digest());
}

export function hkdfExtract(salt, ikm) {
  const s = salt && salt.length ? salt : new Uint8Array(32);
  return hmacSha256Sync(s, ikm);
}

export function hkdfExpand(prk, info, length = 32) {
  const infoBytes = typeof info === 'string' ? utf8Encode(info) : info;
  const blocks = Math.ceil(length / 32);
  const out = new Uint8Array(blocks * 32);
  let prev = new Uint8Array(0);
  for (let i = 1; i <= blocks; i++) {
    prev = hmacSha256Sync(prk, prev, infoBytes, new Uint8Array([i]));
    out.set(prev, (i - 1) * 32);
  }
  return out.subarray(0, length);
}

export async function pbkdf2Sha256(passwordStr, saltStr, iterations = 210_000) {
  const pw = utf8Encode(passwordStr.normalize('NFKC'));
  const salt = utf8Encode(saltStr);
  if (subtle) {
    const baseKey = await subtle.importKey('raw', pw, 'PBKDF2', false, ['deriveBits']);
    const bits = await subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      baseKey,
      256
    );
    return new Uint8Array(bits);
  }
  // Pure-JS fallback for plain-HTTP LAN contexts
  let k = pw.length > 64 ? sha256(pw) : pw;
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const kb = i < k.length ? k[i] : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }
  const prf = (msg) => sha256(opad, sha256(ipad, msg));
  const block1 = new Uint8Array(salt.length + 4);
  block1.set(salt, 0);
  block1[salt.length + 3] = 1;
  let u = prf(block1);
  const out = u.slice();
  for (let i = 1; i < iterations; i++) {
    u = prf(u);
    for (let j = 0; j < 32; j++) out[j] ^= u[j];
  }
  return out;
}

// ============================================================================
// 2. RFC 7748 X25519 Key Agreement (Universal Pure-JS BigInt over 2^255 - 19)
// ============================================================================

const P25519 = (1n << 255n) - 19n;
const A24 = 121665n;

function modP(n) {
  const r = n % P25519;
  return r < 0n ? r + P25519 : r;
}

function modPowP(base, exp) {
  let res = 1n;
  let b = modP(base);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % P25519;
    b = (b * b) % P25519;
    e >>= 1n;
  }
  return res;
}

function clampScalar(raw32) {
  const s = new Uint8Array(raw32);
  s[0] &= 248;
  s[31] &= 127;
  s[31] |= 64;
  let n = 0n;
  for (let i = 0; i < 32; i++) n |= BigInt(s[i]) << BigInt(8 * i);
  return n;
}

function decodeU25519(uBytes) {
  const b = new Uint8Array(uBytes);
  b[31] &= 127;
  let u = 0n;
  for (let i = 0; i < 32; i++) u |= BigInt(b[i]) << BigInt(8 * i);
  return modP(u);
}

function encodeU25519(n) {
  let v = modP(n);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function x25519ScalarMult(scalarBytes, uPointBytes) {
  if (scalarBytes.length !== 32 || uPointBytes.length !== 32) {
    throw new Error('X25519 requires 32-byte scalar and 32-byte point');
  }
  const k = clampScalar(scalarBytes);
  const x1 = decodeU25519(uPointBytes);
  let x2 = 1n, z2 = 0n;
  let x3 = x1, z3 = 1n;
  let swap = 0n;

  for (let t = 254n; t >= 0n; t--) {
    const kt = (k >> t) & 1n;
    swap ^= kt;
    if (swap) {
      [x2, x3] = [x3, x2];
      [z2, z3] = [z3, z2];
    }
    swap = kt;

    const A = modP(x2 + z2);
    const AA = modP(A * A);
    const B = modP(x2 - z2);
    const BB = modP(B * B);
    const E = modP(AA - BB);
    const C = modP(x3 + z3);
    const D = modP(x3 - z3);
    const DA = modP(D * A);
    const CB = modP(C * B);
    const dacbAdd = modP(DA + CB);
    const dacbSub = modP(DA - CB);
    x3 = modP(dacbAdd * dacbAdd);
    z3 = modP(x1 * modP(dacbSub * dacbSub));
    x2 = modP(AA * BB);
    z2 = modP(E * modP(AA + modP(A24 * E)));
  }

  if (swap) {
    [x2, x3] = [x3, x2];
    [z2, z3] = [z3, z2];
  }

  const res = modP(x2 * modPowP(z2, P25519 - 2n));
  return encodeU25519(res);
}

const X25519_BASEPOINT = (() => {
  const b = new Uint8Array(32);
  b[0] = 9;
  return b;
})();

export function x25519KeyPair(seed32 = randomBytes(32)) {
  const secretKey = new Uint8Array(seed32);
  const publicKey = x25519ScalarMult(secretKey, X25519_BASEPOINT);
  return { secretKey, publicKey };
}

export function x25519SharedSecret(secretKey, peerPublicKey) {
  const shared = x25519ScalarMult(secretKey, peerPublicKey);
  let nonZero = 0;
  for (let i = 0; i < 32; i++) nonZero |= shared[i];
  if (nonZero === 0) throw new Error('X25519 rejected low-order public key');
  return shared;
}

// ============================================================================
// 3. RFC 8439 ChaCha20-Poly1305 AEAD (High-Speed Pure-JS Universal AEAD)
// ============================================================================

function rotl32(v, c) {
  return ((v << c) | (v >>> (32 - c))) >>> 0;
}

function chacha20Block(keyWords, counter, nonceWords, outBytes) {
  let x0 = 0x61707865, x1 = 0x3320646e, x2 = 0x79622d32, x3 = 0x6b206574;
  let x4 = keyWords[0], x5 = keyWords[1], x6 = keyWords[2], x7 = keyWords[3];
  let x8 = keyWords[4], x9 = keyWords[5], x10 = keyWords[6], x11 = keyWords[7];
  let x12 = counter >>> 0, x13 = nonceWords[0], x14 = nonceWords[1], x15 = nonceWords[2];

  const i0 = x0, i1 = x1, i2 = x2, i3 = x3;
  const i4 = x4, i5 = x5, i6 = x6, i7 = x7;
  const i8 = x8, i9 = x9, i10 = x10, i11 = x11;
  const i12 = x12, i13 = x13, i14 = x14, i15 = x15;

  for (let r = 0; r < 10; r++) {
    // Column rounds
    x0 = (x0 + x4) >>> 0; x12 = rotl32(x12 ^ x0, 16);
    x8 = (x8 + x12) >>> 0; x4 = rotl32(x4 ^ x8, 12);
    x0 = (x0 + x4) >>> 0; x12 = rotl32(x12 ^ x0, 8);
    x8 = (x8 + x12) >>> 0; x4 = rotl32(x4 ^ x8, 7);

    x1 = (x1 + x5) >>> 0; x13 = rotl32(x13 ^ x1, 16);
    x9 = (x9 + x13) >>> 0; x5 = rotl32(x5 ^ x9, 12);
    x1 = (x1 + x5) >>> 0; x13 = rotl32(x13 ^ x1, 8);
    x9 = (x9 + x13) >>> 0; x5 = rotl32(x5 ^ x9, 7);

    x2 = (x2 + x6) >>> 0; x14 = rotl32(x14 ^ x2, 16);
    x10 = (x10 + x14) >>> 0; x6 = rotl32(x6 ^ x10, 12);
    x2 = (x2 + x6) >>> 0; x14 = rotl32(x14 ^ x2, 8);
    x10 = (x10 + x14) >>> 0; x6 = rotl32(x6 ^ x10, 7);

    x3 = (x3 + x7) >>> 0; x15 = rotl32(x15 ^ x3, 16);
    x11 = (x11 + x15) >>> 0; x7 = rotl32(x7 ^ x11, 12);
    x3 = (x3 + x7) >>> 0; x15 = rotl32(x15 ^ x3, 8);
    x11 = (x11 + x15) >>> 0; x7 = rotl32(x7 ^ x11, 7);

    // Diagonal rounds
    x0 = (x0 + x5) >>> 0; x15 = rotl32(x15 ^ x0, 16);
    x10 = (x10 + x15) >>> 0; x5 = rotl32(x5 ^ x10, 12);
    x0 = (x0 + x5) >>> 0; x15 = rotl32(x15 ^ x0, 8);
    x10 = (x10 + x15) >>> 0; x5 = rotl32(x5 ^ x10, 7);

    x1 = (x1 + x6) >>> 0; x12 = rotl32(x12 ^ x1, 16);
    x11 = (x11 + x12) >>> 0; x6 = rotl32(x6 ^ x11, 12);
    x1 = (x1 + x6) >>> 0; x12 = rotl32(x12 ^ x1, 8);
    x11 = (x11 + x12) >>> 0; x6 = rotl32(x6 ^ x11, 7);

    x2 = (x2 + x7) >>> 0; x13 = rotl32(x13 ^ x2, 16);
    x8 = (x8 + x13) >>> 0; x7 = rotl32(x7 ^ x8, 12);
    x2 = (x2 + x7) >>> 0; x13 = rotl32(x13 ^ x2, 8);
    x8 = (x8 + x13) >>> 0; x7 = rotl32(x7 ^ x8, 7);

    x3 = (x3 + x4) >>> 0; x14 = rotl32(x14 ^ x3, 16);
    x9 = (x9 + x14) >>> 0; x4 = rotl32(x4 ^ x9, 12);
    x3 = (x3 + x4) >>> 0; x14 = rotl32(x14 ^ x3, 8);
    x9 = (x9 + x14) >>> 0; x4 = rotl32(x4 ^ x9, 7);
  }

  const dv = new DataView(outBytes.buffer, outBytes.byteOffset, 64);
  dv.setUint32(0, (x0 + i0) >>> 0, true);
  dv.setUint32(4, (x1 + i1) >>> 0, true);
  dv.setUint32(8, (x2 + i2) >>> 0, true);
  dv.setUint32(12, (x3 + i3) >>> 0, true);
  dv.setUint32(16, (x4 + i4) >>> 0, true);
  dv.setUint32(20, (x5 + i5) >>> 0, true);
  dv.setUint32(24, (x6 + i6) >>> 0, true);
  dv.setUint32(28, (x7 + i7) >>> 0, true);
  dv.setUint32(32, (x8 + i8) >>> 0, true);
  dv.setUint32(36, (x9 + i9) >>> 0, true);
  dv.setUint32(40, (x10 + i10) >>> 0, true);
  dv.setUint32(44, (x11 + i11) >>> 0, true);
  dv.setUint32(48, (x12 + i12) >>> 0, true);
  dv.setUint32(52, (x13 + i13) >>> 0, true);
  dv.setUint32(56, (x14 + i14) >>> 0, true);
  dv.setUint32(60, (x15 + i15) >>> 0, true);
}

function readKeyWords(key32) {
  const dv = new DataView(key32.buffer, key32.byteOffset, 32);
  const w = new Uint32Array(8);
  for (let i = 0; i < 8; i++) w[i] = dv.getUint32(i * 4, true);
  return w;
}

function readNonceWords(nonce12) {
  const dv = new DataView(nonce12.buffer, nonce12.byteOffset, 12);
  return new Uint32Array([
    dv.getUint32(0, true),
    dv.getUint32(4, true),
    dv.getUint32(8, true),
  ]);
}

function chacha20Xor(keyWords, startCounter, nonceWords, input) {
  const out = new Uint8Array(input.length);
  const ks = new Uint8Array(64);
  let ctr = startCounter >>> 0;
  let off = 0;
  while (off < input.length) {
    chacha20Block(keyWords, ctr++, nonceWords, ks);
    const take = Math.min(64, input.length - off);
    for (let i = 0; i < take; i++) {
      out[off + i] = input[off + i] ^ ks[i];
    }
    off += take;
  }
  return out;
}

const POLY_P = (1n << 130n) - 5n;
const MASK_128 = (1n << 128n) - 1n;

function bytesToLeBigInt(bytes) {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    n = (n << 8n) | BigInt(bytes[i]);
  }
  return n;
}

function poly1305Mac(otk32, aad, ciphertext) {
  const rBytes = otk32.slice(0, 16);
  rBytes[3] &= 15; rBytes[7] &= 15; rBytes[11] &= 15; rBytes[15] &= 15;
  rBytes[4] &= 252; rBytes[8] &= 252; rBytes[12] &= 252;
  const r = bytesToLeBigInt(rBytes);
  const s = bytesToLeBigInt(otk32.subarray(16, 32));

  let acc = 0n;
  const feedPadded = (buf) => {
    let off = 0;
    while (off + 16 <= buf.length) {
      const n = bytesToLeBigInt(buf.subarray(off, off + 16)) | (1n << 128n);
      acc = ((acc + n) * r) % POLY_P;
      off += 16;
    }
    if (off < buf.length) {
      const block = new Uint8Array(16);
      block.set(buf.subarray(off), 0);
      const n = bytesToLeBigInt(block) | (1n << 128n);
      acc = ((acc + n) * r) % POLY_P;
    }
  };

  feedPadded(aad);
  feedPadded(ciphertext);

  const lens = new Uint8Array(16);
  const dv = new DataView(lens.buffer);
  dv.setUint32(0, aad.length >>> 0, true);
  dv.setUint32(4, Math.floor(aad.length / 0x100000000), true);
  dv.setUint32(8, ciphertext.length >>> 0, true);
  dv.setUint32(12, Math.floor(ciphertext.length / 0x100000000), true);
  feedPadded(lens);

  let tagInt = (acc + s) & MASK_128;
  const tag = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    tag[i] = Number(tagInt & 0xffn);
    tagInt >>= 8n;
  }
  return tag;
}

export function chacha20Poly1305Seal(key32, nonce12, plaintext, aad = new Uint8Array(0)) {
  const kw = readKeyWords(key32);
  const nw = readNonceWords(nonce12);
  const block0 = new Uint8Array(64);
  chacha20Block(kw, 0, nw, block0);
  const ct = chacha20Xor(kw, 1, nw, plaintext);
  const tag = poly1305Mac(block0.subarray(0, 32), aad, ct);
  return concatBytes(ct, tag);
}

export function chacha20Poly1305Open(key32, nonce12, sealed, aad = new Uint8Array(0)) {
  if (sealed.length < TAG_BYTES) throw new Error('AEAD ciphertext too short');
  const ct = sealed.subarray(0, sealed.length - TAG_BYTES);
  const gotTag = sealed.subarray(sealed.length - TAG_BYTES);
  const kw = readKeyWords(key32);
  const nw = readNonceWords(nonce12);
  const block0 = new Uint8Array(64);
  chacha20Block(kw, 0, nw, block0);
  const expTag = poly1305Mac(block0.subarray(0, 32), aad, ct);
  if (!constantTimeEqualBytes(gotTag, expTag)) {
    throw new Error('AEAD authentication failed');
  }
  return chacha20Xor(kw, 1, nw, ct);
}

// ============================================================================
// 4. Zero-Knowledge LAN Radar Sealed Invites (X25519 + ChaCha20-Poly1305 Box)
// ============================================================================

export function sealRadarInvite(recipientRadarPkB64, inviteObj) {
  const recipientPk = fromBase64Url(recipientRadarPkB64);
  const eph = x25519KeyPair();
  const shared = x25519SharedSecret(eph.secretKey, recipientPk);
  const prk = hkdfExtract(eph.publicKey, shared);
  const key = hkdfExpand(prk, 'Tether/radar-invite/v2', 32);
  const nonce = randomBytes(12);
  const aad = utf8Encode('Tether/radar-invite/v2');
  const ct = chacha20Poly1305Seal(key, nonce, utf8Encode(JSON.stringify(inviteObj)), aad);
  return {
    epk: toBase64Url(eph.publicKey),
    n: toBase64Url(nonce),
    ct: toBase64Url(ct),
  };
}

export function openRadarInvite(myRadarSkBytes, sealedObj) {
  const epk = fromBase64Url(sealedObj.epk);
  const nonce = fromBase64Url(sealedObj.n);
  const ct = fromBase64Url(sealedObj.ct);
  const shared = x25519SharedSecret(myRadarSkBytes, epk);
  const prk = hkdfExtract(epk, shared);
  const key = hkdfExpand(prk, 'Tether/radar-invite/v2', 32);
  const aad = utf8Encode('Tether/radar-invite/v2');
  const pt = chacha20Poly1305Open(key, nonce, ct, aad);
  return JSON.parse(utf8Decode(pt));
}

// ============================================================================
// 5. WebRTC SDP DTLS Fingerprint Binding & Room Password Challenge-Response
// ============================================================================

export function extractSdpFingerprints(sdp) {
  const found = new Set();
  for (const line of String(sdp || '').split(/\r?\n/)) {
    const m = /^a=fingerprint:(\S+)\s+([0-9A-Fa-f:]+)\s*$/.exec(line.trim());
    if (m) found.add(`${m[1].toLowerCase()} ${m[2].toUpperCase()}`);
  }
  return [...found].sort().join(',');
}

export function signSdpFingerprint(roomKeyBytes, kind, fromId, toId, sdp) {
  const fp = extractSdpFingerprints(sdp);
  if (!fp || !roomKeyBytes) return null;
  const msg = `Tether/sdp-mac/v2|${kind}|${fromId}|${toId}|${fp}`;
  return toBase64Url(hmacSha256Sync(roomKeyBytes, msg));
}

export function verifySdpFingerprint(roomKeyBytes, kind, fromId, toId, sdp, macB64) {
  if (!roomKeyBytes || typeof macB64 !== 'string') return false;
  const expected = signSdpFingerprint(roomKeyBytes, kind, fromId, toId, sdp);
  return expected !== null && constantTimeEqualStr(expected, macB64);
}

export async function deriveRoomPasswordVerifier(password, roomId) {
  const key = await pbkdf2Sha256(password, `Tether/room-pw/v2|${roomId}`, 210_000);
  return toBase64Url(key);
}

export function buildPasswordProof(verifierB64, challengeNonce, guestPeerId) {
  const vBytes = fromBase64Url(verifierB64);
  return toBase64Url(hmacSha256Sync(vBytes, `Tether/pw-proof/v2|${challengeNonce}|${guestPeerId}`));
}

export function verifyPasswordProof(verifierB64, challengeNonce, guestPeerId, proofB64) {
  if (typeof proofB64 !== 'string') return false;
  return constantTimeEqualStr(buildPasswordProof(verifierB64, challengeNonce, guestPeerId), proofB64);
}

// ============================================================================
// 6. Directional Sealed Frame Cipher ("TH03" Header + Monotonic Sequence)
// ============================================================================

function writeHeader(type, seq, offset, payloadLen) {
  const hdr = new Uint8Array(HEADER_BYTES);
  hdr.set(FRAME_MAGIC, 0);
  hdr[4] = type & 0xff;
  const dv = new DataView(hdr.buffer);
  dv.setUint32(5, seq >>> 0, false);
  dv.setUint32(9, Math.floor(offset / 0x100000000) >>> 0, false);
  dv.setUint32(13, offset >>> 0, false);
  dv.setUint32(17, payloadLen >>> 0, false);
  return hdr;
}

function parseHeader(bytes) {
  if (bytes.length < HEADER_BYTES + TAG_BYTES) throw new Error('Frame truncated');
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== FRAME_MAGIC[i]) throw new Error('Bad frame magic');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = bytes[4];
  const seq = dv.getUint32(5, false);
  const hi = dv.getUint32(9, false);
  const lo = dv.getUint32(13, false);
  const offset = hi * 0x100000000 + lo;
  const payloadLen = dv.getUint32(17, false);
  if (payloadLen > MAX_FRAME_PAYLOAD || bytes.length !== HEADER_BYTES + payloadLen + TAG_BYTES) {
    throw new Error('Invalid frame length');
  }
  return { type, seq, offset, payloadLen };
}

function seqToNonce(seq) {
  const nonce = new Uint8Array(12);
  const dv = new DataView(nonce.buffer);
  dv.setUint32(8, seq >>> 0, false);
  return nonce;
}

export class SealedChannel {
  #suite;
  #sendRawKey;
  #recvRawKey;
  #sendWebKey = null;
  #recvWebKey = null;
  #sendSeq = 0;
  #recvSeq = 0;

  constructor(suite, sendKey32, recvKey32) {
    this.#suite = suite;
    this.#sendRawKey = sendKey32;
    this.#recvRawKey = recvKey32;
  }

  get suite() {
    return this.#suite;
  }

  async init() {
    if (this.#suite === 'aes-256-gcm' && subtle) {
      this.#sendWebKey = await subtle.importKey('raw', this.#sendRawKey, 'AES-GCM', false, ['encrypt']);
      this.#recvWebKey = await subtle.importKey('raw', this.#recvRawKey, 'AES-GCM', false, ['decrypt']);
    } else {
      this.#suite = 'chacha20-poly1305';
    }
    return this;
  }

  async seal(type, offset, payloadBytes) {
    const payload = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
    if (payload.length > MAX_FRAME_PAYLOAD) throw new Error('Payload exceeds max frame size');
    if (this.#sendSeq >= 0xffffffff) throw new Error('Frame sequence exhausted');
    const seq = this.#sendSeq++;
    const hdr = writeHeader(type, seq, offset, payload.length);
    const nonce = seqToNonce(seq);

    let ctAndTag;
    if (this.#sendWebKey) {
      const buf = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: hdr }, this.#sendWebKey, payload);
      ctAndTag = new Uint8Array(buf);
    } else {
      ctAndTag = chacha20Poly1305Seal(this.#sendRawKey, nonce, payload, hdr);
    }
    return concatBytes(hdr, ctAndTag);
  }

  async open(frameBuf) {
    const bytes = frameBuf instanceof Uint8Array ? frameBuf : new Uint8Array(frameBuf);
    const { type, seq, offset } = parseHeader(bytes);
    if (seq !== this.#recvSeq) {
      throw new Error(`Out-of-order or replayed frame (expected ${this.#recvSeq}, got ${seq})`);
    }

    const hdr = bytes.subarray(0, HEADER_BYTES);
    const body = bytes.subarray(HEADER_BYTES);
    const nonce = seqToNonce(seq);

    let plaintext;
    if (this.#recvWebKey) {
      const buf = await subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: hdr }, this.#recvWebKey, body);
      plaintext = new Uint8Array(buf);
    } else {
      plaintext = chacha20Poly1305Open(this.#recvRawKey, nonce, body, hdr);
    }
    // Advance receive sequence ONLY after AEAD authentication succeeds.
    this.#recvSeq++;
    return { type, seq, offset, payload: plaintext };
  }
}

// ============================================================================
// 7. Per-Peer Post-Quantum Hybrid Handshake (X-Wing: ML-KEM-768 + X25519 + Room Key)
// ============================================================================

export class PeerLinkHandshake {
  #initiator;
  #localId;
  #remoteId;
  #roomKey;
  #myPair = null;
  #iNonce = null;
  #rNonce = null;
  #iPk = null;
  #rCt = null;
  #localSupportsAes = Boolean(subtle);
  #chosenSuite = 'chacha20-poly1305';
  #prk = null;
  #confirmKey = null;
  #transcriptHash = null;
  #controlChannel = null;
  #shortSas = '';

  constructor({ initiator, localId, remoteId, roomKeyBytes }) {
    this.#initiator = Boolean(initiator);
    this.#localId = localId;
    this.#remoteId = remoteId;
    this.#roomKey = roomKeyBytes ? new Uint8Array(roomKeyBytes) : null;
  }

  get ready() {
    return this.#controlChannel !== null;
  }

  get verifiedByRoomKey() {
    return this.#roomKey !== null;
  }

  get suite() {
    return this.#chosenSuite;
  }

  get kem() {
    return 'X-Wing (ML-KEM-768 + X25519)';
  }

  get sasCode() {
    return this.#shortSas;
  }

  get control() {
    return this.#controlChannel;
  }

  createHello() {
    if (!this.#initiator) throw new Error('Only initiator creates hello');
    this.#myPair = xwingKeyGen(x25519KeyPair);
    this.#iNonce = randomBytes(16);
    this.#iPk = this.#myPair.publicKey;
    return {
      t: 'th-hello',
      v: PROTO_VERSION,
      n: toBase64Url(this.#iNonce),
      pk: toBase64Url(this.#iPk),
      aes: this.#localSupportsAes,
    };
  }

  async acceptHello(msg) {
    if (this.#initiator) throw new Error('Initiator cannot accept hello');
    if (!msg || msg.v !== PROTO_VERSION) throw new Error('Unsupported protocol version');
    this.#iNonce = fromBase64Url(msg.n);
    this.#iPk = fromBase64Url(msg.pk);
    if (this.#iNonce.length !== 16 || this.#iPk.length !== XWING_PK_BYTES) {
      throw new Error('Malformed post-quantum hello');
    }

    this.#rNonce = randomBytes(16);
    this.#chosenSuite = (this.#localSupportsAes && msg.aes === true) ? 'aes-256-gcm' : 'chacha20-poly1305';

    const { ciphertext, sharedSecret } = xwingEncapsulate(x25519KeyPair, x25519SharedSecret, this.#iPk);
    this.#rCt = ciphertext;
    await this.#deriveKeys(sharedSecret);

    return {
      t: 'th-accept',
      v: PROTO_VERSION,
      n: toBase64Url(this.#rNonce),
      ct: toBase64Url(this.#rCt),
      suite: this.#chosenSuite,
      tag: this.confirmTag('responder'),
    };
  }

  async acceptAccept(msg) {
    if (!this.#initiator) throw new Error('Responder cannot accept accept');
    if (!msg || msg.v !== PROTO_VERSION) throw new Error('Unsupported protocol version');
    this.#rNonce = fromBase64Url(msg.n);
    this.#rCt = fromBase64Url(msg.ct);
    if (this.#rNonce.length !== 16 || this.#rCt.length !== XWING_CT_BYTES) {
      throw new Error('Malformed post-quantum accept');
    }

    this.#chosenSuite = (msg.suite === 'aes-256-gcm' && this.#localSupportsAes)
      ? 'aes-256-gcm'
      : 'chacha20-poly1305';

    const sharedSecret = xwingDecapsulate(x25519SharedSecret, this.#myPair.secretKey, this.#rCt);
    await this.#deriveKeys(sharedSecret);

    if (!this.verifyConfirm(msg.tag, 'responder')) {
      this.#controlChannel = null;
      throw new Error('Responder key confirmation failed (room key mismatch or MITM)');
    }
    return {
      t: 'th-confirm',
      tag: this.confirmTag('initiator'),
    };
  }

  verifyInitiatorConfirm(msg) {
    if (!msg || !this.verifyConfirm(msg.tag, 'initiator')) {
      this.#controlChannel = null;
      throw new Error('Initiator key confirmation failed (room key mismatch or MITM)');
    }
    return true;
  }

  confirmTag(role) {
    const mac = hmacSha256Sync(this.#confirmKey, `Tether/confirm/v3/${role}|`, this.#transcriptHash);
    return toBase64Url(mac);
  }

  verifyConfirm(tagB64, role) {
    if (typeof tagB64 !== 'string') return false;
    return constantTimeEqualStr(tagB64, this.confirmTag(role));
  }

  async deriveTransferChannel(xferId, role) {
    if (!this.#prk) throw new Error('Handshake not completed');
    const base = hkdfExpand(this.#prk, `Tether/xfer/v3|${xferId}`, 32);
    const s2r = hkdfExpand(base, 's2r', 32);
    const r2s = hkdfExpand(base, 'r2s', 32);
    const ch = role === 'sender'
      ? new SealedChannel(this.#chosenSuite, s2r, r2s)
      : new SealedChannel(this.#chosenSuite, r2s, s2r);
    return ch.init();
  }

  async #deriveKeys(sharedSecret) {
    const initId = this.#initiator ? this.#localId : this.#remoteId;
    const respId = this.#initiator ? this.#remoteId : this.#localId;
    const mode = this.#roomKey ? 'authenticated' : 'unverified';
    const transcript = [
      'Tether/link/v3/xwing',
      mode,
      this.#chosenSuite,
      initId,
      respId,
      toBase64Url(this.#iNonce),
      toBase64Url(this.#rNonce),
      toBase64Url(sha256(this.#iPk)),
      toBase64Url(sha256(this.#rCt)),
    ].join('|');

    this.#transcriptHash = sha256(transcript);
    const ikm = this.#roomKey ? concatBytes(sharedSecret, this.#roomKey) : sharedSecret;
    this.#prk = hkdfExtract(this.#transcriptHash, ikm);
    const i2r = hkdfExpand(this.#prk, 'ctl-i2r', 32);
    const r2i = hkdfExpand(this.#prk, 'ctl-r2i', 32);
    this.#confirmKey = hkdfExpand(this.#prk, 'confirm-key', 32);
    const sasBytes = hkdfExpand(this.#prk, 'sas-fingerprint', 4);
    const sasNum = ((sasBytes[0] << 16) | (sasBytes[1] << 8) | sasBytes[2]) % 1_000_000;
    this.#shortSas = String(sasNum).padStart(6, '0');

    const ctl = this.#initiator
      ? new SealedChannel(this.#chosenSuite, i2r, r2i)
      : new SealedChannel(this.#chosenSuite, r2i, i2r);
    this.#controlChannel = await ctl.init();
  }
}
