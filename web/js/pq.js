// Tether Post-Quantum Cryptographic Engine (Zero-Dependency Pure JS)
// - FIPS 202 Keccak-f[1600]: SHA3-256, SHA3-512, SHAKE128, SHAKE256
// - FIPS 203 ML-KEM-768 (Module-Lattice-Based Key-Encapsulation Mechanism)
// - X-Wing Hybrid Post-Quantum KEM (ML-KEM-768 + X25519, draft-connolly-cfrg-xwing-kem)
// Works identically on HTTPS, localhost, AND plain-HTTP LAN without crypto.subtle!

const Q = 3329;
const N = 256;
const K = 3;

export const MLKEM768_EK_BYTES = 1184;
export const MLKEM768_DK_BYTES = 2400;
export const MLKEM768_CT_BYTES = 1088;
export const XWING_PK_BYTES = MLKEM768_EK_BYTES + 32; // 1216
export const XWING_CT_BYTES = MLKEM768_CT_BYTES + 32; // 1120

// ============================================================================
// 1. FIPS 202 Keccak-f[1600] (32-bit split lanes — fast across all JS engines)
// ============================================================================

const RC_LO = new Uint32Array([
  0x00000001, 0x00008082, 0x0000808a, 0x80008000, 0x0000808b, 0x80000001,
  0x80008081, 0x00008009, 0x0000008a, 0x00000088, 0x80008009, 0x8000000a,
  0x8000808b, 0x0000008b, 0x00008089, 0x00008003, 0x00008002, 0x00000080,
  0x0000800a, 0x8000000a, 0x80008081, 0x00008080, 0x80000001, 0x80008008,
]);
const RC_HI = new Uint32Array([
  0x00000000, 0x00000000, 0x80000000, 0x80000000, 0x00000000, 0x00000000,
  0x80000000, 0x80000000, 0x00000000, 0x00000000, 0x00000000, 0x00000000,
  0x00000000, 0x80000000, 0x80000000, 0x80000000, 0x80000000, 0x80000000,
  0x00000000, 0x80000000, 0x80000000, 0x80000000, 0x00000000, 0x80000000,
]);

const RHO_ROT = new Uint8Array([
   0,  1, 62, 28, 27,
  36, 44,  6, 55, 20,
   3, 10, 43, 25, 39,
  41, 45, 15, 21,  8,
  18,  2, 61, 56, 14,
]);

const PI_IDX = new Uint8Array([
   0, 10, 20,  5, 15,
  16,  1, 11, 21,  6,
   7, 17,  2, 12, 22,
  23,  8, 18,  3, 13,
  14, 24,  9, 19,  4,
]);

const cLo = new Uint32Array(5);
const cHi = new Uint32Array(5);
const bLo = new Uint32Array(25);
const bHi = new Uint32Array(25);

function keccakF1600(sLo, sHi) {
  for (let r = 0; r < 24; r++) {
    // Theta
    for (let x = 0; x < 5; x++) {
      cLo[x] = sLo[x] ^ sLo[x + 5] ^ sLo[x + 10] ^ sLo[x + 15] ^ sLo[x + 20];
      cHi[x] = sHi[x] ^ sHi[x + 5] ^ sHi[x + 10] ^ sHi[x + 15] ^ sHi[x + 20];
    }
    for (let x = 0; x < 5; x++) {
      const xm1 = (x + 4) % 5;
      const xp1 = (x + 1) % 5;
      const dLo = cLo[xm1] ^ ((cLo[xp1] << 1) | (cHi[xp1] >>> 31));
      const dHi = cHi[xm1] ^ ((cHi[xp1] << 1) | (cLo[xp1] >>> 31));
      for (let y = 0; y < 25; y += 5) {
        sLo[x + y] ^= dLo;
        sHi[x + y] ^= dHi;
      }
    }

    // Rho & Pi
    for (let i = 0; i < 25; i++) {
      const rot = RHO_ROT[i];
      const dst = PI_IDX[i];
      const lo = sLo[i];
      const hi = sHi[i];
      if (rot === 0) {
        bLo[dst] = lo;
        bHi[dst] = hi;
      } else if (rot < 32) {
        bLo[dst] = (lo << rot) | (hi >>> (32 - rot));
        bHi[dst] = (hi << rot) | (lo >>> (32 - rot));
      } else if (rot === 32) {
        bLo[dst] = hi;
        bHi[dst] = lo;
      } else {
        const s = rot - 32;
        bLo[dst] = (hi << s) | (lo >>> (32 - s));
        bHi[dst] = (lo << s) | (hi >>> (32 - s));
      }
    }

    // Chi
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) {
        const i0 = y + x;
        const i1 = y + ((x + 1) % 5);
        const i2 = y + ((x + 2) % 5);
        sLo[i0] = bLo[i0] ^ (~bLo[i1] & bLo[i2]);
        sHi[i0] = bHi[i0] ^ (~bHi[i1] & bHi[i2]);
      }
    }

    // Iota
    sLo[0] ^= RC_LO[r];
    sHi[0] ^= RC_HI[r];
  }
}

