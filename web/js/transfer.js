// Credit-Windowed E2EE File & Live-Preview Transfer Engine for Tether
// - 16 MiB in-flight credit window + SCTP bufferedAmountLow backpressure
// - End-to-end Streaming SHA-256 integrity verification (including auto-resumed transfers)
// - 20s Stall Watchdog + resumable attempt primitive for automatic exponential-backoff retry
// - Byte-range E2EE Live Preview streaming before full download

import { FRAME_TYPE, StreamingSha256, utf8Encode, utf8Decode } from './crypto.js?v=1.5.3';
import { openDownloadSink } from './sink.js?v=1.5.3';

const CREDIT_WINDOW = 16 * 1024 * 1024;
const SCTP_HIGH_WATER = 2 * 1024 * 1024;
const SCTP_LOW_WATER = 512 * 1024;
const DEFAULT_CHUNK_SIZE = 48 * 1024; // Safe under 64 KiB SCTP message cap even with TH03 AEAD overhead
const ACK_STEP = 1024 * 1024;
const READ_SLICE_BYTES = 1024 * 1024;
const DEFAULT_STALL_MS = 20_000;
const MAX_PREVIEW_BYTES = 12 * 1024 * 1024;

const senderDigestCache = new WeakMap();

export class TransferError extends Error {
  constructor(code, message, { resumable = false, receivedBytes = 0 } = {}) {
    super(message);
    this.name = 'TransferError';
    this.code = code;
    this.resumable = resumable;
    this.receivedBytes = receivedBytes;
  }
}

function encodeJson(obj) {
  return utf8Encode(JSON.stringify(obj));
}

function decodeJson(bytes) {
  return JSON.parse(utf8Decode(bytes));
}

function waitDataChannelOpen(dc, timeoutMs = 15_000) {
  if (dc.readyState === 'open') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new TransferError('open-timeout', 'DataChannel open timeout', { resumable: true })),
      timeoutMs
    );
    dc.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    dc.addEventListener('close', () => {
      clearTimeout(timer);
      reject(new TransferError('closed-early', 'DataChannel closed before open', { resumable: true }));
    }, { once: true });
  });
}

// ============================================================================
// 1. Outgoing Full File Streamer (Sender -> Receiver)
// ============================================================================

