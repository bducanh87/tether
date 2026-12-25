import test from 'node:test';
import assert from 'node:assert/strict';
import { coverZoom, picture, position, pointerColor, Presentation, videoBars } from '../../web/js/presentation.js';
import { Meeting } from '../../web/js/meeting.js';

test('blocked autoplay retries muted and respects a deliberate pause', async context => {
  const old = globalThis.document;
  globalThis.document = { hidden: false };
  context.after(() => { if (old === undefined) delete globalThis.document; else globalThis.document = old; });
  const attempts = [];
  const video = {
    srcObject: {}, paused: true, muted: false,
    async play() {
      attempts.push(this.muted);
      if (!this.muted) throw new Error('blocked');
      this.paused = false;
    },
  };
  const p = Object.assign(Object.create(Presentation.prototype), { video });
  await p.resumeVideo();
  assert.deepEqual(attempts, [false, true]);
  assert.equal(video.paused, false);
  video.paused = p.userPaused = true;
  await p.resumeVideo();
  assert.equal(video.paused, true);
  await p.resumeVideo(true);
  assert.equal(video.paused, false);
});

test('no remote clicks when the picture is paused, not ready, hidden or replaced', context => {
  const old = globalThis.document;
  globalThis.document = { hidden: false };
  context.after(() => { if (old === undefined) delete globalThis.document; else globalThis.document = old; });
  const sent = [];
  const stream = {};
  const video = { srcObject: stream, readyState: 4, paused: true };
  const link = { ctx: { controlDc: { bufferedAmount: 0 } }, send: op => sent.push(op) };
  const p = Object.assign(Object.create(Presentation.prototype), { video, active: { stream }, driving: { link } });
  p.input(click);
  video.paused = false;
  video.readyState = 1;
  p.input(click);
  video.readyState = 4;
  document.hidden = true;
  p.input(click);
  document.hidden = false;
  video.srcObject = {};
  p.input(click);
  assert.deepEqual(sent, []);
  video.srcObject = stream;
  p.input(click);
  assert.deepEqual(sent, ['input']);
});

test('landscape fill removes player gutters and black bars encoded into a 16:9 stream', () => {
  const rect = { width: 812, height: 375, left: 0, top: 0 };
  const pixels = new Uint8ClampedArray(192 * 108 * 4);
  const measure = () => videoBars({ data: pixels, width: 192, height: 108 });
  assert.equal(measure(), null, 'a fade is not a framing change');
  pixels.fill(115, 14 * 192 * 4);
  assert.deepEqual(measure(), { x: 0, y: 0 }, 'ignore one-sided dark areas');
  pixels.fill(0, 94 * 192 * 4);
  const bars = measure();
  assert.deepEqual(bars, { x: 0, y: 15 / 108 });
  const frame = picture(rect, 1920, 1080);
  const scale = coverZoom(rect, 1920, 1080, bars);
  assert.ok(frame.width * scale >= rect.width);
  assert.ok(frame.height * scale * 80 / 108 >= rect.height);
  assert.ok(scale > 1.35 && scale < 1.4);
  assert.equal(coverZoom(rect, 1920, 1080), rect.width / frame.width);
  assert.equal(coverZoom(rect, 0, 0), 1);
});

test('fullscreen overlay resets its idle timer on interaction and clears it when sharing ends', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const classes = new Set();
  const p = Object.assign(Object.create(Presentation.prototype), {
    active: { stream: {} },
    stage: { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } },
  });
  p.showControls();
  context.mock.timers.tick(2000);
  p.showControls();
  context.mock.timers.tick(2499);
  assert.equal(classes.has('controls-idle'), false);
  context.mock.timers.tick(1);
  assert.equal(classes.has('controls-idle'), true);
  p.active = null;
  p.showControls();
  context.mock.timers.tick(3000);
  assert.equal(classes.has('controls-idle'), false);
});

test('simultaneous pointers use distinct colors while the palette has room', () => {
  const pointers = new Map();
  for (const id of ['abc', 'acb', 'bac', 'bca', 'cab', 'cba']) {
    pointers.set(id, { color: pointerColor(id, pointers) });
  }
  assert.equal(new Set([...pointers.values()].map(p => p.color)).size, 6);
});

test('pointers exclude letterboxing, pillarboxing and invalid coordinates', () => {
  const square = { left: 30, top: 50, width: 800, height: 800 };
  const wide = picture(square, 1920, 1080);
  assert.deepEqual(wide, { left: 30, top: 225, width: 800, height: 450 });
  assert.deepEqual(position(wide, 430, 450), { x: 0.5, y: 0.5 });
  assert.equal(position(wide, 430, 100), null);
  const tall = picture(square, 1080, 1920);
  assert.deepEqual(position(tall, 655, 850), { x: 1, y: 1 });
  assert.equal(position(tall, 30, 450), null);
  assert.equal(position(tall, NaN, 450), null);
  assert.equal(picture(square, 0, 0), null);
});

