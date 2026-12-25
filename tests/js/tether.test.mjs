import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';

import {
  StreamingSha256,
  sha256,
  hmacSha256Sync,
  hkdfExtract,
  hkdfExpand,
  pbkdf2Sha256,
  x25519ScalarMult,
  x25519KeyPair,
  x25519SharedSecret,
  chacha20Poly1305Seal,
  chacha20Poly1305Open,
  sealRadarInvite,
  openRadarInvite,
  PeerLinkHandshake,
  FRAME_TYPE,
  toHex,
  fromHex,
  toBase64Url,
  utf8Encode,
  utf8Decode,
} from '../../web/js/crypto.js';
import {
  sha3_256,
  sha3_512,
  shake128,
  shake256,
  mlKem768KeyGen,
  mlKem768Encapsulate,
  mlKem768Decapsulate,
  xwingKeyGen,
  xwingEncapsulate,
  xwingDecapsulate,
} from '../../web/js/pq.js';
import { renderQrSvg, encodeQrMatrix, findBrightQrRegion, enhanceQrContrast, decodeQrFromCanvasSource } from '../../web/js/qr.js';
import { buildZipBlob, crc32Update } from '../../web/js/zip.js';
import { highlightCodeHtml, detectLanguageFromContent } from '../../web/js/highlight.js';
import { serveOutgoingFile, receiveTransferAttempt, TransferError } from '../../web/js/transfer.js';

test('StreamingSha256 & HMAC & HKDF match Node.js OpenSSL across multi-chunk streams', () => {
  const chunks = [
    new Uint8Array(0),
    utf8Encode('Tether '),
    new Uint8Array(137).fill(0xab),
    utf8Encode('Post-Quantum & Zero-Knowledge P2P'),
  ];
  const s = new StreamingSha256();
  const nh = nodeCrypto.createHash('sha256');
  for (const c of chunks) {
    s.update(c);
    nh.update(c);
  }
  assert.equal(s.digestHex(), nh.digest('hex'));

  const key = nodeCrypto.randomBytes(48);
  const msg = utf8Encode('authenticated-sdp-fingerprint-test');
  const gotMac = toHex(hmacSha256Sync(new Uint8Array(key), msg));
  const expMac = nodeCrypto.createHmac('sha256', key).update(msg).digest('hex');
  assert.equal(gotMac, expMac);

  const salt = nodeCrypto.randomBytes(32);
  const ikm = nodeCrypto.randomBytes(32);
  const prk = hkdfExtract(new Uint8Array(salt), new Uint8Array(ikm));
  const okm = hkdfExpand(prk, 'Tether/test-info', 42);
  const expOkm = new Uint8Array(nodeCrypto.hkdfSync('sha256', ikm, salt, 'Tether/test-info', 42));
  assert.equal(toHex(okm), toHex(expOkm));
});

test('RFC 7748 X25519 matches official RFC test vector and Node.js OpenSSL X25519', () => {
  // RFC 7748 Section 6.1 test vector
  const alicePrivate = fromHex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
  const aliceExpectedPub = '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a';
  const bobPrivate = fromHex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
  const bobExpectedPub = 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f';
  const expectedShared = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';

  const aPair = x25519KeyPair(alicePrivate);
  const bPair = x25519KeyPair(bobPrivate);
  assert.equal(toHex(aPair.publicKey), aliceExpectedPub);
  assert.equal(toHex(bPair.publicKey), bobExpectedPub);

  const s1 = x25519SharedSecret(aPair.secretKey, bPair.publicKey);
  const s2 = x25519SharedSecret(bPair.secretKey, aPair.publicKey);
  assert.equal(toHex(s1), expectedShared);
  assert.equal(toHex(s2), expectedShared);
});

test('RFC 8439 ChaCha20-Poly1305 matches Node.js OpenSSL chacha20-poly1305 byte-for-byte', () => {
  const key = new Uint8Array(nodeCrypto.randomBytes(32));
  const nonce = new Uint8Array(nodeCrypto.randomBytes(12));
  const aad = utf8Encode('TH03-header-aad-21bytes');
  const plaintext = utf8Encode('Hello from Tether over plain-HTTP LAN Wi-Fi! Tiếng Việt có dấu chuẩn 100%.');

  const sealed = chacha20Poly1305Seal(key, nonce, plaintext, aad);

  // Decrypt using Node.js native OpenSSL chacha20-poly1305!
  const ct = sealed.subarray(0, sealed.length - 16);
  const tag = sealed.subarray(sealed.length - 16);
  const decipher = nodeCrypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad, { plaintextLength: ct.length });
  decipher.setAuthTag(tag);
  const nodePt = Buffer.concat([decipher.update(ct), decipher.final()]);
  assert.equal(utf8Decode(nodePt), utf8Decode(plaintext));

  // Verify tamper rejection
  const tampered = sealed.slice();
  tampered[3] ^= 0x01;
  assert.throws(() => chacha20Poly1305Open(key, nonce, tampered, aad), /authentication failed/);
});

