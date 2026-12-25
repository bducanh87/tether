// Tether v3 Quantum Telemetry Studio Controller
// Focused instant-room UX powered by TetherClient:
// Post-Quantum Hybrid X-Wing (ML-KEM-768 + X25519) E2EE, Automatic Host Failover,
// AirDrop LAN Radar, Recursive Folder Drop, Ctrl+V Paste, Live Preview, Screen Share & ZIP Builder.

import { TetherClient } from './room.js?v=1.5.5';
import { ScreenMonitor } from './screen.js?v=1.5.5';
import { Meeting } from './meeting.js?v=1.5.5';
import { deriveRoomPasswordVerifier, randomId } from './crypto.js?v=1.5.5';
import {
  t,
  applyI18nToDom,
  applyThemeToDom,
  toggleLang,
  toggleTheme,
} from './i18n.js?v=1.5.5';
import { renderQrSvg, decodeQrFromCanvasSource } from './qr.js?v=1.5.5';
import { buildZipBlob } from './zip.js?v=1.5.5';
import {
  triggerBlobDownload,
  pickSaveFileHandle,
  supportsDirectoryPicker,
  supportsSaveFilePicker,
  pickSaveDirectoryHandle,
  saveDirectoryHandlePref,
  loadDirectoryHandlePref,
  clearDirectoryHandlePref,
  ensureDirectoryWritePermission,
  createUniqueFileInDirectory,
  writeBlobToFileHandle,
} from './sink.js?v=1.5.5';
import {
  escapeHtml,
  highlightCodeHtml,
  detectLanguageFromFilename,
  detectLanguageFromContent,
  looksLikeCode,
} from './highlight.js?v=1.5.5';

const client = new TetherClient();
const monitor = new ScreenMonitor(client, renderMetrics);
let meeting;

const activeDownloads = new Map();
let pendingRadarInvite = null;
let composerMode = 'chat'; // 'chat' | 'code'
let selectedScreenSourceId = null;
let activePreviewObjectUrl = null;
let activePreviewFileId = null;
let activePreviewImageBlob = null;
let previewCopyFeedbackTimer = null;
let zipInProgress = false;
let workspaceOpen = false;
let unreadFeedCount = 0;
let editingMyName = false;
let lastRenderedQrUrl = '';
let copyFeedbackTimer = null;
let dragDepth = 0;
let saveMode = 'default'; // 'default' | 'folder' | 'ask'
try {
  const storedMode = localStorage.getItem('tether.saveMode');
  if (storedMode && ['default', 'folder', 'ask'].includes(storedMode)) saveMode = storedMode;
} catch {}
let savedDirHandle = null;

const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const SAFE_PREVIEW_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp']);
const IMAGE_EXT_TO_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
};
const SAFE_PREVIEW_VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime']);
const SAFE_PREVIEW_AUDIO_MIMES = new Set(['audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/mp4', 'audio/flac', 'audio/aac']);

// ============================================================================
// Formatting, SVG Icon & Utility Helpers
// ============================================================================