export async function serveOutgoingFile({
  dc,
  cipher,
  blob,
  startOffset = 0,
  maxMessageSize = 65536,
  onProgress,
  signal,
  isPaused = () => false,
}) {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = SCTP_LOW_WATER;

  const totalSize = blob.size;
  const safeOffset = (startOffset > 0 && startOffset <= totalSize) ? startOffset : 0;
  const chunkSize = Math.max(8192, Math.min(DEFAULT_CHUNK_SIZE, (maxMessageSize || 65536) - 128));

  let ackedBytes = safeOffset;
  let remoteDone = null;
  let remoteError = null;
  let wakeUp = null;
  let recvChain = Promise.resolve();
  let sendChain = Promise.resolve();

  const sendSealed = (type, offset, payload) => {
    const p = sendChain.then(async () => {
      if (dc.readyState !== 'open') return;
      const frame = await cipher.seal(type, offset, payload);
      if (dc.readyState === 'open') dc.send(frame);
    });
    sendChain = p.catch(() => {});
    return p;
  };

  const notify = () => {
    if (wakeUp) {
      const fn = wakeUp;
      wakeUp = null;
      fn();
    }
  };

  const waitEvent = () => new Promise((resolve) => {
    wakeUp = resolve;
  });

  dc.addEventListener('bufferedamountlow', notify);
  dc.addEventListener('close', () => {
    if (!remoteDone) remoteError = new Error('Transfer channel closed');
    notify();
  });

  // Attach message listener BEFORE waiting for open so zero frames are ever missed!
  dc.addEventListener('message', (ev) => {
    recvChain = recvChain.then(async () => {
      const opened = await cipher.open(new Uint8Array(ev.data));
      if (opened.type === FRAME_TYPE.ACK) {
        const msg = decodeJson(opened.payload);
        if (typeof msg.bytes === 'number' && msg.bytes > ackedBytes) {
          ackedBytes = msg.bytes;
          onProgress?.({ sent: ackedBytes, total: totalSize });
          notify();
        }
      } else if (opened.type === FRAME_TYPE.DONE) {
        remoteDone = decodeJson(opened.payload);
        notify();
      } else if (opened.type === FRAME_TYPE.CANCEL) {
        const msg = decodeJson(opened.payload);
        remoteError = new Error(msg.reason || 'Cancelled by receiver');
        notify();
      }
    }).catch((err) => {
      remoteError = err;
      notify();
    });
  });

  if (signal) {
    signal.addEventListener('abort', () => {
      remoteError = new Error('Cancelled by sender');
      sendSealed(FRAME_TYPE.CANCEL, 0, encodeJson({ reason: 'sender_cancelled' })).catch(() => {});
      notify();
    }, { once: true });
  }

  await waitDataChannelOpen(dc);

  // Send HEADER frame
  await sendSealed(FRAME_TYPE.HEADER, safeOffset, encodeJson({
    size: totalSize,
    offset: safeOffset,
  }));

  // Compute full-file SHA-256 (if resumed mid-file, hash prefix first without sending it)
  let cachedHex = senderDigestCache.get(blob);
  const hasher = cachedHex ? null : new StreamingSha256();
  if (hasher && safeOffset > 0) {
    let p = 0;
    while (p < safeOffset) {
      const end = Math.min(safeOffset, p + READ_SLICE_BYTES);
      const buf = new Uint8Array(await blob.slice(p, end).arrayBuffer());
      hasher.update(buf);
      p = end;
    }
  }

  let pos = safeOffset;
  while (pos < totalSize) {
    if (remoteError) throw remoteError;
    const sliceEnd = Math.min(totalSize, pos + READ_SLICE_BYTES);
    const sliceBytes = new Uint8Array(await blob.slice(pos, sliceEnd).arrayBuffer());
    if (hasher) hasher.update(sliceBytes);

    let sub = 0;
    while (sub < sliceBytes.length) {
      if (remoteError) throw remoteError;
      while (!remoteError && isPaused()) {
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      while (
        !remoteError &&
        (dc.bufferedAmount > SCTP_HIGH_WATER || (pos + sub) - ackedBytes >= CREDIT_WINDOW)
      ) {
        await waitEvent();
      }
      if (remoteError) throw remoteError;

      const take = Math.min(chunkSize, sliceBytes.length - sub);
      const chunk = sliceBytes.subarray(sub, sub + take);
      await sendSealed(FRAME_TYPE.CHUNK, pos + sub, chunk);
      sub += take;
    }
    pos = sliceEnd;
  }

  if (hasher) {
    cachedHex = hasher.digestHex();
    senderDigestCache.set(blob, cachedHex);
  }

  // Send END frame carrying full-file SHA-256
  await sendSealed(FRAME_TYPE.END, totalSize, encodeJson({ sha256: cachedHex }));

  while (!remoteDone && !remoteError) {
    await waitEvent();
  }
  if (remoteError) throw remoteError;
  if (!remoteDone.ok) {
    throw new Error(remoteDone.reason || 'Receiver verification failed');
  }
  return { sha256: cachedHex, size: totalSize };
}

// ============================================================================
// 2. Resumable Incoming Transfer Attempt (Writes into an open Sink + Hasher)
// ============================================================================

export async function receiveTransferAttempt({
  dc,
  cipher,
  sink,
  hasher,
  fileMeta,
  startOffset = 0,
  startedAt = performance.now(),
  baseOffset = startOffset,
  stallMs = DEFAULT_STALL_MS,
  onProgress,
  signal,
  sendResumeOffsetRequest,
  isQueuedFn = () => false,
}) {
  dc.binaryType = 'arraybuffer';

  let expectedPos = startOffset;
  let lastAckSent = startOffset;
  let lastActivity = performance.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    let closing = false;
    let chain = Promise.resolve();
    let sendChain = Promise.resolve();

    const stallTimer = setInterval(() => {
      if (settled || closing) return;
      if (isQueuedFn()) {
        lastActivity = performance.now();
        return;
      }
      if (performance.now() - lastActivity >= stallMs) {
        fail(
          new TransferError('stalled', 'Transfer stalled — reconnecting...', {
            resumable: true,
            receivedBytes: expectedPos,
          })
        );
      }
    }, Math.min(2000, Math.max(250, Math.floor(stallMs / 4))));

    const sendSealed = (type, offset, payload) => {
      const p = sendChain.then(async () => {
        if (dc.readyState !== 'open') return;
        const frame = await cipher.seal(type, offset, payload);
        if (dc.readyState === 'open') dc.send(frame);
      });
      sendChain = p.catch(() => {});
      return p;
    };

    const cleanup = () => {
      clearInterval(stallTimer);
    };

    const fail = async (err, { fromChain = false } = {}) => {
      if (settled || closing) return;
      closing = true;
      cleanup();
      if (!fromChain) {
        // Drain any in-flight sink.write() so sink, hasher, and expectedPos stay in exact lockstep!
        await chain.catch(() => {});
      }
      if (settled) return;
      settled = true;
      if (!(err instanceof TransferError)) {
        err = new TransferError('transfer-error', err?.message || String(err), {
          resumable: false,
          receivedBytes: expectedPos,
        });
      } else {
        err.receivedBytes = expectedPos;
      }
      if (!err.resumable) {
        await sendSealed(FRAME_TYPE.CANCEL, 0, encodeJson({ reason: err.message })).catch(() => {});
      }
      try { dc.close(); } catch {}
      reject(err);
    };

    const onAbort = () => {
      fail(
        new TransferError('cancelled', 'Download cancelled', {
          resumable: false,
          receivedBytes: expectedPos,
        })
      );
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    dc.addEventListener('close', () => {
      if (!settled && !closing) {
        fail(
          new TransferError('interrupted', 'Connection interrupted (resumable)', {
            resumable: true,
            receivedBytes: expectedPos,
          })
        );
      }
    });

    // CRITICAL: Attach message listener synchronously BEFORE waiting for open or sending xfer-get!
    dc.addEventListener('message', (ev) => {
      chain = chain.then(async () => {
        if (settled || closing) return;
        lastActivity = performance.now();
        const opened = await cipher.open(new Uint8Array(ev.data));
        if (settled || closing) return;

        if (opened.type === FRAME_TYPE.HEADER) {
          const hdr = decodeJson(opened.payload);
          if (hdr.offset !== expectedPos) {
            throw new TransferError(
              'resume-mismatch',
              `Resume offset mismatch (${hdr.offset} !== ${expectedPos})`,
              { resumable: false, receivedBytes: expectedPos }
            );
          }
          onProgress?.({ received: expectedPos, total: fileMeta.size, speedBps: 0, mode: sink.mode });
        } else if (opened.type === FRAME_TYPE.CHUNK) {
          if (opened.offset !== expectedPos) {
            throw new TransferError(
              'chunk-mismatch',
              `Chunk offset mismatch (${opened.offset} !== ${expectedPos})`,
              { resumable: true, receivedBytes: expectedPos }
            );
          }
          if (expectedPos + opened.payload.byteLength > fileMeta.size) {
            throw new TransferError('too-much-data', 'Sender sent more bytes than announced', {
              resumable: false,
              receivedBytes: expectedPos,
            });
          }
          // Keep sink.write, hasher.update, and expectedPos strictly atomic across disconnect boundaries
          await sink.write(opened.payload);
          hasher.update(opened.payload);
          expectedPos += opened.payload.byteLength;

          const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
          const speedBps = (expectedPos - baseOffset) / elapsedSec;
          onProgress?.({ received: expectedPos, total: fileMeta.size, speedBps, mode: sink.mode });

          if (!closing && (expectedPos - lastAckSent >= ACK_STEP || expectedPos === fileMeta.size)) {
            lastAckSent = expectedPos;
            await sendSealed(FRAME_TYPE.ACK, expectedPos, encodeJson({ bytes: expectedPos }));
          }
        } else if (opened.type === FRAME_TYPE.END) {
          const endMsg = decodeJson(opened.payload);
          if (expectedPos !== fileMeta.size) {
            throw new TransferError(
              'incomplete',
              `Incomplete file (${expectedPos}/${fileMeta.size} bytes)`,
              { resumable: true, receivedBytes: expectedPos }
            );
          }
          const actualSha = hasher.digestHex();
          if (actualSha !== endMsg.sha256) {
            await sendSealed(FRAME_TYPE.DONE, expectedPos, encodeJson({ ok: false, reason: 'sha256_mismatch' }));
            throw new TransferError(
              'checksum-mismatch',
              'SHA-256 integrity check failed! Discarding file.',
              { resumable: false, receivedBytes: expectedPos }
            );
          }

          const finalBlob = await sink.close();
          await sendSealed(FRAME_TYPE.DONE, expectedPos, encodeJson({ ok: true, sha256: actualSha }));
          settled = true;
          closing = true;
          cleanup();
          if (signal) signal.removeEventListener('abort', onAbort);
          setTimeout(() => { try { dc.close(); } catch {} }, 200);
          resolve({ blob: finalBlob, sha256: actualSha, size: expectedPos, mode: sink.mode });
        } else if (opened.type === FRAME_TYPE.CANCEL) {
          const msg = decodeJson(opened.payload);
          throw new TransferError(
            'sender-cancelled',
            msg.reason || 'Transfer cancelled by sender',
            { resumable: false, receivedBytes: expectedPos }
          );
        }
      }).catch((err) => fail(err, { fromChain: true }));
    });

    // Now that listeners are armed, wait for open and request the sender to start streaming!
    waitDataChannelOpen(dc)
      .then(() => sendResumeOffsetRequest(startOffset))
      .catch(fail);
  });
}