test('Zero-Knowledge LAN Radar Sealed Invite round-trips & PeerLinkHandshake blocks wrong roomKey', async () => {
  const bobRadar = x25519KeyPair();
  const sealedInvite = sealRadarInvite(toBase64Url(bobRadar.publicKey), {
    roomId: 'abc-defg-hij',
    roomKey: 'secret_room_key_43_chars_base64url_value_ok',
  });
  const opened = openRadarInvite(bobRadar.secretKey, sealedInvite);
  assert.equal(opened.roomId, 'abc-defg-hij');

  // Mutual handshake with matching 32-byte room key
  const roomKey = new Uint8Array(nodeCrypto.randomBytes(32));
  const alice = new PeerLinkHandshake({ initiator: true, localId: 'p_alice', remoteId: 'p_bob', roomKeyBytes: roomKey });
  const bob = new PeerLinkHandshake({ initiator: false, localId: 'p_bob', remoteId: 'p_alice', roomKeyBytes: roomKey });

  const hello = alice.createHello();
  const accept = await bob.acceptHello(hello);
  const confirm = await alice.acceptAccept(accept);
  assert.equal(bob.verifyInitiatorConfirm(confirm), true);
  assert.equal(alice.sasCode, bob.sasCode);

  const frame = await alice.control.seal(FRAME_TYPE.CONTROL, 0, utf8Encode('{"t":"ping"}'));
  const recv = await bob.control.open(frame);
  assert.equal(utf8Decode(recv.payload), '{"t":"ping"}');

  // Replay of same frame must throw out-of-order error
  await assert.rejects(() => bob.control.open(frame), /Out-of-order/);

  // Tampered next frame must fail AEAD auth AND NOT advance recvSeq
  const validNext = await alice.control.seal(FRAME_TYPE.CONTROL, 0, utf8Encode('{"t":"after-tamper"}'));
  const badNext = validNext.slice();
  badNext[badNext.length - 1] ^= 0xff;
  await assert.rejects(() => bob.control.open(badNext));
  const okNext = await bob.control.open(validNext);
  assert.equal(utf8Decode(okNext.payload), '{"t":"after-tamper"}');

  // Wrong room key must fail confirmation (MITM protection)
  const wrongKey = new Uint8Array(nodeCrypto.randomBytes(32));
  const mallory = new PeerLinkHandshake({ initiator: false, localId: 'p_bob', remoteId: 'p_alice', roomKeyBytes: wrongKey });
  const h2 = new PeerLinkHandshake({ initiator: true, localId: 'p_alice', remoteId: 'p_bob', roomKeyBytes: roomKey });
  const hello2 = h2.createHello();
  const badAccept = await mallory.acceptHello(hello2);
  await assert.rejects(() => h2.acceptAccept(badAccept), /confirmation failed/);
});