class KeccakSponge {
  constructor(rateBytes, domainByte) {
    this.rate = rateBytes;
    this.domain = domainByte;
    this.sLo = new Uint32Array(25);
    this.sHi = new Uint32Array(25);
    this.buf = new Uint8Array(rateBytes);
    this.pos = 0;
    this.squeezing = false;
    this.sqPos = rateBytes;
  }

  #xorBlock(block) {
    const lanes = this.rate >>> 3;
    for (let i = 0; i < lanes; i++) {
      const o = i << 3;
      const lo = (block[o] | (block[o + 1] << 8) | (block[o + 2] << 16) | (block[o + 3] << 24)) >>> 0;
      const hi = (block[o + 4] | (block[o + 5] << 8) | (block[o + 6] << 16) | (block[o + 7] << 24)) >>> 0;
      this.sLo[i] ^= lo;
      this.sHi[i] ^= hi;
    }
    keccakF1600(this.sLo, this.sHi);
  }

  absorb(bytes) {
    let off = 0;
    while (off < bytes.length) {
      const take = Math.min(this.rate - this.pos, bytes.length - off);
      this.buf.set(bytes.subarray(off, off + take), this.pos);
      this.pos += take;
      off += take;
      if (this.pos === this.rate) {
        this.#xorBlock(this.buf);
        this.pos = 0;
      }
    }
    return this;
  }

  #finalizeAbsorb() {
    if (this.squeezing) return;
    this.squeezing = true;
    this.buf.fill(0, this.pos);
    this.buf[this.pos] ^= this.domain;
    this.buf[this.rate - 1] ^= 0x80;
    this.#xorBlock(this.buf);
    this.sqPos = 0;
    this.#extractBlock();
  }

  #extractBlock() {
    const lanes = this.rate >>> 3;
    for (let i = 0; i < lanes; i++) {
      const o = i << 3;
      const lo = this.sLo[i];
      const hi = this.sHi[i];
      this.buf[o] = lo & 0xff;
      this.buf[o + 1] = (lo >>> 8) & 0xff;
      this.buf[o + 2] = (lo >>> 16) & 0xff;
      this.buf[o + 3] = (lo >>> 24) & 0xff;
      this.buf[o + 4] = hi & 0xff;
      this.buf[o + 5] = (hi >>> 8) & 0xff;
      this.buf[o + 6] = (hi >>> 16) & 0xff;
      this.buf[o + 7] = (hi >>> 24) & 0xff;
    }
  }

  squeeze(outLen) {
    this.#finalizeAbsorb();
    const out = new Uint8Array(outLen);
    let off = 0;
    while (off < outLen) {
      if (this.sqPos === this.rate) {
        keccakF1600(this.sLo, this.sHi);
        this.#extractBlock();
        this.sqPos = 0;
      }
      const take = Math.min(this.rate - this.sqPos, outLen - off);
      out.set(this.buf.subarray(this.sqPos, this.sqPos + take), off);
      this.sqPos += take;
      off += take;
    }
    return out;
  }
}

export function sha3_256(...parts) {
  const sp = new KeccakSponge(136, 0x06);
  for (const p of parts) sp.absorb(p);
  return sp.squeeze(32);
}

export function sha3_512(...parts) {
  const sp = new KeccakSponge(72, 0x06);
  for (const p of parts) sp.absorb(p);
  return sp.squeeze(64);
}