// Single-shot convenience wrapper (opens sink + runs one attempt)
export async function receiveIncomingFile({
  dc,
  cipher,
  fileMeta,
  autoTriggerSave = true,
  fileHandle = null,
  onProgress,
  signal,
  sendResumeOffsetRequest,
}) {
  const sink = await openDownloadSink({
    fileId: fileMeta.id,
    name: fileMeta.name,
    mime: fileMeta.mime,
    expectedSize: fileMeta.size,
    resume: true,
    autoTriggerSave,
    fileHandle,
  });

  const hasher = new StreamingSha256();
  await sink.readExistingPrefix((prefixChunk) => hasher.update(prefixChunk));
  const resumeOffset = sink.startOffset <= fileMeta.size ? sink.startOffset : 0;

  try {
    return await receiveTransferAttempt({
      dc,
      cipher,
      sink,
      hasher,
      fileMeta,
      startOffset: resumeOffset,
      onProgress,
      signal,
      sendResumeOffsetRequest,
    });
  } catch (err) {
    const keepPartial = err?.code !== 'checksum-mismatch';
    await sink.abort(keepPartial).catch(() => {});
    throw err;
  }
}

// ============================================================================
// 3. E2EE Byte-Range Preview Streamer (Preview Media/Code Before Full Download)
// ============================================================================