function svgIcon(id, cls = 'icon') {
  return `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;
}

function deviceIconId(kind) {
  if (kind === 'phone') return 'i-phone';
  if (kind === 'tablet') return 'i-tablet';
  return 'i-laptop';
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = n / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u++;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[u]}`;
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function fileExtBadge(name) {
  const parts = String(name || '').split('.');
  if (parts.length < 2) return 'FILE';
  return parts.pop().toUpperCase().slice(0, 4) || 'FILE';
}

function fileExtTone(name) {
  const ext = fileExtBadge(name).toLowerCase();
  if (/^(mp4|mov|mkv|webm|avi|m4v)$/.test(ext)) return 'thumb-cyan';
  if (/^(png|jpg|jpeg|webp|gif|svg|avif|heic)$/.test(ext)) return 'thumb-violet';
  if (/^(mp3|wav|flac|ogg|aac|m4a)$/.test(ext)) return 'thumb-rose';
  if (/^(zip|tar|gz|rar|7z|dmg|iso|exe|msi|apk)$/.test(ext)) return 'thumb-amber';
  return 'thumb-emerald';
}

function showToast(message, level = 'info') {
  const box = document.getElementById('toast-container');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${level}`;
  el.textContent = message;
  box.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

async function copyText(str, toastKey = 'room.copied') {
  try {
    await navigator.clipboard.writeText(str);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = str;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  if (toastKey) showToast(t(toastKey));
}

function flashCopyLinkButton() {
  const btn = document.getElementById('btn-copy-room-link');
  const iconUse = document.getElementById('copy-link-icon-use');
  if (!btn || !iconUse) return;
  btn.classList.add('copied');
  iconUse.setAttribute('href', '#i-check');
  clearTimeout(copyFeedbackTimer);
  copyFeedbackTimer = setTimeout(() => {
    btn.classList.remove('copied');
    iconUse.setAttribute('href', '#i-copy');
  }, 1800);
}

function flashPreviewCopyButton() {
  const iconUse = document.getElementById('preview-copy-icon-use');
  if (!iconUse) return;
  iconUse.setAttribute('href', '#i-check');
  clearTimeout(previewCopyFeedbackTimer);
  previewCopyFeedbackTimer = setTimeout(() => {
    iconUse.setAttribute('href', '#i-copy');
  }, 1800);
}

function dataUrlToBlobSync(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) throw new Error('Invalid image data URL');
  const header = dataUrl.slice(0, comma);
  const mimeMatch = /^data:([^;]+);base64$/i.exec(header);
  const mime = mimeMatch ? mimeMatch[1] : 'image/png';
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function blobToPngBlob(blob) {
  if (blob.type === 'image/png') return blob;
  const canvas = document.createElement('canvas');
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      try {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        canvas.getContext('2d').drawImage(bmp, 0, 0);
      } finally {
        bmp.close?.();
      }
      const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (png) return png;
    } catch {}
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = url;
    });
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    canvas.getContext('2d').drawImage(img, 0, 0);
    const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!png) throw new Error('PNG export failed');
    return png;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function copyImageBlob(blob, onCopied = null) {
  if (!blob) return false;
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    showToast(t('preview.copy_image_http_hint'), 'warn');
    return false;
  }
  try {
    // Pass Promise<Blob> into ClipboardItem immediately inside the click gesture (required by Safari)
    const pngPromise = blobToPngBlob(blob);
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
    } catch {
      const pngBlob = await pngPromise;
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    }
    showToast(t('preview.copy_image_ok'));
    onCopied?.();
    return true;
  } catch {
    showToast(t('preview.copy_image_fail'), 'warn');
    return false;
  }
}

function inferPreviewImageMime(meta) {
  const mime = (meta?.mime || '').toLowerCase();
  if (SAFE_PREVIEW_IMAGE_MIMES.has(mime)) return mime;
  const ext = String(meta?.name || '').split('.').pop()?.toLowerCase() || '';
  return IMAGE_EXT_TO_MIME[ext] || null;
}

function parseRoomInput(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return null;
  try {
    if (s.startsWith('http://') || s.startsWith('https://')) {
      const u = new URL(s);
      const slug = u.pathname.replace(/^\/r\//, '').replace(/^\//, '').split('/')[0];
      const key = u.hash ? u.hash.slice(1) : null;
      if (slug && /^[A-Za-z0-9_-]{3,48}$/.test(slug)) {
        return { roomId: slug, key, origin: u.origin, rawUrl: u.href };
      }
    }
  } catch {}
  const [pathPart, hashPart] = s.split('#');
  const slug = pathPart.replace(/^\/r\//, '').replace(/^\//, '').trim();
  if (!slug || !/^[A-Za-z0-9_-]{3,48}$/.test(slug)) return null;
  return { roomId: slug, key: hashPart ? hashPart.trim() : null, origin: null, rawUrl: null };
}

function parseInitialRoomFromLocation() {
  const p = location.pathname.replace(/\/+$/, '');
  if (!p || p === '') return null;
  const slug = p.startsWith('/r/') ? p.slice(3) : p.slice(1);
  if (!slug || slug.includes('/') || slug.includes('.') || !/^[A-Za-z0-9_-]{3,48}$/.test(slug)) {
    return null;
  }
  const key = location.hash ? location.hash.slice(1) : null;
  return { roomId: slug, key };
}

// ============================================================================
// Recursive Folder Drag-and-Drop Reader (webkitGetAsEntry)
// ============================================================================

async function readDirectoryEntriesRecursive(dirEntry, prefix = '') {
  const reader = dirEntry.createReader();
  const entries = [];
  while (true) {
    const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
    if (!batch.length) break;
    entries.push(...batch);
  }
  const out = [];
  for (const entry of entries) {
    if (entry.isFile) {
      const file = await new Promise((res) => entry.file(res, () => res(null)));
      if (file) out.push({ file, path: prefix });
    } else if (entry.isDirectory) {
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      const nested = await readDirectoryEntriesRecursive(entry, nextPrefix);
      out.push(...nested);
    }
  }
  return out;
}

async function extractDroppedItems(dataTransfer) {
  const items = dataTransfer?.items ? [...dataTransfer.items] : [];
  const entries = items
    .filter((it) => it.kind === 'file')
    .map((it) => it.webkitGetAsEntry?.())
    .filter(Boolean);

  if (entries.length > 0) {
    const collected = [];
    for (const entry of entries) {
      if (entry.isFile) {
        const file = await new Promise((res) => entry.file(res, () => res(null)));
        if (file) collected.push({ file, path: '' });
      } else if (entry.isDirectory) {
        const nested = await readDirectoryEntriesRecursive(entry, entry.name);
        collected.push(...nested);
      }
    }
    return collected;
  }

  return [...(dataTransfer?.files || [])].map((file) => ({ file, path: '' }));
}

// ============================================================================
// Modal Management & Live P2P File Preview
// ============================================================================

function openModal(id) {
  document.getElementById(id)?.classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
  if (id === 'modal-qr-scan') {
    stopQrScanner();
  }
  if (id === 'modal-preview') {
    const body = document.getElementById('preview-body');
    if (body) body.innerHTML = '';
    if (activePreviewObjectUrl) {
      URL.revokeObjectURL(activePreviewObjectUrl);
      activePreviewObjectUrl = null;
    }
    activePreviewFileId = null;
    activePreviewImageBlob = null;
    document.getElementById('btn-preview-copy-image')?.classList.add('hidden');
  }
}

function isPreviewableText(meta) {
  const mime = (meta.mime || '').toLowerCase();
  if (mime.startsWith('text/') || mime.includes('json') || mime.includes('xml') || mime.includes('javascript')) {
    return true;
  }
  return detectLanguageFromFilename(meta.name) !== 'text' || /\.(md|txt|csv|log|ini|toml|ya?ml|env|dockerfile)$/i.test(meta.name);
}

async function openLivePreview(fileId) {
  const meta = client.catalog.get(fileId);
  if (!meta) return;
  activePreviewFileId = fileId;

  const titleEl = document.getElementById('preview-title');
  const noteEl = document.getElementById('preview-meta-note');
  const bodyEl = document.getElementById('preview-body');
  const copyImgBtn = document.getElementById('btn-preview-copy-image');

  activePreviewImageBlob = null;
  copyImgBtn?.classList.add('hidden');
  titleEl.textContent = `${meta.name} (${formatBytes(meta.size)})`;
  noteEl.classList.add('hidden');
  bodyEl.innerHTML = `<div class="empty-row">${escapeHtml(t('preview.loading'))}</div>`;
  openModal('modal-preview');

  try {
    const mime = (meta.mime || '').toLowerCase();
    const imageMime = inferPreviewImageMime(meta);
    const isText = !imageMime && isPreviewableText(meta);
    const maxSlice = isText ? 512 * 1024 : 10 * 1024 * 1024;
    const res = await client.previewFile(fileId, maxSlice);

    if (activePreviewFileId !== fileId) return;

    if (res.truncated) {
      noteEl.textContent = t('preview.truncated', {
        shown: formatBytes(res.previewBytes),
        total: formatBytes(res.totalSize),
      });
      noteEl.classList.remove('hidden');
    }

    if (isText) {
      const text = await res.blob.text();
      const lang = detectLanguageFromFilename(meta.name);
      const { html } = highlightCodeHtml(text, lang === 'text' ? 'auto' : lang);
      bodyEl.innerHTML = `<pre class="code-block">${html}</pre>`;
      return;
    }

    if (activePreviewObjectUrl) URL.revokeObjectURL(activePreviewObjectUrl);

    if (imageMime) {
      const imgBlob = new Blob([res.blob], { type: imageMime });
      activePreviewImageBlob = imgBlob;
      activePreviewObjectUrl = URL.createObjectURL(imgBlob);
      bodyEl.innerHTML = '';
      const img = document.createElement('img');
      img.src = activePreviewObjectUrl;
      img.alt = meta.name;
      bodyEl.appendChild(img);
      copyImgBtn?.classList.remove('hidden');
    } else if (SAFE_PREVIEW_VIDEO_MIMES.has(mime)) {
      activePreviewObjectUrl = URL.createObjectURL(new Blob([res.blob], { type: mime }));
      bodyEl.innerHTML = '';
      const vid = document.createElement('video');
      vid.src = activePreviewObjectUrl;
      vid.controls = true;
      vid.autoplay = true;
      bodyEl.appendChild(vid);
    } else if (SAFE_PREVIEW_AUDIO_MIMES.has(mime)) {
      activePreviewObjectUrl = URL.createObjectURL(new Blob([res.blob], { type: mime }));
      bodyEl.innerHTML = '';
      const aud = document.createElement('audio');
      aud.src = activePreviewObjectUrl;
      aud.controls = true;
      aud.autoplay = true;
      bodyEl.appendChild(aud);
    } else if (mime === 'application/pdf' || /\.pdf$/i.test(meta.name)) {
      activePreviewObjectUrl = URL.createObjectURL(new Blob([res.blob], { type: 'application/pdf' }));
      bodyEl.innerHTML = '';
      const frame = document.createElement('iframe');
      frame.src = activePreviewObjectUrl;
      frame.title = meta.name;
      frame.setAttribute('referrerpolicy', 'no-referrer');
      bodyEl.appendChild(frame);
    } else {
      bodyEl.innerHTML = `<div class="empty-row">${escapeHtml(t('preview.unsupported'))}</div>`;
    }
  } catch (err) {
    bodyEl.innerHTML = `<div class="empty-row">${escapeHtml(err.message || String(err))}</div>`;
  }
}

// ============================================================================
// Reactive UI Rendering
// ============================================================================

function renderTopBarAndRoomHero() {
  const wsPill = document.getElementById('ws-pill');
  const wsText = document.getElementById('ws-pill-text');
  wsPill.classList.toggle('online', client.wsConnected);
  const wsKey = client.wsConnected ? 'nav.ws_online' : 'nav.ws_offline';
  wsText.setAttribute('data-i18n', wsKey);
  wsText.textContent = t(wsKey);

  const inRoom = Boolean(client.roomId);
  const e2eePill = document.getElementById('e2ee-pill');
  const e2eeText = document.getElementById('e2ee-pill-text');
  e2eePill.classList.toggle('hidden', !inRoom);
  if (inRoom) {
    e2eePill.classList.toggle('pq-pill', client.isVerifiedRoom);
    e2eePill.classList.toggle('pq-warn', !client.isVerifiedRoom);
    const key = client.isVerifiedRoom ? 'nav.e2ee_verified' : 'nav.e2ee_unverified';
    e2eeText.setAttribute('data-i18n', key);
    e2eeText.textContent = t(key);
  }

  document.getElementById('btn-security').classList.toggle('hidden', !(inRoom && client.isHost));
  document.getElementById('guest-waiting-banner').classList.toggle(
    'hidden',
    !(inRoom && !client.admitted && client.waitingStatus === 'knocking')
  );

  // Hero status & live QR
  const spinner = document.getElementById('room-status-spinner');
  const statusIcon = document.getElementById('room-status-icon');
  const statusText = document.getElementById('room-status-text');

  const peerCount = client.members.size;
  for (const selector of ['.qr-column', '.terminal-cluster', '.room-share-hint', '.room-meta-chips']) {
    document.querySelector(selector).classList.toggle('hidden', !inRoom);
  }
  if (!inRoom) {
    document.getElementById('hero-qr-box').replaceChildren();
    const input = document.getElementById('room-share-input');
    input.value = input.title = lastRenderedQrUrl = '';
  }
  if (!inRoom || !client.wsConnected) {
    spinner.classList.toggle('hidden', !inRoom);
    statusIcon.classList.add('hidden');
    statusText.textContent = t(inRoom ? 'room.connecting' : 'room.left');
  } else if (peerCount <= 1) {
    spinner.classList.remove('hidden');
    statusIcon.classList.add('hidden');
    statusText.textContent = t('room.waiting_peers');
  } else {
    spinner.classList.add('hidden');
    statusIcon.classList.remove('hidden');
    statusText.textContent = t('room.connected_peers', { count: peerCount });
  }

  if (inRoom) {
    const includeKey = document.getElementById('chk-include-key').checked;
    const shareUrl = client.getShareUrl(includeKey);
    const shareInput = document.getElementById('room-share-input');
    shareInput.value = client.getShareUrl(false);
    shareInput.title = shareUrl;

    if (shareUrl !== lastRenderedQrUrl) {
      lastRenderedQrUrl = shareUrl;
      document.getElementById('hero-qr-box').innerHTML = renderQrSvg(shareUrl, {
        margin: 2,
        fg: '#0c1924',
        bg: '#ffffff',
      });
    }

    const roleBadge = document.getElementById('room-role-badge');
    if (client.isHost) {
      roleBadge.innerHTML = `${svgIcon('i-crown')} <span>${escapeHtml(t('room.host_badge'))}</span>`;
      roleBadge.className = 'chip chip-accent';
    } else if (client.admitted) {
      roleBadge.textContent = t('room.member_badge');
      roleBadge.className = 'chip';
    } else {
      roleBadge.textContent = t('room.waiting_badge');
      roleBadge.className = 'chip chip-amber';
    }

    document.getElementById('room-epoch-badge').textContent = t('room.epoch', { epoch: client.hostEpoch || 1 });
    document.getElementById('room-pw-badge').classList.toggle('hidden', !client.policy.passwordRequired);
    document.getElementById('room-approval-badge').classList.toggle('hidden', !client.policy.requireApproval);
    document.getElementById('room-lock-badge').classList.toggle('hidden', !client.policy.locked);
    renderTtlCountdown();
  }
  renderNetworkSelector();
}

function isDomainHostname(hostname) {
  const host = String(hostname || '').toLowerCase().trim();
  if (!host || host === 'localhost') return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  if ((host.startsWith('[') && host.endsWith(']')) || host.includes(':')) return false;
  return true;
}

function renderNetworkSelector() {
  const bar = document.getElementById('network-target-bar');
  const select = document.getElementById('select-share-origin');
  if (!bar || !select) return;

  // When accessed via a domain (e.g. https://tether.example.com), keep the UI clean and hide IP selector completely
  if (isDomainHostname(location.hostname)) {
    bar.classList.add('hidden');
    return;
  }

  const ifaces = client.lanInterfaces || [];
  const pub = client.publicUrl;
  const options = [];

  if (pub) {
    let pubLabel = pub.replace(/^https?:\/\//i, '');
    options.push({
      value: pub,
      label: `${t('room.net_public')} · ${pubLabel}`,
    });
  }

  const kindLabel = (k) => (k === 'wifi' ? 'Wi-Fi' : k === 'lan' ? 'LAN' : k === 'vpn' ? 'VPN' : 'Virtual');
  for (const it of ifaces) {
    if (options.some((o) => o.value === it.url)) continue;
    options.push({
      value: it.url,
      label: `${kindLabel(it.kind)} · ${it.ip} (${it.name}${it.primary && !pub ? ` · ${t('room.net_auto')}` : ''})`,
    });
  }

  if (!options.some((o) => o.value === location.origin)) {
    options.push({
      value: location.origin,
      label: `${t('room.net_local')} · ${location.host}`,
    });
  }

  if (options.length <= 1 && (!ifaces.length || options[0]?.value === location.origin)) {
    bar.classList.add('hidden');
    return;
  }

  bar.classList.remove('hidden');
  const currentOrigin = client.selectedShareOrigin || location.origin;

  select.innerHTML = '';
  for (const opt of options) {
    const el = document.createElement('option');
    el.value = opt.value;
    el.textContent = opt.label;
    if (opt.value === currentOrigin) el.selected = true;
    select.appendChild(el);
  }
}

function renderTtlCountdown() {
  const ttlBadge = document.getElementById('room-ttl-badge');
  if (!client.roomId || !client.policy.expiresAtMs) {
    ttlBadge.classList.add('hidden');
    return;
  }
  const rem = client.policy.expiresAtMs - client.nowServerMs();
  ttlBadge.classList.remove('hidden');
  ttlBadge.innerHTML = `${svgIcon('i-clock')} <span>${escapeHtml(t('room.ttl_left', { time: formatDuration(rem) }))}</span>`;
}

function renderRadar() {
  const orb = document.getElementById('radar-orb');
  const countBadge = document.getElementById('radar-count-badge');
  const emptyRow = document.getElementById('radar-empty-row');
  const list = document.getElementById('radar-peer-list');

  orb.classList.toggle('active', client.radarVisible && client.wsConnected);
  const peers = client.radarPeers || [];
  countBadge.textContent = String(peers.length);

  if (!client.radarVisible) {
    emptyRow.classList.remove('hidden');
    emptyRow.textContent = t('radar.disabled');
    list.classList.add('hidden');
    list.innerHTML = '';
    return;
  }

  if (!peers.length) {
    emptyRow.classList.remove('hidden');
    emptyRow.textContent = t('radar.scanning');
    list.classList.add('hidden');
    list.innerHTML = '';
    return;
  }

  emptyRow.classList.add('hidden');
  list.classList.remove('hidden');
  list.innerHTML = '';

  for (const p of peers) {
    const tile = document.createElement('div');
    tile.className = 'radar-peer-tile';
    tile.innerHTML = `
      <div class="row-left">
        <span class="row-icon">${svgIcon(deviceIconId(p.deviceKind))}</span>
        <div style="min-width:0;">
          <div class="row-title">${escapeHtml(p.displayName)}</div>
          <div class="row-sub">LAN · X25519</div>
        </div>
      </div>
    `;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-sm';
    btn.textContent = t('radar.invite_btn');
    btn.addEventListener('click', async () => {
      try {
        await client.inviteRadarPeer(p);
        showToast(t('radar.invite_sent', { name: p.displayName }));
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    tile.appendChild(btn);
    list.appendChild(tile);
  }
}

function renderKnocksAndMembers() {
  const knocksBox = document.getElementById('host-knocks-box');
  const knocksTitle = document.getElementById('knocks-title');
  const knocksList = document.getElementById('knocks-list');

  if (client.isHost && client.pendingKnocks.size > 0) {
    knocksBox.classList.remove('hidden');
    knocksTitle.textContent = t('waiting.knocks_header', { count: client.pendingKnocks.size });
    knocksList.innerHTML = '';
    for (const k of client.pendingKnocks.values()) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div class="row-left">
          <span class="row-icon">${svgIcon(deviceIconId(k.deviceKind))}</span>
          <div>
            <div class="row-title">${escapeHtml(k.name)}</div>
            <div class="row-sub">SAS ${escapeHtml(k.sasCode || '------')}</div>
          </div>
        </div>
      `;
      const actions = document.createElement('div');
      actions.className = 'row-actions';

      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'btn btn-primary btn-sm';
      okBtn.textContent = t('waiting.approve');
      okBtn.addEventListener('click', () => client.approveGuest(k.id));

      const denyBtn = document.createElement('button');
      denyBtn.type = 'button';
      denyBtn.className = 'btn btn-danger btn-sm';
      denyBtn.textContent = t('waiting.deny');
      denyBtn.addEventListener('click', () => client.denyOrKickPeer(k.id, 'denied_in_waiting_room'));

      actions.append(okBtn, denyBtn);
      row.appendChild(actions);
      knocksList.appendChild(row);
    }
  } else {
    knocksBox.classList.add('hidden');
  }

  const membersCount = document.getElementById('members-count-text');
  const membersList = document.getElementById('members-list');
  const members = [...client.members.values()].sort((a, b) => (a.joinedSeq || 0) - (b.joinedSeq || 0));
  membersCount.textContent = `(${members.length})`;
  membersList.innerHTML = '';

  for (const m of members) {
    const isMe = m.id === client.peerId;
    const isRoomHost = m.id === client.hostId;
    const row = document.createElement('div');
    row.className = 'list-row';

    if (isMe && editingMyName) {
      const form = document.createElement('form');
      form.className = 'inline-rename-form';
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 36;
      input.value = client.displayName;
      input.required = true;

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'btn btn-primary btn-sm';
      saveBtn.textContent = t('profile.save');

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-ghost btn-sm';
      cancelBtn.textContent = t('profile.cancel');
      cancelBtn.addEventListener('click', () => {
        editingMyName = false;
        renderKnocksAndMembers();
      });

      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        if (input.value.trim()) {
          client.setDisplayName(input.value);
          showToast(t('toast.renamed'));
        }
        editingMyName = false;
        renderKnocksAndMembers();
      });

      form.append(input, saveBtn, cancelBtn);
      row.appendChild(form);
      membersList.appendChild(row);
      setTimeout(() => input.focus(), 0);
      continue;
    }

    const iconHtml = isRoomHost
      ? `<span class="row-icon host-icon">${svgIcon('i-crown')}</span>`
      : `<span class="row-icon">${svgIcon(deviceIconId(m.deviceKind))}</span>`;

    const suiteLabel = m.suite === 'aes-256-gcm' ? 'PQ · AES-256-GCM' : m.suite === 'chacha20-poly1305' ? 'PQ · ChaCha20' : 'PQ · X-Wing';
    const sasBadge = isMe
      ? ''
      : `<span class="chip" title="${escapeHtml(t('members.sas_hint'))}">SAS ${escapeHtml(m.sasCode || '------')} · ${escapeHtml(suiteLabel)}</span>`;

    row.innerHTML = `
      <div class="row-left">
        ${iconHtml}
        <div class="row-title">
          <span>${escapeHtml(m.name)}</span>
          ${isMe ? `<span class="count-inline">${escapeHtml(t('members.you'))}</span>` : ''}
          ${sasBadge}
        </div>
      </div>
    `;

    const actions = document.createElement('div');
    actions.className = 'row-actions';

    if (isMe) {
      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'btn-link';
      renameBtn.innerHTML = `${svgIcon('i-edit')} <span>${escapeHtml(t('profile.rename'))}</span>`;
      renameBtn.addEventListener('click', () => {
        editingMyName = true;
        renderKnocksAndMembers();
      });
      actions.appendChild(renameBtn);
    } else if (client.isHost) {
      const kickBtn = document.createElement('button');
      kickBtn.type = 'button';
      kickBtn.className = 'btn btn-danger btn-sm';
      kickBtn.textContent = t('members.kick');
      kickBtn.addEventListener('click', () => client.denyOrKickPeer(m.id, 'kicked_by_host'));
      actions.appendChild(kickBtn);
    }

    row.appendChild(actions);
    membersList.appendChild(row);
  }
}

