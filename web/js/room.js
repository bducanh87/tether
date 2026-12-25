// Tether P2P Mesh, Automatic Host Failover, LAN Radar, Waiting Room, & Screen Share Engine
// Every peer-to-peer link runs an authenticated X-Wing (ML-KEM-768 + X25519) + RoomKey AEAD session ("TH03").
// Admitted members replicate room state so if the Host closes their tab, the next oldest
// admitted survivor seamlessly inherits the Crown without breaking the room URL or transfers.

import {
  FRAME_TYPE,
  PeerLinkHandshake,
  StreamingSha256,
  x25519KeyPair,
  sealRadarInvite,
  openRadarInvite,
  signSdpFingerprint,
  verifySdpFingerprint,
  deriveRoomPasswordVerifier,
  buildPasswordProof,
  verifyPasswordProof,
  randomBytes,
  randomId,
  toBase64Url,
  fromBase64Url,
  utf8Encode,
  utf8Decode,
} from './crypto.js?v=1.5.5';
import { openDownloadSink } from './sink.js?v=1.5.5';
import {
  serveOutgoingFile,
  receiveTransferAttempt,
  TransferError,
  serveOutgoingPreview,
  receiveIncomingPreview,
} from './transfer.js?v=1.5.5';

const OUTGOING_CAP = 5;
const OUTGOING_QUEUE_MAX = 64;
const PW_MAX_FAILS_PEER = 5;
const PW_MAX_FAILS_GLOBAL = 15;
const PW_WINDOW_MS = 60_000;
const AUTO_RESUME_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];