export async function serveOutgoingPreview({ dc, cipher, blob, maxBytes = 6 * 1024 * 1024 }) {
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = SCTP_LOW_WATER;
  await waitDataChannelOpen(dc);

  let closed = false;
  let wake = null;
  const notify = () => {
    if (wake) {
      const fn = wake;
      wake = null;
      fn();
    }
  };
  dc.addEventListener('bufferedamountlow', notify);
  dc.addEventListener('close', () => {
    closed = true;
    notify();
  });

  const cap = Math.min(blob.size, maxBytes, MAX_PREVIEW_BYTES);
  const truncated = blob.size > cap;
  dc.send(await cipher.seal(FRAME_TYPE.PREVIEW_REQ, 0, encodeJson({
    totalSize: blob.size,
    previewBytes: cap,
    truncated,
  })));

  let off = 0;
  while (off < cap) {
    if (closed || dc.readyState !== 'open') return;
    while (!closed && dc.readyState === 'open' && dc.bufferedAmount > SCTP_HIGH_WATER) {
      await new Promise((r) => { wake = r; });
    }
    if (closed || dc.readyState !== 'open') return;
    const take = Math.min(DEFAULT_CHUNK_SIZE, cap - off);
    const chunk = new Uint8Array(await blob.slice(off, off + take).arrayBuffer());
    dc.send(await cipher.seal(FRAME_TYPE.PREVIEW_DATA, off, chunk));
    off += take;
  }
  if (!closed && dc.readyState === 'open') {
    dc.send(await cipher.seal(FRAME_TYPE.END, cap, encodeJson({ done: true })));
  }
}

export async function receiveIncomingPreview({ dc, cipher, mime, sendPreviewRequest }) {
  dc.binaryType = 'arraybuffer';

  const parts = [];
  let receivedBytes = 0;
  let meta = { totalSize: 0, previewBytes: 0, truncated: false };

  return new Promise((resolve, reject) => {
    let settled = false;
    let chain = Promise.resolve();
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { dc.close(); } catch {}
      reject(err);
    };

    // CRITICAL: Attach message & close listeners synchronously BEFORE waiting for open or requesting preview!
    dc.addEventListener('message', (ev) => {
      chain = chain.then(async () => {
        if (settled) return;
        const opened = await cipher.open(new Uint8Array(ev.data));
        if (opened.type === FRAME_TYPE.PREVIEW_REQ) {
          meta = decodeJson(opened.payload);
        } else if (opened.type === FRAME_TYPE.PREVIEW_DATA) {
          receivedBytes += opened.payload.byteLength;
          if (receivedBytes > MAX_PREVIEW_BYTES) {
            throw new Error('Preview stream exceeded maximum allowed size');
          }
          parts.push(new Uint8Array(opened.payload));
        } else if (opened.type === FRAME_TYPE.END) {
          const blob = new Blob(parts, mime ? { type: mime } : undefined);
          settled = true;
          try { dc.close(); } catch {}
          resolve({ blob, ...meta });
        }
      }).catch(fail);
    });
    dc.addEventListener('close', () => {
      if (!settled) {
        fail(new Error('Preview channel closed early'));
      }
    });

    waitDataChannelOpen(dc)
      .then(() => sendPreviewRequest?.())
      .catch(fail);
  });
}