export function shake128(outLen, ...parts) {
  const sp = new KeccakSponge(168, 0x1f);
  for (const p of parts) sp.absorb(p);
  return sp.squeeze(outLen);
}

export function shake256(outLen, ...parts) {
  const sp = new KeccakSponge(136, 0x1f);
  for (const p of parts) sp.absorb(p);
  return sp.squeeze(outLen);
}

// ============================================================================
// 2. FIPS 203 ML-KEM-768 Polynomial & NTT Arithmetic over Z_3329[X]/(X^256+1)
// ============================================================================

function bitRev7(x) {
  let r = 0;
  for (let i = 0; i < 7; i++) {
    r = (r << 1) | ((x >>> i) & 1);
  }
  return r;
}

function modPowQ(base, exp) {
  let res = 1;
  let b = base % Q;
  let e = exp;
  while (e > 0) {
    if (e & 1) res = (res * b) % Q;
    b = (b * b) % Q;
    e >>>= 1;
  }
  return res;
}

const ZETAS = new Int32Array(128);
const GAMMAS = new Int32Array(128);
for (let i = 0; i < 128; i++) {
  const br = bitRev7(i);
  ZETAS[i] = modPowQ(17, br);
  GAMMAS[i] = modPowQ(17, 2 * br + 1);
}

function modQ(x) {
  const r = x % Q;
  return r < 0 ? r + Q : r;
}

function ntt(poly) {
  const f = new Int32Array(poly);
  let i = 1;
  for (let len = 128; len >= 2; len >>>= 1) {
    for (let start = 0; start < 256; start += len << 1) {
      const zeta = ZETAS[i++];
      for (let j = start; j < start + len; j++) {
        const t = (zeta * f[j + len]) % Q;
        const a = f[j];
        let sub = a - t;
        if (sub < 0) sub += Q;
        let add = a + t;
        if (add >= Q) add -= Q;
        f[j + len] = sub;
        f[j] = add;
      }
    }
  }
  return f;
}

function invNtt(poly) {
  const f = new Int32Array(poly);
  let i = 127;
  for (let len = 2; len <= 128; len <<= 1) {
    for (let start = 0; start < 256; start += len << 1) {
      const zeta = ZETAS[i--];
      for (let j = start; j < start + len; j++) {
        const t = f[j];
        const b = f[j + len];
        let add = t + b;
        if (add >= Q) add -= Q;
        let diff = b - t;
        if (diff < 0) diff += Q;
        f[j] = add;
        f[j + len] = (zeta * diff) % Q;
      }
    }
  }
  // Multiply by 128^-1 mod 3329 = 3303
  for (let j = 0; j < 256; j++) {
    f[j] = (f[j] * 3303) % Q;
  }
  return f;
}

function multiplyNtts(f, g) {
  const h = new Int32Array(N);
  for (let i = 0; i < 128; i++) {
    const a0 = f[2 * i];
    const a1 = f[2 * i + 1];
    const b0 = g[2 * i];
    const b1 = g[2 * i + 1];
    const gamma = GAMMAS[i];
    h[2 * i] = (a0 * b0 + ((a1 * b1) % Q) * gamma) % Q;
    h[2 * i + 1] = (a0 * b1 + a1 * b0) % Q;
  }
  return h;
}

function polyAdd(a, b) {
  const out = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    let s = a[i] + b[i];
    if (s >= Q) s -= Q;
    out[i] = s;
  }
  return out;
}

function polySub(a, b) {
  const out = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    let d = a[i] - b[i];
    if (d < 0) d += Q;
    out[i] = d;
  }
  return out;
}

function sampleNtt(rho, j, i) {
  const sp = new KeccakSponge(168, 0x1f);
  sp.absorb(rho);
  sp.absorb(new Uint8Array([j, i]));
  const a = new Int32Array(N);
  let idx = 0;
  while (idx < N) {
    const buf = sp.squeeze(168);
    for (let p = 0; p + 2 < buf.length && idx < N; p += 3) {
      const d1 = buf[p] | ((buf[p + 1] & 0x0f) << 8);
      const d2 = (buf[p + 1] >>> 4) | (buf[p + 2] << 4);
      if (d1 < Q) a[idx++] = d1;
      if (d2 < Q && idx < N) a[idx++] = d2;
    }
  }
  return a;
}