test('FIPS 202 SHA3/SHAKE & FIPS 203 ML-KEM-768 + X-Wing PQ KEM match Node.js OpenSSL byte-for-byte', () => {
  const sample = nodeCrypto.randomBytes(517);
  assert.equal(toHex(sha3_256(new Uint8Array(sample))), nodeCrypto.createHash('sha3-256').update(sample).digest('hex'));
  assert.equal(toHex(sha3_512(new Uint8Array(sample))), nodeCrypto.createHash('sha3-512').update(sample).digest('hex'));
  assert.equal(toHex(shake128(200, new Uint8Array(sample))), nodeCrypto.createHash('shake128', { outputLength: 200 }).update(sample).digest('hex'));
  assert.equal(toHex(shake256(200, new Uint8Array(sample))), nodeCrypto.createHash('shake256', { outputLength: 200 }).update(sample).digest('hex'));

  // Cross-verify against native OpenSSL ML-KEM-768 if supported by current Node version
  if (typeof nodeCrypto.encapsulate === 'function') {
    const osslKp = nodeCrypto.generateKeyPairSync('ml-kem-768');
    const spkiDer = osslKp.publicKey.export({ type: 'spki', format: 'der' });
    const spkiPrefix = spkiDer.subarray(0, spkiDer.length - 1184);
    const rawEk = new Uint8Array(spkiDer.subarray(spkiDer.length - 1184));

    // Direction A: OpenSSL KeyGen -> Pure-JS Encaps -> OpenSSL Decaps
    const jsEnc = mlKem768Encapsulate(rawEk);
    const osslDec = nodeCrypto.decapsulate(osslKp.privateKey, jsEnc.ciphertext);
    assert.equal(toHex(jsEnc.sharedSecret), osslDec.toString('hex'));

    // Direction B: Pure-JS KeyGen -> OpenSSL Encaps -> Pure-JS Decaps
    const jsKp = mlKem768KeyGen();
    const pubObj = nodeCrypto.createPublicKey({
      key: Buffer.concat([spkiPrefix, Buffer.from(jsKp.publicKey)]),
      format: 'der',
      type: 'spki',
    });
    const osslEnc = nodeCrypto.encapsulate(pubObj);
    const jsDec = mlKem768Decapsulate(jsKp.secretKey, new Uint8Array(osslEnc.ciphertext));
    assert.equal(toHex(jsDec), osslEnc.sharedKey.toString('hex'));

    // Implicit rejection on tampered ciphertext
    const badCt = new Uint8Array(osslEnc.ciphertext);
    badCt[17] ^= 0x01;
    const rej = mlKem768Decapsulate(jsKp.secretKey, badCt);
    assert.notEqual(toHex(rej), osslEnc.sharedKey.toString('hex'));
  }

  // X-Wing hybrid KEM round-trip (ML-KEM-768 + X25519)
  const xw = xwingKeyGen(x25519KeyPair);
  const enc = xwingEncapsulate(x25519KeyPair, x25519SharedSecret, xw.publicKey);
  const dec = xwingDecapsulate(x25519SharedSecret, xw.secretKey, enc.ciphertext);
  assert.equal(toHex(enc.sharedSecret), toHex(dec));
});

test('PBKDF2, QR SVG generator, Streaming ZIP builder, and Syntax Highlighter work cleanly', async () => {
  const dk = await pbkdf2Sha256('mat-khau-phong-123', 'Tether|room1', 1000);
  const expDk = new Uint8Array(nodeCrypto.pbkdf2Sync('mat-khau-phong-123', 'Tether|room1', 1000, 32, 'sha256'));
  assert.equal(dk.length, 32);
  assert.equal(toHex(dk), toHex(expDk));

  const qr = encodeQrMatrix('https://tether.local/r/abc-defg-hij#AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE');
  assert.ok(qr.size >= 29);
  const svg = renderQrSvg('https://tether.local/r/abc-defg-hij');
  assert.ok(svg.startsWith('<svg') && svg.includes('<path'));

  // Standard CRC-32 vector: "123456789" -> 0xcbf43926
  assert.equal(crc32Update(0, utf8Encode('123456789')), 0xcbf43926);
  const zipBlob = await buildZipBlob([
    { name: 'hello.txt', path: 'docs', blob: utf8Encode('Xin chào Tether!') },
    { name: 'main.rs', blob: new Blob([utf8Encode('fn main() {}')]) },
  ]);
  const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
  assert.equal(zipBytes[0], 0x50); // 'P'
  assert.equal(zipBytes[1], 0x4b); // 'K'

  assert.equal(detectLanguageFromContent('pub struct Hub { count: usize }'), 'rust');
  const hl = highlightCodeHtml('const x = "<script>alert(1)</script>";', 'javascript');
  assert.ok(!hl.html.includes('<script>'));
  assert.ok(hl.html.includes('&lt;script&gt;'));
});