function host() {
  const posted = [];
  const track = { readyState: 'live', enabled: true, getSettings: () => ({ displaySurface: 'monitor' }) };
  const stream = { getVideoTracks: () => [track] };
  const ctx = { remoteId: 'peer', meeting: true, remoteAdmitted: true, handshake: { ready: true }, controlDc: { readyState: 'open' } };
  const client = { admitted: true, wsConnected: true, localScreenStream: stream, peers: new Map([['peer', ctx]]) };
  const link = { id: 'peer', ctx, send() {} };
  const owner = Object.assign(Object.create(Meeting.prototype), { client, links: new Map([['peer', link]]) });
  const p = Object.assign(Object.create(Presentation.prototype), {
    client, owner, native: true, bridge: { postMessage: m => posted.push(m) }, render() {}, notice() {},
    grant: { link, stream, active: false, token: 'session' },
  });
  return { p, track, posted, link, client };
}

const click = { op: 'input', action: 'click', token: 'session', x: 0, y: 0 };

test('control only becomes available on an attended single monitor in the native application', () => {
  const { p, track, client } = host();
  assert.equal(p.controlIssue(), null);
  p.native = false;
  assert.equal(p.controlIssue(), 'desktop');
  p.nativeIssue = 'hiddenHost';
  assert.equal(p.controlIssue(), 'hiddenHost');
  p.native = true;
  track.getSettings = () => ({ displaySurface: 'window' });
  assert.equal(p.controlIssue(), 'monitor');
  client.wsConnected = false;
  assert.equal(p.controlIssue(), 'connection');
});

test('a disabled control explains the problem without sending an input or request', () => {
  const { p, posted, link } = host();
  p.grant = null;
  p.active = { id: link.id };
  link.remote = { control: false, controlIssue: 'monitor' };
  const notices = [];
  p.notice = reason => notices.push(reason);
  link.send = () => assert.fail('must not send a request');
  p.assist();
  link.remote.controlIssue = 'untrusted detail';
  p.assist();
  assert.deepEqual(notices, ['monitor', 'unavailable']);
  assert.deepEqual(posted, []);
});

test('input requires consent and stays bound to the approved peer and token', () => {
  const { p, posted, link } = host();
  p.receive(link, click);
  p.grant.active = true;
  p.receive({ ...link }, click);
  p.receive(link, { ...click, token: 'other' });
  assert.equal(posted.length, 0);
  p.receive(link, click);
  p.receive(link, { op: 'pulse', token: click.token });
  p.revoke();
  p.receive(link, click);
  assert.deepEqual(posted.map(m => m.assist), ['input', 'pulse', 'end']);
});

test('losing the original live monitor, room or peer immediately revokes control', () => {
  for (const invalidate of [
    ({ track }) => { track.muted = true; },
    ({ track }) => { track.getSettings = () => ({ displaySurface: 'window' }); },
    ({ client }) => { client.localScreenStream = { ...client.localScreenStream }; },
    ({ client }) => { client.wsConnected = false; },
    ({ client }) => { client.admitted = false; },
    ({ link }) => { link.ctx.remoteAdmitted = false; },
    ({ link }) => { link.ctx.controlDc.readyState = 'closed'; },
    ({ client, link }) => { client.peers.set(link.id, { ...link.ctx }); },
  ]) {
    const state = host();
    const { p, posted, link } = state;
    p.grant.active = true;
    invalidate(state);
    p.receive(link, click);
    assert.equal(p.grant, null);
    assert.deepEqual(posted, [{ assist: 'end' }]);
  }
});

