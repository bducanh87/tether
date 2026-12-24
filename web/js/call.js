// The call has its own peer connection. Its fixed audio/video slots let both
// sides replace devices without renegotiating the screen or file channel.
export class Call {
  constructor(ctx, owner) {
    this.ctx = ctx;
    this.owner = owner;
    this.id = ctx.remoteId;
    this.queue = Promise.resolve();
    this.stream = new MediaStream();
    this.remote = {};
    this.local = {};
    this.ice = [];
  }

  send(op, fields = {}) {
    if (!this.owner.allowed(this.ctx)) return;
    return this.ctx.sendControl({ t: 'meeting', op, ...fields }).catch(() => {});
  }

  enqueue(task) {
    this.queue = this.queue.then(() => {
      if (this.owner.links.get(this.id) === this && this.owner.allowed(this.ctx)) return task();
    }).catch(() => {
      if (!this.closed) this.owner.error('meet.failed');
    });
  }

  async update() {
    const local = this.owner.local;
    const offered = this.ctx.initiator;
    if (!this.pc && !(local.audio || local.video || this.remote.audio || this.remote.video)) return;
    if (!this.pc && offered) {
      const pc = this.connect();
      for (const kind of ['audio', 'video']) pc.addTransceiver(kind, { direction: 'sendrecv' });
      await this.replace();
      await pc.setLocalDescription(await pc.createOffer());
      await this.send('offer', { sdp: pc.localDescription.sdp });
    } else if (this.pc) {
      await this.replace();
    }
  }

  connect() {
    const pc = new RTCPeerConnection({ iceServers: this.owner.client.iceServers });
    this.pc = pc;
    pc.onicecandidate = ({ candidate }) => {
      if (!this.closed && candidate) this.send('ice', { candidate: candidate.toJSON() });
    };
    pc.ontrack = ({ track }) => {
      if (this.closed) return;
      this.stream.addTrack(track);
      track.onunmute = () => this.owner.render();
      this.owner.render();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && !this.closed) this.owner.error('meet.failed');
    };
    return pc;
  }

  async replace() {
    for (const transceiver of this.pc.getTransceivers()) {
      const kind = transceiver.receiver.track.kind;
      const track = this.owner.local[kind] || null;
      if (transceiver.sender.track !== track) await transceiver.sender.replaceTrack(track);
    }
  }

  async receive(msg) {
    if (msg.op === 'state') {
      const first = !this.receivedState;
      this.receivedState = true;
      this.remote = {
        audio: msg.audio === true, video: msg.video === true, recording: msg.recording === true,
        control: msg.control === true, controlIssue: msg.controlIssue,
      };
      // A peer can join a screen already being shared. Its admission snapshot
      // may have arrived after our first state, so confirm the state once.
      if (first) this.send('state', this.local);
      this.owner.render();
      await this.update();
      return;
    }
    if (msg.op === 'ice') {
      if (!msg.candidate?.candidate || typeof msg.candidate.candidate !== 'string') return;
      if (this.pc?.remoteDescription) await this.pc.addIceCandidate(msg.candidate);
      else if (this.ice.length < 64) this.ice.push(msg.candidate);
      return;
    }
    if (typeof msg.sdp !== 'string' || msg.sdp.length > 65536) return;
    if (msg.op === 'offer' && !this.ctx.initiator && !this.pc) {
      const pc = this.connect();
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      for (const transceiver of pc.getTransceivers()) transceiver.direction = 'sendrecv';
      await this.replace();
      await pc.setLocalDescription(await pc.createAnswer());
      await this.send('answer', { sdp: pc.localDescription.sdp });
    } else if (msg.op === 'answer' && this.ctx.initiator && this.pc?.signalingState === 'have-local-offer') {
      await this.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
    } else return;
    for (const candidate of this.ice.splice(0)) await this.pc.addIceCandidate(candidate);
  }

  close() {
    this.closed = true;
    for (const track of this.stream.getTracks()) {
      track.onunmute = null;
      track.stop();
    }
    this.pc?.close();
  }
}