function renderFiles() {
  const list = document.getElementById('files-list');
  const countBadge = document.getElementById('files-count-badge');
  const zipBtn = document.getElementById('btn-download-all-zip');

  const files = [...client.catalog.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  countBadge.textContent = `(${files.length})`;
  zipBtn.classList.toggle('hidden', files.length < 2);
  list.innerHTML = '';

  if (!files.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-row';
    empty.textContent = t('files.empty');
    list.appendChild(empty);
    return;
  }

  for (const f of files) {
    const row = document.createElement('div');
    row.className = 'file-row';
    const isMine = f.ownerId === client.peerId;
    const ownerLabel = isMine ? t('files.owner_you') : (f.ownerName || 'Peer');

    const safeThumb = typeof f.thumb === 'string' && SAFE_IMAGE_DATA_URL_RE.test(f.thumb) ? f.thumb : null;
    const thumbHtml = safeThumb
      ? `<img src="${escapeHtml(safeThumb)}" alt="" class="file-thumb">`
      : `<div class="file-thumb ${fileExtTone(f.name)}">${escapeHtml(fileExtBadge(f.name))}</div>`;

    const burnHtml = f.maxDownloads > 0
      ? `<span class="chip chip-amber">${svgIcon('i-flame')} <span>${escapeHtml(t('files.burn_badge', { used: f.downloadsCount || 0, max: f.maxDownloads }))}</span></span>`
      : `<span class="chip">${escapeHtml(t('files.downloads_count', { count: f.downloadsCount || 0 }))}</span>`;

    const top = document.createElement('div');
    top.className = 'file-row-top';
    top.innerHTML = `
      <div class="row-left">
        ${thumbHtml}
        <div class="file-info">
          ${f.path ? `<div class="file-path">${escapeHtml(f.path)}/</div>` : ''}
          <div class="file-name">${escapeHtml(f.name)}</div>
          <div class="file-meta-line">
            <span>${formatBytes(f.size)}</span>
            <span>·</span>
            <span>${escapeHtml(ownerLabel)}</span>
            ${burnHtml}
          </div>
        </div>
      </div>
    `;

    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'btn btn-ghost btn-sm';
    prevBtn.innerHTML = `${svgIcon('i-eye')} <span>${escapeHtml(t('files.preview'))}</span>`;
    prevBtn.addEventListener('click', () => openLivePreview(f.id));
    actions.appendChild(prevBtn);

    const dlState = activeDownloads.get(f.id);
    if (dlState) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-danger btn-sm';
      cancelBtn.innerHTML = `${svgIcon('i-x')} <span>${escapeHtml(t('files.cancel'))}</span>`;
      cancelBtn.addEventListener('click', () => {
        dlState.abortController.abort();
        activeDownloads.delete(f.id);
        renderFiles();
      });
      actions.appendChild(cancelBtn);
    } else {
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'btn btn-primary btn-sm';
      dlBtn.innerHTML = `${svgIcon('i-download')} <span>${escapeHtml(t('files.download'))}</span>`;
      dlBtn.addEventListener('click', () => startFileDownload(f.id));
      actions.appendChild(dlBtn);
    }

    if (isMine || client.isHost) {
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-ghost btn-sm';
      rmBtn.title = t('files.remove');
      rmBtn.innerHTML = svgIcon('i-trash');
      rmBtn.addEventListener('click', () => client.unshareFile(f.id));
      actions.appendChild(rmBtn);
    }

    top.appendChild(actions);
    row.appendChild(top);

    if (dlState) {
      const pct = dlState.total > 0 ? Math.min(100, (dlState.received / dlState.total) * 100) : 100;
      let statusLabel = `${formatBytes(dlState.bps || 0)}/s`;
      if (dlState.status?.state === 'queued') {
        statusLabel = t('files.queued', { pos: dlState.status.position || 1 });
      } else if (dlState.status?.state === 'retrying') {
        statusLabel = t('files.retrying', {
          attempt: dlState.status.attempt,
          max: dlState.status.maxAttempts,
        });
      } else if (dlState.mode === 'fs') {
        statusLabel = `${statusLabel} · Disk`;
      }
      const progWrap = document.createElement('div');
      progWrap.innerHTML = `
        <div class="progress-track"><div class="progress-fill" style="width:${pct.toFixed(1)}%"></div></div>
        <div class="progress-label">
          <span>${pct.toFixed(1)}% (${formatBytes(dlState.received)} / ${formatBytes(dlState.total)})</span>
          <span>${escapeHtml(statusLabel)}</span>
        </div>
      `;
      row.appendChild(progWrap);
    }

    list.appendChild(row);
  }
}