function createMockDcPair({ dropAfterFrames = Infinity } = {}) {
  let sentCount = 0;
  const makeSide = () => {
    const et = new EventTarget();
    return {
      readyState: 'open',
      binaryType: 'arraybuffer',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      addEventListener: (t, fn, opts) => et.addEventListener(t, fn, opts),
      removeEventListener: (t, fn, opts) => et.removeEventListener(t, fn, opts),
      dispatchEvent: (ev) => et.dispatchEvent(ev),
      close() {
        if (this.readyState === 'closed') return;
        this.readyState = 'closed';
        this.dispatchEvent(new Event('close'));
        if (this._peer && this._peer.readyState !== 'closed') {
          this._peer.readyState = 'closed';
          queueMicrotask(() => this._peer.dispatchEvent(new Event('close')));
        }
      },
      send(data) {
        if (this.readyState !== 'open') throw new Error('DC closed');
        sentCount++;
        if (sentCount > dropAfterFrames) {
          this.close();
          return;
        }
        const copy = data instanceof Uint8Array ? data.slice().buffer : data;
        const peer = this._peer;
        queueMicrotask(() => {
          if (peer.readyState === 'open') {
            peer.dispatchEvent(new MessageEvent('message', { data: copy }));
          }
        });
      },
    };
  };
  const a = makeSide();
  const b = makeSide();
  a._peer = b;
  b._peer = a;
  return [a, b];
}

test('Paused transfers hold file chunks until resume without triggering a stall', async () => {
  const roomKeyBytes = nodeCrypto.randomBytes(32);
  const a = new PeerLinkHandshake({ initiator: true, localId: 'a', remoteId: 'b', roomKeyBytes });
  const b = new PeerLinkHandshake({ initiator: false, localId: 'b', remoteId: 'a', roomKeyBytes });
  b.verifyInitiatorConfirm(await a.acceptAccept(await b.acceptHello(a.createHello())));
  const [tx, rx] = createMockDcPair();
  const txCipher = await a.deriveTransferChannel('xf_pause', 'sender');
  const rxCipher = await b.deriveTransferChannel('xf_pause', 'receiver');
  const blob = new Blob([nodeCrypto.randomBytes(128 * 1024)]);
  const chunks = [];
  let paused = true;
  const result = Promise.all([
    serveOutgoingFile({ dc: tx, cipher: txCipher, blob, isPaused: () => paused }),
    receiveTransferAttempt({
      dc: rx, cipher: rxCipher,
      sink: {
        mode: 'fs',
        async write(chunk) { chunks.push(chunk); },
        async close() { return new Blob(chunks); },
      },
      hasher: new StreamingSha256(),
      fileMeta: { id: 'pause', name: 'paused.bin', size: blob.size },
      stallMs: 400, isQueuedFn: () => paused, sendResumeOffsetRequest: async () => {},
    }),
  ]);
  await new Promise(resolve => setTimeout(resolve, 650));
  paused = false;
  assert.equal(chunks.length, 0);
  const [sent, received] = await result;
  assert.equal(sent.sha256, received.sha256);
  assert.equal(received.size, blob.size);
});

