import { Call } from './call.js?v=1.5.5';
import { Presentation } from './presentation.js?v=1.5.5';
import { t } from './i18n.js?v=1.5.5';
import { triggerBlobDownload } from './sink.js?v=1.5.5';

const el = id => document.getElementById(id);
const controls = { audio: 'meeting-mic', video: 'meeting-cam' };

export class Meeting {
  constructor(client, toast) {
    this.client = client;
    this.toast = toast;
    this.links = new Map();
    this.local = {};
    this.tiles = new Map();
    this.pending = new Set();
    this.generation = 0;
    this.presentation = new Presentation(this);
    for (const [kind, id] of Object.entries(controls)) {
      el(id).onclick = () => this.toggle(kind);
    }
    el('meeting-record').onclick = () => this.recording ? this.stopRecording() : this.startRecording();
    el('meeting-listen').onclick = () => {
      el('meeting-listen').classList.add('hidden');
      for (const tile of this.tiles.values()) this.play(tile.video);
    };
    for (const name of ['meeting-sync', 'state-updated', 'screen-updated', 'room-changed']) {
      client.addEventListener(name, () => this.sync());
    }
    client.addEventListener('room-leaving', () => this.reset());
    window.addEventListener('pagehide', () => this.reset());
    client.addEventListener('meeting-message', ({ detail: { ctx, msg } }) => {
      if (!this.allowed(ctx)) return;
      const link = this.link(ctx);
      if (['state', 'offer', 'answer', 'ice'].includes(msg.op)) {
        link.enqueue(() => link.receive(msg));
      } else this.presentation.receive(link, msg);
    });
    this.render();
  }

  get busy() { return !!(this.local.audio || this.local.video || this.recording); }
  error(key) { this.toast(t(key), 'error'); }
  name(id) { return this.client.members.get(id)?.name || 'Peer'; }

  allowed(ctx) {
    return !!(this.client.admitted && ctx.meeting && ctx.remoteAdmitted && ctx.handshake?.ready &&
      this.client.peers.get(ctx.remoteId) === ctx && ctx.controlDc?.readyState === 'open');
  }

  link(ctx) {
    let link = this.links.get(ctx.remoteId);
    if (link?.ctx !== ctx) {
      link?.close();
      link = new Call(ctx, this);
      this.links.set(ctx.remoteId, link);
      this.publish(link);
      ctx.controlDc.addEventListener('close', () => this.sync(), { once: true });
    }
    return link;
  }

  sync() {
    for (const [id, link] of this.links) {
      if (!this.allowed(link.ctx)) {
        link.close();
        this.links.delete(id);
      }
    }
    for (const ctx of this.client.peers.values()) {
      if (this.allowed(ctx)) this.link(ctx);
    }
    this.presentation.sync();
    this.render();
  }

  publish(link) {
    const next = { audio: !!this.local.audio, video: !!this.local.video,
      recording: !!this.recording, control: this.presentation.available(),
      controlIssue: this.presentation.controlIssue(),
      service: !!this.presentation.serviceRunning };
    if (JSON.stringify(next) === JSON.stringify(link.local)) return;
    link.local = next;
    link.send('state', next);
    link.enqueue(() => link.update());
  }

  changed() {
    for (const link of this.links.values()) this.publish(link);
    this.client.emit('meeting-activity');
    this.render();
  }