const FS_PICKER_THRESHOLD_BYTES = 100 * 1024 * 1024; // >= 100 MiB uses direct disk FS Access API; smaller files stream via 1-click OPFS

function setSaveMode(mode) {
  saveMode = ['default', 'folder', 'ask'].includes(mode) ? mode : 'default';
  try { localStorage.setItem('tether.saveMode', saveMode); } catch {}
  renderSaveLocationUI();
}

function renderSaveLocationUI() {
  const btn = document.getElementById('btn-save-location');
  const label = document.getElementById('save-location-label');
  const canDir = supportsDirectoryPicker();
  const canAsk = supportsSaveFilePicker();

  if (saveMode === 'folder' && (!canDir || !savedDirHandle)) {
    saveMode = 'default';
  }
  if (saveMode === 'ask' && !canAsk) {
    saveMode = 'default';
  }

  if (btn && label) {
    if (saveMode === 'folder' && savedDirHandle) {
      label.removeAttribute('data-i18n');
      label.textContent = t('save.btn_folder', { name: savedDirHandle.name });
      btn.classList.add('configured');
    } else if (saveMode === 'ask' && canAsk) {
      label.setAttribute('data-i18n', 'save.btn_ask');
      label.textContent = t('save.btn_ask');
      btn.classList.add('configured');
    } else {
      label.setAttribute('data-i18n', 'save.btn_default');
      label.textContent = t('save.btn_default');
      btn.classList.remove('configured');
    }
  }

  const notice = document.getElementById('save-unsupported-note');
  if (notice) notice.classList.toggle('hidden', canDir || canAsk);

  const folderCard = document.getElementById('save-opt-folder-card');
  const askCard = document.getElementById('save-opt-ask-card');
  const rFolder = document.getElementById('radio-save-folder');
  const rAsk = document.getElementById('radio-save-ask');
  const rDefault = document.getElementById('radio-save-default');
  const pill = document.getElementById('save-folder-name-pill');
  const pickBtn = document.getElementById('btn-pick-save-dir');
  const clearBtn = document.getElementById('btn-clear-save-dir');

  if (folderCard) folderCard.classList.toggle('disabled', !canDir);
  if (askCard) askCard.classList.toggle('disabled', !canAsk);
  if (rFolder) {
    rFolder.disabled = !canDir;
    rFolder.checked = saveMode === 'folder' && Boolean(savedDirHandle);
  }
  if (rAsk) {
    rAsk.disabled = !canAsk;
    rAsk.checked = saveMode === 'ask';
  }
  if (rDefault) {
    rDefault.checked = saveMode === 'default';
  }
  if (pickBtn) pickBtn.disabled = !canDir;
  if (pill) {
    if (savedDirHandle) {
      pill.removeAttribute('data-i18n');
      pill.textContent = savedDirHandle.name;
      pill.className = 'chip chip-accent';
    } else {
      pill.setAttribute('data-i18n', 'save.no_folder');
      pill.textContent = t('save.no_folder');
      pill.className = 'chip';
    }
  }
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', !savedDirHandle);
  }
}

async function resolveDestinationHandle(filename, relPath = '', sizeBytes = 0, isOwnFile = false) {
  if (saveMode === 'folder' && savedDirHandle && supportsDirectoryPicker()) {
    try {
      const ok = await ensureDirectoryWritePermission(savedDirHandle);
      if (ok) {
        const created = await createUniqueFileInDirectory(savedDirHandle, relPath, filename);
        return {
          fileHandle: created.handle,
          finalName: created.finalName,
          folderName: savedDirHandle.name,
        };
      }
      showToast(t('save.permission_denied', { name: savedDirHandle.name }), 'warn');
    } catch {
      showToast(t('save.permission_denied', { name: savedDirHandle.name }), 'warn');
    }
    return { fileHandle: null, finalName: filename, folderName: null };
  }

  const shouldPromptAsk =
    (saveMode === 'ask' && supportsSaveFilePicker()) ||
    (!isOwnFile && sizeBytes >= FS_PICKER_THRESHOLD_BYTES && supportsSaveFilePicker());

  if (shouldPromptAsk) {
    const fileHandle = await pickSaveFileHandle(filename); // throws { cancelled: true } on AbortError
    return {
      fileHandle,
      finalName: fileHandle?.name || filename,
      folderName: null,
    };
  }

  return { fileHandle: null, finalName: filename, folderName: null };
}

async function startFileDownload(fileId) {
  if (activeDownloads.has(fileId)) return;
  const meta = client.catalog.get(fileId);
  if (!meta) return;

  const isOwn = meta.ownerId === client.peerId;
  let dest = { fileHandle: null, finalName: meta.name, folderName: null };
  try {
    dest = await resolveDestinationHandle(meta.name, meta.path, meta.size, isOwn);
  } catch (err) {
    if (err?.cancelled) return;
  }

  if (isOwn && dest.fileHandle) {
    const local = client.localFiles.get(fileId);
    if (!local) return;
    try {
      await writeBlobToFileHandle(dest.fileHandle, local.blob);
      showToast(
        dest.folderName
          ? t('save.saved_to_folder', { file: dest.finalName, folder: dest.folderName })
          : t('save.saved_disk', { file: dest.finalName })
      );
    } catch (err) {
      showToast(err.message || String(err), 'error');
    }
    return;
  }

  const ac = new AbortController();
  const state = {
    received: 0,
    total: meta.size,
    bps: 0,
    mode: dest.fileHandle ? 'fs' : 'opfs',
    status: null,
    lastBytes: 0,
    lastTs: performance.now(),
    abortController: ac,
  };
  activeDownloads.set(fileId, state);
  renderFiles();

  try {
    const res = await client.downloadFile(fileId, {
      autoTriggerSave: true,
      fileHandle: dest.fileHandle,
      signal: ac.signal,
      onStatus: (st) => {
        state.status = st;
        renderFiles();
      },
      onProgress: ({ received, total, mode }) => {
        if (mode) state.mode = mode;
        state.status = null;
        const now = performance.now();
        const dt = (now - state.lastTs) / 1000;
        if (dt >= 0.22 || received >= total) {
          state.bps = dt > 0 ? (received - state.lastBytes) / dt : state.bps;
          state.lastBytes = received;
          state.lastTs = now;
          state.received = received;
          state.total = total;
          renderFiles();
        }
      },
    });
    if (res?.mode === 'fs') {
      showToast(
        dest.folderName
          ? t('save.saved_to_folder', { file: dest.finalName, folder: dest.folderName })
          : t('save.saved_disk', { file: dest.finalName })
      );
    }
  } catch (err) {
    if (!ac.signal.aborted) {
      showToast(err.message || String(err), 'error');
    }
  } finally {
    activeDownloads.delete(fileId);
    renderFiles();
  }
}

async function downloadAllAsZip() {
  if (zipInProgress) return;
  const files = [...client.catalog.values()];
  if (!files.length) return;
  const zipFilename = `Tether-${client.roomId || 'files'}.zip`;

  let dest = { fileHandle: null, finalName: zipFilename, folderName: null };
  try {
    dest = await resolveDestinationHandle(zipFilename, '', 0, true);
  } catch (err) {
    if (err?.cancelled) return;
  }

  zipInProgress = true;
  showToast(t('files.zipping'));

  try {
    const entries = [];
    for (const f of files) {
      let blob = client.localFiles.get(f.id)?.blob || client.receivedBlobs.get(f.id)?.blob;
      if (!blob) {
        try {
          const res = await client.downloadFile(f.id, { autoTriggerSave: false });
          blob = res.blob;
        } catch (err) {
          showToast(`${f.name}: ${err.message}`, 'warn');
        }
      }
      if (blob) {
        entries.push({ name: f.name, path: f.path, blob });
      }
    }
    if (!entries.length) return;
    const zipBlob = await buildZipBlob(entries);
    if (dest.fileHandle) {
      await writeBlobToFileHandle(dest.fileHandle, zipBlob);
      showToast(
        dest.folderName
          ? t('save.saved_to_folder', { file: dest.finalName, folder: dest.folderName })
          : t('save.saved_disk', { file: dest.finalName })
      );
    } else {
      triggerBlobDownload(zipBlob, zipFilename);
      showToast(t('files.zip_done', { count: entries.length }));
    }
  } catch (err) {
    showToast(err.message || String(err), 'error');
  } finally {
    zipInProgress = false;
  }
}

function setWorkspaceOpen(open, scrollToIt = false) {
  workspaceOpen = Boolean(open);
  const card = document.getElementById('workspace-card');
  card.classList.toggle('hidden', !workspaceOpen);
  if (workspaceOpen) {
    unreadFeedCount = 0;
    renderFeedUnreadBadge();
    if (scrollToIt) {
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      setTimeout(() => document.getElementById('feed-input')?.focus(), 180);
    }
  }
}

