import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  x25519KeyPair,
  toBase64Url,
  sealRadarInvite,
  openRadarInvite,
} from '../../web/js/crypto.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');

function resolveBinaryPath() {
  const candidates = [
    join(ROOT, 'tether.exe'),
    join(ROOT, 'target', 'release', 'tether.exe'),
    join(ROOT, 'target', 'release', 'tether'),
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

async function waitForHealth(baseUrl, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

function createJsonWs(url) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx !== -1) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(msg);
    } else {
      queue.push(msg);
    }
  });

  const openPromise = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', (e) => reject(e), { once: true });
  });

  function nextMsg(pred, timeoutMs = 4000) {
    const qIdx = queue.findIndex(pred);
    if (qIdx !== -1) {
      return Promise.resolve(queue.splice(qIdx, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.resolve === resolve);
        if (i !== -1) waiters.splice(i, 1);
        reject(new Error(`Timed out waiting for WS message; queued=${JSON.stringify(queue)}`));
      }, timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  }

  return {
    ws,
    openPromise,
    send: (obj) => ws.send(JSON.stringify(obj)),
    nextMsg,
    close: () => ws.close(),
  };
}

test('Static HTML CSP compliance & bilingual VI/EN key parity', () => {
  const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');
  assert.equal(/\bon[a-z]+\s*=/i.test(html), false, 'index.html must not contain inline on* handlers');
  const scriptTags = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 1);
  assert.equal(scriptTags[0][1].trim(), '', 'index.html must not contain inline script bodies');

  const i18nSrc = readFileSync(join(ROOT, 'web', 'js', 'i18n.js'), 'utf8');
  const viBlock = i18nSrc.split('vi: {')[1].split('en: {')[0];
  const enBlock = i18nSrc.split('en: {')[1].split('};')[0];
  const extractKeys = (s) => [...s.matchAll(/'([a-z0-9_.]+)'\s*:/gi)].map((m) => m[1]).sort();
  const viKeys = extractKeys(viBlock);
  const enKeys = extractKeys(enBlock);
  assert.ok(viKeys.length >= 60);
  assert.deepEqual(viKeys, enKeys, 'VI and EN dictionaries must have identical translation keys');
});

