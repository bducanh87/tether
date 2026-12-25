import { t } from './i18n.js?v=1.5.3';
import { randomId } from './crypto.js?v=1.5.1';

const el = id => (typeof document !== 'undefined' ? document.getElementById(id) : null);
const colors = ['#52eac9', '#ffc76d', '#cbabff', '#76ceff', '#ff9ab5', '#b6eb7e'];
const validPoint = ({ x, y }) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1;
const reasons = new Set(['desktop', 'monitor', 'displays', 'hiddenHost', 'connection',
  'unavailable', 'busy', 'timeout', 'hotkey', 'declined']);
const SPECIAL_KEYS = new Set([
  'Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'Space', ' ',
  'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'PrintScreen', 'ScrollLock', 'Pause',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);

export function pointerColor(id, pointers) {
  const taken = new Set(Array.from(pointers.values(), pointer => pointer.color));
  const hash = [...id].reduce((n, c) => n + c.charCodeAt(0), 0);
  for (let offset = 0; offset < colors.length; offset++) {
    const color = colors[(hash + offset) % colors.length];
    if (!taken.has(color)) return color;
  }
  return colors[hash % colors.length];
}

// Normalize against the picture, excluding the letterbox on either axis.
export function picture(rect, w, h) {
  if (!w || !h || !rect.width || !rect.height) return null;
  const scale = Math.min(rect.width / w, rect.height / h);
  const width = w * scale;
  const height = h * scale;
  return { width, height, left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2 };
}

export function position(box, x, y, rotated = false) {
  if (!box) return null;
  const raw = rotated
    ? { x: (y - box.top) / box.height, y: 1 - (x - box.left) / box.width }
    : { x: (x - box.left) / box.width, y: (y - box.top) / box.height };
  if (!Number.isFinite(raw.x) || !Number.isFinite(raw.y)) return null;
  if (raw.x < -1e-6 || raw.x > 1 + 1e-6 || raw.y < -1e-6 || raw.y > 1 + 1e-6) return null;
  return { x: Math.max(0, Math.min(1, raw.x)), y: Math.max(0, Math.min(1, raw.y)) };
}

// Estimate symmetric black bars in the source itself, before object-fit.
// Ignore fades and dark scenes rather than changing zoom mid-shot.
export function videoBars({ data, width, height }) {
  const rows = new Uint16Array(height);
  const cols = new Uint16Array(width);
  let bright = 0;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      const value = Math.max(data[i], data[i + 1], data[i + 2]);
      if (value > 52) bright++;
      if (value > 22) { rows[y]++; cols[x]++; }
    }
  }
  if (bright < width * height * 0.05) return null;
  const inset = (lines, length) => {
    const count = lines.length;
    let start = 0, end = 0;
    while (start < count && lines[start] < length * 0.04) start++;
    while (end < count && lines[count - 1 - end] < length * 0.04) end++;
    if (Math.min(start, end) < count * 0.025 || Math.abs(start - end) > count * 0.025 ||
        Math.max(start, end) > count * 0.23) return 0;
    return (Math.min(start, end) + 1) / count;
  };
  return { x: inset(cols, height), y: inset(rows, width) };
}

export function coverZoom(rect, w, h, bars = { x: 0, y: 0 }) {
  const frame = picture(rect, w, h);
  if (!frame) return 1;
  return Math.max(1, rect.width / (frame.width * (1 - 2 * bars.x)),
    rect.height / (frame.height * (1 - 2 * bars.y)));
}