test('manual portrait fullscreen stays active across visualViewport resizes while auto-rotate exits on portrait', async context => {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    matchMedia: globalThis.matchMedia,
    navigator: globalThis.navigator,
    IntersectionObserver: globalThis.IntersectionObserver,
  };
  context.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    }
  });
  const classList = () => {
    const set = new Set();
    return {
      add: c => set.add(c),
      remove: c => set.delete(c),
      contains: c => set.has(c),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? (set.delete(c), false) : (set.add(c), true)) : (force ? (set.add(c), true) : (set.delete(c), false))),
    };
  };
  const rootClasses = classList();
  const stageClasses = classList();
  const button = { dataset: {}, title: '', onclick: null };
  const stageListeners = {};
  const stage = {
    classList: stageClasses,
    addEventListener: (e, fn) => { (stageListeners[e] ||= []).push(fn); },
    scrollIntoView: () => {},
  };
  const video = { paused: false, onclick: null };
  const vvListeners = [];
  const orientListeners = [];
  let isLand = false;
  const media = {
    get matches() { return isLand; },
    addEventListener: (_e, fn) => orientListeners.push(fn),
  };
  globalThis.matchMedia = q => q.includes('landscape') ? media : { matches: true };
  Object.defineProperty(globalThis, 'navigator', { value: { maxTouchPoints: 5 }, configurable: true });
  let ioCb;
  globalThis.IntersectionObserver = class { constructor(cb) { ioCb = cb; } observe() {} };
  const scrollCalls = [];
  globalThis.window = {
    get innerWidth() { return isLand ? 844 : 390; },
    get innerHeight() { return isLand ? 390 : 844; },
    scrollY: 420,
    scrollTo: (x, y) => { scrollCalls.push([x, y]); globalThis.window.scrollY = y; },
    addEventListener: () => {},
    visualViewport: { addEventListener: (_e, fn) => vvListeners.push(fn) },
  };
  globalThis.document = {
    hidden: false,
    fullscreenEnabled: false,
    documentElement: { classList: rootClasses },
    getElementById: id => (id === 'stage-fullscreen' ? button : id === 'screen-stage' ? stage : null),
    addEventListener: () => {},
    querySelector: () => null,
  };
  const p = Object.assign(Object.create(Presentation.prototype), {
    stage, video, active: { stream: {} },
    showControls: () => {},
    updateZoom: () => {},
    resumeVideo: () => {},
    bindPlayback: () => {},
  });
  p.bindFullscreen();
  ioCb([{ isIntersecting: true, intersectionRatio: 1 }]);

  // 1. User taps fullscreen in portrait -> enters stage-fit + auto-rotates to landscape (stage-rotate)
  // and preserves scrollY (never scrolls back up to y=1 which forces Safari chrome open)
  button.onclick();
  assert.equal(stageClasses.contains('expanded'), true);
  assert.equal(rootClasses.contains('stage-fit'), true);
  assert.equal(stageClasses.contains('stage-rotate'), true);
  assert.equal(globalThis.window.scrollY, 420);
  assert.deepEqual(scrollCalls, []);
  for (const fn of vvListeners) fn();
  assert.equal(stageClasses.contains('expanded'), true);
  assert.equal(rootClasses.contains('stage-fit'), true);
  assert.equal(stageClasses.contains('stage-rotate'), true);

  // Rotating from manual portrait fullscreen to landscape removes stage-rotate while staying expanded
  isLand = true;
  for (const fn of orientListeners) fn();
  assert.equal(stageClasses.contains('expanded'), true);
  assert.equal(stageClasses.contains('stage-rotate'), false);
  isLand = false;
  for (const fn of orientListeners) fn();
  assert.equal(stageClasses.contains('expanded'), true);
  assert.equal(stageClasses.contains('stage-rotate'), true);

  // 1b. Rotated 90-deg touch coordinate mapping maps portrait touch to landscape desktop 0..1
  const rotBox = picture({ left: 0, top: 0, width: 390, height: 844 }, 1080, 1920);
  assert.deepEqual(position(rotBox, 390, rotBox.top, true), { x: 0, y: 0 });
  assert.deepEqual(position(rotBox, 0, rotBox.top + rotBox.height, true), { x: 1, y: 1 });
  assert.deepEqual(position(rotBox, 195, 422, true), { x: 0.5, y: 0.5 });

  // A rotated, zoomed desktop extends beyond both sides of the viewport.
  stage.getBoundingClientRect = () => ({ right: 390, top: 0 });
  p.layer = { style: {} };
  video.videoWidth = 1920;
  video.videoHeight = 1080;
  video.getBoundingClientRect = () => ({ left: -75, top: -58, width: 540, height: 960 });
  p.layout();
  assert.deepEqual(p.layer.style, { left: '-58px', top: '-75px', width: '960px', height: '540px' });

  // 2. Exit manual fullscreen, then rotate portrait -> landscape -> auto-enters (no CSS rotate), rotate back -> auto-exits
  button.onclick();
  assert.equal(stageClasses.contains('expanded'), false);
  assert.equal(stageClasses.contains('stage-rotate'), false);
  isLand = true;
  for (const fn of orientListeners) fn();
  assert.equal(stageClasses.contains('expanded'), true);
  assert.equal(stageClasses.contains('stage-rotate'), false);
  isLand = false;
  for (const fn of orientListeners) fn();
  assert.equal(stageClasses.contains('expanded'), false);

  // Remote approval in portrait must fill the viewport even without a gesture.
  p.driving = { link: {} };
  p.expandControl();
  assert.equal(stageClasses.contains('stage-rotate'), true);
  for (const landscape of [true, false, true]) {
    isLand = landscape;
    for (const fn of vvListeners) fn();
    assert.equal(stageClasses.contains('expanded'), true);
    assert.equal(stageClasses.contains('stage-rotate'), !landscape);
  }
  button.onclick();
  for (const fn of vvListeners) fn();
  assert.equal(stageClasses.contains('expanded'), false);
});

