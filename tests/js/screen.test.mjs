import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseProfile, readSample, ScreenMonitor } from '../../web/js/screen.js';

test('Auto lowers after repeated congestion, resists jitter and restores slowly', () => {
  const state = { level: 2, good: 0, bad: 0 };
  const measure = sample => chooseProfile(state, sample, 0, 0).height;
  assert.equal(measure({ rtt: 340 }), 1080);
  assert.equal(measure({ rtt: 80 }), 1080);
  assert.equal(measure({ loss: 0.07 }), 1080);
  assert.equal(measure({ loss: 0.07 }), 720);
  assert.equal(measure({ rtt: 850 }), 480);
  for (let i = 0; i < 9; i++) assert.equal(measure({ rtt: 55, loss: 0 }), 480);
  assert.equal(measure({ rtt: 55, loss: 0 }), 720);
  assert.equal(measure({ cpu: true }), 720);
  assert.equal(measure({ cpu: true }), 480);
  for (let i = 0; i < 12; i++) assert.equal(measure({ rtt: 30, available: 600000 }), 480);
});

test('Manual height and FPS limits are independent of the automatic network state', () => {
  const state = { level: 1, good: 0, bad: 0 };
  const fixed = chooseProfile(state, { rtt: 1200 }, 1440, 24);
  assert.equal(fixed.height, 1440);
  assert.equal(fixed.fps, 24);
  assert.equal(chooseProfile(state, {}, 0, 10).fps, 10);
  assert.equal(chooseProfile(state, {}, 0, 60).fps, 15);
});

test('WebRTC statistics use interval deltas, ignore audio and reset on a new stream', () => {
  const report = new Map([
    ['mic', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 99999999 }],
    ['path', { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.052 }],
    ['v', { type: 'inbound-rtp', kind: 'video', id: 'v', bytesReceived: 100, timestamp: 1000,
      packetsReceived: 5, packetsLost: 1 }],
  ]);
  const prev = readSample(report, false);
  assert.equal(prev.bps, null);
  assert.equal(prev.rtt, 52);
  Object.assign(report.get('v'), { bytesReceived: 250100, packetsReceived: 103, packetsLost: 3, timestamp: 3000 });
  const current = readSample(report, false, prev);
  assert.equal(current.bps, 1000000);
  assert.equal(current.loss, 0.02);
  report.get('v').id = 'next';
  assert.equal(readSample(report, false, prev).bps, null);
  assert.equal(readSample(new Map(), true).rtt, null);
});

test('A weak connection reduces only its own sender. Manual settings update both', async () => {
  const peer = (remoteId, rtt) => ({
    remoteId,
    pc: { signalingState: 'stable', getStats: async () => new Map([
      ['pair', { type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: rtt }],
    ]) },
    screenSenders: [{
      track: { kind: 'video', getSettings: () => ({ height: 1080 }) },
      getParameters: () => ({ encodings: [{}] }),
      async setParameters(p) { this.encoding = p.encodings[0]; },
    }],
  });
  const fast = peer('fast', 0.05);
  const slow = peer('slow', 0.45);
  const client = { peers: new Map([['fast', fast], ['slow', slow]]), remoteScreenStreams: new Map() };
  const monitor = new ScreenMonitor(client, () => {});
  await monitor.tick();
  await monitor.tick();
  assert.equal(fast.screenSenders[0].encoding.scaleResolutionDownBy, 1);
  assert.equal(slow.screenSenders[0].encoding.scaleResolutionDownBy, 1.5);
  monitor.configure(480, 15);
  await monitor.tick();
  for (const c of [fast, slow]) {
    assert.equal(c.screenSenders[0].encoding.scaleResolutionDownBy, 2.25);
    assert.equal(c.screenSenders[0].encoding.maxFramerate, 15);
  }
});