function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('Aborted'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

function sanitizeDataImageUrl(url, maxLen) {
  if (typeof url !== 'string' || url.length > maxLen) return null;
  return SAFE_IMAGE_DATA_URL_RE.test(url) ? url : null;
}

function sanitizeIncomingFileMeta(f, ownerId, ownerName) {
  if (!f || typeof f.id !== 'string' || !f.id.trim() || f.id.length > 64) return null;
  const size = Number(f.size);
  if (!Number.isFinite(size) || size < 0) return null;
  return {
    id: f.id,
    ownerId,
    ownerName: String(ownerName || f.ownerName || 'Peer').slice(0, 36),
    name: String(f.name || 'file').slice(0, 255),
    path: String(f.path || '').slice(0, 512),
    size: Math.floor(size),
    mime: String(f.mime || 'application/octet-stream').slice(0, 128),
    thumb: sanitizeDataImageUrl(f.thumb, 64_000),
    maxDownloads: Math.max(0, Math.min(1000, Math.floor(Number(f.maxDownloads) || 0))),
    downloadsCount: Math.max(0, Math.floor(Number(f.downloadsCount) || 0)),
    addedAt: Number.isFinite(Number(f.addedAt)) ? Number(f.addedAt) : Date.now(),
  };
}

function sanitizeIncomingFeedItem(item, fromId, fromName) {
  if (!item || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 64) return null;
  const allowedKinds = new Set(['chat', 'code', 'clipboard', 'screenshot']);
  const kind = allowedKinds.has(item.kind) ? item.kind : 'chat';
  return {
    id: item.id,
    fromId,
    fromName: String(fromName || item.fromName || 'Peer').slice(0, 36),
    kind,
    text: String(item.text || '').slice(0, 64_000),
    lang: String(item.lang || 'text').slice(0, 32),
    title: String(item.title || '').slice(0, 80),
    imageDataUrl: sanitizeDataImageUrl(item.imageDataUrl, 1_800_000),
    at: Number.isFinite(Number(item.at)) ? Number(item.at) : Date.now(),
  };
}

function detectDeviceKind() {
  const ua = navigator.userAgent || '';
  if (/iPad|Tablet/i.test(ua)) return 'tablet';
  if (/Android|iPhone|Mobile/i.test(ua)) return 'phone';
  return 'desktop';
}

function safeLocalGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function safeSessionGet(key) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

function generateFriendlyName() {
  const stored = safeLocalGet('tether.nickname');
  if (stored && stored.trim()) return stored.trim().slice(0, 36);
  const adjs = ['Emerald', 'Amber', 'Cobalt', 'Solar', 'Arctic', 'Swift', 'Quantum', 'Velvet', 'Lunar', 'Coral'];
  const nouns = ['Falcon', 'Otter', 'Lynx', 'Fox', 'Heron', 'Panda', 'Dolphin', 'Raven', 'Tiger', 'Phoenix'];
  const b = randomBytes(2);
  const name = `${adjs[b[0] % adjs.length]} ${nouns[b[1] % nouns.length]}`;
  try { localStorage.setItem('tether.nickname', name); } catch {}
  return name;
}

export class TetherClient extends EventTarget {
  constructor() {
    super();
    this.peerId = safeSessionGet('tether.peerId') || `p_${randomId(9)}`;
    this.claimToken = safeSessionGet('tether.token') || randomId(24);
    try {
      sessionStorage.setItem('tether.peerId', this.peerId);
      sessionStorage.setItem('tether.token', this.claimToken);
    } catch {}

    this.displayName = generateFriendlyName();
    this.deviceKind = detectDeviceKind();
    this.radarVisible = safeLocalGet('tether.radar') !== '0';
    this.radarKeyPair = x25519KeyPair();

    this.ws = null;
    this.wsConnected = false;
    this._sessionReplaced = false;
    this._pendingPasswordInput = null;
    this.lanInterfaces = [];
    this.publicUrl = null;
    this.selectedShareOrigin = null;
    this.userPickedShareOrigin = false;
    this.iceServers = [{ urls: ['stun:stun.l.google.com:19302'] }];
    this.serverOffsetMs = 0;

    // Room state
    this.roomId = null;
    this.roomKeyBytes = null;
    this.roomKeyB64 = null;
    this.hostId = null;
    this.hostEpoch = 0;
    this.myJoinedSeq = 0;
    this.admitted = false;
    this.waitingStatus = null; // null | 'knocking' | 'password_required' | 'denied'

    this.policy = {
      requireApproval: false,
      passwordRequired: false,
      passwordVerifier: null, // Replicated among admitted peers so failover preserves room password!
      maxDownloadsPerFile: 0, // 0 = unlimited
      maxMembers: 50,
      expiresAtMs: null,
      locked: false,
    };

    this.radarPeers = [];
    this.peers = new Map();       // peerId -> PeerConnContext
    this.members = new Map();     // peerId -> { id, name, deviceKind, joinedSeq, admitted, verified, sasCode, suite }
    this.pendingKnocks = new Map(); // peerId -> { id, name, deviceKind, sasCode }
    this.localFiles = new Map();  // fileId -> { blob, meta }
    this.catalog = new Map();     // fileId -> FileMeta
    this.receivedBlobs = new Map(); // fileId -> { blob, name, path }
    this.feed = [];               // Array of chat/code/clipboard/screenshot items (max 150)

    // Screen sharing & transfer queue/busy state
    this.localScreenStream = null;
    this.remoteScreenStreams = new Map(); // peerId -> MediaStream
    this.activeOutgoingCount = 0;
    this.outgoingQueue = [];
    this.activeIncomingCount = 0;
    this.transfersPaused = false;
    this._incomingTransferStatus = new Map(); // xferId -> { queued, onStatus }
    this._globalPwFails = [];

    this.#startPingLoop();
  }

  get isHost() {
    return Boolean(this.roomId && this.hostId === this.peerId);
  }

  get isVerifiedRoom() {
    return this.roomKeyBytes !== null;
  }

  get isBusy() {
    return Boolean(
      this.activeOutgoingCount > 0 ||
      this.outgoingQueue.length > 0 ||
      this.activeIncomingCount > 0 ||
      this.localScreenStream ||
      (this.localFiles.size > 0 && this.members.size > 1)
    );
  }

  nowServerMs() {
    return Date.now() + this.serverOffsetMs;
  }

  emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  // ==========================================================================
  // 1. WebSocket Signaling & AirDrop-style LAN Radar
  // ==========================================================================

  connectSignaling() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.wsConnected = true;
      this.#wsSend({
        type: 'register',
        peerId: this.peerId,
        token: this.claimToken,
        displayName: this.displayName,
        deviceKind: this.deviceKind,
        radarVisible: this.radarVisible,
        radarPk: toBase64Url(this.radarKeyPair.publicKey),
      });
      this.emit('ws-status', { connected: true });
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      this.#handleWsMessage(msg);
    });

    ws.addEventListener('close', () => {
      this.wsConnected = false;
      this.emit('ws-status', { connected: false });
      if (!this._sessionReplaced) {
        setTimeout(() => this.connectSignaling(), 2000);
      }
    });
  }

  #wsSend(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  #startPingLoop() {
    setInterval(() => {
      this.#wsSend({ type: 'ping' });
      if (this.policy.expiresAtMs && this.nowServerMs() >= this.policy.expiresAtMs) {
        this.#handleRoomExpired();
      }
    }, 15_000);
  }

  setDisplayName(newName) {
    const clean = String(newName || '').trim().slice(0, 36);
    if (!clean) return;
    this.displayName = clean;
    try { localStorage.setItem('tether.nickname', clean); } catch {}
    this.#wsSend({ type: 'radar_update', displayName: clean });
    if (this.members.has(this.peerId)) {
      this.members.get(this.peerId).name = clean;
    }
    this.#broadcastControl({ t: 'member-rename', name: clean });
    this.emit('state-updated');
  }

  setRadarVisible(visible) {
    this.radarVisible = Boolean(visible);
    try { localStorage.setItem('tether.radar', this.radarVisible ? '1' : '0'); } catch {}
    this.#wsSend({
      type: 'radar_update',
      radarVisible: this.radarVisible,
      radarPk: toBase64Url(this.radarKeyPair.publicKey),
    });
    if (!this.radarVisible) {
      this.radarPeers = [];
    }
    this.emit('radar-updated', { peers: this.radarPeers, visible: this.radarVisible });
  }

  async inviteRadarPeer(targetPeer) {
    if (!targetPeer?.radarPk) throw new Error('Peer has no E2EE radar key');
    if (!this.roomId || !this.roomKeyB64) {
      await this.createNewRoom();
    }
    const sealedInvite = sealRadarInvite(targetPeer.radarPk, {
      roomId: this.roomId,
      roomKey: this.roomKeyB64,
      ts: Date.now(),
    });
    this.#wsSend({
      type: 'radar_invite',
      toPeerId: targetPeer.peerId,
      fromName: this.displayName,
      sealedInvite,
    });
  }

  // ==========================================================================
  // 2. Room Creation, Joining, & Security Policy Controls
  // ==========================================================================

  async createNewRoom({ roomId, ttlSeconds = 0, maxMembers = 50 } = {}) {
    const keyBytes = randomBytes(32);
    const keyB64 = toBase64Url(keyBytes);
    const slug = roomId || this.#generateSlug();
    await this.joinRoom(slug, keyB64, { ttlSeconds, maxMembers, updateUrl: true });
    return this.getShareUrl();
  }

  #generateSlug() {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    const b = randomBytes(10);
    const c = (i) => chars[b[i] % chars.length];
    return `${c(0)}${c(1)}${c(2)}-${c(3)}${c(4)}${c(5)}${c(6)}-${c(7)}${c(8)}${c(9)}`;
  }

  applyNetworkConfig(data) {
    if (!data || typeof data !== 'object') return;
    const list = Array.isArray(data.interfaces) ? data.interfaces : [];
    const pub = typeof data.publicUrl === 'string' && /^https?:\/\//i.test(data.publicUrl)
      ? data.publicUrl.replace(/\/+$/, '')
      : null;
    this.publicUrl = pub;
    this.lanInterfaces = list;

    const host = (location.hostname || '').toLowerCase();
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
    const isIpLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || (host.startsWith('[') && host.endsWith(']')) || host.includes(':');
    const isDomain = Boolean(host) && !isLoopback && !isIpLiteral;

    if (!this.userPickedShareOrigin) {
      if (isDomain) {
        // Accessed via a domain name: always use the domain cleanly for QR & share links
        this.selectedShareOrigin = location.origin;
      } else if (pub && (isLoopback || pub.startsWith('https://'))) {
        // Prefer configured --public-url when on localhost, or whenever an HTTPS public URL is configured
        this.selectedShareOrigin = pub;
      } else if (isLoopback && list.length > 0) {
        const primary = list.find((x) => x.primary) || list[0];
        this.selectedShareOrigin = primary?.url || null;
      } else {
        this.selectedShareOrigin = location.origin;
      }
    }

    this.emit('network-updated', {
      publicUrl: this.publicUrl,
      interfaces: this.lanInterfaces,
      selectedOrigin: this.selectedShareOrigin || location.origin,
    });
  }

  applyLanInterfaces(list) {
    this.applyNetworkConfig({ interfaces: list, publicUrl: this.publicUrl });
  }

  setShareOrigin(origin) {
    this.userPickedShareOrigin = true;
    this.selectedShareOrigin = origin || location.origin;
    this.emit('network-updated', {
      interfaces: this.lanInterfaces,
      selectedOrigin: this.selectedShareOrigin,
    });
  }

  getShareUrl(includeKey = true) {
    const origin = this.selectedShareOrigin || location.origin;
    if (!this.roomId) return origin;
    const base = `${origin}/r/${this.roomId}`;
    return (includeKey && this.roomKeyB64) ? `${base}#${this.roomKeyB64}` : base;
  }

  async joinRoom(roomId, roomKeyB64 = null, { ttlSeconds = 0, maxMembers = 50, updateUrl = true } = {}) {
    this.leaveRoom(false);
    this.roomId = roomId;
    if (roomKeyB64 && roomKeyB64.length >= 42) {
      try {
        const kb = fromBase64Url(roomKeyB64);
        if (kb.length === 32) {
          this.roomKeyBytes = kb;
          this.roomKeyB64 = toBase64Url(kb);
        }
      } catch {}
    }

    if (updateUrl) {
      const hash = this.roomKeyB64 ? `#${this.roomKeyB64}` : '';
      history.replaceState(null, '', `/r/${roomId}${hash}`);
    }

    this.members.set(this.peerId, {
      id: this.peerId,
      name: this.displayName,
      deviceKind: this.deviceKind,
      joinedSeq: 0,
      admitted: false,
      verified: this.isVerifiedRoom,
      sasCode: '------',
      suite: 'local',
    });

    if (this.wsConnected) {
      this.#wsSend({ type: 'join_room', roomId, ttlSeconds, maxMembers });
    }
    this.emit('room-changed');
  }

  leaveRoom(resetUrl = true) {
    this.emit('room-leaving');
    this.stopScreenShare();
    this.transfersPaused = false;
    for (const ctx of this.peers.values()) {
      ctx.close();
    }
    this.peers.clear();
    this.members.clear();
    this.pendingKnocks.clear();
    this.catalog.clear();
    this.localFiles.clear();
    this.receivedBlobs.clear();
    this.remoteScreenStreams.clear();
    this.feed = [];
    this.outgoingQueue = [];
    this._incomingTransferStatus.clear();
    this._globalPwFails = [];
    if (this.roomId) {
      this.#wsSend({ type: 'leave_room' });
    }
    this.roomId = null;
    this.roomKeyBytes = null;
    this.roomKeyB64 = null;
    this.hostId = null;
    this.admitted = false;
    this.waitingStatus = null;
    this._pendingPasswordInput = null;
    this.policy = {
      requireApproval: false,
      passwordRequired: false,
      passwordVerifier: null,
      maxDownloadsPerFile: 0,
      maxMembers: 50,
      expiresAtMs: null,
      locked: false,
    };
    if (resetUrl && location.pathname !== '/') {
      history.replaceState(null, '', '/');
    }
    this.emit('room-changed');
  }

  async updateSecurityPolicy({
    requireApproval,
    newPassword,
    clearPassword,
    maxDownloadsPerFile,
    maxMembers,
    ttlSeconds,
    clearTtl,
    locked,
  }) {
    if (!this.isHost) return;
    if (typeof requireApproval === 'boolean') this.policy.requireApproval = requireApproval;
    if (clearPassword) {
      this.policy.passwordRequired = false;
      this.policy.passwordVerifier = null;
    } else if (typeof newPassword === 'string' && newPassword.trim()) {
      this.policy.passwordVerifier = await deriveRoomPasswordVerifier(newPassword.trim(), this.roomId);
      this.policy.passwordRequired = true;
    }
    if (typeof maxDownloadsPerFile === 'number') {
      this.policy.maxDownloadsPerFile = Math.max(0, Math.floor(maxDownloadsPerFile));
    }
    if (typeof maxMembers === 'number') {
      this.policy.maxMembers = Math.min(256, Math.max(2, Math.floor(maxMembers)));
    }
    if (typeof locked === 'boolean') {
      this.policy.locked = locked;
    }

    // Update server-side capacity, lock, and TTL guard
    if (maxMembers !== undefined || ttlSeconds !== undefined || clearTtl || locked !== undefined) {
      this.#wsSend({
        type: 'room_policy_meta',
        ttlSeconds,
        clearTtl: Boolean(clearTtl),
        maxMembers: this.policy.maxMembers,
        locked: this.policy.locked,
      });
    }

    await this.#broadcastRoomSnapshot();
    this.emit('state-updated');
  }

  async submitRoomPassword(password) {
    if (!this.roomId) return;
    this._pendingPasswordInput = password;
    for (const ctx of this.peers.values()) {
      if (ctx.remoteId === this.hostId && ctx.lastPwNonce && ctx.handshake?.ready) {
        const verifier = await deriveRoomPasswordVerifier(password, this.roomId);
        const proof = buildPasswordProof(verifier, ctx.lastPwNonce, this.peerId);
        await ctx.sendControl({ t: 'pw-proof', proof });
      }
    }
  }

  async approveGuest(guestId) {
    if (!this.isHost) return;
    this.pendingKnocks.delete(guestId);
    const ctx = this.peers.get(guestId);
    if (ctx) {
      ctx.remoteAdmitted = true;
      ctx.passwordPassed = true;
    }
    if (this.members.has(guestId)) {
      this.members.get(guestId).admitted = true;
    } else {
      this.members.set(guestId, {
        id: guestId,
        name: ctx?.remoteName || 'Guest',
        deviceKind: ctx?.remoteDeviceKind || 'desktop',
        joinedSeq: ctx?.remoteJoinedSeq || 999,
        admitted: true,
        verified: this.isVerifiedRoom,
        sasCode: ctx?.handshake?.sasCode || '------',
        suite: ctx?.handshake?.suite || 'e2ee',
      });
    }
    this.#wsSend({ type: 'set_admitted', peerId: guestId, admitted: true });
    if (ctx?.handshake?.ready) {
      await ctx.sendControl(this.#buildWelcomeSnapshot());
      if (this.localScreenStream) {
        await this.#attachScreenTracksToPeer(ctx);
      }
    }
    await this.#broadcastRoomSnapshot();
    this.emit('state-updated');
  }

  async denyOrKickPeer(targetId, reason = 'denied_by_host') {
    if (!this.isHost) return;
    this.pendingKnocks.delete(targetId);
    const ctx = this.peers.get(targetId);
    if (ctx?.handshake?.ready) {
      await ctx.sendControl({ t: 'admission-denied', reason }).catch(() => {});
    }
    this.#wsSend({ type: 'set_admitted', peerId: targetId, kick: true, reason });
    this.#removePeer(targetId);
    await this.#broadcastRoomSnapshot();
    this.emit('state-updated');
  }

  // ==========================================================================
  // 3. Sharing Files, Folders, Clipboard, Code Snippets & Screenshots
  // ==========================================================================

  async shareFiles(fileListOrItems, customMaxDownloads = null) {
    if (!this.roomId) {
      await this.createNewRoom();
    }
    const maxDl = customMaxDownloads !== null ? customMaxDownloads : this.policy.maxDownloadsPerFile;
    const added = [];

    for (const item of fileListOrItems) {
      const file = item.file || item;
      const relPath = item.path || (file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(0, -1).join('/') : '');
      const id = `f_${randomId(9)}`;
      const thumb = await this.#maybeCreateImageThumbnail(file);
      const meta = {
        id,
        ownerId: this.peerId,
        ownerName: this.displayName,
        name: file.name,
        path: relPath,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        thumb,
        maxDownloads: maxDl,
        downloadsCount: 0,
        addedAt: Date.now(),
      };
      this.localFiles.set(id, { blob: file, meta });
      this.catalog.set(id, meta);
      added.push(meta);
    }

    if (added.length) {
      await this.#broadcastControl({ t: 'catalog-add', files: added });
      this.emit('state-updated');
    }
    return added;
  }

  async unshareFile(fileId) {
    const meta = this.catalog.get(fileId);
    if (!meta) return;
    if (meta.ownerId !== this.peerId && !this.isHost) return;
    this.localFiles.delete(fileId);
    this.catalog.delete(fileId);
    await this.#broadcastControl({ t: 'catalog-remove', fileIds: [fileId] });
    this.emit('state-updated');
  }

  async sendWorkspaceItem({ kind = 'chat', text = '', lang = 'text', title = '', imageDataUrl = null }) {
    if (!this.roomId) {
      await this.createNewRoom();
    }
    const item = {
      id: `m_${randomId(8)}`,
      fromId: this.peerId,
      fromName: this.displayName,
      kind, // 'chat' | 'code' | 'clipboard' | 'screenshot'
      text: String(text || '').slice(0, 64_000),
      lang,
      title: String(title || '').slice(0, 80),
      imageDataUrl: imageDataUrl && imageDataUrl.length <= 1_800_000 ? imageDataUrl : null,
      at: Date.now(),
    };
    this.#appendFeedItem(item);
    await this.#broadcastControl({ t: 'feed-item', item });
    return item;
  }

  #appendFeedItem(item) {
    if (!item?.id || this.feed.some((x) => x.id === item.id)) return;
    const clean = sanitizeIncomingFeedItem(item, item.fromId, item.fromName);
    if (!clean) return;
    this.feed.push(clean);
    if (this.feed.length > 150) this.feed.splice(0, this.feed.length - 150);
    this.emit('feed-updated', { item: clean });
  }

  async #maybeCreateImageThumbnail(file) {
    if (!file.type?.startsWith('image/') || file.size > 25 * 1024 * 1024) return null;
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 96 / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bmp, 0, 0, w, h);
      bmp.close?.();
      return canvas.toDataURL('image/webp', 0.72);
    } catch {
      return null;
    }
  }

  // ==========================================================================
  // 4. Downloading & Live-Previewing Files Over E2EE Channels
  // ==========================================================================

  setTransfersPaused(paused) {
    this.transfersPaused = paused;
    this.#broadcastControl({ t: 'transfer-pause', paused });
    this.emit('transfer-activity');
  }

  async downloadFile(fileId, { autoTriggerSave = true, fileHandle = null, onProgress, onStatus, signal } = {}) {
    const meta = this.catalog.get(fileId);
    if (!meta) throw new Error('File no longer available');

    if (meta.ownerId === this.peerId) {
      const local = this.localFiles.get(fileId);
      if (!local) throw new Error('Local file missing');
      if (autoTriggerSave) {
        const { triggerBlobDownload } = await import('./sink.js');
        triggerBlobDownload(local.blob, meta.name);
      }
      return { blob: local.blob, size: meta.size, mode: 'local' };
    }

    const sink = await openDownloadSink({
      fileId: meta.id,
      name: meta.name,
      mime: meta.mime,
      expectedSize: meta.size,
      resume: true,
      autoTriggerSave,
      fileHandle,
    });

    const hasher = new StreamingSha256();
    await sink.readExistingPrefix((prefixChunk) => hasher.update(prefixChunk));

    let currentOffset = sink.startOffset <= meta.size ? sink.startOffset : 0;
    const baseOffset = currentOffset;
    const startedAt = performance.now();

    this.activeIncomingCount++;
    this.emit('transfer-activity');
    try {
      for (let attempt = 0; attempt <= AUTO_RESUME_DELAYS_MS.length; attempt++) {
        if (signal?.aborted) {
          throw new TransferError('cancelled', 'Download cancelled', { resumable: false, receivedBytes: currentOffset });
        }

        let xferId = null;
        try {
          const peerCtx = this.peers.get(meta.ownerId);
          if (!peerCtx || !peerCtx.handshake?.ready) {
            throw new TransferError('owner-reconnecting', 'Owner peer is temporarily disconnected', {
              resumable: true,
              receivedBytes: currentOffset,
            });
          }

          xferId = `xf_${randomId(9)}`;
          const statusEntry = { queued: false, onStatus };
          this._incomingTransferStatus.set(xferId, statusEntry);

          const cipher = await peerCtx.handshake.deriveTransferChannel(xferId, 'receiver');
          const dc = peerCtx.pc.createDataChannel(`xfer:${xferId}`, { ordered: true });

          const res = await receiveTransferAttempt({
            dc,
            cipher,
            sink,
            hasher,
            fileMeta: meta,
            startOffset: currentOffset,
            baseOffset,
            startedAt,
            onProgress: (p) => {
              if (statusEntry.queued) {
                statusEntry.queued = false;
                onStatus?.(null);
              }
              onProgress?.(p);
            },
            signal,
            isQueuedFn: () => statusEntry.queued || this.transfersPaused || peerCtx.transfersPaused,
            sendResumeOffsetRequest: async (offset) => {
              if (this.transfersPaused) await peerCtx.sendControl({ t: 'transfer-pause', paused: true });
              await peerCtx.sendControl({
                t: 'xfer-get',
                xferId,
                fileId,
                offset,
              });
            },
          });

          if (res.blob && res.size <= 150 * 1024 * 1024) {
            this.receivedBlobs.set(fileId, { blob: res.blob, name: meta.name, path: meta.path });
          }
          return res;
        } catch (err) {
          if (err?.receivedBytes > currentOffset) {
            currentOffset = err.receivedBytes;
          }
          const canRetry =
            err?.resumable === true &&
            !signal?.aborted &&
            this.catalog.has(fileId) &&
            attempt < AUTO_RESUME_DELAYS_MS.length;
          if (!canRetry) {
            throw err;
          }
          const delayMs = AUTO_RESUME_DELAYS_MS[attempt];
          onStatus?.({
            state: 'retrying',
            attempt: attempt + 1,
            maxAttempts: AUTO_RESUME_DELAYS_MS.length,
            delayMs,
          });
          await abortableSleep(delayMs, signal);
        } finally {
          if (xferId) this._incomingTransferStatus.delete(xferId);
        }
      }
      throw new TransferError('retries-exhausted', 'Transfer failed after automatic retries', { resumable: false });
    } catch (err) {
      const keepPartial = err?.code !== 'checksum-mismatch';
      await sink.abort(keepPartial).catch(() => {});
      throw err;
    } finally {
      this.activeIncomingCount = Math.max(0, this.activeIncomingCount - 1);
      this.emit('transfer-activity');
    }
  }

  async previewFile(fileId, maxBytes = 6 * 1024 * 1024) {
    const meta = this.catalog.get(fileId);
    if (!meta) throw new Error('File not found');

    if (meta.ownerId === this.peerId) {
      const local = this.localFiles.get(fileId);
      if (!local) throw new Error('Local file missing');
      const cap = Math.min(local.blob.size, maxBytes);
      return {
        blob: local.blob.slice(0, cap, meta.mime),
        totalSize: local.blob.size,
        previewBytes: cap,
        truncated: local.blob.size > cap,
      };
    }

    const peerCtx = this.peers.get(meta.ownerId);
    if (!peerCtx || !peerCtx.handshake?.ready) {
      throw new Error('Owner peer is not connected');
    }

    const xferId = `pv_${randomId(9)}`;
    const cipher = await peerCtx.handshake.deriveTransferChannel(xferId, 'receiver');
    const dc = peerCtx.pc.createDataChannel(`prev:${xferId}`, { ordered: true });
    return receiveIncomingPreview({
      dc,
      cipher,
      mime: meta.mime,
      sendPreviewRequest: () => peerCtx.sendControl({ t: 'preview-get', xferId, fileId, maxBytes }),
    });
  }

  // ==========================================================================
  // 5. P2P WebRTC Screen & System Audio Sharing (E2EE Renegotiated)
  // ==========================================================================

  async startScreenShare({ withAudio = true, externalStream = null } = {}) {
    if (!externalStream && !navigator.mediaDevices?.getDisplayMedia) {
      throw new Error('Screen sharing is not supported in this browser/context');
    }
    if (!this.roomId) {
      await this.createNewRoom();
    }
    this.stopScreenShare();

    const room = this.roomId;
    const stream = externalStream || await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60, max: 60 } },
      audio: withAudio,
    });
    if (room !== this.roomId) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    this.localScreenStream = stream;
    const video = stream.getVideoTracks()[0];
    if (video && 'contentHint' in video) video.contentHint = 'detail';
    for (const event of ['mute', 'unmute']) {
      video?.addEventListener(event, () => {
        if (stream === this.localScreenStream) this.emit('meeting-sync');
      });
    }

    stream.getVideoTracks()[0]?.addEventListener('ended', () => {
      if (stream === this.localScreenStream) this.stopScreenShare();
    });

    this.emit('screen-updated', { localStream: stream, remoteStreams: this.remoteScreenStreams });
    for (const ctx of this.peers.values()) {
      if (stream !== this.localScreenStream) return;
      if (this.admitted && ctx.handshake?.ready && ctx.remoteAdmitted) {
        await this.#attachScreenTracksToPeer(ctx);
      }
    }
    if (stream === this.localScreenStream) await this.#broadcastControl({ t: 'screen-status', active: true });
    return stream;
  }

  stopScreenShare() {
    if (!this.localScreenStream) return;
    for (const track of this.localScreenStream.getTracks()) {
      track.stop();
    }
    for (const ctx of this.peers.values()) {
      if (ctx.screenSenders?.length) {
        for (const sender of ctx.screenSenders) {
          try { ctx.pc.removeTrack(sender); } catch {}
        }
        ctx.screenSenders = [];
        this.#renegotiateOverE2ee(ctx).catch(() => {});
      }
    }
    this.localScreenStream = null;
    this.#broadcastControl({ t: 'screen-status', active: false }).catch(() => {});
    this.emit('screen-updated', { localStream: null, remoteStreams: this.remoteScreenStreams });
  }

  async #attachScreenTracksToPeer(ctx) {
    if (!this.localScreenStream) return;
    ctx.screenSenders = ctx.screenSenders || [];
    if (ctx.screenSenders.length) return;
    for (const track of this.localScreenStream.getTracks()) {
      const sender = ctx.pc.addTrack(track, this.localScreenStream);
      ctx.screenSenders.push(sender);
    }
    await this.#renegotiateOverE2ee(ctx);
  }

  async #renegotiateOverE2ee(ctx) {
    if (!ctx.handshake?.ready) return;
    const offer = await ctx.pc.createOffer();
    await ctx.pc.setLocalDescription(offer);
    await ctx.sendControl({ t: 'e2ee-sdp-offer', sdp: ctx.pc.localDescription });
  }

  // ==========================================================================
  // 6. Signaling Event Handlers & Automatic Host Failover
  // ==========================================================================

  #handleWsMessage(msg) {
    switch (msg.type) {
      case 'registered': {
        if (Array.isArray(msg.iceServers) && msg.iceServers.length) {
          this.iceServers = msg.iceServers;
        }
        if (Array.isArray(msg.lanInterfaces)) {
          this.applyLanInterfaces(msg.lanInterfaces);
        }
        if (typeof msg.serverTimeMs === 'number') {
          this.serverOffsetMs = msg.serverTimeMs - Date.now();
        }
        if (this.roomId) {
          this.#wsSend({
            type: 'join_room',
            roomId: this.roomId,
            maxMembers: this.policy.maxMembers,
          });
        }
        break;
      }
      case 'replaced': {
        this._sessionReplaced = true;
        try { this.ws?.close(); } catch {}
        break;
      }
      case 'pong': {
        if (typeof msg.serverTimeMs === 'number') {
          this.serverOffsetMs = msg.serverTimeMs - Date.now();
        }
        break;
      }
      case 'radar_peers': {
        this.radarPeers = Array.isArray(msg.peers) ? msg.peers : [];
        this.emit('radar-updated', { peers: this.radarPeers, visible: this.radarVisible });
        break;
      }
      case 'radar_invite': {
        try {
          const opened = openRadarInvite(this.radarKeyPair.secretKey, msg.sealedInvite);
          if (opened?.roomId && opened?.roomKey) {
            this.emit('radar-invite', {
              fromPeerId: msg.fromPeerId,
              fromName: msg.fromName || 'Nearby Device',
              roomId: opened.roomId,
              roomKey: opened.roomKey,
            });
          }
        } catch {
          // Invalid or tampered invite silently ignored
        }
        break;
      }
      case 'room_joined': {
        this.hostId = msg.hostId;
        this.hostEpoch = msg.hostEpoch || 1;
        this.myJoinedSeq = msg.joinedSeq || 1;
        this.policy.expiresAtMs = msg.expiresAtMs ?? null;
        this.policy.maxMembers = msg.maxMembers ?? 50;
        this.policy.locked = Boolean(msg.locked);
        if (typeof msg.serverTimeMs === 'number') {
          this.serverOffsetMs = msg.serverTimeMs - Date.now();
        }

        const iAmHost = this.hostId === this.peerId;
        this.admitted = iAmHost;
        this.waitingStatus = iAmHost ? null : 'knocking';

        const me = this.members.get(this.peerId);
        if (me) {
          me.joinedSeq = this.myJoinedSeq;
          me.admitted = this.admitted;
        }

        for (const p of msg.peers || []) {
          if (p.peerId !== this.peerId) {
            // Do not blindly trust signaling server's admitted flag; Host E2EE snapshot is authoritative.
            this.#ensurePeerConnection(p.peerId, p.joinedSeq);
          }
        }
        this.emit('state-updated');
        break;
      }
      case 'room_error': {
        this.emit('room-error', { code: msg.code, message: msg.message });
        break;
      }
      case 'peer_joined': {
        if (msg.peerId && msg.peerId !== this.peerId) {
          this.#ensurePeerConnection(msg.peerId, msg.joinedSeq || 999);
        }
        break;
      }
      case 'peer_left': {
        this.#removePeer(msg.peerId);
        this.emit('state-updated');
        break;
      }
      case 'host_changed': {
        const prevHost = this.hostId;
        this.hostId = msg.newHostId;
        this.hostEpoch = msg.hostEpoch || (this.hostEpoch + 1);
        const newHostCtx = this.peers.get(this.hostId);
        if (newHostCtx) newHostCtx.remoteAdmitted = true;
        this.emit('host-failover', {
          oldHostId: prevHost,
          newHostId: this.hostId,
          iAmNewHost: this.isHost,
          hostEpoch: this.hostEpoch,
        });

        if (this.isHost) {
          this.admitted = true;
          this.waitingStatus = null;
          if (this.members.has(this.peerId)) {
            this.members.get(this.peerId).admitted = true;
          }
          // Broadcast authoritative state replica from new Host to all connected peers
          this.#broadcastRoomSnapshot().catch(() => {});
        }
        this.emit('state-updated');
        break;
      }
      case 'room_meta_updated': {
        this.policy.expiresAtMs = msg.expiresAtMs ?? null;
        this.policy.maxMembers = msg.maxMembers ?? this.policy.maxMembers;
        this.policy.locked = Boolean(msg.locked);
        if (typeof msg.serverTimeMs === 'number') {
          this.serverOffsetMs = msg.serverTimeMs - Date.now();
        }
        this.emit('state-updated');
        break;
      }
      case 'kicked': {
        this.waitingStatus = 'denied';
        this.emit('kicked', { reason: msg.reason });
        this.leaveRoom(true);
        break;
      }
      case 'room_expired': {
        this.#handleRoomExpired();
        break;
      }
      case 'signal': {
        this.#handleWebRtcSignal(msg.fromPeerId, msg.payload);
        break;
      }
    }
  }

  #handleRoomExpired() {
    if (!this.roomId) return;
    this.emit('room-expired', { roomId: this.roomId });
    this.leaveRoom(true);
  }

  #removePeer(peerId) {
    const ctx = this.peers.get(peerId);
    if (ctx) {
      ctx.close();
      this.peers.delete(peerId);
    }
    this.members.delete(peerId);
    this.emit('meeting-sync');
    this.pendingKnocks.delete(peerId);
    this.outgoingQueue = this.outgoingQueue.filter((q) => q.ctx.remoteId !== peerId);
    if (this.remoteScreenStreams.delete(peerId)) {
      this.emit('screen-updated', { localStream: this.localScreenStream, remoteStreams: this.remoteScreenStreams });
    }
    // Remove files owned by the departed peer
    let changed = false;
    for (const [fid, f] of this.catalog.entries()) {
      if (f.ownerId === peerId) {
        this.catalog.delete(fid);
        changed = true;
      }
    }
    if (changed) this.emit('state-updated');
  }

  // ==========================================================================
  // 7. Per-Peer WebRTC Connection + TH03 Handshake + Control Protocol
  // ==========================================================================

  #shouldInitiateTo(remoteId, remoteJoinedSeq) {
    if (this.myJoinedSeq && remoteJoinedSeq && this.myJoinedSeq !== remoteJoinedSeq) {
      return this.myJoinedSeq < remoteJoinedSeq;
    }
    return this.peerId < remoteId;
  }

  #ensurePeerConnection(remoteId, remoteJoinedSeq) {
    const existing = this.peers.get(remoteId);
    if (existing) {
      const st = existing.pc.connectionState;
      if (st !== 'failed' && st !== 'closed') {
        return existing;
      }
      existing.close();
      this.peers.delete(remoteId);
    }

    const initiator = this.#shouldInitiateTo(remoteId, remoteJoinedSeq);
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const handshake = new PeerLinkHandshake({
      initiator,
      localId: this.peerId,
      remoteId,
      roomKeyBytes: this.roomKeyBytes,
    });

    const ctx = {
      remoteId,
      remoteJoinedSeq,
      remoteAdmitted: remoteId === this.hostId,
      remoteName: 'Peer',
      remoteDeviceKind: 'desktop',
      passwordPassed: false,
      lastPwNonce: null,
      pwFailTimestamps: [],
      initiator,
      pc,
      handshake,
      controlDc: null,
      sendChain: Promise.resolve(),
      pendingTransferChannels: new Map(), // xferId -> RTCDataChannel
      iceQueue: [],
      remoteDescSet: false,
      screenSenders: [],
      sendControl(obj) {
        // Strictly serialize seal() + send() so async WebCrypto AES-GCM never reorders TH03 sequence numbers!
        const task = this.sendChain.then(async () => {
          if (!this.handshake.ready || !this.controlDc || this.controlDc.readyState !== 'open') return;
          const frame = await this.handshake.control.seal(
            FRAME_TYPE.CONTROL,
            0,
            utf8Encode(JSON.stringify(obj))
          );
          if (this.controlDc && this.controlDc.readyState === 'open') {
            this.controlDc.send(frame);
          }
        });
        this.sendChain = task.catch(() => {});
        return task;
      },
      close() {
        try { this.controlDc?.close(); } catch {}
        try { this.pc.close(); } catch {}
      },
    };

    this.peers.set(remoteId, ctx);

    pc.addEventListener('connectionstatechange', () => {
      if (this.peers.get(remoteId) === ctx && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) {
        this.#removePeer(remoteId);
        this.emit('state-updated');
      }
    });

    pc.addEventListener('icecandidate', (ev) => {
      if (ev.candidate) {
        this.#wsSend({
          type: 'signal',
          toPeerId: remoteId,
          payload: { kind: 'ice', candidate: ev.candidate },
        });
      }
    });

    pc.addEventListener('track', (ev) => {
      const stream = ev.streams?.[0] || new MediaStream([ev.track]);
      this.remoteScreenStreams.set(remoteId, stream);
      ev.track.addEventListener('ended', () => {
        if (this.remoteScreenStreams.get(remoteId) !== stream || ev.track.kind !== 'video') return;
        this.remoteScreenStreams.delete(remoteId);
        this.emit('screen-updated', { localStream: this.localScreenStream, remoteStreams: this.remoteScreenStreams });
      });
      this.emit('screen-updated', { localStream: this.localScreenStream, remoteStreams: this.remoteScreenStreams });
    });

    pc.addEventListener('datachannel', (ev) => {
      const dc = ev.channel;
      if (dc.label === 'th-control') {
        this.#bindControlChannel(ctx, dc);
      } else if (dc.label.startsWith('xfer:') || dc.label.startsWith('prev:')) {
        const xferId = dc.label.slice(5);
        if (ctx.waitingResolvers?.has(xferId)) {
          const resolve = ctx.waitingResolvers.get(xferId);
          ctx.waitingResolvers.delete(xferId);
          resolve(dc);
        } else {
          ctx.pendingTransferChannels.set(xferId, dc);
        }
      }
    });

    if (initiator) {
      const dc = pc.createDataChannel('th-control', { ordered: true });
      this.#bindControlChannel(ctx, dc);
      this.#startInitialOffer(ctx).catch(() => {});
    }

    return ctx;
  }

  async #startInitialOffer(ctx) {
    const offer = await ctx.pc.createOffer();
    await ctx.pc.setLocalDescription(offer);
    const mac = signSdpFingerprint(
      this.roomKeyBytes,
      'offer',
      this.peerId,
      ctx.remoteId,
      ctx.pc.localDescription.sdp
    );
    this.#wsSend({
      type: 'signal',
      toPeerId: ctx.remoteId,
      payload: { kind: 'offer', sdp: ctx.pc.localDescription, mac },
    });
  }

  async #handleWebRtcSignal(fromPeerId, payload) {
    if (!payload || typeof payload !== 'object') return;
    const ctx = this.#ensurePeerConnection(fromPeerId, 999);

    if (payload.kind === 'offer') {
      if (this.roomKeyBytes) {
        const ok = verifySdpFingerprint(
          this.roomKeyBytes,
          'offer',
          fromPeerId,
          this.peerId,
          payload.sdp?.sdp,
          payload.mac
        );
        if (!ok) {
          this.emit('security-alert', { peerId: fromPeerId, reason: 'SDP DTLS fingerprint MAC mismatch!' });
          this.#removePeer(fromPeerId);
          return;
        }
      }
      await ctx.pc.setRemoteDescription(payload.sdp);
      ctx.remoteDescSet = true;
      for (const c of ctx.iceQueue.splice(0)) {
        await ctx.pc.addIceCandidate(c).catch(() => {});
      }
      const answer = await ctx.pc.createAnswer();
      await ctx.pc.setLocalDescription(answer);
      const mac = signSdpFingerprint(
        this.roomKeyBytes,
        'answer',
        this.peerId,
        fromPeerId,
        ctx.pc.localDescription.sdp
      );
      this.#wsSend({
        type: 'signal',
        toPeerId: fromPeerId,
        payload: { kind: 'answer', sdp: ctx.pc.localDescription, mac },
      });
    } else if (payload.kind === 'answer') {
      if (this.roomKeyBytes) {
        const ok = verifySdpFingerprint(
          this.roomKeyBytes,
          'answer',
          fromPeerId,
          this.peerId,
          payload.sdp?.sdp,
          payload.mac
        );
        if (!ok) {
          this.emit('security-alert', { peerId: fromPeerId, reason: 'SDP DTLS fingerprint MAC mismatch!' });
          this.#removePeer(fromPeerId);
          return;
        }
      }
      await ctx.pc.setRemoteDescription(payload.sdp);
      ctx.remoteDescSet = true;
      for (const c of ctx.iceQueue.splice(0)) {
        await ctx.pc.addIceCandidate(c).catch(() => {});
      }
    } else if (payload.kind === 'ice' && payload.candidate) {
      if (ctx.remoteDescSet) {
        await ctx.pc.addIceCandidate(payload.candidate).catch(() => {});
      } else {
        ctx.iceQueue.push(payload.candidate);
      }
    }
  }

  #bindControlChannel(ctx, dc) {
    ctx.controlDc = dc;
    dc.binaryType = 'arraybuffer';
    let handshakeStage = ctx.initiator ? 'await-accept' : 'await-hello';
    let msgChain = Promise.resolve();

    dc.addEventListener('open', () => {
      if (ctx.initiator) {
        const hello = ctx.handshake.createHello();
        dc.send(JSON.stringify(hello));
      }
    });

    dc.addEventListener('message', (ev) => {
      msgChain = msgChain.then(async () => {
        if (!ctx.handshake.ready || handshakeStage !== 'sealed') {
          const text = typeof ev.data === 'string' ? ev.data : utf8Decode(new Uint8Array(ev.data));
          const hsMsg = JSON.parse(text);

          if (!ctx.initiator && handshakeStage === 'await-hello' && hsMsg.t === 'th-hello') {
            const accept = await ctx.handshake.acceptHello(hsMsg);
            handshakeStage = 'await-confirm';
            dc.send(JSON.stringify(accept));
            return;
          }
          if (ctx.initiator && handshakeStage === 'await-accept' && hsMsg.t === 'th-accept') {
            const confirm = await ctx.handshake.acceptAccept(hsMsg);
            handshakeStage = 'sealed';
            dc.send(JSON.stringify(confirm));
            await this.#onEncryptedLinkReady(ctx);
            return;
          }
          if (!ctx.initiator && handshakeStage === 'await-confirm' && hsMsg.t === 'th-confirm') {
            ctx.handshake.verifyInitiatorConfirm(hsMsg);
            handshakeStage = 'sealed';
            await this.#onEncryptedLinkReady(ctx);
            return;
          }
          throw new Error('Unexpected plaintext frame on control channel');
        }

        // Post-handshake: strictly accept ONLY TH03 AEAD sealed binary frames!
        if (typeof ev.data === 'string') {
          throw new Error('Rejected unencrypted text after handshake');
        }
        const opened = await ctx.handshake.control.open(new Uint8Array(ev.data));
        if (opened.type !== FRAME_TYPE.CONTROL) return;
        const msg = JSON.parse(utf8Decode(opened.payload));
        await this.#handleEncryptedControlMessage(ctx, msg);
      }).catch((err) => {
        console.warn(`[Tether] Closing insecure/broken link with ${ctx.remoteId}:`, err.message);
        this.#removePeer(ctx.remoteId);
        this.emit('state-updated');
      });
    });
  }

  async #onEncryptedLinkReady(ctx) {
    // Announce our identity over the sealed channel
    await ctx.sendControl({
      t: 'peer-intro',
      meeting: 1,
      name: this.displayName,
      deviceKind: this.deviceKind,
      joinedSeq: this.myJoinedSeq,
    });

    if (this.admitted && ctx.remoteAdmitted && this.localFiles.size > 0) {
      const myFiles = [...this.localFiles.values()].map((f) => f.meta);
      await ctx.sendControl({ t: 'catalog-add', files: myFiles });
    }
  }

  async #handleEncryptedControlMessage(ctx, msg) {
    if (!msg || typeof msg.t !== 'string') return;

    // 1. Peer intro & Host Admission Gate
    if (msg.t === 'peer-intro') {
      ctx.meeting = msg.meeting === 1;
      ctx.remoteName = String(msg.name || 'Peer').slice(0, 36);
      ctx.remoteDeviceKind = String(msg.deviceKind || 'desktop').slice(0, 16);
      if (typeof msg.joinedSeq === 'number') ctx.remoteJoinedSeq = msg.joinedSeq;

      if (this.isHost) {
        if (this.policy.passwordRequired && !ctx.passwordPassed) {
          ctx.lastPwNonce = randomId(18);
          await ctx.sendControl({ t: 'pw-challenge', nonce: ctx.lastPwNonce });
          return;
        }
        if (this.policy.requireApproval && !ctx.remoteAdmitted) {
          this.pendingKnocks.set(ctx.remoteId, {
            id: ctx.remoteId,
            name: ctx.remoteName,
            deviceKind: ctx.remoteDeviceKind,
            sasCode: ctx.handshake.sasCode,
          });
          await ctx.sendControl({ t: 'waiting-approval' });
          this.emit('knock-received', { peerId: ctx.remoteId, name: ctx.remoteName });
          this.emit('state-updated');
          return;
        }
        await this.approveGuest(ctx.remoteId);
      } else if (this.admitted) {
        // Non-host mesh link: update member SAS & suite info
        if (this.members.has(ctx.remoteId)) {
          const m = this.members.get(ctx.remoteId);
          m.sasCode = ctx.handshake.sasCode;
          m.suite = ctx.handshake.suite;
        }
        if (this.localScreenStream && ctx.remoteAdmitted) {
          await this.#attachScreenTracksToPeer(ctx);
        }
        this.emit('state-updated');
      }
      this.emit('meeting-sync');
      return;
    }

    if (msg.t === 'pw-challenge' && ctx.remoteId === this.hostId) {
      ctx.lastPwNonce = msg.nonce;
      if (this._pendingPasswordInput) {
        await this.submitRoomPassword(this._pendingPasswordInput);
      } else {
        this.waitingStatus = 'password_required';
        this.emit('password-prompt');
        this.emit('state-updated');
      }
      return;
    }

    if (msg.t === 'pw-proof' && this.isHost) {
      if (!ctx.lastPwNonce || !this.policy.passwordVerifier) return;

      const now = Date.now();
      const cutoff = now - PW_WINDOW_MS;
      ctx.pwFailTimestamps = (ctx.pwFailTimestamps || []).filter((ts) => ts > cutoff);
      this._globalPwFails = this._globalPwFails.filter((ts) => ts > cutoff);

      if (ctx.pwFailTimestamps.length >= PW_MAX_FAILS_PEER || this._globalPwFails.length >= PW_MAX_FAILS_GLOBAL) {
        const oldest = ctx.pwFailTimestamps.length >= PW_MAX_FAILS_PEER
          ? ctx.pwFailTimestamps[0]
          : this._globalPwFails[0];
        const retryAfterSec = Math.max(1, Math.ceil((oldest + PW_WINDOW_MS - now) / 1000));
        await ctx.sendControl({ t: 'pw-invalid', nonce: ctx.lastPwNonce, retryAfterSec });
        return;
      }

      const ok = verifyPasswordProof(this.policy.passwordVerifier, ctx.lastPwNonce, ctx.remoteId, msg.proof);
      if (!ok) {
        ctx.pwFailTimestamps.push(now);
        this._globalPwFails.push(now);
        ctx.lastPwNonce = randomId(18);
        let retryAfterSec = 0;
        if (ctx.pwFailTimestamps.length >= PW_MAX_FAILS_PEER || this._globalPwFails.length >= PW_MAX_FAILS_GLOBAL) {
          const oldest = ctx.pwFailTimestamps.length >= PW_MAX_FAILS_PEER
            ? ctx.pwFailTimestamps[0]
            : this._globalPwFails[0];
          retryAfterSec = Math.max(1, Math.ceil((oldest + PW_WINDOW_MS - now) / 1000));
        }
        await ctx.sendControl({ t: 'pw-invalid', nonce: ctx.lastPwNonce, retryAfterSec });
        return;
      }
      ctx.passwordPassed = true;
      if (this.policy.requireApproval && !ctx.remoteAdmitted) {
        this.pendingKnocks.set(ctx.remoteId, {
          id: ctx.remoteId,
          name: ctx.remoteName,
          deviceKind: ctx.remoteDeviceKind,
          sasCode: ctx.handshake.sasCode,
        });
        await ctx.sendControl({ t: 'waiting-approval' });
        this.emit('knock-received', { peerId: ctx.remoteId, name: ctx.remoteName });
        this.emit('state-updated');
      } else {
        await this.approveGuest(ctx.remoteId);
      }
      return;
    }

    if (msg.t === 'pw-invalid' && ctx.remoteId === this.hostId) {
      ctx.lastPwNonce = msg.nonce;
      this._pendingPasswordInput = null;
      this.waitingStatus = 'password_required';
      this.emit('password-invalid', { retryAfterSec: Number(msg.retryAfterSec) || 0 });
      return;
    }

    if (msg.t === 'waiting-approval' && ctx.remoteId === this.hostId) {
      this.waitingStatus = 'knocking';
      this.emit('state-updated');
      return;
    }

    if (msg.t === 'admission-denied' && ctx.remoteId === this.hostId) {
      this.waitingStatus = 'denied';
      this.emit('kicked', { reason: msg.reason });
      this.leaveRoom(true);
      return;
    }

    // Security gate: ONLY admitted local peer may accept workspace data, and ONLY from admitted remote peers!
    // Exception: Host's authoritative room-snapshot grants us admission below.
    if (msg.t === 'room-snapshot' && ctx.remoteId === this.hostId) {
      this.admitted = true;
      this.waitingStatus = null;
      this._pendingPasswordInput = null;
      ctx.remoteAdmitted = true;
      this.hostEpoch = Math.max(this.hostEpoch, msg.hostEpoch || 1);
      if (msg.policy) {
        this.policy = { ...this.policy, ...msg.policy };
      }

      const newlyAdmittedPeers = [];
      if (Array.isArray(msg.members)) {
        const snapshotIds = new Set([this.peerId]);
        for (const m of msg.members) {
          if (!m || typeof m.id !== 'string') continue;
          snapshotIds.add(m.id);
          const peerConn = this.peers.get(m.id);
          const wasAdmitted = peerConn ? peerConn.remoteAdmitted : false;
          const nowAdmitted = Boolean(m.admitted) || m.id === this.hostId;
          if (peerConn) {
            peerConn.remoteAdmitted = nowAdmitted;
            if (!wasAdmitted && nowAdmitted && m.id !== this.peerId) {
              newlyAdmittedPeers.push(peerConn);
            }
          }
          this.members.set(m.id, {
            ...m,
            admitted: nowAdmitted,
            sasCode: m.id === this.peerId ? 'LOCAL' : (peerConn?.handshake?.sasCode || m.sasCode || '------'),
            suite: m.id === this.peerId ? 'local' : (peerConn?.handshake?.suite || 'e2ee'),
          });
        }
        // Remove members dropped/kicked by Host
        for (const existingId of [...this.members.keys()]) {
          if (!snapshotIds.has(existingId)) {
            this.members.delete(existingId);
            const droppedCtx = this.peers.get(existingId);
            if (droppedCtx) droppedCtx.remoteAdmitted = false;
          }
        }
      }
      if (Array.isArray(msg.catalog)) {
        for (const f of msg.catalog) {
          if (f && f.ownerId !== this.peerId) {
            const clean = sanitizeIncomingFileMeta(f, f.ownerId, f.ownerName);
            if (clean) this.catalog.set(clean.id, clean);
          }
        }
      }
      if (Array.isArray(msg.feed)) {
        for (const item of msg.feed) {
          this.#appendFeedItem(item);
        }
      }
      // Share our own queued local files to newly admitted peers / room once admitted
      if (this.localFiles.size > 0) {
        const myFiles = [...this.localFiles.values()].map((f) => f.meta);
        await this.#broadcastControl({ t: 'catalog-add', files: myFiles });
      }
      // Attach active local screen stream to any peer just admitted by Host
      if (this.localScreenStream) {
        for (const peerConn of newlyAdmittedPeers) {
          if (peerConn.handshake?.ready && !(peerConn.screenSenders?.length)) {
            await this.#attachScreenTracksToPeer(peerConn);
          }
        }
      }
      this.emit('state-updated');
      return;
    }

    // Strict zero-trust admission gate for ALL peers (both Host AND Members):
    // Reject all workspace, file, preview, and screen messages unless BOTH sides are admitted!
    if (!this.admitted || !ctx.remoteAdmitted) {
      return;
    }

    // 3. Mesh Workspace Operations
    switch (msg.t) {
      case 'meeting':
        if (ctx.meeting && this.peers.get(ctx.remoteId) === ctx) {
          this.emit('meeting-message', { ctx, msg });
        }
        break;
      case 'transfer-pause':
        ctx.transfersPaused = msg.paused === true;
        this.emit('transfer-activity');
        break;
      case 'member-rename': {
        const clean = String(msg.name || '').trim().slice(0, 36);
        if (clean) {
          ctx.remoteName = clean;
          if (this.members.has(ctx.remoteId)) {
            this.members.get(ctx.remoteId).name = clean;
          }
          this.emit('state-updated');
        }
        break;
      }
      case 'catalog-add': {
        if (Array.isArray(msg.files)) {
          for (const f of msg.files) {
            // Stamp authentic ownerId from the E2EE link & sanitize untrusted peer fields
            const clean = sanitizeIncomingFileMeta(f, ctx.remoteId, ctx.remoteName || f?.ownerName || 'Peer');
            if (clean) this.catalog.set(clean.id, clean);
          }
          this.emit('state-updated');
        }
        break;
      }
      case 'catalog-update-count': {
        const f = this.catalog.get(msg.fileId);
        if (f && f.ownerId === ctx.remoteId && Number.isFinite(Number(msg.downloadsCount))) {
          f.downloadsCount = Math.max(0, Math.floor(Number(msg.downloadsCount)));
          this.emit('state-updated');
        }
        break;
      }
      case 'catalog-remove': {
        if (Array.isArray(msg.fileIds)) {
          for (const fid of msg.fileIds) {
            const existing = this.catalog.get(fid);
            if (existing && (existing.ownerId === ctx.remoteId || ctx.remoteId === this.hostId)) {
              this.catalog.delete(fid);
              if (ctx.remoteId === this.hostId) {
                this.localFiles.delete(fid);
              }
            }
          }
          this.emit('state-updated');
        }
        break;
      }
      case 'feed-item': {
        if (msg.item) {
          this.#appendFeedItem({
            ...msg.item,
            fromId: ctx.remoteId,
            fromName: ctx.remoteName || msg.item.fromName || 'Peer',
          });
        }
        break;
      }
      case 'xfer-get': {
        // Run outgoing transfer asynchronously so th-control stays responsive for chat, previews & concurrent downloads!
        this.#enqueueOutgoingTransfer(ctx, msg);
        break;
      }
      case 'xfer-queued': {
        const entry = this._incomingTransferStatus.get(msg.xferId);
        if (entry) {
          entry.queued = true;
          entry.onStatus?.({ state: 'queued', position: Number(msg.position) || 1 });
        }
        break;
      }
      case 'preview-get': {
        this.#handleIncomingPreviewGet(ctx, msg).catch(() => {});
        break;
      }
      case 'e2ee-sdp-offer': {
        // Perfect Negotiation glare handling if both peers start screen sharing simultaneously
        const polite = !ctx.initiator;
        if (ctx.pc.signalingState !== 'stable') {
          if (!polite) break;
          await ctx.pc.setLocalDescription({ type: 'rollback' });
        }
        await ctx.pc.setRemoteDescription(msg.sdp);
        const answer = await ctx.pc.createAnswer();
        await ctx.pc.setLocalDescription(answer);
        await ctx.sendControl({ t: 'e2ee-sdp-answer', sdp: ctx.pc.localDescription });
        break;
      }
      case 'e2ee-sdp-answer': {
        if (ctx.pc.signalingState === 'have-local-offer') {
          await ctx.pc.setRemoteDescription(msg.sdp);
        }
        break;
      }
      case 'screen-status': {
        if (!msg.active) {
          this.remoteScreenStreams.delete(ctx.remoteId);
          this.emit('screen-updated', { localStream: this.localScreenStream, remoteStreams: this.remoteScreenStreams });
        }
        break;
      }
    }
  }

  async #waitForIncomingChannel(ctx, xferId, timeoutMs = 10_000) {
    if (ctx.pendingTransferChannels.has(xferId)) {
      const dc = ctx.pendingTransferChannels.get(xferId);
      ctx.pendingTransferChannels.delete(xferId);
      return dc;
    }
    ctx.waitingResolvers = ctx.waitingResolvers || new Map();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ctx.waitingResolvers.delete(xferId);
        reject(new Error('Incoming transfer DataChannel timeout'));
      }, timeoutMs);
      ctx.waitingResolvers.set(xferId, (dc) => {
        clearTimeout(timer);
        resolve(dc);
      });
    });
  }

  #enqueueOutgoingTransfer(ctx, msg) {
    const local = this.localFiles.get(msg.fileId);
    if (!local) return;
    if (local.meta.maxDownloads > 0 && local.meta.downloadsCount >= local.meta.maxDownloads) {
      return;
    }
    if (this.activeOutgoingCount >= OUTGOING_CAP) {
      if (this.outgoingQueue.length >= OUTGOING_QUEUE_MAX) return;
      this.outgoingQueue.push({ ctx, xferId: msg.xferId, fileId: msg.fileId, offset: msg.offset || 0 });
      ctx.sendControl({
        t: 'xfer-queued',
        xferId: msg.xferId,
        position: this.outgoingQueue.length,
      }).catch(() => {});
      return;
    }
    this.#runOutgoingTransfer(ctx, msg);
  }

  #drainOutgoingQueue() {
    while (this.activeOutgoingCount < OUTGOING_CAP && this.outgoingQueue.length > 0) {
      const next = this.outgoingQueue.shift();
      if (!next) break;
      if (!this.peers.has(next.ctx.remoteId)) continue;
      this.#runOutgoingTransfer(next.ctx, next);
    }
  }

  #runOutgoingTransfer(ctx, { xferId, fileId, offset = 0 }) {
    const local = this.localFiles.get(fileId);
    if (!local) return;
    if (local.meta.maxDownloads > 0 && local.meta.downloadsCount >= local.meta.maxDownloads) {
      return;
    }
    this.activeOutgoingCount++;
    this.emit('transfer-activity');
    (async () => {
      try {
        const dc = await this.#waitForIncomingChannel(ctx, xferId);
        const cipher = await ctx.handshake.deriveTransferChannel(xferId, 'sender');
        const maxMsg = ctx.pc.sctp?.maxMessageSize || 65536;
        if (this.transfersPaused) await ctx.sendControl({ t: 'transfer-pause', paused: true });
        await serveOutgoingFile({
          isPaused: () => this.transfersPaused || ctx.transfersPaused,
          dc,
          cipher,
          blob: local.blob,
          startOffset: offset,
          maxMessageSize: maxMsg,
        });

        // Verified download finished -> increment counter & auto-burn if limit reached!
        local.meta.downloadsCount += 1;
        if (local.meta.maxDownloads > 0 && local.meta.downloadsCount >= local.meta.maxDownloads) {
          this.localFiles.delete(fileId);
          this.catalog.delete(fileId);
          await this.#broadcastControl({ t: 'catalog-remove', fileIds: [fileId] });
          this.emit('file-burned', { fileId, name: local.meta.name });
        } else {
          await this.#broadcastControl({
            t: 'catalog-update-count',
            fileId,
            downloadsCount: local.meta.downloadsCount,
          });
        }
        this.emit('state-updated');
      } catch (err) {
        console.warn('[Tether] Outgoing transfer ended:', err.message);
      } finally {
        this.activeOutgoingCount = Math.max(0, this.activeOutgoingCount - 1);
        this.emit('transfer-activity');
        this.#drainOutgoingQueue();
      }
    })();
  }

  async #handleIncomingPreviewGet(ctx, { xferId, fileId, maxBytes = 6 * 1024 * 1024 }) {
    const local = this.localFiles.get(fileId);
    if (!local) return;
    try {
      const dc = await this.#waitForIncomingChannel(ctx, xferId);
      const cipher = await ctx.handshake.deriveTransferChannel(xferId, 'sender');
      await serveOutgoingPreview({
        dc,
        cipher,
        blob: local.blob,
        maxBytes: Math.min(maxBytes, 12 * 1024 * 1024),
      });
    } catch {}
  }

  #buildWelcomeSnapshot() {
    if (this.members.has(this.peerId)) {
      this.members.get(this.peerId).admitted = true;
      this.members.get(this.peerId).name = this.displayName;
    }
    return {
      t: 'room-snapshot',
      hostEpoch: this.hostEpoch,
      policy: this.policy,
      members: [...this.members.values()],
      catalog: [...this.catalog.values()],
      feed: this.feed.slice(-80),
    };
  }

  async #broadcastRoomSnapshot() {
    if (!this.isHost) return;
    const snap = this.#buildWelcomeSnapshot();
    for (const ctx of this.peers.values()) {
      if (ctx.remoteAdmitted && ctx.handshake?.ready) {
        await ctx.sendControl(snap);
      }
    }
  }

  async #broadcastControl(obj) {
    if (!this.admitted) return;
    const tasks = [];
    for (const ctx of this.peers.values()) {
      if (ctx.handshake?.ready && ctx.remoteAdmitted) {
        tasks.push(ctx.sendControl(obj));
      }
    }
    await Promise.allSettled(tasks);
  }
}