  async toggle(kind) {
    if (this.local[kind]) return this.stopDevice(kind);
    if (this.pending.has(kind)) return;
    if (!this.client.admitted) return this.error('meet.join');
    if (!navigator.mediaDevices?.getUserMedia) return this.error('meet.secure');
    const generation = this.generation;
    this.pending.add(kind);
    el(controls[kind]).disabled = true;
    try {
      const opts = kind === 'audio'
        ? { audio: { echoCancellation: true, noiseSuppression: true } }
        : { video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 } } };
      const stream = await navigator.mediaDevices.getUserMedia(opts);
      const track = stream.getTracks()[0];
      if (generation !== this.generation || !this.client.admitted) {
        track.stop();
        return;
      }
      this.local[kind] = track;
      track.onended = () => { if (this.local[kind] === track) this.stopDevice(kind); };
      this.changed();
    } catch (err) {
      this.error(err.name === 'NotAllowedError' ? 'meet.denied' : 'meet.device');
    } finally {
      this.pending.delete(kind);
      el(controls[kind]).disabled = false;
    }
  }

  stopDevice(kind) {
    this.local[kind]?.stop();
    delete this.local[kind];
    this.changed();
  }

  reset() {
    this.generation++;
    this.presentation.reset();
    for (const link of this.links.values()) link.close();
    this.links.clear();
    for (const track of Object.values(this.local)) track.stop();
    this.local = {};
    this.stopRecording();
    this.changed();
  }

  select(active) {
    if (this.recording && active?.stream !== this.recording.source) this.stopRecording();
    this.presentation.select(active);
  }

  play(video) {
    video.play().catch(err => {
      if (err.name === 'NotAllowedError' && video.isConnected) el('meeting-listen').classList.remove('hidden');
    });
  }

  render() {
    for (const [kind, id] of Object.entries(controls)) {
      const btn = el(id);
      const active = !!this.local[kind];
      btn.setAttribute('aria-pressed', String(active));
      const key = kind === 'audio' ? (active ? 'meet.mute' : 'meet.mic') : (active ? 'meet.hide' : 'meet.camera');
      const label = btn.querySelector('span');
      label.dataset.i18n = key;
      label.textContent = t(key);
    }
    const participants = new Map([['local', this.local]]);
    const notices = [];
    if (this.recording) notices.push(t('meet.recording'));
    for (const [id, link] of this.links) {
      if (link.remote.recording) notices.push(t('meet.recordBy', { name: this.name(id) }));
      const tracks = {};
      for (const track of link.stream.getTracks()) {
        if (link.remote[track.kind] && track.readyState === 'live') tracks[track.kind] = track;
      }
      participants.set(id, tracks);
    }
    const visible = new Set();
    for (const [id, tracks] of participants) {
      if (!tracks.audio && !tracks.video) continue;
      visible.add(id);
      let tile = this.tiles.get(id);
      if (!tile) {
        const box = document.createElement('div');
        const video = document.createElement('video');
        const badge = document.createElement('span');
        video.autoplay = video.playsInline = true;
        video.muted = id === 'local';
        box.append(video, badge);
        el('meeting-tiles').append(box);
        tile = { box, video, badge };
        this.tiles.set(id, tile);
      }
      const name = id === 'local' ? t('members.you') : this.name(id);
      tile.badge.textContent = name + ' · ' + t(tracks.audio ? 'meet.live' : 'meet.silent');
      tile.box.classList.toggle('voice', !tracks.video);
      const media = [tracks.video, id === 'local' ? null : tracks.audio].filter(Boolean);
      if (tile.audio !== tracks.audio || tile.cam !== tracks.video) {
        tile.audio = tracks.audio;
        tile.cam = tracks.video;
        tile.video.srcObject = media.length ? new MediaStream(media) : null;
        if (media.length) this.play(tile.video);
      }
    }
    for (const [id, tile] of this.tiles) {
      if (visible.has(id)) continue;
      tile.video.srcObject = null;
      tile.box.remove();
      this.tiles.delete(id);
    }
    el('meeting-panel').classList.toggle('hidden', !visible.size);
    el('meeting-notices').textContent = notices.join(' · ');
    el('meeting-notices').classList.toggle('hidden', !notices.length);
    el('stage-recording').textContent = notices.join(' · ');
    el('stage-recording').classList.toggle('hidden', !notices.length);
    if (this.recording) this.mixAudio();
    const btn = el('meeting-record');
    btn.dataset.i18nTitle = this.recording ? 'meet.finish' : 'meet.record';
    btn.title = t(btn.dataset.i18nTitle);
    btn.setAttribute('aria-pressed', String(!!this.recording));
    this.presentation.render();
  }

  mixAudio() {
    const { audio, source, destination, nodes } = this.recording;
    if (!audio) return;
    const tracks = new Set([...source.getAudioTracks(), this.local.audio, ...[...this.links.values()]
      .filter(link => link.remote.audio).flatMap(link => link.stream.getAudioTracks())].filter(track => track?.readyState === 'live'));
    for (const [track, node] of nodes) {
      if (tracks.has(track)) continue;
      node.disconnect();
      nodes.delete(track);
    }
    for (const track of tracks) {
      if (nodes.has(track)) continue;
      const node = audio.createMediaStreamSource(new MediaStream([track]));
      node.connect(destination);
      nodes.set(track, node);
    }
  }

  startRecording() {
    const source = this.presentation.active?.stream;
    const video = source?.getVideoTracks()[0];
    if (!video || !window.MediaRecorder) return this.error('meet.recError');
    if (!window.confirm(t('meet.consent'))) return;
    const chunks = [];
    let audio;
    try {
      const media = new MediaStream([video]);
      if (window.AudioContext) audio = new AudioContext();
      const destination = audio?.createMediaStreamDestination();
      if (destination) media.addTrack(destination.stream.getAudioTracks()[0]);
      const mimeType = ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(media, mimeType ? { mimeType } : {});
      let bytes = 0;
      recorder.ondataavailable = ({ data }) => {
        if (data.size) chunks.push(data);
        bytes += data.size;
        if (bytes >= 512 * 1024 ** 2 && this.recording?.recorder === recorder) {
          this.stopRecording();
          this.toast(t('meet.limit'));
        }
      };
      recorder.onerror = () => this.error('meet.recError');
      recorder.onstop = () => {
        audio?.close();
        if (this.recording?.recorder === recorder) this.stopRecording();
        if (!chunks.length) return this.error('meet.recError');
        const type = recorder.mimeType || chunks[0].type;
        const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
        triggerBlobDownload(new Blob(chunks, { type }), 'Tether-' + stamp + (type.includes('mp4') ? '.mp4' : '.webm'));
      };
      recorder.start(1000);
      this.recording = { recorder, source, audio, destination, nodes: new Map() };
      this.changed();
    } catch {
      this.stopRecording();
      audio?.close();
      this.error('meet.recError');
    }
  }

  stopRecording() {
    const recorder = this.recording?.recorder;
    if (!recorder) return;
    this.recording = null;
    if (recorder.state !== 'inactive') recorder.stop();
    this.changed();
  }
}