function samplePolyCbd2(bytes128) {
  const f = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    const byte = bytes128[i >>> 1];
    const nib = (i & 1) === 0 ? (byte & 0x0f) : (byte >>> 4);
    const x = (nib & 1) + ((nib >>> 1) & 1);
    const y = ((nib >>> 2) & 1) + ((nib >>> 3) & 1);
    f[i] = modQ(x - y);
  }
  return f;
}

function prf2(sigma, nonce) {
  return shake256(128, sigma, new Uint8Array([nonce]));
}

function compress(x, d) {
  const mask = (1 << d) - 1;
  // Exact round((2^d / 3329) * x) mod 2^d using integer math
  return (((x * (1 << (d + 1)) + Q) / (2 * Q)) | 0) & mask;
}

function decompress(y, d) {
  return ((y * Q) + (1 << (d - 1))) >>> d;
}

function byteEncode(poly, d) {
  const out = new Uint8Array(32 * d);
  let bitPos = 0;
  for (let i = 0; i < N; i++) {
    let val = poly[i];
    for (let b = 0; b < d; b++) {
      if ((val >>> b) & 1) {
        out[bitPos >>> 3] |= 1 << (bitPos & 7);
      }
      bitPos++;
    }
  }
  return out;
}

function byteDecode(bytes, d) {
  const poly = new Int32Array(N);
  const m = d < 12 ? (1 << d) : Q;
  let bitPos = 0;
  for (let i = 0; i < N; i++) {
    let val = 0;
    for (let b = 0; b < d; b++) {
      const bit = (bytes[bitPos >>> 3] >>> (bitPos & 7)) & 1;
      val |= bit << b;
      bitPos++;
    }
    poly[i] = val % m;
  }
  return poly;
}

