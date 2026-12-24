import { t } from './i18n.js?v=1.2.5';
import { randomId } from './crypto.js';

const el = id => document.getElementById(id);
const colors = ['#52eac9', '#ffc76d', '#cbabff', '#76ceff', '#ff9ab5', '#b6eb7e'];
const validPoint = ({ x, y }) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1;
const reasons = new Set(['desktop', 'monitor', 'displays', 'hiddenHost', 'connection',
  'unavailable', 'busy', 'timeout', 'hotkey', 'declined']);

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

export function position(box, x, y) {
  if (!box) return null;
  const point = { x: (x - box.left) / box.width, y: (y - box.top) / box.height };
  return validPoint(point) ? point : null;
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
    this.layer = el('meeting-pointers');
    this.layer.tabIndex = -1;
    this.layer.removeAttribute('aria-hidden');
    this.video = el('screen-video');
    this.stage = el('screen-stage');
    this.fillButton = el('stage-fill');
    this.fillButton.onclick = () => {
      this.fillChoice = this.fillButton.getAttribute('aria-pressed') !== 'true';
      this.updateZoom();
    };
    this.bindFullscreen();
    this.layer.onpointermove = e => this.point(e, false);
    this.layer.onpointerdown = e => {
      e.preventDefault();
      this.layer.focus({ preventScroll: true });
      this.point(e, true);
    };
    this.layer.oncontextmenu = e => e.preventDefault();
    this.layer.onwheel = e => {
      if (!this.driving) return;
      e.preventDefault();
      this.input({ action: 'wheel', down: e.deltaY > 0 });
    };
    this.layer.onkeydown = e => {
      if (!this.driving || e.metaKey || e.altKey || e.ctrlKey) return;
      if ([...e.key].length === 1 || ['Enter', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        this.input({ action: 'key', key: e.key });
      }
    };
    el('meeting-pointer').onclick = () => {
      this.pointing = !this.pointing;
      if (this.pointing && !this.driving && this.active?.id !== 'local') this.notice('pointOnly');
      this.render();
    };
    el('meeting-assist').onclick = () => this.assist();
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape') this.revoke();
    });
    this.bridge?.addEventListener('message', ({ data }) => {
      if (data === 'assist-ready' || data === 'assist-unavailable' || data === 'assist-hidden') {
        this.native = data === 'assist-ready';
        this.nativeIssue = data === 'assist-hidden' ? 'hiddenHost' : 'displays';
        if (!this.native && this.grant) this.revoke();
        this.owner.changed();
      } else if (data === 'assist-ended' && this.grant) this.revoke();
      else if (data?.type === 'assist-rejected' && this.grant && this.grant.token === data.token) {
        const reason = reasons.has(data.reason) ? data.reason : 'unavailable';
        this.revoke(true, reason);
        this.notice(reason);
      }
      else if (data?.type === 'assist-approved') {
        const grant = this.grant;
        if (grant && grant.token === data.token && this.canHost(grant)) {
          clearTimeout(this.timeout);
          grant.active = true;
          this.timeout = setTimeout(() => this.revoke(), 300000);
          grant.link.send('grant', { token: grant.token, request: grant.request });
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

  updateZoom() {
    const { video, stage, fillButton } = this;
    const expanded = stage.classList.contains('expanded');
    const mobile = navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches;
    const landscape = stage.clientWidth > stage.clientHeight;
    const fill = !!(expanded && this.active &&
      (this.fillChoice ?? (mobile && landscape && video.videoWidth > video.videoHeight)));
    // A controlled desktop must keep every edge (including the taskbar).
    stage.classList.toggle('desktop-fill', fill && !!this.driving);
    fillButton.setAttribute('aria-pressed', String(fill));
    fillButton.dataset.i18nTitle = fill ? 'screen.fit' : 'screen.fill';
    fillButton.title = t(fillButton.dataset.i18nTitle);
    if (fill && !this.driving && !this.sampleTimer) {
      this.sampleTimer = setInterval(() => this.sampleBars(), 1000);
      this.sampleBars();
    } else if (!fill || this.driving) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
      this.bars = this.candidate = undefined;
    }
    this.applyZoom(fill && !this.driving);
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
      // A restricted video source can still use plain aspect-preserving cover.
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
  }

  applyZoom(fill) {
    const { video } = this;
    const scale = fill ? coverZoom(this.stage.getBoundingClientRect(), video.videoWidth, video.videoHeight, this.bars) : 1;
    video.style.setProperty('--video-zoom', String(scale));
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
    let fitting = false;
    let pending = false;
    let visible = false;
    let cancelled = false;
    const sync = () => {
      const full = current() === stage || fitting;
      const key = full ? 'screen.exit_fullscreen' : 'screen.fullscreen';
      stage.classList.toggle('expanded', full);
      root.classList.toggle('stage-fit', fitting);
      button.dataset.i18nTitle = key;
      button.title = t(key);
      this.showControls();
      this.updateZoom();
      if (full && (!this.active || cancelled)) this.exitFullscreen();
    };
    this.exitFullscreen = () => {
      cancelled = true;
      if (fitting) {
        fitting = false;
        sync();
        stage.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      }
      if (current() !== stage && current() !== video) return;
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      exit?.call(document)?.catch(() => {});
    };
    const enter = async automatic => {
      if (pending || current() || fitting || !this.active || document.pictureInPictureElement) return;
      cancelled = false;
      pending = true;
      try {
        const request = stage.requestFullscreen || stage.webkitRequestFullscreen;
        // Rotation has no user activation. Use a viewport-sized player when
        // the browser needs an explicit tap or only supports video fullscreen.
        if (!automatic && request && document.fullscreenEnabled !== false) {
          try {
            await request.call(stage);
            return;
          } catch { /* Fall back to the viewport below. */ }
        }
        if (!cancelled && this.active) {
          fitting = true;
          sync();
        }
      } finally {
        pending = false;
      }
    };
    button.onclick = () => {
      if (stage.classList.contains('expanded')) return this.exitFullscreen();
      this.resumeVideo(true);
      enter(false);
    };
    video.onclick = () => {
      this.resumeVideo(true);
      if (!this.driving && !this.pointing) enter(false);
    };
    new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio >= 0.25;
      if (visible) this.resumeVideo();
    }, { threshold: [0, 0.25] }).observe(stage);
    const rotate = () => {
      if (!touch() || !this.active) return;
      if (!landscape.matches) {
        this.exitFullscreen();
        return;
      }
      if ((!visible && !this.driving) || document.hidden || document.querySelector('.modal-backdrop:not(.hidden)') ||
          document.activeElement?.matches('input:not([type=range]), textarea, [contenteditable=true]')) return;
      enter(true);
      this.resumeVideo();
    };
    this.expandControl = () => {
      if (touch() && landscape.matches) enter(true);
      this.resumeVideo(true);
    };
    if (landscape.addEventListener) landscape.addEventListener('change', rotate);
    else landscape.addListener(rotate);
    window.addEventListener('orientationchange', () => {
      clearTimeout(this.rotateTimer);
      this.rotateTimer = setTimeout(rotate, 350);
    });
    window.addEventListener('keydown', event => {
      if (event.key === 'Escape' && fitting) this.exitFullscreen();
    });
    for (const event of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(event, sync);
    for (const event of ['pointermove', 'pointerdown', 'focusin', 'keydown']) {
      stage.addEventListener(event, () => this.showControls(), { passive: true });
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
      // Safari may block playback with audio even though RTP frames arrive.
      // Keep the video live. Only an explicit speaker tap turns sound back on.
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
    // Resume an involuntary pause (audio track added, tab restored, rotation).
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
    const track = this.client.localScreenStream?.getVideoTracks()[0];
    if (!track) return 'unavailable';
    if (!this.client.wsConnected) return 'connection';
    if (!this.native) return this.nativeIssue || 'desktop';
    if (track.getSettings().displaySurface !== 'monitor') return 'monitor';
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
    }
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
    this.layer.classList.toggle('interactive', !!(this.pointing || this.driving));
    if (this.layer.classList.contains('driving') !== !!this.driving) {
      this.layer.classList.toggle('driving', !!this.driving);
      this.updateZoom();
    }
  }

  layout() {
    const rect = this.video.getBoundingClientRect();
    this.box = this.stage.classList.contains('desktop-fill') ? rect :
      picture(rect, this.video.videoWidth, this.video.videoHeight);
    if (!this.box) return;
    const stage = el('screen-stage').getBoundingClientRect();
    const { left, top, width, height } = this.box;
    Object.assign(this.layer.style, { left: left - stage.left + 'px', top: top - stage.top + 'px',
      width: width + 'px', height: height + 'px' });
  }

  point(event, click) {
    if (!this.target || !(this.pointing || this.driving)) return;
    if (!click && performance.now() - this.lastMove < 50) return;
    this.lastMove = performance.now();
    this.layout();
    const point = position(this.box, event.clientX, event.clientY);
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
    if (link.ctx.controlDc.bufferedAmount < 65536) link.send('input', { token, ...fields });
  }

  receive(link, msg) {
    if (msg.op === 'cursor') return this.draw(link, msg);
    if (msg.op === 'ask') {
      if (!this.available() || this.grant || this.driving || this.requested ||
          typeof msg.request !== 'string' || !/^[\w-]{22}$/.test(msg.request) ||
          Date.now() - (this.lastRequest || 0) < 15000) {
        link.send('end', { reason: this.controlIssue() || 'busy' });
        return;
      }
      this.lastRequest = Date.now();
      const token = randomId(24);
      this.grant = { link, request: msg.request, token, stream: this.client.localScreenStream, active: false };
      this.timeout = setTimeout(() => this.revoke(true, 'timeout'), 30000);
      this.bridge.postMessage({ assist: 'ask', token, name: this.owner.name(link.id), sas: String(link.ctx.handshake.sasCode) });
      this.render();
    } else if (msg.op === 'grant') {
      if (link !== this.requested?.link || msg.request !== this.requested.request ||
          this.target !== link.id || typeof msg.token !== 'string' || !/^[\w-]{32}$/.test(msg.token)) return;
      clearTimeout(this.timeout);
      this.requested = null;
      this.driving = { link, token: msg.token };
      this.pointing = false;
      this.pulse = setInterval(() => link.send('pulse', { token: msg.token }), 1000);
      this.timeout = setTimeout(() => this.revoke(), 300000);
      this.layer.focus({ preventScroll: true });
      this.notice('approved');
      this.render();
      this.expandControl();
    } else if (msg.op === 'input' || msg.op === 'pulse') {
      if (!this.grant?.active || this.grant.link !== link || this.grant.token !== msg.token) return;
      if (!this.canHost(this.grant)) return this.revoke();
      if (msg.op === 'pulse') return this.bridge.postMessage({ assist: 'pulse', token: msg.token });
      this.bridge.postMessage({ assist: 'input', token: msg.token, action: msg.action, x: msg.x, y: msg.y,
        down: msg.down, key: msg.key });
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
    if (notify) current.link.send('end', { reason });
    this.notice(null);
    this.render();
  }

  reset() {
    this.revoke();
    this.clearPointers();
    this.select(null);
  }
}