test('TH03 Transfer Engine: Mid-stream Drop Auto-Resume into same Sink/Hasher + Stall Watchdog', async () => {
  const roomKey = new Uint8Array(nodeCrypto.randomBytes(32));
  const senderHs = new PeerLinkHandshake({ initiator: true, localId: 'p_send', remoteId: 'p_recv', roomKeyBytes: roomKey });
  const recvHs = new PeerLinkHandshake({ initiator: false, localId: 'p_recv', remoteId: 'p_send', roomKeyBytes: roomKey });
  const accept = await recvHs.acceptHello(senderHs.createHello());
  const confirm = await senderHs.acceptAccept(accept);
  recvHs.verifyInitiatorConfirm(confirm);

  const payload = new Uint8Array(nodeCrypto.randomBytes(180 * 1024)); // ~180 KiB (4 chunks)
  const expectedSha = nodeCrypto.createHash('sha256').update(payload).digest('hex');
  const blob = new Blob([payload]);
  const fileMeta = { id: 'f_resume', name: 'payload.bin', size: payload.byteLength, mime: 'application/octet-stream' };

  // Shared in-memory sink + streaming hasher surviving across attempts (just like FS/OPFS sink in room.js)
  const writtenChunks = [];
  const sink = {
    mode: 'fs',
    async write(chunk) { writtenChunks.push(new Uint8Array(chunk)); },
    async close() { return new Blob(writtenChunks); },
    async abort() {},
  };
  const hasher = new StreamingSha256();

  // Attempt 1: Drop connection after 3 frames (HEADER + 2 chunks = 96 KiB received)
  const [sDc1, rDc1] = createMockDcPair({ dropAfterFrames: 3 });
  const sC1 = await senderHs.deriveTransferChannel('xf_1', 'sender');
  const rC1 = await recvHs.deriveTransferChannel('xf_1', 'receiver');

  let resumedOffset = 0;
  const sTask1 = serveOutgoingFile({ dc: sDc1, cipher: sC1, blob, startOffset: 0 }).catch(() => {});
  await assert.rejects(
    async () => {
      await receiveTransferAttempt({
        dc: rDc1,
        cipher: rC1,
        sink,
        hasher,
        fileMeta,
        startOffset: 0,
        sendResumeOffsetRequest: async () => {},
      });
    },
    (err) => {
      assert.equal(err instanceof TransferError, true);
      assert.equal(err.resumable, true);
      assert.ok(err.receivedBytes > 0 && err.receivedBytes < payload.byteLength);
      resumedOffset = err.receivedBytes;
      return true;
    }
  );
  await sTask1;

  // Attempt 2: Resume seamlessly from resumedOffset into the EXACT SAME sink & hasher!
  const [sDc2, rDc2] = createMockDcPair();
  const sC2 = await senderHs.deriveTransferChannel('xf_2', 'sender');
  const rC2 = await recvHs.deriveTransferChannel('xf_2', 'receiver');
  const [sRes, rRes] = await Promise.all([
    serveOutgoingFile({ dc: sDc2, cipher: sC2, blob, startOffset: resumedOffset }),
    receiveTransferAttempt({
      dc: rDc2,
      cipher: rC2,
      sink,
      hasher,
      fileMeta,
      startOffset: resumedOffset,
      sendResumeOffsetRequest: async () => {},
    }),
  ]);
  assert.equal(sRes.sha256, expectedSha);
  assert.equal(rRes.sha256, expectedSha);
  assert.equal(rRes.size, payload.byteLength);

  // Stall Watchdog test: triggers resumable 'stalled' error when silent and NOT queued
  const [, rDcStall] = createMockDcPair();
  const rCStall = await recvHs.deriveTransferChannel('xf_stall', 'receiver');
  await assert.rejects(
    async () => {
      await receiveTransferAttempt({
        dc: rDcStall,
        cipher: rCStall,
        sink,
        hasher: new StreamingSha256(),
        fileMeta,
        startOffset: 0,
        stallMs: 120,
        sendResumeOffsetRequest: async () => {},
      });
    },
    (err) => err instanceof TransferError && err.code === 'stalled' && err.resumable === true
  );
});

test('Built-in QR scanner round-trips renderQrSvg room URL via vendored jsQR', async () => {
  const { default: jsQR } = await import('../../web/js/jsqr.js');
  const roomUrl = 'https://tether.lwl.vn/r/abc-defg-hij#testKey_1234567890';
  const svg = renderQrSvg(roomUrl);
  const vbMatch = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  assert.ok(vbMatch, 'QR SVG must have numeric viewBox');
  const gridSize = Number(vbMatch[1]);
  const scale = 6;
  const imgSize = gridSize * scale;
  const rgba = new Uint8ClampedArray(imgSize * imgSize * 4);
  rgba.fill(255); // white background + quiet zone

  // Support both <rect .../> modules and <path d="M x y h1v1h-1z ..."/> modules
  const fillModule = (mx, my) => {
    for (let dy = 0; dy < scale; dy++) {
      for (let dx = 0; dx < scale; dx++) {
        const idx = ((my * scale + dy) * imgSize + (mx * scale + dx)) * 4;
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 255;
      }
    }
  };
  let found = 0;
  for (const m of svg.matchAll(/<rect[^>]*x="(\d+)"[^>]*y="(\d+)"[^>]*width="(\d+)"[^>]*height="(\d+)"/g)) {
    const [, xs, ys, ws, hs] = m;
    const x0 = Number(xs), y0 = Number(ys), w0 = Number(ws), h0 = Number(hs);
    if (w0 === gridSize && h0 === gridSize) continue; // skip background rect
    for (let y = y0; y < y0 + h0; y++) {
      for (let x = x0; x < x0 + w0; x++) {
        fillModule(x, y);
        found++;
      }
    }
  }
  for (const m of svg.matchAll(/M(\d+)[ ,](\d+)h1v1h-1z/gi)) {
    fillModule(Number(m[1]), Number(m[2]));
    found++;
  }
  assert.ok(found > 50, `Expected QR dark modules in SVG, found ${found}`);

  const decoded = jsQR(rgba, imgSize, imgSize, { inversionAttempts: 'dontInvert' });
  assert.ok(decoded, 'jsQR failed to decode generated QR SVG');
  assert.equal(decoded.data, roomUrl);
});