function concatBytes(...arrs) {
  let len = 0;
  for (const a of arrs) len += a.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function randomBytes(len) {
  const out = new Uint8Array(len);
  globalThis.crypto.getRandomValues(out);
  return out;
}

// ============================================================================
// 3. FIPS 203 K-PKE & ML-KEM-768 Algorithms
// ============================================================================

function kpkeKeyGen(dSeed32) {
  // FIPS 203 Algorithm 13: (rho, sigma) = G(d || k)
  const expanded = sha3_512(dSeed32, new Uint8Array([K]));
  const rho = expanded.subarray(0, 32);
  const sigma = expanded.subarray(32, 64);

  let nonce = 0;
  const sHat = [];
  for (let i = 0; i < K; i++) sHat.push(ntt(samplePolyCbd2(prf2(sigma, nonce++))));
  const eHat = [];
  for (let i = 0; i < K; i++) eHat.push(ntt(samplePolyCbd2(prf2(sigma, nonce++))));

  const tHat = [];
  for (let i = 0; i < K; i++) {
    let acc = eHat[i];
    for (let j = 0; j < K; j++) {
      const aij = sampleNtt(rho, j, i);
      acc = polyAdd(acc, multiplyNtts(aij, sHat[j]));
    }
    tHat.push(acc);
  }

  const ekPke = concatBytes(
    byteEncode(tHat[0], 12),
    byteEncode(tHat[1], 12),
    byteEncode(tHat[2], 12),
    rho
  );
  const dkPke = concatBytes(
    byteEncode(sHat[0], 12),
    byteEncode(sHat[1], 12),
    byteEncode(sHat[2], 12)
  );
  return { ekPke, dkPke };
}

function kpkeEncrypt(ekPke, m32, r32) {
  const tHat = [
    byteDecode(ekPke.subarray(0, 384), 12),
    byteDecode(ekPke.subarray(384, 768), 12),
    byteDecode(ekPke.subarray(768, 1152), 12),
  ];
  const rho = ekPke.subarray(1152, 1184);

  let nonce = 0;
  const yHat = [];
  for (let i = 0; i < K; i++) yHat.push(ntt(samplePolyCbd2(prf2(r32, nonce++))));
  const e1 = [];
  for (let i = 0; i < K; i++) e1.push(samplePolyCbd2(prf2(r32, nonce++)));
  const e2 = samplePolyCbd2(prf2(r32, nonce++));

  const c1Parts = [];
  for (let i = 0; i < K; i++) {
    let acc = new Int32Array(N);
    for (let j = 0; j < K; j++) {
      // Transpose A_hat^T[i][j] = A_hat[j][i] = SampleNTT(rho || i || j)
      const aji = sampleNtt(rho, i, j);
      acc = polyAdd(acc, multiplyNtts(aji, yHat[j]));
    }
    const ui = polyAdd(invNtt(acc), e1[i]);
    const comp = new Int32Array(N);
    for (let p = 0; p < N; p++) comp[p] = compress(ui[p], 10);
    c1Parts.push(byteEncode(comp, 10));
  }

  let vAcc = new Int32Array(N);
  for (let j = 0; j < K; j++) {
    vAcc = polyAdd(vAcc, multiplyNtts(tHat[j], yHat[j]));
  }
  const muBits = byteDecode(m32, 1);
  const mu = new Int32Array(N);
  for (let p = 0; p < N; p++) mu[p] = decompress(muBits[p], 1);

  const v = polyAdd(polyAdd(invNtt(vAcc), e2), mu);
  const vComp = new Int32Array(N);
  for (let p = 0; p < N; p++) vComp[p] = compress(v[p], 4);
  const c2 = byteEncode(vComp, 4);

  return concatBytes(c1Parts[0], c1Parts[1], c1Parts[2], c2);
}

function kpkeDecrypt(dkPke, ct) {
  const uHat = [];
  for (let i = 0; i < K; i++) {
    const dec = byteDecode(ct.subarray(i * 320, (i + 1) * 320), 10);
    const ui = new Int32Array(N);
    for (let p = 0; p < N; p++) ui[p] = decompress(dec[p], 10);
    uHat.push(ntt(ui));
  }
  const vDec = byteDecode(ct.subarray(960, 1088), 4);
  const vPrime = new Int32Array(N);
  for (let p = 0; p < N; p++) vPrime[p] = decompress(vDec[p], 4);

  let dot = new Int32Array(N);
  for (let i = 0; i < K; i++) {
    const si = byteDecode(dkPke.subarray(i * 384, (i + 1) * 384), 12);
    dot = polyAdd(dot, multiplyNtts(si, uHat[i]));
  }
  const w = polySub(vPrime, invNtt(dot));
  const mPoly = new Int32Array(N);
  for (let p = 0; p < N; p++) mPoly[p] = compress(w[p], 1);
  return byteEncode(mPoly, 1);
}

export function validateMlKem768PublicKey(ek) {
  if (!(ek instanceof Uint8Array) || ek.length !== MLKEM768_EK_BYTES) {
    throw new Error(`Invalid ML-KEM-768 encapsulation key length (${ek?.length})`);
  }
  // FIPS 203 Section 7.2 modulus check: every 12-bit coefficient must be < 3329
  for (let i = 0; i < 1152; i += 3) {
    const c0 = ek[i] | ((ek[i + 1] & 0x0f) << 8);
    const c1 = (ek[i + 1] >>> 4) | (ek[i + 2] << 4);
    if (c0 >= Q || c1 >= Q) {
      throw new Error('ML-KEM-768 encapsulation key failed modulus validation');
    }
  }
}

export function mlKem768KeyGen(seed64 = randomBytes(64)) {
  if (seed64.length !== 64) throw new Error('ML-KEM-768 seed must be 64 bytes');
  const d = seed64.subarray(0, 32);
  const z = seed64.subarray(32, 64);
  const { ekPke, dkPke } = kpkeKeyGen(d);
  const hEk = sha3_256(ekPke);
  const dk = concatBytes(dkPke, ekPke, hEk, z);
  return { publicKey: ekPke, secretKey: dk };
}

export function mlKem768Encapsulate(ek, m32 = randomBytes(32)) {
  validateMlKem768PublicKey(ek);
  if (m32.length !== 32) throw new Error('ML-KEM-768 encapsulation randomness must be 32 bytes');
  const kr = sha3_512(m32, sha3_256(ek));
  const sharedSecret = kr.slice(0, 32);
  const r = kr.subarray(32, 64);
  const ciphertext = kpkeEncrypt(ek, m32, r);
  return { ciphertext, sharedSecret };
}

export function mlKem768Decapsulate(dk, ciphertext) {
  if (!(dk instanceof Uint8Array) || dk.length !== MLKEM768_DK_BYTES) {
    throw new Error('Invalid ML-KEM-768 decapsulation key length');
  }
  if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== MLKEM768_CT_BYTES) {
    throw new Error('Invalid ML-KEM-768 ciphertext length');
  }
  const dkPke = dk.subarray(0, 1152);
  const ekPke = dk.subarray(1152, 2336);
  const h = dk.subarray(2336, 2368);
  const z = dk.subarray(2368, 2400);

  const mPrime = kpkeDecrypt(dkPke, ciphertext);
  const krPrime = sha3_512(mPrime, h);
  const kPrime = krPrime.subarray(0, 32);
  const rPrime = krPrime.subarray(32, 64);
  const kBar = shake256(32, z, ciphertext);
  const cPrime = kpkeEncrypt(ekPke, mPrime, rPrime);

  // Constant-time implicit rejection (FIPS 203 Algorithm 18)
  let diff = 0;
  for (let i = 0; i < MLKEM768_CT_BYTES; i++) {
    diff |= ciphertext[i] ^ cPrime[i];
  }
  const mask = ((diff | -diff) >> 31) & 0xff; // 0x00 if equal, 0xff if different
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = (kPrime[i] & ~mask) | (kBar[i] & mask);
  }
  return out;
}