function renderFeedUnreadBadge() {
  const badge = document.getElementById('feed-unread-badge');
  if (!badge) return;
  if (unreadFeedCount > 0 && !workspaceOpen) {
    badge.textContent = String(unreadFeedCount);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

function renderFeed() {
  const list = document.getElementById('feed-list');
  list.innerHTML = '';

  if (!client.feed.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-row';
    empty.textContent = t('feed.empty');
    list.appendChild(empty);
    return;
  }

  for (const item of client.feed) {
    const el = document.createElement('div');
    const isMine = item.fromId === client.peerId;
    el.className = `feed-item ${isMine ? 'mine' : ''}`;
    const timeStr = new Date(item.at || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const author = isMine ? `${item.fromName} ${t('members.you')}` : item.fromName;

    let kindBadge = '';
    if (item.kind === 'clipboard') kindBadge = `<span class="chip chip-amber">${escapeHtml(t('feed.kind_clipboard'))}</span>`;
    else if (item.kind === 'screenshot') kindBadge = `<span class="chip chip-accent">${escapeHtml(t('feed.kind_screenshot'))}</span>`;
    else if (item.kind === 'code') kindBadge = `<span class="chip chip-accent">${escapeHtml((item.lang || 'CODE').toUpperCase())}</span>`;

    const head = document.createElement('div');
    head.className = 'feed-head';
    head.innerHTML = `
      <div class="feed-head-group"><span class="feed-author">${escapeHtml(author)}</span> ${kindBadge}</div>
      <div class="feed-head-group"><span class="row-sub">${escapeHtml(timeStr)}</span></div>
    `;

    const hasSafeImage = typeof item.imageDataUrl === 'string' && SAFE_IMAGE_DATA_URL_RE.test(item.imageDataUrl);
    if (hasSafeImage) {
      const copyImgBtn = document.createElement('button');
      copyImgBtn.type = 'button';
      copyImgBtn.className = 'btn btn-ghost btn-sm';
      copyImgBtn.innerHTML = `${svgIcon('i-copy')} <span>${escapeHtml(t('feed.copy_image'))}</span>`;
      copyImgBtn.addEventListener('click', () => {
        try {
          copyImageBlob(dataUrlToBlobSync(item.imageDataUrl));
        } catch {
          showToast(t('preview.copy_image_fail'), 'warn');
        }
      });
      head.lastElementChild.appendChild(copyImgBtn);
    } else if (item.text) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost btn-sm';
      copyBtn.innerHTML = `${svgIcon('i-copy')} <span>${escapeHtml(t('feed.copy'))}</span>`;
      copyBtn.addEventListener('click', () => copyText(item.text));
      head.lastElementChild.appendChild(copyBtn);
    }

    el.appendChild(head);

    if (hasSafeImage) {
      const img = document.createElement('img');
      img.src = item.imageDataUrl;
      img.alt = 'Screenshot';
      img.className = 'feed-img';
      el.appendChild(img);
    }

    if (item.text) {
      if (item.kind === 'code' || (item.kind === 'clipboard' && looksLikeCode(item.text))) {
        const { html } = highlightCodeHtml(item.text, item.lang || 'auto');
        const pre = document.createElement('pre');
        pre.className = 'code-block';
        pre.innerHTML = html;
        el.appendChild(pre);
      } else {
        const div = document.createElement('div');
        div.className = 'feed-text';
        div.textContent = item.text;
        el.appendChild(div);
      }
    }

    list.appendChild(el);
  }
  list.scrollTop = list.scrollHeight;
}

function renderMetrics(rows) {
  const panel = document.getElementById('screen-metrics');
  panel.replaceChildren();
  if (!rows.length) panel.textContent = t('screen.wait');
  for (const { peer, outbound, stats, unsupported } of rows) {
    const line = document.createElement('div');
    const name = client.members.get(peer)?.name || 'Peer';
    const parts = [
      t(outbound ? 'screen.sent' : 'screen.received') + ' ' + name,
      stats.width ? stats.width + '×' + stats.height : '—',
      (stats.fps ?? '—') + ' FPS',
      stats.bps == null ? '— Mbps' : (stats.bps / 1e6).toFixed(2) + ' Mbps',
      'RTT ' + (stats.rtt ?? '—') + ' ms',
      t('screen.loss') + ' ' + (stats.loss == null ? '—' : (stats.loss * 100).toFixed(1)) + '%',
    ];
    if (unsupported) parts.push(t('screen.unsupported'));
    for (const part of parts) {
      const span = document.createElement('span');
      span.textContent = part;
      line.append(span);
    }
    panel.append(line);
  }
}

function toggleScreenSettings(open) {
  document.getElementById('screen-settings').classList.toggle('hidden', !open);
  document.getElementById('btn-screen-settings').setAttribute('aria-expanded', String(open));
}

function bindQuality() {
  const height = document.getElementById('screen-resolution');
  const fps = document.getElementById('screen-fps');
  const update = () => {
    monitor.configure(Number(height.value), Number(fps.value));
    const hint = document.getElementById('screen-hint');
    hint.dataset.i18n = monitor.height ? 'screen.fixed' : 'screen.adaptive';
    hint.textContent = t(hint.dataset.i18n);
  };
  for (const select of [height, fps]) {
    try {
      const value = localStorage.getItem('tether.' + select.id);
      if ([...select.options].some(opt => opt.value === value)) select.value = value;
    } catch {}
    select.addEventListener('change', () => {
      try { localStorage.setItem('tether.' + select.id, select.value); } catch {}
      update();
    });
  }
  update();
  document.getElementById('btn-screen-settings').addEventListener('click', ev => {
    toggleScreenSettings(ev.currentTarget.getAttribute('aria-expanded') !== 'true');
  });
}

function renderScreenShare() {
  const panel = document.getElementById('screen-panel');
  const tabs = document.getElementById('screen-stream-tabs');
  const sourceLabel = document.getElementById('screen-source-label');
  const shareBtn = document.getElementById('btn-screen-share');
  const shareBtnLabel = document.getElementById('btn-screen-share-label');

  const isSharingLocal = Boolean(client.localScreenStream);
  if (isSharingLocal && !shareBtn.classList.contains('active-danger')) toggleScreenSettings(true);
  monitor.refresh();
  shareBtn.classList.toggle('active-danger', isSharingLocal);
  const labelKey = isSharingLocal ? 'actions.stop_screen' : 'actions.screen_share';
  shareBtnLabel.setAttribute('data-i18n', labelKey);
  shareBtnLabel.textContent = t(labelKey);

  const sources = [];
  if (client.localScreenStream) {
    sources.push({
      id: 'local',
      label: t('screen.local_tag'),
      stream: client.localScreenStream,
      muted: true,
    });
  }
  for (const [peerId, stream] of client.remoteScreenStreams.entries()) {
    const name = client.members.get(peerId)?.name || 'Peer';
    sources.push({
      id: peerId,
      label: t('screen.remote_tag', { name }),
      stream,
      muted: false,
    });
  }

  if (!sources.length) {
    panel.classList.add('hidden');
    selectedScreenSourceId = null;
    meeting?.select(null);
    return;
  }

  panel.classList.remove('hidden');
  if (!sources.some((s) => s.id === selectedScreenSourceId)) {
    const remoteFirst = sources.find((s) => s.id !== 'local') || sources[0];
    selectedScreenSourceId = remoteFirst.id;
  }

  const active = sources.find((s) => s.id === selectedScreenSourceId) || sources[0];
  meeting?.select(active);
  sourceLabel.textContent = active.label;

  tabs.innerHTML = '';
  if (sources.length > 1) {
    for (const src of sources) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn btn-ghost btn-sm mode-tab ${src.id === active.id ? 'active' : ''}`;
      b.textContent = src.label;
      b.addEventListener('click', () => {
        selectedScreenSourceId = src.id;
        renderScreenShare();
      });
      tabs.appendChild(b);
    }
  }
}

function renderAll() {
  renderTopBarAndRoomHero();
  renderRadar();
  renderKnocksAndMembers();
  renderFiles();
  renderSaveLocationUI();
  renderFeed();
  renderFeedUnreadBadge();
  renderScreenShare();
}

// ============================================================================
// Event Bindings
// ============================================================================

function bindDomEvents() {
  bindQuality();
  document.getElementById('btn-resume').addEventListener('click', () => client.setTransfersPaused(false));
  // Language & Auto/Dark/Light Theme
  document.getElementById('btn-lang').addEventListener('click', () => {
    toggleLang();
    renderAll();
  });
  document.getElementById('btn-theme').addEventListener('click', () => {
    toggleTheme();
  });

  // Brand click or New Room button -> spin up a fresh room + copy link
  const startFreshRoom = async (ev) => {
    ev.preventDefault();
    const url = await client.createNewRoom();
    lastRenderedQrUrl = '';
    setWorkspaceOpen(false);
    unreadFeedCount = 0;
    await copyText(url, 'toast.new_room');
    flashCopyLinkButton();
    renderAll();
  };
  document.getElementById('btn-new-room').addEventListener('click', startFreshRoom);
  document.getElementById('brand-home').addEventListener('click', startFreshRoom);

  // Built-in QR Scanner (lazy-loads self-hosted jsQR, supports BarcodeDetector + HTTP LAN photo fallback)
  let qrStream = null;
  let qrScanTimer = null;
  let qrScanBusy = false;
  let qrCanvas = null;
  let qrDetector = null;
  let jsQrPromise = null;
  let lastQrInvalidToast = 0;
  let qrScanTick = 0;

  const loadJsQr = () => {
    if (!jsQrPromise) {
      jsQrPromise = import('./jsqr.js?v=1.5.5')
        .then((m) => m.default || m.jsQR)
        .catch((err) => {
          jsQrPromise = null;
          throw err;
        });
    }
    return jsQrPromise;
  };

  const stopQrScanner = () => {
    if (qrScanTimer) {
      clearInterval(qrScanTimer);
      qrScanTimer = null;
    }
    qrScanBusy = false;
    const video = document.getElementById('qr-scan-video');
    if (video) {
      video.srcObject = null;
    }
    if (qrStream) {
      for (const track of qrStream.getTracks()) track.stop();
      qrStream = null;
    }
  };

  const handleScannedQrText = async (rawText) => {
    const parsed = parseRoomInput(rawText);
    if (!parsed) {
      const now = Date.now();
      if (now - lastQrInvalidToast > 2000) {
        lastQrInvalidToast = now;
        showToast(t('qrscan.invalid'), 'warn');
      }
      return false;
    }
    try { navigator.vibrate?.(25); } catch {}
    closeModal('modal-qr-scan');
    if (parsed.origin && parsed.origin !== location.origin) {
      window.location.href = parsed.rawUrl;
      return true;
    }
    lastRenderedQrUrl = '';
    await client.joinRoom(parsed.roomId, parsed.key, { updateUrl: true });
    renderAll();
    showToast(t('qrscan.joined'));
    return true;
  };

  const openQrScanner = async () => {
    const modal = document.getElementById('modal-qr-scan');
    const stageEl = document.getElementById('qr-scan-stage');
    const video = document.getElementById('qr-scan-video');
    const statusEl = document.getElementById('qr-scan-status');
    const cameraBtn = document.getElementById('btn-qr-camera');
    const photoBtn = document.getElementById('btn-qr-photo');
    if (!modal || !stageEl || !video || !statusEl || !cameraBtn || !photoBtn) return;

    stopQrScanner();
    qrScanTick = 0;
    openModal('modal-qr-scan');

    if (!navigator.mediaDevices?.getUserMedia) {
      stageEl.classList.add('hidden');
      statusEl.textContent = t('qrscan.http_photo_hint');
      cameraBtn.classList.remove('btn-ghost');
      cameraBtn.classList.add('btn-primary');
      photoBtn.classList.remove('btn-primary');
      photoBtn.classList.add('btn-ghost');
      return;
    }

    stageEl.classList.remove('hidden');
    cameraBtn.classList.remove('btn-primary');
    cameraBtn.classList.add('btn-ghost');
    photoBtn.classList.remove('btn-primary');
    photoBtn.classList.add('btn-ghost');
    statusEl.textContent = t('qrscan.starting');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      if (modal.classList.contains('hidden')) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      qrStream = stream;
      video.srcObject = stream;
      await video.play().catch(() => {});
      statusEl.textContent = t('qrscan.scanning');

      if (!qrDetector && typeof window.BarcodeDetector === 'function') {
        try {
          qrDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
        } catch {
          qrDetector = null;
        }
      }
      const jsQrFn = qrDetector ? null : await loadJsQr();
      if (!qrCanvas) qrCanvas = document.createElement('canvas');

      qrScanTimer = setInterval(async () => {
        if (qrScanBusy || modal.classList.contains('hidden') || !video.videoWidth || !video.videoHeight) return;
        qrScanBusy = true;
        try {
          let decoded = null;
          if (qrDetector) {
            const codes = await qrDetector.detect(video).catch(() => []);
            if (codes?.length && codes[0].rawValue) decoded = codes[0].rawValue;
          } else if (jsQrFn) {
            const vw = video.videoWidth;
            const vh = video.videoHeight;
            const isCenterCrop = (qrScanTick++ % 2) === 1;
            let sx = 0;
            let sy = 0;
            let sw = vw;
            let sh = vh;
            let maxDim = 640;
            if (isCenterCrop) {
              const side = Math.max(1, Math.round(Math.min(vw, vh) * 0.7));
              sx = Math.floor((vw - side) / 2);
              sy = Math.floor((vh - side) / 2);
              sw = side;
              sh = side;
              maxDim = 480;
            }
            const scale = Math.min(1, maxDim / Math.max(sw, sh, 1));
            const w = Math.max(1, Math.round(sw * scale));
            const h = Math.max(1, Math.round(sh * scale));
            if (qrCanvas.width !== w || qrCanvas.height !== h) {
              qrCanvas.width = w;
              qrCanvas.height = h;
            }
            const ctx = qrCanvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
            const imgData = ctx.getImageData(0, 0, w, h);
            const hit = jsQrFn(imgData.data, w, h, { inversionAttempts: 'dontInvert' });
            if (hit?.data) decoded = hit.data;
          }
          if (decoded) {
            await handleScannedQrText(decoded);
          }
        } finally {
          qrScanBusy = false;
        }
      }, 130);
    } catch {
      stageEl.classList.add('hidden');
      statusEl.textContent = t('qrscan.denied');
      cameraBtn.classList.remove('btn-ghost');
      cameraBtn.classList.add('btn-primary');
      photoBtn.classList.remove('btn-primary');
      photoBtn.classList.add('btn-ghost');
    }
  };

  const decodeQrFromFile = async (file) => {
    if (!file) return;
    const statusEl = document.getElementById('qr-scan-status');
    if (statusEl) statusEl.textContent = t('qrscan.decoding');
    await new Promise((r) => setTimeout(r, 20));
    try {
      let srcW = 0;
      let srcH = 0;
      let drawSource = null;
      let cleanup = () => {};

      // Prefer <img> via object URL + img.decode() first for reliable iOS JPEG/HEIC & EXIF orientation handling
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Image load failed'));
          el.src = url;
        });
        await img.decode?.().catch(() => {});
        const nw = img.naturalWidth || img.width;
        const nh = img.naturalHeight || img.height;
        if (nw > 0 && nh > 0) {
          srcW = nw;
          srcH = nh;
          drawSource = img;
          cleanup = () => URL.revokeObjectURL(url);
        } else {
          URL.revokeObjectURL(url);
        }
      } catch {
        URL.revokeObjectURL(url);
      }

      if (!drawSource && typeof createImageBitmap === 'function') {
        try {
          const bmp = await createImageBitmap(file);
          if (bmp.width > 0 && bmp.height > 0) {
            srcW = bmp.width;
            srcH = bmp.height;
            drawSource = bmp;
            cleanup = () => bmp.close?.();
          } else {
            bmp.close?.();
          }
        } catch {}
      }

      if (!drawSource) {
        throw new Error('Could not decode selected image');
      }

      try {
        let decoded = null;

        // Native BarcodeDetector fast-path when available
        if (typeof window.BarcodeDetector === 'function') {
          try {
            if (!qrDetector) {
              qrDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
            }
            const codes = await qrDetector.detect(drawSource).catch(() => []);
            if (codes?.length && codes[0].rawValue) decoded = codes[0].rawValue;
          } catch {}
        }

        if (!decoded) {
          const jsQrFn = await loadJsQr();
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          const drawCrop = (sx, sy, sw, sh, dstW, dstH) => {
            if (canvas.width !== dstW || canvas.height !== dstH) {
              canvas.width = dstW;
              canvas.height = dstH;
            }
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(drawSource, sx, sy, sw, sh, 0, 0, dstW, dstH);
            const imgData = ctx.getImageData(0, 0, dstW, dstH);
            return { data: imgData.data, width: dstW, height: dstH };
          };
          decoded = decodeQrFromCanvasSource(drawCrop, srcW, srcH, jsQrFn);
        }

        if (decoded) {
          const ok = await handleScannedQrText(decoded);
          if (!ok && statusEl) statusEl.textContent = t('qrscan.invalid');
        } else {
          if (statusEl) statusEl.textContent = t('qrscan.not_found');
          showToast(t('qrscan.not_found'), 'warn');
        }
      } finally {
        cleanup();
      }
    } catch (err) {
      console.warn('[Tether QR]', err);
      if (statusEl) statusEl.textContent = t('qrscan.not_found');
      showToast(t('qrscan.not_found'), 'warn');
    }
  };

  document.getElementById('btn-scan-qr')?.addEventListener('click', openQrScanner);
  document.getElementById('btn-join-scan-qr')?.addEventListener('click', () => {
    closeModal('modal-join');
    openQrScanner();
  });
  document.getElementById('btn-qr-camera')?.addEventListener('click', () => {
    const inp = document.getElementById('qr-camera-input');
    if (inp) {
      inp.value = '';
      inp.click();
    }
  });
  document.getElementById('qr-camera-input')?.addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    if (file) decodeQrFromFile(file);
  });
  document.getElementById('btn-qr-photo')?.addEventListener('click', () => {
    const inp = document.getElementById('qr-photo-input');
    if (inp) {
      inp.value = '';
      inp.click();
    }
  });
  document.getElementById('qr-photo-input')?.addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    if (file) decodeQrFromFile(file);
  });

  // Join Room Modal
  document.getElementById('btn-open-join').addEventListener('click', () => {
    const inp = document.getElementById('input-join-room');
    inp.value = '';
    openModal('modal-join');
    setTimeout(() => inp.focus(), 40);
  });

  document.getElementById('join-room-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = document.getElementById('input-join-room');
    const parsed = parseRoomInput(input.value);
    if (!parsed) {
      showToast(t('room.join_invalid'), 'warn');
      return;
    }
    input.value = '';
    closeModal('modal-join');
    if (parsed.origin && parsed.origin !== location.origin) {
      window.location.href = parsed.rawUrl;
      return;
    }
    lastRenderedQrUrl = '';
    await client.joinRoom(parsed.roomId, parsed.key, { updateUrl: true });
    renderAll();
  });

  // Copy Link, Include #key toggle, & Share Network Selector
  document.getElementById('select-share-origin').addEventListener('change', (ev) => {
    client.setShareOrigin(ev.target.value);
    lastRenderedQrUrl = '';
    renderTopBarAndRoomHero();
  });
  document.getElementById('chk-include-key').addEventListener('change', () => {
    lastRenderedQrUrl = '';
    renderTopBarAndRoomHero();
  });
  document.getElementById('btn-copy-room-link').addEventListener('click', async () => {
    const includeKey = document.getElementById('chk-include-key').checked;
    await copyText(client.getShareUrl(includeKey));
    flashCopyLinkButton();
  });
  document.getElementById('room-share-input').addEventListener('copy', (ev) => {
    const includeKey = document.getElementById('chk-include-key').checked;
    ev.clipboardData?.setData('text/plain', client.getShareUrl(includeKey));
    ev.preventDefault();
    flashCopyLinkButton();
    showToast(t('room.copied'));
  });

  // Security Policy Modal
  document.getElementById('btn-security').addEventListener('click', () => {
    document.getElementById('sec-require-approval').checked = Boolean(client.policy.requireApproval);
    document.getElementById('sec-locked').checked = Boolean(client.policy.locked);
    document.getElementById('sec-password').value = '';
    document.getElementById('sec-clear-password').checked = false;
    document.getElementById('sec-max-downloads').value = String(client.policy.maxDownloadsPerFile || 0);
    document.getElementById('sec-max-members').value = String(client.policy.maxMembers || 50);
    document.getElementById('sec-ttl').value = 'keep';
    openModal('modal-security');
  });

  document.getElementById('security-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const ttlVal = document.getElementById('sec-ttl').value;
    await client.updateSecurityPolicy({
      requireApproval: document.getElementById('sec-require-approval').checked,
      locked: document.getElementById('sec-locked').checked,
      newPassword: document.getElementById('sec-password').value,
      clearPassword: document.getElementById('sec-clear-password').checked,
      maxDownloadsPerFile: Number(document.getElementById('sec-max-downloads').value) || 0,
      maxMembers: Number(document.getElementById('sec-max-members').value) || 50,
      ttlSeconds: ttlVal !== 'keep' && ttlVal !== 'none' ? Number(ttlVal) : undefined,
      clearTtl: ttlVal === 'none',
    });
    closeModal('modal-security');
    showToast(t('sec.saved_toast'));
  });

  // Close Modals (button, backdrop, or Escape key)
  for (const btn of document.querySelectorAll('[data-close-modal]')) {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
  }
  for (const backdrop of document.querySelectorAll('.modal-backdrop')) {
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) closeModal(backdrop.id);
    });
  }
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      for (const m of document.querySelectorAll('.modal-backdrop:not(.hidden)')) {
        closeModal(m.id);
      }
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'c' && activePreviewImageBlob) {
      const previewOpen = !document.getElementById('modal-preview')?.classList.contains('hidden');
      const hasSelection = Boolean(window.getSelection?.()?.toString());
      if (previewOpen && !hasSelection) {
        ev.preventDefault();
        copyImageBlob(activePreviewImageBlob, flashPreviewCopyButton);
      }
    }
  });

  // Preview Modal Copy Image & Download Full Buttons
  document.getElementById('btn-preview-copy-image').addEventListener('click', () => {
    if (activePreviewImageBlob) {
      copyImageBlob(activePreviewImageBlob, flashPreviewCopyButton);
    }
  });

  document.getElementById('btn-preview-download').addEventListener('click', () => {
    const fid = activePreviewFileId;
    closeModal('modal-preview');
    if (fid) startFileDownload(fid);
  });

  // Password Prompt Form
  document.getElementById('pw-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const pw = document.getElementById('input-room-password').value;
    if (!pw) return;
    document.getElementById('pw-error-msg').classList.add('hidden');
    await client.submitRoomPassword(pw);
  });

  // LAN Radar Visibility & Incoming Sealed Invite Banner
  const radarChk = document.getElementById('chk-radar-visible');
  radarChk.checked = client.radarVisible;
  radarChk.addEventListener('change', () => {
    client.setRadarVisible(radarChk.checked);
  });

  document.getElementById('btn-accept-invite').addEventListener('click', async () => {
    if (!pendingRadarInvite) return;
    const inv = pendingRadarInvite;
    pendingRadarInvite = null;
    document.getElementById('radar-invite-banner').classList.add('hidden');
    lastRenderedQrUrl = '';
    await client.joinRoom(inv.roomId, inv.roomKey, { updateUrl: true });
    renderAll();
  });
  document.getElementById('btn-decline-invite').addEventListener('click', () => {
    pendingRadarInvite = null;
    document.getElementById('radar-invite-banner').classList.add('hidden');
  });

  // File & Folder Pickers + Full-Screen Drag & Drop Overlay
  const fileInput = document.getElementById('file-input');
  const folderInput = document.getElementById('folder-input');
  const dropOverlay = document.getElementById('drop-overlay');

  document.getElementById('btn-pick-files').addEventListener('click', () => fileInput.click());
  document.getElementById('btn-pick-folder').addEventListener('click', () => folderInput.click());

  fileInput.addEventListener('change', async () => {
    if (fileInput.files?.length) {
      await client.shareFiles([...fileInput.files]);
      fileInput.value = '';
    }
  });

  folderInput.addEventListener('change', async () => {
    if (folderInput.files?.length) {
      await client.shareFiles([...folderInput.files]);
      folderInput.value = '';
    }
  });

  window.addEventListener('dragenter', (ev) => {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
    dragDepth++;
    dropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (ev) => {
    if (!ev.dataTransfer?.types?.includes('Files')) return;
    ev.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', async (ev) => {
    ev.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.add('hidden');
    const items = await extractDroppedItems(ev.dataTransfer);
    if (items.length) {
      await client.shareFiles(items);
    }
  });

  // Download All as ZIP & Save Location Settings
  document.getElementById('btn-download-all-zip').addEventListener('click', downloadAllAsZip);
  document.getElementById('btn-save-location').addEventListener('click', () => {
    renderSaveLocationUI();
    openModal('modal-save-location');
  });

  const handlePickSaveFolder = async () => {
    if (!supportsDirectoryPicker()) return;
    try {
      const dir = await pickSaveDirectoryHandle();
      if (!dir) return;
      savedDirHandle = dir;
      await saveDirectoryHandlePref(dir);
      setSaveMode('folder');
      showToast(t('save.folder_selected_toast', { name: dir.name }));
    } catch (err) {
      if (!err?.cancelled) {
        showToast(err?.message || String(err), 'error');
      }
      renderSaveLocationUI();
    }
  };

  document.getElementById('btn-pick-save-dir').addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    handlePickSaveFolder();
  });

  document.getElementById('btn-clear-save-dir').addEventListener('click', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    savedDirHandle = null;
    await clearDirectoryHandlePref();
    if (saveMode === 'folder') setSaveMode('default');
    else renderSaveLocationUI();
    showToast(t('save.folder_cleared_toast'));
  });

  document.getElementById('radio-save-folder').addEventListener('change', (ev) => {
    if (!ev.target.checked) return;
    if (savedDirHandle) {
      setSaveMode('folder');
    } else {
      handlePickSaveFolder();
    }
  });
  document.getElementById('radio-save-ask').addEventListener('change', (ev) => {
    if (ev.target.checked && supportsSaveFilePicker()) setSaveMode('ask');
  });
  document.getElementById('radio-save-default').addEventListener('change', (ev) => {
    if (ev.target.checked) setSaveMode('default');
  });

  // Toggle Collapsible Chat / Code Workspace
  document.getElementById('btn-toggle-workspace').addEventListener('click', () => {
    setWorkspaceOpen(!workspaceOpen, !workspaceOpen);
  });
  document.getElementById('btn-close-workspace').addEventListener('click', () => {
    setWorkspaceOpen(false);
  });

  // 1-Click Send Clipboard
  document.getElementById('btn-send-clipboard').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text || !text.trim()) {
        showToast(t('toast.clipboard_empty'), 'warn');
        return;
      }
      const lang = detectLanguageFromContent(text);
      await client.sendWorkspaceItem({ kind: 'clipboard', text, lang });
      setWorkspaceOpen(true, true);
      showToast(t('toast.clipboard_sent'));
    } catch {
      showToast(t('toast.clipboard_empty'), 'warn');
    }
  });

  // Global Ctrl+V Paste (Screenshots & Code/Files)
  window.addEventListener('paste', async (ev) => {
    const activeTag = document.activeElement?.tagName;
    const isTypingInInput = activeTag === 'INPUT' || activeTag === 'TEXTAREA';

    const items = [...(ev.clipboardData?.items || [])];
    const imageItem = items.find((it) => it.type.startsWith('image/'));

    if (imageItem) {
      ev.preventDefault();
      const blob = imageItem.getAsFile();
      if (!blob) return;
      const named = new File([blob], `screenshot-${Date.now()}.png`, { type: blob.type || 'image/png' });
      await client.shareFiles([named]);

      try {
        const bmp = await createImageBitmap(blob);
        const scale = Math.min(1, 960 / Math.max(bmp.width, bmp.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bmp.width * scale));
        canvas.height = Math.max(1, Math.round(bmp.height * scale));
        canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
        bmp.close?.();
        const imageDataUrl = canvas.toDataURL('image/webp', 0.82);
        await client.sendWorkspaceItem({ kind: 'screenshot', text: named.name, imageDataUrl });
        setWorkspaceOpen(true);
        showToast(t('toast.screenshot_sent'));
      } catch {}
      return;
    }

    if (!isTypingInInput) {
      const pastedText = ev.clipboardData?.getData('text/plain');
      if (pastedText && pastedText.trim()) {
        ev.preventDefault();
        const isCode = looksLikeCode(pastedText);
        const lang = isCode ? detectLanguageFromContent(pastedText) : 'text';
        await client.sendWorkspaceItem({
          kind: isCode ? 'code' : 'clipboard',
          text: pastedText,
          lang,
        });
        setWorkspaceOpen(true, true);
        showToast(t('toast.clipboard_sent'));
      }
    }
  });

  // P2P Screen Share Controls
  document.getElementById('btn-screen-share').addEventListener('click', async () => {
    if (client.localScreenStream) {
      client.stopScreenShare();
    } else {
      try {
        window.chrome?.webview?.postMessage({ assist: 'prepareshare' });
        await client.startScreenShare({ withAudio: true });
      } catch (err) {
        if (err?.name !== 'NotAllowedError') {
          showToast(err.message || String(err), 'error');
        }
      }
    }
  });

  document.getElementById('btn-screen-pip').addEventListener('click', () => {
    const vid = document.getElementById('screen-video');
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture?.().catch(() => {});
    } else {
      vid.requestPictureInPicture?.().catch(() => {});
    }
  });

  // Chat / Code Snippet Composer
  const modeChatBtn = document.getElementById('btn-mode-chat');
  const modeCodeBtn = document.getElementById('btn-mode-code');
  const langSelect = document.getElementById('select-code-lang');
  const feedInput = document.getElementById('feed-input');

  function setComposerMode(mode) {
    composerMode = mode;
    modeChatBtn.classList.toggle('active', mode === 'chat');
    modeCodeBtn.classList.toggle('active', mode === 'code');
    langSelect.classList.toggle('hidden', mode !== 'code');
    const phKey = mode === 'code' ? 'feed.placeholder_code' : 'feed.placeholder_chat';
    feedInput.setAttribute('data-i18n-placeholder', phKey);
    feedInput.placeholder = t(phKey);
  }

  modeChatBtn.addEventListener('click', () => setComposerMode('chat'));
  modeCodeBtn.addEventListener('click', () => setComposerMode('code'));

  feedInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && composerMode === 'chat') {
      ev.preventDefault();
      document.getElementById('feed-form').requestSubmit();
    }
  });

  document.getElementById('feed-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const raw = feedInput.value;
    if (!raw || !raw.trim()) return;
    feedInput.value = '';

    let kind = composerMode;
    let lang = langSelect.value;
    if (kind === 'chat' && looksLikeCode(raw)) {
      kind = 'code';
      lang = detectLanguageFromContent(raw);
    } else if (kind === 'code' && lang === 'auto') {
      lang = detectLanguageFromContent(raw);
    }

    await client.sendWorkspaceItem({ kind, text: raw, lang });
  });
}

function bindDesktop() {
  // Tray status only needs counts and flags. The separate Windows consent
  // prompt receives the requesting peer's display name and SAS.
  const bridge = window.chrome?.webview;
  let previous = '';
  const sync = () => {
    document.getElementById('paused-banner').classList.toggle('hidden', !client.transfersPaused);
    if (!bridge) return;
    const state = {
      room: Boolean(client.roomId && client.admitted),
      online: client.wsConnected,
      members: client.members.size,
      sharing: Boolean(client.localScreenStream),
      transfers: client.activeOutgoingCount + client.activeIncomingCount,
      paused: client.transfersPaused,
      microphone: !!meeting.local.audio,
      camera: !!meeting.local.video,
      recording: !!meeting.recording,
    };
    const key = JSON.stringify(state);
    if (key !== previous) {
      bridge.postMessage(state);
      previous = key;
    }
  };
  for (const name of ['state-updated', 'ws-status', 'room-changed', 'screen-updated', 'transfer-activity', 'meeting-activity']) {
    client.addEventListener(name, sync);
  }
  sync();
  bridge?.addEventListener('message', ({ data }) => {
    switch (data) {
      case 'settings':
        toggleScreenSettings(true);
        document.getElementById('screen-resolution').focus();
        break;
      case 'qr':
        if (client.roomId) document.getElementById('hero-qr-box').scrollIntoView({ block: 'center' });
        break;
      case 'copy':
        if (client.roomId) document.getElementById('btn-copy-room-link').click();
        break;
      case 'stop-screen': client.stopScreenShare(); break;
      case 'stop-mic': meeting.stopDevice('audio'); break;
      case 'stop-camera': meeting.stopDevice('video'); break;
      case 'stop-recording': meeting.stopRecording(); break;
      case 'pause': client.setTransfersPaused(true); break;
      case 'resume': client.setTransfersPaused(false); break;
      case 'leave':
        for (const download of activeDownloads.values()) download.abortController.abort();
        client.leaveRoom();
        setWorkspaceOpen(false);
        closeModal('modal-preview');
        break;
      case 'remote-settings':
        openRemoteSettingsModal();
        break;
    }
  });
}

function renderRemoteSettingsUI() {
  const p = meeting?.presentation;
  const openBtn = document.getElementById('btn-open-remote-settings');
  if (openBtn) openBtn.classList.toggle('hidden', !window.chrome?.webview);
  if (!p) return;

  const monSel = document.getElementById('select-remote-monitor');
  if (monSel) {
    monSel.innerHTML = '';
    const mons = p.monitors?.length ? p.monitors : [{ index: 0, width: screen.width, height: screen.height, primary: true }];
    for (const m of mons) {
      const opt = document.createElement('option');
      opt.value = String(m.index);
      opt.textContent = `#${m.index + 1} · ${m.width}×${m.height}${m.primary ? ' (Primary)' : ''}`;
      if (m.index === p.selectedMonitor) opt.selected = true;
      monSel.appendChild(opt);
    }
  }
  const durSel = document.getElementById('select-remote-duration');
  if (durSel) durSel.value = String(p.durationSecs ?? 300);

  const svcBadge = document.getElementById('remote-service-status');
  const svcBtn = document.getElementById('btn-toggle-service');
  if (svcBadge && svcBtn) {
    const on = Boolean(p.serviceRunning);
    svcBadge.textContent = t(on ? 'remote.service_on' : 'remote.service_off');
    svcBadge.className = on ? 'chip chip-accent' : 'chip';
    svcBtn.textContent = t(on ? 'remote.uninstall_service' : 'remote.install_service');
    svcBtn.className = on ? 'btn btn-danger btn-sm' : 'btn btn-primary btn-sm';
  }

  const u = p.unattended || {};
  const chk = document.getElementById('chk-unattended-enabled');
  const srv = document.getElementById('input-unattended-server');
  const rm = document.getElementById('input-unattended-room');
  if (chk) chk.checked = Boolean(u.enabled);
  if (srv && !srv.value) srv.value = u.serverUrl || (location.protocol === 'https:' ? location.origin : 'https://tether.lwl.vn');
  if (rm && !rm.value) rm.value = u.roomId || client.roomId || `pc-${randomId(6).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
}

function openRemoteSettingsModal() {
  window.chrome?.webview?.postMessage({ assist: 'check' });
  renderRemoteSettingsUI();
  openModal('modal-remote-settings');
}

function bindRemoteSettingsModal() {
  document.getElementById('btn-open-remote-settings')?.addEventListener('click', openRemoteSettingsModal);
  client.addEventListener('desktop-support-updated', renderRemoteSettingsUI);

  document.getElementById('btn-toggle-service')?.addEventListener('click', () => {
    const on = Boolean(meeting?.presentation?.serviceRunning);
    window.chrome?.webview?.postMessage({ assist: on ? 'uninstallservice' : 'installservice' });
    showToast(t('remote.service_prompt'));
    setTimeout(() => window.chrome?.webview?.postMessage({ assist: 'check' }), 3500);
  });

  document.getElementById('btn-native-share')?.addEventListener('click', async () => {
    const idx = Number(document.getElementById('select-remote-monitor')?.value) || 0;
    try {
      await meeting?.presentation?.startNativeScreenShare(idx);
      closeModal('modal-remote-settings');
    } catch (err) {
      showToast(err.message || String(err), 'error');
    }
  });

  document.getElementById('btn-copy-unattended-link')?.addEventListener('click', () => {
    const p = meeting?.presentation;
    const srv = (document.getElementById('input-unattended-server')?.value || location.origin).trim().replace(/\/+$/, '');
    const roomId = (document.getElementById('input-unattended-room')?.value || client.roomId || '').trim();
    const key = p?.unattended?.roomKey || client.roomKeyB64 || '';
    if (!roomId) return;
    copyText(`${srv}/r/${roomId}${key ? `#${key}` : ''}`, 'room.copied');
  });

  document.getElementById('btn-save-remote-settings')?.addEventListener('click', async () => {
    const p = meeting?.presentation;
    const enabled = Boolean(document.getElementById('chk-unattended-enabled')?.checked);
    const serverUrl = (document.getElementById('input-unattended-server')?.value || '').trim().replace(/\/+$/, '');
    const roomId = (document.getElementById('input-unattended-room')?.value || '').trim() || client.roomId || `pc-${randomId(6).toLowerCase()}`;
    const rawPw = (document.getElementById('input-unattended-password')?.value || '').trim();
    const monitor = Number(document.getElementById('select-remote-monitor')?.value) || 0;
    const durationSecs = Number(document.getElementById('select-remote-duration')?.value);

    let passwordVerifier = p?.unattended?.passwordVerifier || '';
    if (rawPw) {
      passwordVerifier = await deriveRoomPasswordVerifier(rawPw, roomId);
    }
    if (enabled && !passwordVerifier) {
      showToast(t('remote.need_password'), 'warn');
      return;
    }
    const roomKey = p?.unattended?.roomKey || client.roomKeyB64 || randomId(32);

    window.chrome?.webview?.postMessage({
      assist: 'unattendedsave',
      enabled,
      server_url: serverUrl,
      room_id: roomId,
      room_key: roomKey,
      password_verifier: passwordVerifier,
      monitor,
      duration_secs: Number.isFinite(durationSecs) ? durationSecs : 300,
    });
    document.getElementById('input-unattended-password').value = '';
    showToast(t('remote.saved_toast'));
    closeModal('modal-remote-settings');
  });
}

function bindClientEvents() {
  client.addEventListener('ws-status', renderTopBarAndRoomHero);
  client.addEventListener('network-updated', () => {
    lastRenderedQrUrl = '';
    renderTopBarAndRoomHero();
  });
  client.addEventListener('radar-updated', renderRadar);
  client.addEventListener('room-changed', () => {
    lastRenderedQrUrl = '';
    renderAll();
  });
  client.addEventListener('state-updated', () => {
    if (client.admitted) {
      closeModal('modal-password');
    }
    renderAll();
  });
  client.addEventListener('feed-updated', (ev) => {
    const item = ev.detail?.item;
    if (item && item.fromId !== client.peerId && !workspaceOpen) {
      unreadFeedCount++;
      renderFeedUnreadBadge();
    }
    renderFeed();
  });
  client.addEventListener('screen-updated', renderScreenShare);

  client.addEventListener('radar-invite', (ev) => {
    pendingRadarInvite = ev.detail;
    document.getElementById('radar-invite-text').textContent = t('radar.incoming_title', {
      name: ev.detail.fromName,
    });
    document.getElementById('radar-invite-banner').classList.remove('hidden');
  });

  client.addEventListener('host-failover', (ev) => {
    if (ev.detail.iAmNewHost) {
      showToast(t('toast.failover_you'));
    } else {
      const name = client.members.get(ev.detail.newHostId)?.name || 'Peer';
      showToast(t('toast.failover_other', { name }));
    }
    renderAll();
  });

  client.addEventListener('password-prompt', () => {
    document.getElementById('input-room-password').value = '';
    document.getElementById('pw-error-msg').classList.add('hidden');
    openModal('modal-password');
  });

  client.addEventListener('password-invalid', (ev) => {
    const errEl = document.getElementById('pw-error-msg');
    const sec = ev.detail?.retryAfterSec || 0;
    errEl.textContent = sec > 0 ? t('pw.rate_limited', { sec }) : t('pw.invalid');
    errEl.classList.remove('hidden');
    openModal('modal-password');
  });

  client.addEventListener('room-error', (ev) => {
    showToast(ev.detail.message || ev.detail.code, 'error');
  });

  client.addEventListener('kicked', () => {
    closeModal('modal-password');
    showToast(t('toast.kicked'), 'warn');
  });

  client.addEventListener('room-expired', () => {
    showToast(t('toast.expired'), 'warn');
  });

  client.addEventListener('file-burned', (ev) => {
    showToast(t('files.burned_toast', { name: ev.detail.name }));
  });

  client.addEventListener('security-alert', (ev) => {
    showToast(t('toast.security_alert', { peerId: ev.detail.peerId }), 'error');
  });
}

// ============================================================================
// Bootstrap (Instant Room on `/` — zero-friction like FileSync!)
// ============================================================================

async function init() {
  applyThemeToDom();
  applyI18nToDom();
  bindDomEvents();
  meeting = new Meeting(client, showToast);
  bindClientEvents();
  bindDesktop();
  bindRemoteSettingsModal();

  // Restore persisted download folder preference (IndexedDB FileSystemDirectoryHandle)
  loadDirectoryHandlePref()
    .then((handle) => {
      if (handle) {
        savedDirHandle = handle;
        renderSaveLocationUI();
      }
    })
    .catch(() => {});

  client.connectSignaling();

  // Immediately fetch local Wi-Fi/LAN IP interfaces & configured --public-url so QR & Share URL stay accurate
  fetch('/api/network')
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data) {
        client.applyNetworkConfig(data);
      }
    })
    .catch(() => {});

  const initial = parseInitialRoomFromLocation();
  if (initial) {
    await client.joinRoom(initial.roomId, initial.key, { updateUrl: false });
  } else {
    // Instantly spin up an encrypted room with live QR code on landing!
    await client.createNewRoom();
  }

  window.addEventListener('hashchange', () => {
    const next = parseInitialRoomFromLocation();
    if (next && (next.roomId !== client.roomId || next.key !== client.roomKeyB64)) {
      client.joinRoom(next.roomId, next.key, { updateUrl: false });
    }
  });

  window.addEventListener('beforeunload', (ev) => {
    if (client.isBusy || meeting.busy || activeDownloads.size > 0 || zipInProgress) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });

  setInterval(renderTtlCountdown, 1000);

  // Retire any legacy Service Worker so iOS Safari never stalls waking a suspended SW on Camera QR scans
  if ('serviceWorker' in navigator) {
    const retireSw = () => {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister())))
        .catch(() => {});
      if (typeof caches !== 'undefined') {
        caches
          .keys()
          .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
          .catch(() => {});
      }
    };
    if (document.readyState === 'complete') retireSw();
    else window.addEventListener('load', retireSw, { once: true });
  }

  renderAll();
}

init();