test('relative trackpad mode never jumps cursor on touchstart, forwards rel deltas, and auto-pans when zoomed', context => {
  const oldDoc = globalThis.document;
  const oldRaf = globalThis.requestAnimationFrame;
  const oldCaf = globalThis.cancelAnimationFrame;
  globalThis.document = { hidden: false, getElementById: () => null };
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };
  globalThis.cancelAnimationFrame = () => {};
  context.after(() => {
    if (oldDoc === undefined) delete globalThis.document; else globalThis.document = oldDoc;
    if (oldRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = oldRaf;
    if (oldCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = oldCaf;
  });

  const sent = [];
  const stream = {};
  const video = { srcObject: stream, readyState: 4, paused: false, videoWidth: 1920, videoHeight: 1080, style: { setProperty() {} }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 450 }) };
  const stageListeners = {};
  const stage = {
    clientWidth: 800,
    clientHeight: 450,
    classList: { contains: c => c === 'expanded', add() {}, remove() {}, toggle() {} },
    addEventListener: (ev, fn) => { stageListeners[ev] = fn; },
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 450, width: 800, height: 450 }),
  };
  const link = { ctx: { controlDc: { bufferedAmount: 0 } }, send: (_op, payload) => sent.push(payload) };
  const p = Object.assign(Object.create(Presentation.prototype), {
    video,
    stage,
    layer: { focus() {}, style: {} },
    fillButton: { setAttribute() {}, dataset: {} },
    active: { stream },
    driving: { link, token: 'tok32___________________________', hostVersion: 150 },
    touchpadMode: true,
    kbOpen: false,
    cursorX: 0.5,
    cursorY: 0.5,
    userZoom: 2.0,
    panX: 0,
    panY: 0,
    _canPan: true,
    mods: { meta: 0, shift: 1, ctrl: 2, alt: 0 },
  });
  p.bindPointerAndTouch();

  // 1. Touching down at an arbitrary screen corner MUST NOT move or jump the cursor
  const mkTouchEvent = (x, y) => ({
    target: { closest: () => null },
    touches: [{ clientX: x, clientY: y }],
    preventDefault() {},
  });
  stageListeners.touchstart(mkTouchEvent(40, 30));
  assert.equal(sent.length, 0);
  assert.equal(p.cursorX, 0.5);
  assert.equal(p.cursorY, 0.5);

  // 2. Lifting finger without moving sends in-place relclick (zero cursor jump)
  stageListeners.touchend({ touches: [] });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'relclick');
  assert.equal(sent[0].x, undefined);

  // 3. Sliding finger moves relatively from current position and auto-pans zoomed viewport near edge
  stageListeners.touchstart(mkTouchEvent(100, 100));
  stageListeners.touchmove(mkTouchEvent(380, 160));
  stageListeners.touchend({ touches: [] });
  const relMsgs = sent.filter(m => m.action === 'rel');
  assert.equal(relMsgs.length, 1);
  assert.ok(relMsgs[0].x > 0 && relMsgs[0].y > 0);
  assert.ok(p.cursorX > 0.8);
  assert.ok(p.panX < 0, 'zoomed camera pans left to keep right-moving cursor inside viewport');

  // 4. Sticky (1) vs Locked (2) modifiers on Extended Keys
  p.sendKeyWithMods('a');
  const keyMsg = sent.at(-1);
  assert.equal(keyMsg.action, 'key');
  assert.equal(keyMsg.shift, true);
  assert.equal(keyMsg.ctrl, true);
  assert.equal(p.mods.shift, 0, 'one-shot sticky modifier resets after key');
  assert.equal(p.mods.ctrl, 2, 'double-tap locked modifier stays active');

  // 5. Host v150 forwards native rel/relclick while older host falls back to move/click
  const { p: hostP, posted, link: hostLink } = host();
  hostP.grant.active = true;
  hostP.v130Host = true;
  hostP.hostVersion = 150;
  hostP.receive(hostLink, { op: 'input', token: 'session', action: 'rel', x: 0.1, y: -0.05 });
  assert.equal(posted.at(-1).action, 'rel');
  hostP.hostVersion = 130;
  hostP.cursorX = 0.5;
  hostP.cursorY = 0.5;
  hostP.receive(hostLink, { op: 'input', token: 'session', action: 'rel', x: 0.1, y: -0.05 });
  assert.equal(posted.at(-1).action, 'move');
  assert.ok(Math.abs(posted.at(-1).x - 0.6) < 1e-6);
});