// ============================================================================
// 4. X-Wing Hybrid Post-Quantum KEM Combiner (ML-KEM-768 + X25519)
//    draft-connolly-cfrg-xwing-kem: SHA3-256(ss_M || ss_X || ct_X || pk_X || label)
// ============================================================================

const XWING_LABEL = new Uint8Array([0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c]); // \.//^\

export function xwingCombine(ssM, ssX, ctX, pkX) {
  return sha3_256(ssM, ssX, ctX, pkX, XWING_LABEL);
}

export function xwingKeyGen(x25519KeyPairFn, seed32 = randomBytes(32)) {
  const expanded = shake256(96, seed32);
  const mlkem = mlKem768KeyGen(expanded.subarray(0, 64));
  const x25519 = x25519KeyPairFn(expanded.subarray(64, 96));
  return {
    publicKey: concatBytes(mlkem.publicKey, x25519.publicKey), // 1216 bytes
    secretKey: { mlkemSk: mlkem.secretKey, x25519Sk: x25519.secretKey, x25519Pk: x25519.publicKey },
  };
}

export function xwingEncapsulate(x25519KeyPairFn, x25519SharedFn, peerPublicKey) {
  if (!(peerPublicKey instanceof Uint8Array) || peerPublicKey.length !== XWING_PK_BYTES) {
    throw new Error(`Invalid X-Wing public key length (${peerPublicKey?.length})`);
  }
  const pkM = peerPublicKey.subarray(0, MLKEM768_EK_BYTES);
  const pkX = peerPublicKey.subarray(MLKEM768_EK_BYTES, XWING_PK_BYTES);

  const { ciphertext: ctM, sharedSecret: ssM } = mlKem768Encapsulate(pkM);
  const ephX = x25519KeyPairFn();
  const ssX = x25519SharedFn(ephX.secretKey, pkX);
  const sharedSecret = xwingCombine(ssM, ssX, ephX.publicKey, pkX);
  return {
    ciphertext: concatBytes(ctM, ephX.publicKey), // 1120 bytes
    sharedSecret,
  };
}

export function xwingDecapsulate(x25519SharedFn, secretKey, ciphertext) {
  if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== XWING_CT_BYTES) {
    throw new Error(`Invalid X-Wing ciphertext length (${ciphertext?.length})`);
  }
  const ctM = ciphertext.subarray(0, MLKEM768_CT_BYTES);
  const ctX = ciphertext.subarray(MLKEM768_CT_BYTES, XWING_CT_BYTES);

  const ssM = mlKem768Decapsulate(secretKey.mlkemSk, ctM);
  const ssX = x25519SharedFn(secretKey.x25519Sk, ctX);
  return xwingCombine(ssM, ssX, ctX, secretKey.x25519Pk);
}