test('Multi-pass QR decoder recovers small overexposed dark-monitor QR with LCD moiré', async () => {
  const { default: jsQR } = await import('../../web/js/jsqr.js');
  const roomUrl = 'http://172.30.1.199:54321/r/agh-xmg2-bq2#xXgYRaPJiKbX23UVObBXSmNwWBfrsgJjgzd-Fvvt9oU';
  const { size, modules } = encodeQrMatrix(roomUrl);
  const quiet = 4;
  const fullMod = size + quiet * 2;

  // Build a 1600x1200 dark-mode desktop scene (#080d14) with a small (~19% width) bright QR card
  // that is off-center, overexposed/low-contrast, and overlaid with horizontal LCD moiré ripples.
  const srcW = 1600;
  const srcH = 1200;
  const scene = new Uint8ClampedArray(srcW * srcH * 4);
  for (let i = 0; i < srcW * srcH; i++) {
    const p = i * 4;
    scene[p] = 8;
    scene[p + 1] = 13;
    scene[p + 2] = 20;
    scene[p + 3] = 255;
  }

  // Embed QR card off-center at (180, 260), ~300px wide (~19% of frame width)
  const cardScale = 6; // fullMod ~49 -> ~294px
  const cardSize = fullMod * cardScale;
  const ox = 180;
  const oy = 260;
  for (let y = 0; y < cardSize; y++) {
    const my = Math.floor(y / cardScale) - quiet;
    const moire = ((y % 3 === 0) ? 26 : -14);
    for (let x = 0; x < cardSize; x++) {
      const mx = Math.floor(x / cardScale) - quiet;
      const isDark = my >= 0 && my < size && mx >= 0 && mx < size && modules[my][mx];
      // Low contrast / slightly washed out monitor photo (dark = 130, light = 225) + moiré
      const base = isDark ? 130 : 225;
      const v = Math.max(0, Math.min(255, base + moire));
      const p = ((oy + y) * srcW + (ox + x)) * 4;
      scene[p] = v;
      scene[p + 1] = v;
      scene[p + 2] = v;
      scene[p + 3] = 255;
    }
  }

  // Pure nearest/box-area sampler matching canvas drawImage crop + scale
  const drawCrop = (sx, sy, sw, sh, dstW, dstH) => {
    const out = new Uint8ClampedArray(dstW * dstH * 4);
    for (let dy = 0; dy < dstH; dy++) {
      const syf = Math.min(srcH - 1, Math.floor(sy + ((dy + 0.5) * sh) / dstH));
      for (let dx = 0; dx < dstW; dx++) {
        const sxf = Math.min(srcW - 1, Math.floor(sx + ((dx + 0.5) * sw) / dstW));
        const sp = (syf * srcW + sxf) * 4;
        const dp = (dy * dstW + dx) * 4;
        out[dp] = scene[sp];
        out[dp + 1] = scene[sp + 1];
        out[dp + 2] = scene[sp + 2];
        out[dp + 3] = 255;
      }
    }
    return { data: out, width: dstW, height: dstH };
  };

  // Sanity-check ROI detection finds the off-center bright QR card
  const roi = findBrightQrRegion(scene, srcW, srcH);
  assert.ok(roi, 'findBrightQrRegion must locate the bright QR card on dark background');
  assert.ok(roi.x <= ox / srcW + 0.02 && roi.x + roi.w >= (ox + cardSize) / srcW - 0.02);
  assert.ok(roi.y <= oy / srcH + 0.02 && roi.y + roi.h >= (oy + cardSize) / srcH - 0.02);

  // Sanity-check contrast enhancement widens dynamic range cleanly
  const enhanced = enhanceQrContrast(scene, 100, 100, true);
  assert.equal(enhanced.length, 100 * 100 * 4);

  const t0 = Date.now();
  const decoded = decodeQrFromCanvasSource(drawCrop, srcW, srcH, jsQR);
  const elapsedMs = Date.now() - t0;
  assert.equal(decoded, roomUrl, 'decodeQrFromCanvasSource must decode washed-out dark-monitor QR with moiré');
  assert.ok(elapsedMs < 1500, `Expected fast multi-pass decode (<1500ms), took ${elapsedMs}ms`);
});