test('Live Binary E2E: Embedded Assets, ETag/CSP, Sealed LAN Radar & Automatic Host Failover', async (t) => {
  const bin = resolveBinaryPath();
  if (!bin) {
    t.skip('Release binary not built yet');
    return;
  }

  const port = 18700 + Math.floor(Math.random() * 500);
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  const proc = spawn(bin, ['--host', '127.0.0.1', '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(() => {
    try { proc.kill(); } catch {}
  });

  const health = await waitForHealth(baseUrl);
  assert.equal(health.status, 'ok');

  // 1. Verify embedded assets + ETag 304 + CSP + Room Shell X-Robots-Tag
  const assetPaths = [
    '/',
    '/r/alpha-bravo-charlie',
    '/manifest.webmanifest',
    '/sw.js',
    '/assets/icon.svg',
    '/css/style.css',
    '/js/i18n.js',
    '/js/pq.js',
    '/js/crypto.js',
    '/js/qr.js',
    '/js/jsqr.js',
    '/js/zip.js',
    '/js/highlight.js',
    '/js/sink.js',
    '/js/transfer.js',
    '/js/room.js',
    '/js/screen.js',
    '/js/call.js',
    '/js/meeting.js',
    '/js/presentation.js',
    '/js/app.js',
  ];

  let seenEtag = null;
  for (const p of assetPaths) {
    const res = await fetch(`${baseUrl}${p}`);
    assert.equal(res.status, 200, `Asset ${p} failed`);
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("script-src 'self'"), `Missing strict CSP on ${p}`);
    seenEtag = res.headers.get('etag');
    assert.ok(seenEtag && seenEtag.startsWith('"th-'));
    if (p.startsWith('/r/')) {
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    }
    await res.text();
  }

  const cachedRes = await fetch(`${baseUrl}/js/app.js`, {
    headers: { 'If-None-Match': seenEtag },
  });
  assert.equal(cachedRes.status, 304, 'ETag conditional GET should return 304 Not Modified');

  // 2. Connect 2 WebSocket Peers -> Verify AirDrop-style LAN Radar & Zero-Knowledge Sealed Invite
  const kpA = x25519KeyPair();
  const kpB = x25519KeyPair();
  const clientA = createJsonWs(wsUrl);
  const clientB = createJsonWs(wsUrl);
  t.after(() => {
    clientA.close();
    clientB.close();
  });

  await Promise.all([clientA.openPromise, clientB.openPromise]);

  clientA.send({
    type: 'register',
    peerId: 'p_host_alpha',
    token: 'tok_secret_alpha_123456',
    displayName: 'Laptop Alpha',
    deviceKind: 'desktop',
    radarVisible: true,
    radarPk: toBase64Url(kpA.publicKey),
  });
  await clientA.nextMsg((m) => m.type === 'registered');

  clientB.send({
    type: 'register',
    peerId: 'p_guest_bravo',
    token: 'tok_secret_bravo_123456',
    displayName: 'Phone Bravo',
    deviceKind: 'phone',
    radarVisible: true,
    radarPk: toBase64Url(kpB.publicKey),
  });
  await clientB.nextMsg((m) => m.type === 'registered');

  const radarOnA = await clientA.nextMsg(
    (m) => m.type === 'radar_peers' && Array.isArray(m.peers) && m.peers.some((p) => p.peerId === 'p_guest_bravo')
  );
  const bravoEntry = radarOnA.peers.find((p) => p.peerId === 'p_guest_bravo');
  assert.equal(bravoEntry.displayName, 'Phone Bravo');

  const sealedInvite = sealRadarInvite(bravoEntry.radarPk, {
    roomId: 'e2e-failover-room',
    roomKey: 'K7gNU3sdo-OL0wNhqoVWhr3g6s1xYv72ol_pe_Unols',
  });
  clientA.send({
    type: 'radar_invite',
    toPeerId: 'p_guest_bravo',
    fromName: 'Laptop Alpha',
    sealedInvite,
  });

  const recvInvite = await clientB.nextMsg((m) => m.type === 'radar_invite');
  const openedInvite = openRadarInvite(kpB.secretKey, recvInvite.sealedInvite);
  assert.equal(openedInvite.roomId, 'e2e-failover-room');
  assert.equal(openedInvite.roomKey, 'K7gNU3sdo-OL0wNhqoVWhr3g6s1xYv72ol_pe_Unols');

  // 3. Join Room, Admit Guest, Disconnect Host -> Verify Automatic Host Failover!
  clientA.send({ type: 'join_room', roomId: 'e2e-failover-room', ttlSeconds: 600, maxMembers: 10 });
  const joinedA = await clientA.nextMsg((m) => m.type === 'room_joined');
  assert.equal(joinedA.hostId, 'p_host_alpha');
  assert.equal(joinedA.hostEpoch, 1);

  clientB.send({ type: 'join_room', roomId: 'e2e-failover-room' });
  const joinedB = await clientB.nextMsg((m) => m.type === 'room_joined');
  assert.equal(joinedB.hostId, 'p_host_alpha');
  await clientA.nextMsg((m) => m.type === 'peer_joined' && m.peerId === 'p_guest_bravo');

  // Host admits Bravo
  clientA.send({ type: 'set_admitted', peerId: 'p_guest_bravo', admitted: true });
  await new Promise((r) => setTimeout(r, 80));

  // Host closes tab/connection -> Bravo must deterministically inherit the Host Crown (epoch 2)!
  clientA.close();
  const failoverMsg = await clientB.nextMsg((m) => m.type === 'host_changed');
  assert.equal(failoverMsg.newHostId, 'p_guest_bravo');
  assert.equal(failoverMsg.hostEpoch, 2);
});