export class Presentation {
  constructor(owner) {
    this.owner = owner;
    this.client = owner.client;
    this.bridge = window.chrome?.webview;
    this.pointers = new Map();
    this.monitors = [];
    this.selectedMonitor = 0;
    this.serviceRunning = false;
    this.durationSecs = 300;
    this.localToken = null;
    this.unattended = null;
    this._nativeCaptureTimer = null;
    this._nativeCaptureBusy = false;

    // Mobile pinch-to-zoom, pan, relative trackpad cursor, and Windows App UI state
    this.userZoom = 1;
    this.panX = 0;
    this.panY = 0;
    this._pinchStart = null;
    this._touchOne = null;
    this._twoTapStart = null;
    this._lastTap = null;
    this._mouseDragBtn = null;
    this.v130Host = false;
    this.hostVersion = 0;
    this.touchpadMode = true;
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem('tether.rdPointerMode') === 'direct') {
        this.touchpadMode = false;
      }
    } catch {}
    this.cursorX = 0.5;
    this.cursorY = 0.5;
    this.mods = { meta: 0, shift: 0, ctrl: 0, alt: 0 };
    this._modTapAt = {};
    this.kbOpen = false;
    this.auxOpen = false;

    this.layer = el('meeting-pointers');
    this.layer.tabIndex = -1;
    this.layer.removeAttribute('aria-hidden');
    this.video = el('screen-video');
    this.stage = el('screen-stage');
    this.fillButton = el('stage-fill');
    this.fillButton.onclick = () => {
      this.fillChoice = this.fillButton.getAttribute('aria-pressed') !== 'true';
      this.resetUserZoom();
      this.updateZoom();
    };

    this.bindZoomControls();
    this.bindConnectionBar();
    this.bindFullscreen();
    this.bindPointerAndTouch();

    this.layer.oncontextmenu = e => e.preventDefault();
    this.layer.onwheel = e => {
      if (!this.driving) return;
      e.preventDefault();
      const dy = Math.round(-Math.sign(e.deltaY || 0) * Math.min(360, Math.max(120, Math.abs(e.deltaY || 120))));
      const dx = Math.round(Math.sign(e.deltaX || 0) * Math.min(360, Math.abs(e.deltaX || 0)));
      this.input({ action: 'wheel', down: e.deltaY > 0, dx, dy });
    };
    this.layer.onkeydown = e => {
      if (!this.driving) return;
      // Local emergency hotkey Ctrl+Alt+F9 stays local; bare Escape releases control unless sent via shortcut bar
      if (e.key === 'F9' && e.ctrlKey && e.altKey) return;
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
        this.revoke();
        return;
      }
      if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
      const isChar = [...e.key].length === 1;
      if (isChar || SPECIAL_KEYS.has(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        this.input({
          action: 'key',
          key: e.key,
          ctrl: e.ctrlKey,
          alt: e.altKey,
          shift: e.shiftKey,
          meta: e.metaKey,
        });
      }
    };

    el('meeting-pointer').onclick = () => {
      this.pointing = !this.pointing;
      if (this.pointing && !this.driving && this.active?.id !== 'local') this.notice('pointOnly');
      this.render();
    };
    el('meeting-assist').onclick = () => this.assist();
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape' && document.activeElement !== this.layer) this.revoke();
    });

    this.bridge?.addEventListener('message', ({ data }) => {
      if (data?.type === 'assist-support') {
        this.v130Host = true;
        this.hostVersion = Number(data.version) || 130;
        this.native = data.ready === true;
        this.monitors = Array.isArray(data.monitors) ? data.monitors : [];
        this.selectedMonitor = Number(data.selectedMonitor) || 0;
        this.serviceRunning = data.service === true;
        this.durationSecs = Number.isFinite(Number(data.durationSecs)) ? Number(data.durationSecs) : 300;
        if (typeof data.localToken === 'string' && data.localToken) this.localToken = data.localToken;
        if (data.unattended && typeof data.unattended === 'object') {
          this.unattended = data.unattended;
          this.applyUnattendedPolicy();
        }
        this.client.emit('desktop-support-updated', data);
        this.owner.changed();
      } else if (data?.type === 'assist-cursor') {
        if (this.grant?.active && Number.isFinite(data.x) && Number.isFinite(data.y)) {
          const now = performance.now();
          if (now - (this._lastCursorEcho || 0) > 65 && this.grant.link.ctx.controlDc.bufferedAmount < 4096) {
            this._lastCursorEcho = now;
            this.grant.link.send('hostcursor', { token: this.grant.token, x: data.x, y: data.y });
          }
        }
      } else if (data === 'assist-ready' || data === 'assist-unavailable' || data === 'assist-hidden') {
        this.native = data === 'assist-ready';
        this.nativeIssue = data === 'assist-hidden' ? 'hiddenHost' : 'displays';
        if (!this.native && this.grant) this.revoke();
        this.owner.changed();
      } else if (data === 'assist-ended' && this.grant) this.revoke();
      else if (data?.type === 'assist-rejected' && this.grant && this.grant.token === data.token) {
        const reason = reasons.has(data.reason) ? data.reason : 'unavailable';
        this.revoke(true, reason);
        this.notice(reason);
      } else if (data?.type === 'assist-approved') {
        const grant = this.grant;
        if (grant && grant.token === data.token && this.canHost(grant)) {
          clearTimeout(this.timeout);
          grant.active = true;
          const dur = Number.isFinite(Number(data.durationSecs)) ? Number(data.durationSecs) : 300;
          if (dur > 0) {
            this.timeout = setTimeout(() => this.revoke(), dur * 1000);
          }
          const hostVersion = this.hostVersion || (this.v130Host ? 130 : 125);
          grant.link.send('grant', { token: grant.token, request: grant.request, durationSecs: dur, hostVersion });
          this.render();
        } else this.bridge.postMessage({ assist: 'end' });
      }
    });
    this.bridge?.postMessage({ assist: 'check' });
    this.client.addEventListener('ws-status', () => {
      if (!this.client.wsConnected) this.revoke();
      this.owner.changed();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && (this.driving || this.requested)) this.revoke();
    });
    this.video.addEventListener('resize', () => this.updateZoom());
    new ResizeObserver(() => this.updateZoom()).observe(this.video);
  }

  bindZoomControls() {
    const zoomIn = el('stage-zoom-in');
    const zoomOut = el('stage-zoom-out');
    const zoomReset = el('stage-zoom-reset');
    if (zoomIn) zoomIn.onclick = () => this.setUserZoom(this.userZoom + 0.5);
    if (zoomOut) zoomOut.onclick = () => this.setUserZoom(this.userZoom - 0.5);
    if (zoomReset) zoomReset.onclick = () => this.resetUserZoom();
  }

  setUserZoom(nextZoom, panX = this.panX, panY = this.panY) {
    this.userZoom = Math.min(4, Math.max(1, Number(nextZoom) || 1));
    if (this.userZoom <= 1.01) {
      this.userZoom = 1;
      this.panX = 0;
      this.panY = 0;
    } else {
      const rect = this.stage?.getBoundingClientRect();
      const maxX = rect ? (rect.width * (this.userZoom - 1)) / 2 : 0;
      const maxY = rect ? (rect.height * (this.userZoom - 1)) / 2 : 0;
      this.panX = Math.max(-maxX, Math.min(maxX, panX));
      this.panY = Math.max(-maxY, Math.min(maxY, panY));
    }
    this.updateZoom();
    this.renderZoomBadge();
  }

  resetUserZoom() {
    this.userZoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.updateZoom();
    this.renderZoomBadge();
  }

  renderZoomBadge() {
    const label = `${this.userZoom.toFixed(1)}×`;
    const zoomed = this.userZoom > 1.05;
    const resetBtn = el('stage-zoom-reset');
    if (resetBtn) {
      resetBtn.textContent = label;
      resetBtn.classList.toggle('active-zoom', zoomed);
    }
    const rdVal = el('rd-zoom-val');
    if (rdVal) rdVal.textContent = label;
    const rdSlider = el('rd-zoom-slider');
    if (rdSlider) rdSlider.value = String(this.userZoom);
    el('rd-icon-zoom-in')?.classList.toggle('hidden', zoomed);
    el('rd-icon-zoom-out')?.classList.toggle('hidden', !zoomed);
    el('rd-btn-zoom')?.classList.toggle('active', zoomed);
  }

  closePopovers() {
    el('rd-zoom-pop')?.classList.add('hidden');
    el('rd-menu-pop')?.classList.add('hidden');
    el('rd-btn-menu')?.setAttribute('aria-expanded', 'false');
  }

  closeKeyboards() {
    this.kbOpen = false;
    this.auxOpen = false;
    this.mods = { meta: 0, shift: 0, ctrl: 0, alt: 0 };
    this.renderModifiers();
    el('rd-ext-keys')?.classList.add('hidden');
    el('rd-aux-kb')?.classList.add('hidden');
    el('rd-btn-kb')?.setAttribute('aria-pressed', 'false');
    el('rd-btn-swap')?.setAttribute('aria-pressed', 'false');
    this.stage?.classList.remove('aux-kb-open');
    try { el('rd-kb-proxy')?.blur(); } catch {}
  }

  renderModifiers() {
    const ext = el('rd-ext-keys');
    if (!ext) return;
    for (const btn of ext.querySelectorAll('button[data-mod]')) {
      const state = this.mods[btn.dataset.mod] || 0;
      btn.classList.toggle('armed', state === 1);
      btn.classList.toggle('locked', state === 2);
    }
  }

  sendKeyWithMods(key, extra = {}) {
    if (!this.driving || !key) return;
    const payload = {
      action: 'key',
      key,
      ctrl: !!(extra.ctrl || this.mods.ctrl),
      alt: !!(extra.alt || this.mods.alt),
      shift: !!(extra.shift || this.mods.shift),
      meta: !!(extra.meta || this.mods.meta),
    };
    this.input(payload);
    let changed = false;
    for (const k of ['meta', 'shift', 'ctrl', 'alt']) {
      if (this.mods[k] === 1) {
        this.mods[k] = 0;
        changed = true;
      }
    }
    if (changed) this.renderModifiers();
  }

  panToCursor(cx = this.cursorX, cy = this.cursorY) {
    if (!this._canPan || !this.stage || !this.video) return;
    const w = this.stage.clientWidth || this.stage.getBoundingClientRect().width || 0;
    const h = this.stage.clientHeight || this.stage.getBoundingClientRect().height || 0;
    if (!w || !h) return;
    const fill = !!(this.stage.classList.contains('expanded') && this.active && this.fillChoice === true);
    const baseScale = fill ? coverZoom({ width: w, height: h }, this.video.videoWidth, this.video.videoHeight, this.bars) : 1;
    const totalScale = baseScale * (this.userZoom || 1);
    if (totalScale <= 1.01) return;
    const basePic = picture({ left: 0, top: 0, width: w, height: h }, this.video.videoWidth, this.video.videoHeight);
    const bw = basePic ? basePic.width : w;
    const bh = basePic ? basePic.height : h;
    const offX = (cx - 0.5) * bw;
    const offY = (cy - 0.5) * bh;
    const visX = offX * totalScale + this.panX;
    const visY = offY * totalScale + this.panY;
    const marginX = Math.min(64, w * 0.14);
    const marginY = Math.min(54, h * 0.16);
    let nextPanX = this.panX;
    let nextPanY = this.panY;
    if (visX > w / 2 - marginX) nextPanX = (w / 2 - marginX) - offX * totalScale;
    else if (visX < -w / 2 + marginX) nextPanX = (-w / 2 + marginX) - offX * totalScale;
    if (visY > h / 2 - marginY) nextPanY = (h / 2 - marginY) - offY * totalScale;
    else if (visY < -h / 2 + marginY) nextPanY = (-h / 2 + marginY) - offY * totalScale;
    if (Math.abs(nextPanX - this.panX) > 0.5 || Math.abs(nextPanY - this.panY) > 0.5) {
      this.setUserZoom(this.userZoom, nextPanX, nextPanY);
    }
  }

  syncConnectionBarUI() {
    const bar = el('rd-conn-bar');
    if (!bar) return;
    const expanded = this.stage?.classList.contains('expanded');
    bar.classList.toggle('hidden', !(expanded || this.driving));
    if (!expanded && !this.driving) {
      this.closePopovers();
      this.closeKeyboards();
    }
    const modePad = el('rd-mode-pad');
    const modeDirect = el('rd-mode-direct');
    modePad?.classList.toggle('active', !!this.touchpadMode);
    modeDirect?.classList.toggle('active', !this.touchpadMode);

    const assistBtn = el('rd-menu-assist');
    const assistLbl = el('rd-menu-assist-lbl');
    if (assistBtn && assistLbl) {
      assistBtn.classList.toggle('active-danger', !!(this.grant || this.driving));
      assistBtn.classList.toggle('pending', !!this.requested);
      assistLbl.textContent = this.grant
        ? t('meet.revoke')
        : this.driving
          ? 'Ngắt điều khiển chuột/phím'
          : this.requested
            ? t('meet.cancel')
            : 'Bật điều khiển từ xa';
    }
    const soundBtn = el('rd-menu-sound');
    if (soundBtn && this.video) {
      const muted = this.video.muted || this.video.volume === 0;
      soundBtn.textContent = muted ? 'Âm thanh: Tắt' : 'Âm thanh: Bật';
    }
    const fillBtn = el('rd-menu-fill');
    if (fillBtn) {
      fillBtn.textContent = this.fillChoice === true ? 'Khung: Tràn màn' : 'Khung: Vừa màn';
    }
  }

  bindConnectionBar() {
    const bar = el('rd-conn-bar');
    if (!bar) return;
    const orbBtn = el('rd-orb-btn');
    const zoomBtn = el('rd-btn-zoom');
    const menuBtn = el('rd-btn-menu');
    const kbBtn = el('rd-btn-kb');
    const zoomPop = el('rd-zoom-pop');
    const menuPop = el('rd-menu-pop');
    const kbProxy = el('rd-kb-proxy');
    const extKeys = el('rd-ext-keys');
    const auxKb = el('rd-aux-kb');
    const swapBtn = el('rd-btn-swap');

    const isCorner = (x, y) => (x <= 12 || x >= 80) && (y <= 14 || y >= 78);
    const applyPos = (px, py, allowOrb = false) => {
      let x = Math.max(2, Math.min(90, px));
      let y = Math.max(3, Math.min(88, py));
      const tuck = allowOrb && isCorner(x, y);
      if (tuck) {
        x = x < 50 ? 2 : 91;
        y = y < 50 ? 3 : 86;
      }
      bar.classList.add('moved');
      bar.classList.toggle('orb', tuck);
      bar.style.left = `${x}%`;
      bar.style.top = `${y}%`;
      bar.style.right = 'auto';
      bar.style.bottom = 'auto';
      return { x, y, orb: tuck };
    };
    try {
      const saved = JSON.parse(localStorage.getItem('tether.rdBarPos') || 'null');
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        applyPos(saved.x, saved.y, !!saved.orb);
      }
    } catch {}

    // Drag, velocity fling & 4-corner orb tuck
    let drag = null;
    let suppressClick = false;
    let zoomHoldTimer = null;
    const clearZoomHold = () => {
      if (zoomHoldTimer) { clearTimeout(zoomHoldTimer); zoomHoldTimer = null; }
    };

    const startDrag = (clientX, clientY) => {
      const stRect = this.stage.getBoundingClientRect();
      const bRect = bar.getBoundingClientRect();
      if (!stRect.width || !stRect.height) return;
      const rotated = this.stage.classList.contains('stage-rotate');
      const curX = rotated
        ? ((bRect.top - stRect.top) / stRect.height) * 100
        : ((bRect.left - stRect.left) / stRect.width) * 100;
      const curY = rotated
        ? (1 - (bRect.right - stRect.left) / stRect.width) * 100
        : ((bRect.top - stRect.top) / stRect.height) * 100;
      const now = performance.now();
      drag = {
        startX: clientX, startY: clientY,
        curX, curY, lastX: curX, lastY: curY,
        prevX: curX, prevY: curY, prevAt: now, vx: 0, vy: 0,
        moved: false, rotated, stRect,
      };
    };
    const moveDrag = (clientX, clientY) => {
      if (!drag) return;
      const dx = clientX - drag.startX;
      const dy = clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 8) {
        drag.moved = true;
        clearZoomHold();
        this.closePopovers();
        bar.classList.add('dragging');
      }
      if (!drag.moved) return;
      const dPctX = drag.rotated ? (dy / drag.stRect.height) * 100 : (dx / drag.stRect.width) * 100;
      const dPctY = drag.rotated ? (-dx / drag.stRect.width) * 100 : (dy / drag.stRect.height) * 100;
      const nx = Math.max(2, Math.min(91, drag.curX + dPctX));
      const ny = Math.max(3, Math.min(88, drag.curY + dPctY));
      const now = performance.now();
      const dt = Math.max(8, now - drag.prevAt);
      drag.vx = (nx - drag.prevX) / dt;
      drag.vy = (ny - drag.prevY) / dt;
      drag.prevX = nx;
      drag.prevY = ny;
      drag.prevAt = now;
      drag.lastX = nx;
      drag.lastY = ny;
      applyPos(nx, ny, false);
    };
    const endDrag = () => {
      clearZoomHold();
      if (!drag) return;
      const wasMoved = drag.moved;
      const flingX = drag.lastX + drag.vx * 130;
      const flingY = drag.lastY + drag.vy * 130;
      drag = null;
      bar.classList.remove('dragging');
      if (wasMoved) {
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 140);
        const finalPos = applyPos(flingX, flingY, true);
        try {
          localStorage.setItem('tether.rdBarPos', JSON.stringify({
            x: Math.round(finalPos.x),
            y: Math.round(finalPos.y),
            orb: finalPos.orb,
          }));
        } catch {}
      }
    };

    bar.addEventListener('touchstart', e => {
      if (e.touches.length !== 1) return;
      e.stopPropagation();
      startDrag(e.touches[0].clientX, e.touches[0].clientY);
      if (e.target.closest('#rd-btn-zoom')) {
        clearZoomHold();
        zoomHoldTimer = setTimeout(() => {
          zoomHoldTimer = null;
          if (drag && !drag.moved) {
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 220);
            menuPop?.classList.add('hidden');
            menuBtn?.setAttribute('aria-expanded', 'false');
            zoomPop?.classList.remove('hidden');
            try { navigator.vibrate?.(15); } catch {}
          }
        }, 380);
      }
    }, { passive: true });
    bar.addEventListener('touchmove', e => {
      if (!drag || e.touches.length !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      moveDrag(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: false });
    bar.addEventListener('touchend', () => endDrag(), { passive: true });
    bar.addEventListener('touchcancel', () => endDrag(), { passive: true });
    bar.addEventListener('pointerdown', e => {
      if (e.pointerType === 'touch') return;
      e.stopPropagation();
      startDrag(e.clientX, e.clientY);
      if (e.target.closest('#rd-btn-zoom')) {
        clearZoomHold();
        zoomHoldTimer = setTimeout(() => {
          zoomHoldTimer = null;
          if (drag && !drag.moved) {
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 220);
            menuPop?.classList.add('hidden');
            menuBtn?.setAttribute('aria-expanded', 'false');
            zoomPop?.classList.remove('hidden');
          }
        }, 380);
      }
      try { bar.setPointerCapture?.(e.pointerId); } catch {}
    });
    bar.addEventListener('pointermove', e => {
      if (e.pointerType === 'touch' || !drag) return;
      moveDrag(e.clientX, e.clientY);
    });
    bar.addEventListener('pointerup', e => {
      if (e.pointerType === 'touch') return;
      endDrag();
    });

    // Corner Orb tap -> expand back to 3-button Connection Bar
    if (orbBtn) {
      orbBtn.onclick = e => {
        e.stopPropagation();
        if (suppressClick) return;
        bar.classList.remove('orb');
        const stRect = this.stage.getBoundingClientRect();
        const bRect = bar.getBoundingClientRect();
        if (stRect.width && stRect.height) {
          const curX = ((bRect.left - stRect.left) / stRect.width) * 100;
          const curY = ((bRect.top - stRect.top) / stRect.height) * 100;
          const nx = curX < 50 ? 14 : 68;
          const ny = curY < 50 ? 4 : 82;
          const p = applyPos(nx, ny, false);
          try { localStorage.setItem('tether.rdBarPos', JSON.stringify({ x: Math.round(p.x), y: Math.round(p.y), orb: false })); } catch {}
        }
      };
    }

    // 1. Zoom Button: tap toggles 1.0x <-> 1.8x centered on cursor; hold opens fine zoom slider
    if (zoomBtn) {
      zoomBtn.onclick = e => {
        e.stopPropagation();
        if (suppressClick) return;
        menuPop?.classList.add('hidden');
        menuBtn?.setAttribute('aria-expanded', 'false');
        if (!zoomPop?.classList.contains('hidden')) {
          zoomPop.classList.add('hidden');
          return;
        }
        if (this.userZoom > 1.05) {
          this.resetUserZoom();
        } else {
          const w = this.stage.clientWidth || 1;
          const h = this.stage.clientHeight || 1;
          const targetZoom = 1.8;
          const focusPanX = -(this.cursorX - 0.5) * w * (targetZoom - 1);
          const focusPanY = -(this.cursorY - 0.5) * h * (targetZoom - 1);
          this.setUserZoom(targetZoom, focusPanX, focusPanY);
        }
      };
    }
    el('rd-zoom-minus')?.addEventListener('click', e => {
      e.stopPropagation();
      this.setUserZoom(Math.round((this.userZoom - 0.25) * 100) / 100);
    });
    el('rd-zoom-plus')?.addEventListener('click', e => {
      e.stopPropagation();
      this.setUserZoom(Math.round((this.userZoom + 0.25) * 100) / 100);
    });
    el('rd-zoom-val')?.addEventListener('click', e => {
      e.stopPropagation();
      this.resetUserZoom();
    });
    el('rd-zoom-slider')?.addEventListener('input', e => {
      e.stopPropagation();
      this.setUserZoom(Number(e.target.value) || 1);
    });

    // 2. Windows Menu Button
    if (menuBtn) {
      menuBtn.onclick = e => {
        e.stopPropagation();
        if (suppressClick) return;
        zoomPop?.classList.add('hidden');
        this.syncConnectionBarUI();
        const open = !menuPop?.classList.toggle('hidden');
        menuBtn.setAttribute('aria-expanded', String(open));
      };
    }
    el('rd-menu-assist')?.addEventListener('click', e => {
      e.stopPropagation();
      this.closePopovers();
      this.assist();
    });
    const setPointerMode = pad => {
      this.touchpadMode = pad;
      try { localStorage.setItem('tether.rdPointerMode', pad ? 'pad' : 'direct'); } catch {}
      this.syncConnectionBarUI();
    };
    el('rd-mode-pad')?.addEventListener('click', e => { e.stopPropagation(); setPointerMode(true); });
    el('rd-mode-direct')?.addEventListener('click', e => { e.stopPropagation(); setPointerMode(false); });
    el('rd-menu-fill')?.addEventListener('click', e => {
      e.stopPropagation();
      this.fillChoice = !(this.fillChoice === true);
      this.resetUserZoom();
      this.updateZoom();
      this.syncConnectionBarUI();
    });
    el('rd-menu-sound')?.addEventListener('click', e => {
      e.stopPropagation();
      el('stage-sound')?.click();
      this.syncConnectionBarUI();
    });
    el('rd-menu-exit')?.addEventListener('click', e => {
      e.stopPropagation();
      this.closePopovers();
      this.closeKeyboards();
      if (this.stage.classList.contains('expanded')) this.exitFullscreen();
      else if (this.driving) this.revoke();
    });

    const runShortcut = sc => {
      if (!this.driving) {
        this.assist();
        return;
      }
      if (sc === 'win+d') this.input({ action: 'key', key: 'd', meta: true });
      else if (sc === 'win+e') this.input({ action: 'key', key: 'e', meta: true });
      else if (sc === 'ctrl+c') this.input({ action: 'key', key: 'c', ctrl: true });
      else if (sc === 'ctrl+x') this.input({ action: 'key', key: 'x', ctrl: true });
      else if (sc === 'ctrl+v') this.input({ action: 'key', key: 'v', ctrl: true });
      else if (sc === 'ctrl+z') this.input({ action: 'key', key: 'z', ctrl: true });
      else if (sc === 'alt+tab') this.input({ action: 'key', key: 'Tab', alt: true });
      else if (sc === 'taskmgr') this.input({ action: 'key', key: 'Escape', ctrl: true, shift: true });
      else if (sc === 'win') this.input({ action: 'key', key: 'Meta' });
      else if (sc === 'cad') this.input({ action: 'sas' });
    };
    menuPop?.addEventListener('click', e => {
      e.stopPropagation();
      const btn = e.target.closest('button[data-rd-sc]');
      if (!btn) return;
      this.closePopovers();
      runShortcut(btn.dataset.rdSc);
    });

    // 3. Keyboard Button + Native On-Screen Keyboard Proxy + Extended Keys + Auxiliary Keyboard
    const resetProxySentinel = () => {
      if (!kbProxy) return;
      kbProxy.value = ' ';
      try { kbProxy.setSelectionRange(1, 1); } catch {}
    };
    const updateKbOffset = () => {
      const vv = window.visualViewport;
      const offset = vv ? Math.max(0, window.innerHeight - (vv.offsetTop + vv.height)) : 0;
      this.stage?.style.setProperty('--kb-offset', `${Math.round(offset)}px`);
    };
    window.visualViewport?.addEventListener('resize', updateKbOffset);
    window.visualViewport?.addEventListener('scroll', updateKbOffset);

    if (kbBtn && kbProxy) {
      kbBtn.onclick = e => {
        e.stopPropagation();
        if (suppressClick) return;
        this.closePopovers();
        if (this.kbOpen || this.auxOpen) {
          this.closeKeyboards();
          return;
        }
        if (!this.driving && !this.requested) this.assist();
        this.kbOpen = true;
        this.auxOpen = false;
        this.stage.classList.remove('aux-kb-open');
        auxKb?.classList.add('hidden');
        extKeys?.classList.remove('hidden');
        kbBtn.setAttribute('aria-pressed', 'true');
        swapBtn?.setAttribute('aria-pressed', 'false');
        resetProxySentinel();
        kbProxy.focus({ preventScroll: true });
        updateKbOffset();
      };

      let composing = false;
      kbProxy.addEventListener('compositionstart', () => { composing = true; });
      kbProxy.addEventListener('compositionend', e => {
        composing = false;
        const text = e.data || kbProxy.value.replace(/^ /, '');
        resetProxySentinel();
        if (text && this.driving) {
          for (const ch of [...text]) this.sendKeyWithMods(ch);
        }
      });
      kbProxy.addEventListener('keydown', e => {
        if (!this.driving || composing) return;
        if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
        if (e.key === 'Backspace' || e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape' ||
            e.key.startsWith('Arrow')) {
          e.preventDefault();
          this.sendKeyWithMods(e.key, {
            ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey,
          });
          resetProxySentinel();
          return;
        }
        if ((e.ctrlKey || e.altKey || e.metaKey || this.mods.ctrl || this.mods.alt || this.mods.meta) &&
            [...e.key].length === 1) {
          e.preventDefault();
          this.sendKeyWithMods(e.key, {
            ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey,
          });
          resetProxySentinel();
        }
      });
      kbProxy.addEventListener('input', () => {
        if (composing) return;
        const val = kbProxy.value;
        if (val === '') {
          this.sendKeyWithMods('Backspace');
          resetProxySentinel();
          return;
        }
        const added = val.startsWith(' ') ? val.slice(1) : val;
        resetProxySentinel();
        if (!added || !this.driving) return;
        for (const ch of [...added]) {
          if (ch === '\n' || ch === '\r') this.sendKeyWithMods('Enter');
          else this.sendKeyWithMods(ch);
        }
      });
      kbProxy.addEventListener('blur', () => {
        setTimeout(() => {
          if (this.kbOpen && !this.auxOpen && document.activeElement !== kbProxy) {
            this.closeKeyboards();
          }
        }, 160);
      });
    }

    // Keep mobile QWERTY keyboard focused when tapping Extended Keys
    extKeys?.addEventListener('mousedown', e => {
      if (this.kbOpen && !this.auxOpen) e.preventDefault();
    });
    extKeys?.addEventListener('click', e => {
      e.stopPropagation();
      const swap = e.target.closest('#rd-btn-swap');
      if (swap) {
        this.auxOpen = !this.auxOpen;
        swap.setAttribute('aria-pressed', String(this.auxOpen));
        this.stage.classList.toggle('aux-kb-open', this.auxOpen);
        auxKb?.classList.toggle('hidden', !this.auxOpen);
        extKeys.classList.remove('hidden');
        if (this.auxOpen) {
          this.kbOpen = false;
          try { kbProxy?.blur(); } catch {}
        } else {
          this.kbOpen = true;
          resetProxySentinel();
          kbProxy?.focus({ preventScroll: true });
        }
        el('rd-btn-kb')?.setAttribute('aria-pressed', 'true');
        return;
      }
      const modBtn = e.target.closest('button[data-mod]');
      if (modBtn) {
        const mod = modBtn.dataset.mod;
        const now = performance.now();
        const prevTap = this._modTapAt[mod] || 0;
        this._modTapAt[mod] = now;
        const cur = this.mods[mod] || 0;
        if (cur === 2) {
          this.mods[mod] = 0;
        } else if (cur === 1 && now - prevTap < 360) {
          this.mods[mod] = 2; // Double-tap locks modifier active
        } else if (cur === 1) {
          this.mods[mod] = 0;
          if (mod === 'meta' && this.driving) this.input({ action: 'key', key: 'Meta' });
        } else {
          this.mods[mod] = 1; // Single-tap sticky for next key
        }
        this.renderModifiers();
        if (this.kbOpen && !this.auxOpen) kbProxy?.focus({ preventScroll: true });
        return;
      }
      const keyBtn = e.target.closest('button[data-ekey]');
      if (keyBtn) {
        if (!this.driving) this.assist();
        else this.sendKeyWithMods(keyBtn.dataset.ekey);
        if (this.kbOpen && !this.auxOpen) kbProxy?.focus({ preventScroll: true });
      }
    });

    // Auxiliary Keyboard (nav / 123 / Fn + Copy/Cut/Paste + Backspace/Enter/Close)
    auxKb?.addEventListener('click', e => {
      e.stopPropagation();
      if (e.target.closest('#rd-aux-close')) {
        this.closeKeyboards();
        return;
      }
      const tabBtn = e.target.closest('button[data-aux-tab]');
      if (tabBtn) {
        const tab = tabBtn.dataset.auxTab;
        for (const b of auxKb.querySelectorAll('.rd-aux-tab')) {
          b.classList.toggle('active', b === tabBtn);
        }
        el('rd-aux-pane-nav')?.classList.toggle('hidden', tab !== 'nav');
        el('rd-aux-pane-123')?.classList.toggle('hidden', tab !== '123');
        el('rd-aux-pane-fn')?.classList.toggle('hidden', tab !== 'fn');
        return;
      }
      const scBtn = e.target.closest('button[data-rd-sc]');
      if (scBtn) {
        runShortcut(scBtn.dataset.rdSc);
        return;
      }
      const keyBtn = e.target.closest('button[data-ekey]');
      if (keyBtn) {
        if (!this.driving) this.assist();
        else this.sendKeyWithMods(keyBtn.dataset.ekey);
      }
    });
  }

  bindPointerAndTouch() {
    // 60fps requestAnimationFrame coalescing for both absolute move and relative trackpad deltas
    let pendingMove = null;
    let moveRaf = null;
    let pendingRelX = 0;
    let pendingRelY = 0;
    let relRaf = null;

    const queueMove = (x, y) => {
      pendingMove = { x, y };
      if (moveRaf) return;
      moveRaf = requestAnimationFrame(() => {
        moveRaf = null;
        if (!pendingMove) return;
        const pt = pendingMove;
        pendingMove = null;
        if (this.driving) this.input({ x: pt.x, y: pt.y, action: 'move' });
        if (this.pointing) {
          for (const link of this.owner.links.values()) {
            if (link.ctx.controlDc.bufferedAmount < 4096) link.send('cursor', { target: this.target, x: pt.x, y: pt.y, click: false });
          }
        }
      });
    };

    const flushRel = () => {
      if (relRaf) { cancelAnimationFrame(relRaf); relRaf = null; }
      if (!pendingRelX && !pendingRelY) return;
      const rx = pendingRelX;
      const ry = pendingRelY;
      pendingRelX = 0;
      pendingRelY = 0;
      if (!this.driving) return;
      if ((this.driving.hostVersion || 0) >= 150) {
        this.input({ action: 'rel', x: rx, y: ry });
      } else {
        this.input({ action: 'move', x: this.cursorX, y: this.cursorY });
      }
    };

    const queueRel = (rx, ry) => {
      this.cursorX = Math.max(0, Math.min(1, this.cursorX + rx));
      this.cursorY = Math.max(0, Math.min(1, this.cursorY + ry));
      pendingRelX += rx;
      pendingRelY += ry;
      this.panToCursor(this.cursorX, this.cursorY);
      if (relRaf) return;
      relRaf = requestAnimationFrame(() => {
        relRaf = null;
        flushRel();
      });
    };

    const sendRelAction = (relAct, fallbackAct, extra = {}) => {
      flushRel();
      if (!this.driving) return;
      if ((this.driving.hostVersion || 0) >= 150) {
        this.input({ action: relAct, ...extra });
      } else {
        this.input({ action: fallbackAct, x: this.cursorX, y: this.cursorY, ...extra });
      }
    };

    const stopEdgePan = () => {
      if (this._edgePanRaf) { cancelAnimationFrame(this._edgePanRaf); this._edgePanRaf = null; }
    };
    const clearTouchOne = () => {
      stopEdgePan();
      if (this._touchOne?.holdTimer) clearTimeout(this._touchOne.holdTimer);
      if (this._touchOne?.draggingLeft) {
        sendRelAction('relup', 'up', { button: 0 });
      }
      this._touchOne = null;
    };
    const startEdgePan = () => {
      if (this._edgePanRaf) return;
      const step = () => {
        const st = this._touchOne;
        if (!st || st.panMode || this.touchpadMode || !this.driving || !this._canPan) {
          this._edgePanRaf = null;
          return;
        }
        const r = this.stage.getBoundingClientRect();
        const edge = 56;
        const speed = 13;
        let sx = 0, sy = 0;
        if (st.lastX - r.left < edge) sx = speed * (1 - Math.max(0, st.lastX - r.left) / edge);
        else if (r.right - st.lastX < edge) sx = -speed * (1 - Math.max(0, r.right - st.lastX) / edge);
        if (st.lastY - r.top < edge) sy = speed * (1 - Math.max(0, st.lastY - r.top) / edge);
        else if (r.bottom - st.lastY < edge) sy = -speed * (1 - Math.max(0, r.bottom - st.lastY) / edge);
        if (sx || sy) {
          const rotated = this.stage.classList.contains('stage-rotate');
          const dPanX = rotated ? sy : sx;
          const dPanY = rotated ? -sx : sy;
          const prevX = this.panX, prevY = this.panY;
          this.setUserZoom(this.userZoom, this.panX + dPanX, this.panY + dPanY);
          if (this.panX !== prevX || this.panY !== prevY) {
            sendTouchPoint(st.lastX, st.lastY, 'move', true);
          }
          this._edgePanRaf = requestAnimationFrame(step);
        } else {
          this._edgePanRaf = null;
        }
      };
      this._edgePanRaf = requestAnimationFrame(step);
    };

    const sendTouchPoint = (clientX, clientY, action, relayout = false) => {
      if (relayout || !this.box) this.layout();
      const pt = position(this.box, clientX, clientY, this.stage.classList.contains('stage-rotate'));
      if (!pt) return;
      this.cursorX = pt.x;
      this.cursorY = pt.y;
      if (action === 'move') return queueMove(pt.x, pt.y);
      if (this.driving) this.input({ ...pt, action });
      if (this.pointing) {
        const click = action === 'click' || action === 'right';
        for (const link of this.owner.links.values()) {
          if (link.ctx.controlDc.bufferedAmount < 65536) link.send('cursor', { target: this.target, ...pt, click });
        }
      }
    };

    this.stage.addEventListener('touchstart', e => {
      if (e.target.closest('.meeting-tools, .rd-ui')) return;
      this.closePopovers();
      const expanded = this.stage.classList.contains('expanded');
      if (expanded) e.preventDefault();

      if (e.touches.length === 2) {
        e.preventDefault();
        clearTouchOne();
        const [a, b] = [e.touches[0], e.touches[1]];
        const dist = Math.max(10, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
        const midX = (a.clientX + b.clientX) / 2;
        const midY = (a.clientY + b.clientY) / 2;
        this._pinchStart = {
          dist,
          zoom: this.userZoom,
          midX,
          midY,
          panX: this.panX,
          panY: this.panY,
        };
        this._twoTapStart = { time: performance.now(), dist, midX, midY, moved: false };
        return;
      }

      if (e.touches.length === 1) {
        this._pinchStart = null;
        this._twoTapStart = null;
        const t0 = e.touches[0];
        if (this.driving || this.pointing) {
          e.preventDefault();
          if (!this.kbOpen) this.layer.focus({ preventScroll: true });
          this.layout();
          const now = performance.now();

          if (this.driving && this.touchpadMode) {
            // Relative Trackpad Mode: touching the screen NEVER jumps the cursor!
            const isDoubleTapHold = this._lastTap &&
              (now - this._lastTap.time) < 300 &&
              Math.hypot(t0.clientX - this._lastTap.x, t0.clientY - this._lastTap.y) < 28;
            const state = {
              trackpad: true,
              startX: t0.clientX,
              startY: t0.clientY,
              lastX: t0.clientX,
              lastY: t0.clientY,
              lastMoveAt: now,
              startedAt: now,
              moved: false,
              longPressed: false,
              doubleTapCandidate: !!isDoubleTapHold,
              draggingLeft: false,
              holdTimer: null,
            };
            if (!isDoubleTapHold) {
              state.holdTimer = setTimeout(() => {
                if (this._touchOne === state && !state.moved && !state.draggingLeft) {
                  state.longPressed = true;
                  try { navigator.vibrate?.(18); } catch {}
                  sendRelAction('relright', 'right');
                }
              }, 420);
            }
            this._touchOne = state;
            return;
          }

          // Direct Touch Mode (or Pointing annotation mode)
          const state = {
            startX: t0.clientX,
            startY: t0.clientY,
            lastX: t0.clientX,
            lastY: t0.clientY,
            startedAt: now,
            moved: false,
            longPressed: false,
            holdTimer: null,
          };
          if (this.driving) {
            sendTouchPoint(t0.clientX, t0.clientY, 'move', false);
            state.holdTimer = setTimeout(() => {
              if (this._touchOne === state && !state.moved) {
                state.longPressed = true;
                try { navigator.vibrate?.(20); } catch {}
                sendTouchPoint(state.lastX, state.lastY, 'right', false);
              }
            }, 420);
          } else {
            sendTouchPoint(t0.clientX, t0.clientY, 'click', false);
          }
          this._touchOne = state;
        } else if (this._canPan || expanded) {
          e.preventDefault();
          this._touchOne = {
            panMode: true,
            startX: t0.clientX,
            startY: t0.clientY,
            panX: this.panX || 0,
            panY: this.panY || 0,
          };
        }
      }
    }, { passive: false });

    this.stage.addEventListener('touchmove', e => {
      if (e.target.closest('.meeting-tools, .rd-ui')) return;
      if (this.stage.classList.contains('expanded')) e.preventDefault();

      if (e.touches.length === 2) {
        e.preventDefault();
        clearTouchOne();
        const [a, b] = [e.touches[0], e.touches[1]];
        const dist = Math.max(10, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
        const midX = (a.clientX + b.clientX) / 2;
        const midY = (a.clientY + b.clientY) / 2;
        if (this._twoTapStart &&
            (Math.abs(dist - this._twoTapStart.dist) > 14 ||
             Math.hypot(midX - this._twoTapStart.midX, midY - this._twoTapStart.midY) > 14)) {
          this._twoTapStart.moved = true;
        }
        if (!this._pinchStart) {
          this._pinchStart = { dist, zoom: this.userZoom, midX, midY, panX: this.panX, panY: this.panY };
          return;
        }
        const nextZoom = this._pinchStart.zoom * (dist / this._pinchStart.dist);
        const dx = midX - this._pinchStart.midX;
        const dy = midY - this._pinchStart.midY;
        const rotated = this.stage.classList.contains('stage-rotate');
        const nextPanX = this._pinchStart.panX + (rotated ? dy : dx);
        const nextPanY = this._pinchStart.panY + (rotated ? -dx : dy);
        this.setUserZoom(nextZoom, nextPanX, nextPanY);
        return;
      }

      if (e.touches.length === 1 && this._touchOne) {
        const t0 = e.touches[0];
        const st = this._touchOne;
        if (st.panMode) {
          e.preventDefault();
          const dx = t0.clientX - st.startX;
          const dy = t0.clientY - st.startY;
          const rotated = this.stage.classList.contains('stage-rotate');
          this.setUserZoom(
            this.userZoom,
            st.panX + (rotated ? dy : dx),
            st.panY + (rotated ? -dx : dy)
          );
          return;
        }

        if (st.trackpad && this.driving) {
          e.preventDefault();
          const rawDx = t0.clientX - st.lastX;
          const rawDy = t0.clientY - st.lastY;
          const now = performance.now();
          const dt = Math.max(4, Math.min(50, now - st.lastMoveAt));
          st.lastX = t0.clientX;
          st.lastY = t0.clientY;
          st.lastMoveAt = now;

          if (!st.moved && Math.hypot(t0.clientX - st.startX, t0.clientY - st.startY) > 5) {
            st.moved = true;
            if (st.holdTimer) { clearTimeout(st.holdTimer); st.holdTimer = null; }
            if (st.doubleTapCandidate && !st.draggingLeft) {
              st.draggingLeft = true;
              this._lastTap = null;
              sendRelAction('reldown', 'down', { button: 0 });
            }
          }
          if (!st.moved) return;

          const rotated = this.stage.classList.contains('stage-rotate');
          const localDx = rotated ? rawDy : rawDx;
          const localDy = rotated ? -rawDx : rawDy;
          const w = Math.max(240, this.stage.clientWidth || 640);
          const h = Math.max(180, this.stage.clientHeight || 360);
          const basePic = picture({ left: 0, top: 0, width: w, height: h }, this.video.videoWidth, this.video.videoHeight);
          const zoomPrecision = Math.sqrt(Math.max(1, this.userZoom || 1));
          const spanX = Math.max(220, (basePic ? basePic.width : w) * zoomPrecision);
          const spanY = Math.max(140, (basePic ? basePic.height : h) * zoomPrecision);
          const speed = Math.hypot(localDx, localDy) / dt; // px/ms
          const gain = Math.min(2.15, Math.max(0.85, 0.8 + speed * 0.78));
          queueRel((localDx * gain) / spanX, (localDy * gain) / spanY);
          return;
        }

        if (this.driving || this.pointing) {
          e.preventDefault();
          st.lastX = t0.clientX;
          st.lastY = t0.clientY;
          if (!st.moved && Math.hypot(t0.clientX - st.startX, t0.clientY - st.startY) > 12) {
            st.moved = true;
            if (st.holdTimer) { clearTimeout(st.holdTimer); st.holdTimer = null; }
          }
          sendTouchPoint(t0.clientX, t0.clientY, 'move', false);
          if (this.driving && this._canPan) startEdgePan();
        }
      }
    }, { passive: false });

    const onTouchEnd = e => {
      // 2-finger quick tap -> instant Trackpad Right Click!
      if (this._twoTapStart && e.touches.length === 0) {
        const two = this._twoTapStart;
        this._twoTapStart = null;
        this._pinchStart = null;
        if (!two.moved && (performance.now() - two.time) < 260 && this.driving && this.touchpadMode) {
          try { navigator.vibrate?.(15); } catch {}
          sendRelAction('relright', 'right');
          return;
        }
      }
      if (e.touches.length < 2) this._pinchStart = null;
      if (e.touches.length === 0 && this._touchOne) {
        const st = this._touchOne;
        const wasDraggingLeft = st.draggingLeft;
        clearTouchOne();
        if (wasDraggingLeft) return;
        const elapsed = performance.now() - st.startedAt;
        if (!st.panMode && this.driving && !st.moved && !st.longPressed && elapsed < 380) {
          if (st.trackpad) {
            this._lastTap = { time: performance.now(), x: st.lastX, y: st.lastY };
            sendRelAction('relclick', 'click');
          } else {
            sendTouchPoint(st.lastX, st.lastY, 'click', false);
          }
        }
      }
    };
    this.stage.addEventListener('touchend', onTouchEnd, { passive: true });
    this.stage.addEventListener('touchcancel', onTouchEnd, { passive: true });

    // 2. Desktop Mouse / Pen handling on #meeting-pointers (supports full drag-and-drop & hover move)
    this.layer.onpointerdown = e => {
      if (e.pointerType === 'touch') return;
      if (!(this.pointing || this.driving)) return;
      e.preventDefault();
      this.layer.focus({ preventScroll: true });
      if (this.driving) {
        try { this.layer.setPointerCapture?.(e.pointerId); } catch {}
        this._mouseDragBtn = e.button;
        this.layout();
        const pt = position(this.box, e.clientX, e.clientY);
        if (pt) this.input({ ...pt, action: 'down', button: e.button });
        return;
      }
      this.point(e, true);
    };

    this.layer.onpointermove = e => {
      if (e.pointerType === 'touch') return;
      this.point(e, false);
    };

    const onMouseUp = e => {
      if (e.pointerType === 'touch') return;
      if (this.driving && this._mouseDragBtn !== null) {
        const btn = this._mouseDragBtn;
        this._mouseDragBtn = null;
        this.layout();
        const pt = position(this.box, e.clientX, e.clientY);
        if (pt) this.input({ ...pt, action: 'up', button: btn });
      }
    };
    this.layer.onpointerup = onMouseUp;
    this.layer.onpointercancel = onMouseUp;
  }

  // Auto-apply saved Unattended Access password policy & auto-start native screen share
  // when an authenticated guest enters the room.
  applyUnattendedPolicy() {
    const u = this.unattended;
    if (!u?.enabled || !u.passwordVerifier) return;
    if (this.client.isHost && !this.client.policy.passwordVerifier) {
      this.client.policy.passwordRequired = true;
      this.client.policy.passwordVerifier = u.passwordVerifier;
    }
    this.maybeAutoShareUnattended();
  }

  maybeAutoShareUnattended() {
    const u = this.unattended;
    if (!u?.enabled || !this.localToken || this.client.localScreenStream) return;
    if (!this.client.isHost) return;
    const hasAdmittedGuest = [...this.client.members.values()].some(m => m.id !== this.client.peerId && m.admitted);
    if (hasAdmittedGuest) {
      this.startNativeScreenShare(u.monitor || 0).catch(() => {});
    }
  }

  async startNativeScreenShare(monitorIndex = this.selectedMonitor || 0) {
    if (!this.localToken) throw new Error('Native Windows capture unavailable');
    this.stopNativeCapture();

    const base = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
      ? location.origin
      : 'http://localhost:54321';
    const fetchFrame = async () => {
      const res = await fetch(`${base}/api/local/frame?m=${monitorIndex}&q=68`, {
        headers: { 'X-Tether-Local': this.localToken },
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.blob();
    };

    const firstBlob = await fetchFrame();
    const firstBmp = await createImageBitmap(firstBlob);
    const canvas = document.createElement('canvas');
    canvas.width = firstBmp.width;
    canvas.height = firstBmp.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(firstBmp, 0, 0);
    firstBmp.close?.();

    const stream = canvas.captureStream(15);
    stream._tetherNativeMonitor = true;
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.addEventListener('ended', () => this.stopNativeCapture(), { once: true });
    }

    this._nativeCaptureTimer = setInterval(async () => {
      if (this._nativeCaptureBusy || this.client.localScreenStream !== stream) {
        if (this.client.localScreenStream !== stream) this.stopNativeCapture();
        return;
      }
      this._nativeCaptureBusy = true;
      try {
        const blob = await fetchFrame();
        const bmp = await createImageBitmap(blob);
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
          canvas.width = bmp.width;
          canvas.height = bmp.height;
        }
        ctx.drawImage(bmp, 0, 0);
        bmp.close?.();
      } catch {
      } finally {
        this._nativeCaptureBusy = false;
      }
    }, 66);

    await this.client.startScreenShare({ externalStream: stream });
    return stream;
  }

  stopNativeCapture() {
    clearInterval(this._nativeCaptureTimer);
    this._nativeCaptureTimer = null;
    this._nativeCaptureBusy = false;
  }

  updateZoom() {
    const { stage, fillButton } = this;
    const expanded = stage.classList.contains('expanded');
    // Default to Fit (100% of Windows desktop + Taskbar visible at 1.0x, matching Microsoft Windows App),
    // while allowing 1-tap Zoom (🔍+) or Fill toggle (Tràn màn / Vừa khung) anytime.
    const fill = !!(expanded && this.active && this.fillChoice === true);
    stage.classList.remove('desktop-fill');
    fillButton.setAttribute('aria-pressed', String(fill));
    fillButton.dataset.i18nTitle = fill ? 'screen.fit' : 'screen.fill';
    fillButton.title = t(fillButton.dataset.i18nTitle);
    if (fill && this.userZoom <= 1.01 && !this.sampleTimer) {
      this.sampleTimer = setInterval(() => this.sampleBars(), 1000);
      this.sampleBars();
    } else if (!fill || this.userZoom > 1.01) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
      this.bars = this.candidate = undefined;
    }
    this.applyZoom(fill);
  }

  sampleBars() {
    const video = this.video;
    if (document.hidden || video.readyState < 2) return;
    try {
      if (!this.sampler) {
        const canvas = document.createElement('canvas');
        canvas.width = 192;
        canvas.height = 108;
        this.sampler = canvas.getContext('2d', { willReadFrequently: true });
      }
      const ctx = this.sampler;
      ctx.drawImage(video, 0, 0, 192, 108);
      const bars = videoBars(ctx.getImageData(0, 0, 192, 108));
      if (!bars) return;
      const close = prev => prev && Math.abs(prev.x - bars.x) < 0.012 && Math.abs(prev.y - bars.y) < 0.012;
      if (close(this.bars)) { this.candidate = undefined; return; }
      if (!close(this.candidate)) { this.candidate = bars; return; }
      this.bars = bars;
      this.candidate = undefined;
      this.applyZoom(true);
    } catch {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
  }

  applyZoom(fill) {
    const { video } = this;
    const rect = this.stage.getBoundingClientRect();
    const w = this.stage.clientWidth || rect.width || 0;
    const h = this.stage.clientHeight || rect.height || 0;
    const baseScale = fill ? coverZoom({ width: w, height: h }, video.videoWidth, video.videoHeight, this.bars) : 1;
    const zoom = this.userZoom || 1;
    const totalScale = baseScale * zoom;
    const basePic = picture({ left: 0, top: 0, width: w, height: h }, video.videoWidth, video.videoHeight);
    const scaledW = (basePic ? basePic.width : w) * totalScale;
    const scaledH = (basePic ? basePic.height : h) * totalScale;
    const maxPanX = Math.max(0, (scaledW - w) / 2);
    const maxPanY = Math.max(0, (scaledH - h) / 2);
    this._canPan = maxPanX > 1 || maxPanY > 1;
    this.panX = totalScale <= 1.01 ? 0 : Math.max(-maxPanX, Math.min(maxPanX, this.panX || 0));
    this.panY = totalScale <= 1.01 ? 0 : Math.max(-maxPanY, Math.min(maxPanY, this.panY || 0));
    video.style.setProperty('--video-zoom', String(totalScale));
    video.style.setProperty('--pan-x', `${Math.round(this.panX)}px`);
    video.style.setProperty('--pan-y', `${Math.round(this.panY)}px`);
    this.layout();
  }

  showControls() {
    clearTimeout(this.hideTimer);
    this.stage.classList.remove('controls-idle');
    if (this.active && !this.video?.paused) {
      this.hideTimer = setTimeout(() => this.stage.classList.add('controls-idle'), 2500);
    }
  }

  bindFullscreen() {
    const { stage, video } = this;
    const button = el('stage-fullscreen');
    const current = () => document.fullscreenElement || document.webkitFullscreenElement;
    const root = document.documentElement;
    const landscape = matchMedia('(orientation: landscape)');
    const touch = () => navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches;
    const isLandscapeNow = () => landscape.matches || window.innerWidth > window.innerHeight;
    let fitting = false;
    let pending = false;
    let visible = false;
    let cancelled = false;
    let keepOnPortrait = false;
    let wasLandscape = isLandscapeNow();
    let historyGuarded = false;
    const sync = () => {
      const full = current() === stage || fitting;
      if (!full) {
        keepOnPortrait = false;
        stage.classList.remove('tools-tucked');
      }
      const isTouch = touch();
      const shouldRotate = !!(fitting && keepOnPortrait && isTouch && !isLandscapeNow());
      const key = full ? 'screen.exit_fullscreen' : 'screen.fullscreen';
      root.classList.toggle('stage-fit', fitting);
      stage.classList.toggle('expanded', full);
      stage.classList.toggle('stage-rotate', shouldRotate);
      this.syncConnectionBarUI?.();
      button.dataset.i18nTitle = key;
      button.title = t(key);
      this.showControls();
      this.updateZoom();
      if (full && (!this.active || cancelled)) this.exitFullscreen();
    };
    this.exitFullscreen = () => {
      cancelled = true;
      keepOnPortrait = false;
      try { screen.orientation?.unlock?.(); } catch {}
      if (fitting) {
        fitting = false;
        sync();
        stage.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      }
      if (historyGuarded) {
        historyGuarded = false;
        try { if (history.state?.tetherFull) history.back(); } catch {}
      }
      if (current() !== stage && current() !== video) return;
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      exit?.call(document)?.catch(() => {});
    };
    const enter = async (automatic, keepExpanded = !automatic) => {
      if (pending || current() || fitting || !this.active || document.pictureInPictureElement) return;
      cancelled = false;
      keepOnPortrait = keepExpanded;
      pending = true;
      try {
        // Keep touch fullscreen on the same interactive stage used by rotation.
        // Native video presentation cannot contain the remote input layer.
        const request = stage.requestFullscreen || stage.webkitRequestFullscreen;
        if (!automatic && !touch() && request && document.fullscreenEnabled !== false) {
          try {
            await request.call(stage);
            if (touch()) {
              try { await screen.orientation?.lock?.('landscape'); } catch {}
            }
            return;
          } catch { /* Fall back to interactive viewport fullscreen below. */ }
        }
        if (!cancelled && this.active) {
          fitting = true;
          if (!historyGuarded && typeof history !== 'undefined' && history.pushState) {
            try {
              history.pushState({ tetherFull: 1 }, '');
              historyGuarded = true;
            } catch {}
          }
          sync();
        }
      } finally {
        pending = false;
      }
    };
    window.addEventListener('popstate', () => {
      if (historyGuarded) {
        historyGuarded = false;
        if (fitting || current() === stage) this.exitFullscreen();
      }
    });
    button.onclick = () => {
      if (stage.classList.contains('expanded')) return this.exitFullscreen();
      this.resumeVideo(true);
      enter(false);
      const iosPhone = /iPhone|iPod/.test(navigator.userAgent || '');
      const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches ||
        matchMedia('(display-mode: fullscreen)').matches;
      if (iosPhone && !standalone) this.owner.toast?.(t('screen.ios_fullscreen_hint'));
    };
    video.onclick = () => {
      this.resumeVideo(true);
      if (!this.driving && !this.pointing && this.userZoom <= 1.01) enter(false);
    };
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio >= 0.25;
      if (visible) this.resumeVideo();
    }, { threshold: [0, 0.25] }).observe(stage);
    const rotate = () => {
      const nowLandscape = isLandscapeNow();
      if (stage.classList.contains('expanded')) {
        sync();
        clearTimeout(this.fitTimer);
        this.fitTimer = setTimeout(() => { if (stage.classList.contains('expanded')) sync(); }, 180);
      }
      if (nowLandscape === wasLandscape) return;
      wasLandscape = nowLandscape;
      if (!touch() || !this.active) return;
      if (!nowLandscape) {
        if (!keepOnPortrait) this.exitFullscreen();
        return;
      }
      if (document.hidden || document.querySelector('.modal-backdrop:not(.hidden)') ||
          document.activeElement?.matches('input:not([type=range]), textarea:not(#rd-kb-proxy), [contenteditable=true]')) return;
      enter(true, !!this.driving);
      this.resumeVideo();
    };
    this.expandControl = () => {
      if (touch()) {
        // Approval arrives asynchronously, outside the gesture required by native fullscreen.
        if (fitting) {
          keepOnPortrait = true;
          sync();
        } else {
          enter(true, true);
        }
      }
      this.resumeVideo(true);
    };
    if (landscape.addEventListener) landscape.addEventListener('change', rotate);
    else landscape.addListener(rotate);
    try { screen.orientation?.addEventListener?.('change', rotate); } catch {}
    window.addEventListener('orientationchange', () => {
      clearTimeout(this.rotateTimer);
      this.rotateTimer = setTimeout(rotate, 180);
    });
    window.addEventListener('resize', rotate);
    window.visualViewport?.addEventListener('resize', rotate);
    window.addEventListener('keydown', event => {
      if (event.key === 'Escape' && fitting) this.exitFullscreen();
    });
    for (const event of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(event, sync);
    const wakeControls = event => {
      if (this.driving && stage.classList.contains('expanded')) {
        if (event.target?.closest?.('.meeting-tools, .rd-ui')) {
          this.showControls();
        }
        return;
      }
      this.showControls();
    };
    for (const event of ['pointermove', 'pointerdown', 'touchstart', 'focusin', 'keydown']) {
      stage.addEventListener(event, wakeControls, { passive: true });
    }
    this.bridge?.addEventListener('message', ({ data }) => {
      if (data === 'exit-fullscreen') this.exitFullscreen();
    });
    sync();
    this.bindPlayback();
  }

  async resumeVideo(gesture = false) {
    const { video } = this;
    const stream = video.srcObject;
    if (gesture) this.userPaused = false;
    if (!stream || this.userPaused || document.hidden || !video.paused) return;
    const current = () => video.srcObject === stream && !this.userPaused && !document.hidden;
    try {
      await video.play();
    } catch {
      if (!current() || !video.paused) return;
      if (!video.muted) {
        video.muted = true;
        try { await video.play(); return; } catch { /* Wait for a direct tap. */ }
      }
      if (current() && video.paused) this.refreshPlayback();
    }
  }

  bindPlayback() {
    const { video } = this;
    const play = el('stage-play');
    const sound = el('stage-sound');
    const volume = el('stage-volume');
    const pip = el('btn-screen-pip');
    const refresh = () => {
      const muted = video.muted || video.volume === 0;
      const stopped = !!video.srcObject && video.paused;
      this.stage.classList.toggle('playback-stopped', stopped);
      el('stage-playback').classList.toggle('hidden', !stopped);
      play.classList.toggle('paused', video.paused);
      play.dataset.i18nTitle = video.paused ? 'screen.play' : 'screen.pause';
      play.title = t(play.dataset.i18nTitle);
      sound.classList.toggle('muted', muted);
      sound.dataset.i18nTitle = muted ? 'screen.unmute' : 'screen.mute';
      sound.title = t(sound.dataset.i18nTitle);
      volume.value = muted ? 0 : video.volume;
    };
    this.refreshPlayback = refresh;
    play.onclick = () => {
      if (video.paused) this.resumeVideo(true);
      else {
        this.userPaused = true;
        video.pause();
      }
    };
    sound.onclick = () => {
      if (video.volume === 0) {
        video.volume = 1;
        video.muted = false;
      } else video.muted = !video.muted;
      this.resumeVideo(true);
    };
    volume.oninput = () => {
      video.volume = Number(volume.value);
      video.muted = video.volume === 0;
    };
    pip.classList.toggle('hidden', !document.pictureInPictureEnabled || !video.requestPictureInPicture);
    for (const event of ['play', 'playing', 'pause', 'volumechange', 'loadedmetadata']) video.addEventListener(event, refresh);
    for (const event of ['play', 'pause']) video.addEventListener(event, () => this.showControls());
    video.addEventListener('pause', () => {
      if (!this.userPaused && video.srcObject && !document.hidden) this.resumeVideo();
    });
    document.addEventListener('visibilitychange', () => this.resumeVideo());
    refresh();
  }

  notice(reason) {
    const status = el('assist-message');
    clearTimeout(this.noticeTimer);
    status.classList.toggle('hidden', !reason);
    status.textContent = reason ? t('meet.' + reason) : '';
    if (reason && reason !== 'pending') this.noticeTimer = setTimeout(() => this.notice(null), 4800);
  }

  controlIssue() {
    const stream = this.client.localScreenStream;
    const track = stream?.getVideoTracks()[0];
    if (!track) return 'unavailable';
    if (!this.client.wsConnected) return 'connection';
    if (!this.native) return this.nativeIssue || 'desktop';
    const surface = track.getSettings?.().displaySurface;
    if (!stream._tetherNativeMonitor && surface !== 'monitor') return 'monitor';
    if (track.readyState !== 'live' || track.muted || !track.enabled) return 'unavailable';
    return null;
  }

  available() { return !this.controlIssue(); }

  select(active) {
    const changed = active?.stream !== this.active?.stream;
    if (changed) {
      if (this.driving || this.requested) this.revoke();
      this.notice(null);
      this.clearPointers();
      this.pointing = false;
      this.userZoom = 1;
      this.panX = 0;
      this.panY = 0;
    }
    this.active = active;
    if (changed) {
      this.userPaused = false;
      this.video.muted = active?.muted ?? true;
      this.video.srcObject = active?.stream ?? null;
      this.refreshPlayback();
      this.resumeVideo();
      this.fillChoice = this.bars = this.candidate = undefined;
      this.updateZoom();
      this.renderZoomBadge();
      this.showControls();
      if (!active) this.exitFullscreen();
    }
    this.render();
  }

  sync() {
    const stream = this.client.localScreenStream;
    if (stream !== this.sharedStream) {
      this.sharedStream = stream;
      if (stream) this.bridge?.postMessage({ assist: 'check' });
      else this.stopNativeCapture();
    }
    this.maybeAutoShareUnattended();
    if ((this.grant && !this.canHost(this.grant)) ||
        [this.grant, this.driving, this.requested].some(s => s && this.owner.links.get(s.link.id) !== s.link)) this.revoke();
    for (const link of this.owner.links.values()) {
      if (link.local.controlIssue !== this.controlIssue()) this.owner.publish(link);
    }
    for (const id of this.pointers.keys()) {
      if (!this.owner.links.has(id)) this.remove(id);
    }
  }

  canHost(grant) {
    return this.available() && this.client.localScreenStream === grant.stream &&
      this.owner.links.get(grant.link.id) === grant.link && this.owner.allowed(grant.link.ctx);
  }

  get target() {
    return this.active?.id === 'local' ? this.client.peerId : this.active?.id;
  }

  render() {
    const link = this.owner.links.get(this.target);
    const control = el('meeting-assist');
    const remote = this.active && this.active.id !== 'local';
    control.classList.toggle('hidden', !(this.grant || this.driving || this.requested || remote));
    control.classList.toggle('unavailable', !this.grant && !link?.remote.control);
    control.classList.toggle('pending', !!this.requested);
    control.classList.toggle('active-danger', !!(this.grant || this.driving));
    control.dataset.i18nTitle = this.grant ? 'meet.revoke' : this.driving ? 'meet.release' :
      this.requested ? 'meet.cancel' : 'meet.request';
    control.title = t(control.dataset.i18nTitle);
    const label = control.querySelector('span');
    label.dataset.i18n = this.grant || this.driving ? 'meet.stopControl' : this.requested ? 'meet.cancel' : 'meet.control';
    label.textContent = t(label.dataset.i18n);
    el('meeting-pointer').setAttribute('aria-pressed', String(!!this.pointing));
    this.syncConnectionBarUI?.();
    this.layer.classList.toggle('interactive', !!(this.pointing || this.driving));
    if (this.layer.classList.contains('driving') !== !!this.driving) {
      this.layer.classList.toggle('driving', !!this.driving);
      this.updateZoom();
    }
  }

  layout() {
    const rotated = this.stage.classList.contains('stage-rotate');
    const rect = this.video.getBoundingClientRect();
    this.box = rotated
      ? picture(rect, this.video.videoHeight, this.video.videoWidth)
      : picture(rect, this.video.videoWidth, this.video.videoHeight);
    if (!this.box) return;
    const stage = (this.stage || el('screen-stage'))?.getBoundingClientRect();
    if (!stage) return;
    if (rotated) {
      Object.assign(this.layer.style, {
        left: (this.box.top - stage.top) + 'px',
        top: (stage.right - (this.box.left + this.box.width)) + 'px',
        width: this.box.height + 'px',
        height: this.box.width + 'px',
      });
      return;
    }
    const { left, top, width, height } = this.box;
    Object.assign(this.layer.style, { left: left - stage.left + 'px', top: top - stage.top + 'px',
      width: width + 'px', height: height + 'px' });
  }

  point(event, click) {
    if (!this.target || !(this.pointing || this.driving)) return;
    if (!click && performance.now() - this.lastMove < 35) return;
    this.lastMove = performance.now();
    this.layout();
    const point = position(this.box, event.clientX, event.clientY, this.stage.classList.contains('stage-rotate'));
    if (!point) return;
    if (this.driving) this.input({ ...point, action: click ? (event.button === 2 ? 'right' : 'click') : 'move' });
    if (this.pointing) {
      for (const link of this.owner.links.values()) {
        if (link.ctx.controlDc.bufferedAmount < 65536) link.send('cursor', { target: this.target, ...point, click });
      }
    }
  }

  draw(link, msg) {
    if (!this.target || msg.target !== this.target || !validPoint(msg)) return;
    let pointer = this.pointers.get(link.id);
    if (!pointer) {
      const node = document.createElement('div');
      node.className = 'meeting-cursor';
      const color = pointerColor(link.id, this.pointers);
      node.style.setProperty('--pointer', color);
      const name = document.createElement('span');
      name.textContent = this.owner.name(link.id);
      node.append(name);
      this.layer.append(node);
      pointer = { node, color };
      this.pointers.set(link.id, pointer);
    }
    pointer.node.style.left = (msg.x * 100) + '%';
    pointer.node.style.top = (msg.y * 100) + '%';
    pointer.node.classList.toggle('mirror', msg.x > 0.72);
    if (msg.click === true) {
      const ring = document.createElement('i');
      pointer.node.append(ring);
      setTimeout(() => ring.remove(), 740);
    }
    clearTimeout(pointer.timer);
    pointer.timer = setTimeout(() => this.remove(link.id), 2500);
  }

  remove(id) {
    const cursor = this.pointers.get(id);
    if (!cursor) return;
    clearTimeout(cursor.timer);
    cursor.node.remove();
    this.pointers.delete(id);
  }

  clearPointers() {
    for (const id of this.pointers.keys()) this.remove(id);
  }

  assist() {
    if (this.grant || this.driving || this.requested) return this.revoke();
    if (this.video) this.resumeVideo(true);
    const link = this.owner.links.get(this.target);
    if (!link || !this.client.wsConnected || !this.owner.allowed(link.ctx)) return this.notice('connection');
    if (!link.remote.control) {
      const reason = link.remote.controlIssue;
      return this.notice(reasons.has(reason) ? reason : 'unavailable');
    }
    this.requested = { link, request: randomId(16) };
    this.notice('pending');
    link.send('ask', { request: this.requested.request });
    this.timeout = setTimeout(() => {
      this.revoke();
      this.notice('timeout');
    }, 30000);
    this.render();
  }

  input(fields) {
    if (!this.driving || this.video.paused || this.video.readyState < 2 || document.hidden ||
        this.video.srcObject !== this.active?.stream) return;
    const { link, token } = this.driving;
    const limit = (fields.action === 'move' || fields.action === 'rel') ? 4096 : 65536;
    if (link.ctx.controlDc.bufferedAmount < limit) link.send('input', { token, ...fields });
  }

  receive(link, msg) {
    if (msg.op === 'cursor') return this.draw(link, msg);
    if (msg.op === 'hostcursor') {
      if (this.driving?.link === link && this.driving.token === msg.token &&
          Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
        this.cursorX = Math.max(0, Math.min(1, msg.x));
        this.cursorY = Math.max(0, Math.min(1, msg.y));
        this.panToCursor(this.cursorX, this.cursorY);
      }
      return;
    }
    if (msg.op === 'ask') {
      if (!this.available() || this.grant || this.driving || this.requested ||
          typeof msg.request !== 'string' || !/^[\w-]{22}$/.test(msg.request) ||
          Date.now() - (this.lastRequest || 0) < 15000) {
        link.send('end', { reason: this.controlIssue() || 'busy' });
        return;
      }
      this.lastRequest = Date.now();
      const token = randomId(24);
      const track = this.client.localScreenStream?.getVideoTracks()[0];
      const settings = track?.getSettings?.() || {};
      this.grant = { link, request: msg.request, token, stream: this.client.localScreenStream, active: false };
      this.timeout = setTimeout(() => this.revoke(true, 'timeout'), 30000);
      const askPayload = {
        assist: 'ask',
        token,
        name: this.owner.name(link.id),
        sas: String(link.ctx.handshake.sasCode),
      };
      if (this.v130Host) {
        askPayload.monitor = this.selectedMonitor;
        if (settings.width) askPayload.width = settings.width;
        if (settings.height) askPayload.height = settings.height;
        if (this.unattended?.enabled && this.client.policy.passwordRequired && link.ctx.remoteAdmitted) {
          askPayload.unattended = true;
        }
      }
      this.bridge.postMessage(askPayload);
      this.render();
    } else if (msg.op === 'grant') {
      if (link !== this.requested?.link || msg.request !== this.requested.request ||
          this.target !== link.id || typeof msg.token !== 'string' || !/^[\w-]{32}$/.test(msg.token)) return;
      clearTimeout(this.timeout);
      this.requested = null;
      this.driving = { link, token: msg.token, hostVersion: Number(msg.hostVersion) || 130 };
      this.pointing = false;
      this.pulse = setInterval(() => link.send('pulse', { token: msg.token }), 1000);
      const dur = Number.isFinite(Number(msg.durationSecs)) ? Number(msg.durationSecs) : 300;
      if (dur > 0) {
        this.timeout = setTimeout(() => this.revoke(), dur * 1000);
      }
      if (!this.kbOpen) this.layer.focus({ preventScroll: true });
      this.notice('approved');
      this.render();
      this.expandControl();
    } else if (msg.op === 'input' || msg.op === 'pulse') {
      if (!this.grant?.active || this.grant.link !== link || this.grant.token !== msg.token) return;
      if (!this.canHost(this.grant)) return this.revoke();
      if (msg.op === 'pulse') return this.bridge.postMessage({ assist: 'pulse', token: msg.token });
      const isRel = ['rel', 'relclick', 'relright', 'reldown', 'relup'].includes(msg.action);
      if (isRel && (this.hostVersion || 0) < 150) {
        // Fallback if host WebView loaded v1.5.0 JS inside an older tether.exe (< v150)
        if (msg.action === 'rel') {
          this.cursorX = Math.max(0, Math.min(1, (this.cursorX ?? 0.5) + (Number(msg.x) || 0)));
          this.cursorY = Math.max(0, Math.min(1, (this.cursorY ?? 0.5) + (Number(msg.y) || 0)));
          this.bridge.postMessage({ assist: 'input', token: msg.token, action: 'move', x: this.cursorX, y: this.cursorY });
        } else {
          const mapAct = { relclick: 'click', relright: 'right', reldown: 'down', relup: 'up' }[msg.action];
          const fb = { assist: 'input', token: msg.token, action: mapAct, x: this.cursorX ?? 0.5, y: this.cursorY ?? 0.5 };
          if (this.v130Host && msg.button !== undefined) fb.button = msg.button;
          else if (!this.v130Host && (mapAct === 'down' || mapAct === 'up')) {
            if (mapAct === 'up') return;
            fb.action = msg.button === 2 ? 'right' : 'click';
          }
          this.bridge.postMessage(fb);
        }
        return;
      }
      const inputPayload = {
        assist: 'input',
        token: msg.token,
        action: msg.action,
      };
      if (msg.x !== undefined) inputPayload.x = msg.x;
      if (msg.y !== undefined) inputPayload.y = msg.y;
      if (msg.down !== undefined) inputPayload.down = msg.down;
      if (msg.key !== undefined) inputPayload.key = msg.key;
      if (this.v130Host) {
        if (msg.button !== undefined) inputPayload.button = msg.button;
        if (msg.dx !== undefined) inputPayload.dx = msg.dx;
        if (msg.dy !== undefined) inputPayload.dy = msg.dy;
        if (msg.ctrl === true) inputPayload.ctrl = true;
        if (msg.alt === true) inputPayload.alt = true;
        if (msg.shift === true) inputPayload.shift = true;
        if (msg.meta === true) inputPayload.meta = true;
      } else if (msg.action === 'down') {
        // Legacy v1.2.5 host only supports click/right/move/wheel/key
        inputPayload.action = msg.button === 2 ? 'right' : 'click';
      } else if (msg.action === 'up' || msg.action === 'sas') {
        return;
      }
      this.bridge.postMessage(inputPayload);
    } else if (msg.op === 'end' && [this.grant, this.driving, this.requested].some(s => s?.link === link)) {
      this.revoke(false);
      this.notice(reasons.has(msg.reason) ? msg.reason : 'ended');
    }
  }

  revoke(notify = true, reason) {
    const current = this.grant || this.driving || this.requested;
    if (!current) return;
    clearTimeout(this.timeout);
    clearInterval(this.pulse);
    if (this.grant) this.bridge.postMessage({ assist: 'end' });
    this.grant = this.driving = this.requested = null;
    this._mouseDragBtn = null;
    this.closeKeyboards?.();
    if (notify) current.link.send('end', { reason });
    this.notice(null);
    this.render();
  }

  reset() {
    this.revoke();
    this.stopNativeCapture();
    this.clearPointers();
    this.select(null);
  }
}
