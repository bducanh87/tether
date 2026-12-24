// Screen capture stays at the source resolution. Each viewer gets a separate
// RTP sender so a slow path never forces a lower capture size on everyone.
const levels = [
  { height: 480, fps: 10, bitrate: 420000 },
  { height: 720, fps: 15, bitrate: 950000 },
  { height: 1080, fps: 30, bitrate: 2500000 },
  { height: 1440, fps: 30, bitrate: 4500000 },
  { height: 2160, fps: 60, bitrate: 9000000 },
];

export function chooseProfile(state, sample, height, fps) {
  if (height) {
    const fixed = levels.find(p => p.height === height);
    return { ...fixed, fps: fps || fixed.fps, bitrate: fixed.bitrate * Math.max(1, (fps || fixed.fps) / fixed.fps) };
  }
  const { rtt, loss, cpu, available } = sample;
  const bad = cpu || rtt > 300 || loss > 0.045 || (available > 0 && available < levels[state.level].bitrate * 0.75);
  const good = (rtt != null || loss != null) && !(rtt > 160 || loss > 0.012) &&
    (!available || available >= (levels[state.level + 1]?.bitrate ?? 0));
  state.bad = bad ? state.bad + 1 : 0;
  state.good = good && !bad ? state.good + 1 : 0;
  if (state.bad >= 2 || loss > 0.15 || rtt > 800) {
    state.level = Math.max(0, state.level - 1);
    state.bad = state.good = 0;
  } else if (state.good >= 10) {
    state.level = Math.min(levels.length - 1, state.level + 1);
    state.good = 0;
  }
  const profile = levels[state.level];
  return { ...profile, fps: Math.min(fps || 60, profile.fps) };
}

export function readSample(report, outbound, prev) {
  const entries = [...report.values()];
  const type = outbound ? 'outbound-rtp' : 'inbound-rtp';
  const video = entries.filter(s => s.type === type && (s.kind || s.mediaType) === 'video')
    .filter(s => !/\/(rtx|red|ulpfec)$/i.test(report.get(s.codecId)?.mimeType || ''))
    .filter(s => s.active !== false)
    .sort((a, b) => (b.lastPacketReceivedTimestamp ?? b.lastPacketSentTimestamp ?? b.timestamp) -
      (a.lastPacketReceivedTimestamp ?? a.lastPacketSentTimestamp ?? a.timestamp))[0];
  const transport = report.get(video?.transportId) || entries.find(s => s.type === 'transport');
  const path = report.get(transport?.selectedCandidatePairId) ||
    entries.find(s => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded');
  const feedback = outbound ? report.get(video?.remoteId) : video;
  const seconds = video && prev?.id === video.id ? (video.timestamp - prev.timestamp) / 1000 : 0;
  const bytes = outbound ? video?.bytesSent : video?.bytesReceived;
  const packets = outbound ? video?.packetsSent : video?.packetsReceived;
  const lost = feedback?.packetsLost;
  const delivered = packets - prev?.packets;
  const dropped = Math.max(0, lost - prev?.lost);
  const total = outbound ? delivered : delivered + dropped;
  const rtt = path?.currentRoundTripTime ?? feedback?.roundTripTime;
  return {
    id: video?.id, timestamp: video?.timestamp, bytes, packets, lost,
    bps: seconds > 0 && bytes >= prev.bytes ? 8 * (bytes - prev.bytes) / seconds : null,
    loss: outbound && Number.isFinite(feedback?.fractionLost) ? feedback.fractionLost :
      seconds > 0 && total > 0 && Number.isFinite(dropped) ? Math.min(1, dropped / total) : null,
    rtt: rtt == null ? null : Math.round(rtt * 1000),
    available: path?.availableOutgoingBitrate,
    cpu: video?.qualityLimitationReason === 'cpu',
    width: video?.frameWidth, height: video?.frameHeight, fps: video?.framesPerSecond,
  };
}

export class ScreenMonitor {
  constructor(client, render) {
    this.client = client;
    this.render = render;
    this.states = new WeakMap();
    this.height = 0;
    this.fps = 0;
  }

  configure(height, fps) {
    this.height = height;
    this.fps = fps;
    this.states = new WeakMap();
    this.refresh();
    if (this.timer) this.tick();
  }

  refresh() {
    if (!this.client.localScreenStream && !this.client.remoteScreenStreams.size) {
      clearInterval(this.timer);
      this.timer = null;
      this.states = new WeakMap();
      this.render([]);
      return;
    }
    if (!this.timer) {
      this.timer = setInterval(() => this.tick(), 1000);
      this.tick();
    }
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    const states = this.states;
    try {
      const rows = await Promise.all([...this.client.peers.values()].map(async ctx => {
        const sender = ctx.screenSenders.find(s => s.track?.kind === 'video');
        const remote = this.client.remoteScreenStreams.get(ctx.remoteId);
        if (!sender && !remote) return [];
        if (typeof ctx.pc.getStats !== 'function') return [];
        const report = await ctx.pc.getStats().catch(() => null);
        if (!report || states !== this.states || this.client.peers.get(ctx.remoteId) !== ctx) return [];
        const result = [];
        for (const [key, outbound] of [[sender, true], [remote, false]]) {
          if (!key) continue;
          const state = states.get(key) || { level: 2, good: 0, bad: 0 };
          states.set(key, state);
          const stats = readSample(report, outbound, state.previous);
          state.previous = stats;
          let unsupported = false;
          if (outbound && sender.track && ctx.screenSenders.includes(sender)) {
            const profile = chooseProfile(state, stats, this.height, this.fps);
            const source = sender.track.getSettings?.().height || profile.height;
            const scale = Math.max(1, source / profile.height);
            const signature = [profile.bitrate, profile.fps, scale].join('/');
            if (signature !== state.applied) {
              try {
                const params = sender.getParameters();
                if (params.encodings?.length && ctx.pc.signalingState === 'stable') {
                  for (const encoding of params.encodings) {
                    encoding.maxFramerate = profile.fps;
                    encoding.maxBitrate = profile.bitrate;
                    encoding.scaleResolutionDownBy = scale;
                  }
                  await sender.setParameters(params);
                  state.applied = signature;
                }
              } catch {
                // A browser can reject an unsupported encoding option. Keep the stream alive.
                unsupported = true;
              }
            }
          }
          result.push({ peer: ctx.remoteId, outbound, stats, unsupported });
        }
        return result;
      }));
      if (states === this.states) this.render(rows.flat());
    } finally {
      this.busy = false;
    }
  }
}