test('Live Binary Security E2E: CSWSH Origin Guard, TURN Probe Isolation & Replaced Session Takeover', async (t) => {
  const bin = resolveBinaryPath();
  if (!bin) {
    t.skip('Release binary not built yet');
    return;
  }

  const port = 19300 + Math.floor(Math.random() * 500);
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  const proc = spawn(
    bin,
    [
      '-H', '127.0.0.1',
      '-p', String(port),
      '--trust-proxy',
      '--public-url', 'https://tether.example.test/',
      '--turn-host', 'turn.example.test',
      '--turn-secret', 'secret_turn_e2e_key',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  t.after(() => {
    try { proc.kill(); } catch {}
  });

  await waitForHealth(baseUrl);

  // 1. /api/ice must NOT mint unauthenticated TURN credentials; /api/network returns local LAN interfaces
  const iceRes = await fetch(`${baseUrl}/api/ice`);
  assert.equal(iceRes.status, 200);
  const iceJson = await iceRes.json();
  assert.equal(iceJson.turnEnabled, true);
  assert.equal(iceJson.iceServers.some((s) => s.credential), false, '/api/ice must not leak TURN credentials');

  const netRes = await fetch(`${baseUrl}/api/network`);
  assert.equal(netRes.status, 200);
  const netJson = await netRes.json();
  assert.equal(netJson.port, port);
  assert.equal(netJson.publicUrl, 'https://tether.example.test');
  assert.ok(Array.isArray(netJson.interfaces));

  // Verify conditional HSTS header only when behind HTTPS proxy
  const httpRes = await fetch(`${baseUrl}/healthz`);
  assert.equal(httpRes.headers.get('strict-transport-security'), null);
  const httpsProxyRes = await fetch(`${baseUrl}/healthz`, {
    headers: { 'X-Forwarded-Proto': 'https' },
  });
  assert.ok((httpsProxyRes.headers.get('strict-transport-security') || '').includes('max-age=31536000'));

  // Verify Origin matching --public-url is allowed even when proxy Host is 127.0.0.1
  const pubOriginStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/ws',
      method: 'GET',
      headers: {
        Host: `127.0.0.1:${port}`,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        Origin: 'https://tether.example.test',
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(pubOriginStatus, 101, 'WebSocket Origin matching --public-url must succeed');

  // 2. Cross-origin WebSocket upgrade must be rejected with 403 Forbidden (CSWSH defense)
  const evilStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/ws',
      method: 'GET',
      headers: {
        Host: `127.0.0.1:${port}`,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        Origin: 'https://evil.attacker.example',
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(evilStatus, 403, 'Cross-origin /ws upgrade must be rejected with 403');

  // 3. Authenticated /ws registration DOES receive ephemeral TURN credentials & replaces old socket cleanly
  const oldSock = createJsonWs(wsUrl);
  await oldSock.openPromise;
  oldSock.send({ type: 'register', peerId: 'p_same_user', token: 'tok_secret_same_123456', displayName: 'Old Tab' });
  const regOld = await oldSock.nextMsg((m) => m.type === 'registered');
  assert.equal(regOld.iceServers.some((s) => s.credential && String(s.username).endsWith(':p_same_user')), true);

  oldSock.send({ type: 'join_room', roomId: 'sec-takeover-room' });
  await oldSock.nextMsg((m) => m.type === 'room_joined');

  const newSock = createJsonWs(wsUrl);
  t.after(() => {
    oldSock.close();
    newSock.close();
  });
  await newSock.openPromise;
  newSock.send({ type: 'register', peerId: 'p_same_user', token: 'tok_secret_same_123456', displayName: 'New Tab' });
  await newSock.nextMsg((m) => m.type === 'registered');
  const replacedNotice = await oldSock.nextMsg((m) => m.type === 'replaced');
  assert.equal(replacedNotice.type, 'replaced');
});
