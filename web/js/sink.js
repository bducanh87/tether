// 3-Tier Low-Memory Streaming File Sink for Tether
// Priority:
//   1. 'fs'   — File System Access API (Chromium HTTPS/localhost): streams straight to a user-chosen
//               file on disk via showSaveFilePicker() (zero extra OPFS staging space!)
//   2. 'opfs' — Origin Private File System staging (Firefox/Chromium): streams directly to disk
//               as a .part file supporting byte-offset resume across reloads, then triggers save
//   3. 'blob' — 8 MiB folded Blob chunks (Plain-HTTP LAN / private mode / Safari fallback):
//               folds chunks so JS heap stays minimal

const FOLD_CHUNK_BYTES = 8 * 1024 * 1024;
export const LARGE_BLOB_WARN_BYTES = 450 * 1024 * 1024;
const PREFS_DB_NAME = 'tether-prefs';
const PREFS_STORE = 'handles';
const SAVE_DIR_KEY = 'saveDir';
const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function supportsDirectoryPicker() {
  return typeof window !== 'undefined' && Boolean(window.isSecureContext) && typeof window.showDirectoryPicker === 'function';
}

export function supportsSaveFilePicker() {
  return typeof window !== 'undefined' && Boolean(window.isSecureContext) && typeof window.showSaveFilePicker === 'function';
}

export function sanitizeFsSegment(raw, fallback = 'file') {
  let s = String(raw || '')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!s || s === '.' || s === '..') s = fallback;
  if (RESERVED_WIN_NAMES.test(s)) s = `_${s}`;
  return s.slice(0, 180);
}

function openPrefsDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(PREFS_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PREFS_STORE)) {
        db.createObjectStore(PREFS_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

export async function saveDirectoryHandlePref(dirHandle) {
  try {
    const db = await openPrefsDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PREFS_STORE, 'readwrite');
      tx.objectStore(PREFS_STORE).put(dirHandle, SAVE_DIR_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {}
}

export async function loadDirectoryHandlePref() {
  try {
    const db = await openPrefsDb();
    const handle = await new Promise((resolve, reject) => {
      const tx = db.transaction(PREFS_STORE, 'readonly');
      const req = tx.objectStore(PREFS_STORE).get(SAVE_DIR_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return handle || null;
  } catch {
    return null;
  }
}

export async function clearDirectoryHandlePref() {
  try {
    const db = await openPrefsDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PREFS_STORE, 'readwrite');
      tx.objectStore(PREFS_STORE).delete(SAVE_DIR_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {}
}

export async function pickSaveDirectoryHandle() {
  if (!supportsDirectoryPicker()) return null;
  try {
    return await window.showDirectoryPicker({
      id: 'tether-downloads',
      mode: 'readwrite',
      startIn: 'downloads',
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      const cancelErr = new Error('Folder picker cancelled');
      cancelErr.cancelled = true;
      throw cancelErr;
    }
    throw err;
  }
}

export async function ensureDirectoryWritePermission(dirHandle) {
  if (!dirHandle) return false;
  const opts = { mode: 'readwrite' };
  if (typeof dirHandle.queryPermission === 'function') {
    if ((await dirHandle.queryPermission(opts)) === 'granted') return true;
  }
  if (typeof dirHandle.requestPermission === 'function') {
    return (await dirHandle.requestPermission(opts)) === 'granted';
  }
  return true;
}

function splitNameAndExt(filename) {
  const dot = filename.lastIndexOf('.');
  if (dot > 0 && dot < filename.length - 1) {
    return { stem: filename.slice(0, dot), ext: filename.slice(dot) };
  }
  return { stem: filename, ext: '' };
}

export async function createUniqueFileInDirectory(rootDirHandle, relPath, filename) {
  let targetDir = rootDirHandle;
  const cleanSubParts = [];
  if (relPath) {
    const parts = String(relPath)
      .replace(/\\/g, '/')
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s && s !== '.' && s !== '..');
    for (const seg of parts) {
      const safeSeg = sanitizeFsSegment(seg, 'folder');
      targetDir = await targetDir.getDirectoryHandle(safeSeg, { create: true });
      cleanSubParts.push(safeSeg);
    }
  }

  const baseName = sanitizeFsSegment(filename, 'download');
  const { stem, ext } = splitNameAndExt(baseName);
  let candidate = baseName;

  for (let i = 1; i <= 999; i++) {
    try {
      await targetDir.getFileHandle(candidate, { create: false });
      candidate = `${stem} (${i})${ext}`;
    } catch (err) {
      if (err?.name === 'NotFoundError') break;
      break;
    }
  }

  const handle = await targetDir.getFileHandle(candidate, { create: true });
  return {
    handle,
    finalName: candidate,
    subPath: cleanSubParts.join('/'),
  };
}

export async function writeBlobToFileHandle(fileHandle, blob) {
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(blob);
    await writable.close();
  } catch (err) {
    try { await writable.abort(); } catch {}
    throw err;
  }
}

export async function detectBestSinkMode() {
  if (typeof window === 'undefined') return 'blob';
  if (supportsSaveFilePicker()) {
    return 'fs';
  }
  if (window.isSecureContext && typeof navigator?.storage?.getDirectory === 'function') {
    try {
      await navigator.storage.getDirectory();
      return 'opfs';
    } catch {}
  }
  return 'blob';
}

// Call synchronously inside a click gesture (Transient User Activation) before awaiting WebRTC.
// Returns FileSystemFileHandle on Chromium HTTPS/localhost, null if unsupported, or throws { cancelled: true } on user cancel.
export async function pickSaveFileHandle(suggestedName) {
  if (!supportsSaveFilePicker()) {
    return null;
  }
  try {
    return await window.showSaveFilePicker({
      suggestedName: sanitizeFsSegment(suggestedName, 'download'),
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      const cancelErr = new Error('Save dialog cancelled');
      cancelErr.cancelled = true;
      throw cancelErr;
    }
    return null;
  }
}

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 90_000);
}

async function openFsSink({ handle }) {
  const writable = await handle.createWritable();
  return {
    mode: 'fs',
    startOffset: 0,
    async readExistingPrefix() {},
    async write(chunk) {
      await writable.write(chunk);
    },
    async close() {
      await writable.close();
      return null; // Already streamed directly to user's chosen disk path
    },
    async abort() {
      try {
        await writable.abort();
      } catch {
        try { await writable.close(); } catch {}
      }
    },
  };
}

async function openOpfsSink({ fileId, name, mime, expectedSize = null, resume = true, autoTriggerSave = true }) {
  const root = await navigator.storage.getDirectory();
  const safeKey = `th_${String(fileId).replace(/[^A-Za-z0-9_-]/g, '_')}.part`;
  let handle = await root.getFileHandle(safeKey, { create: true });
  let existingFile = await handle.getFile();
  const invalidExisting =
    typeof expectedSize === 'number' &&
    expectedSize >= 0 &&
    (existingFile.size > expectedSize || (expectedSize > 0 && existingFile.size === expectedSize));
  let startOffset = (resume && !invalidExisting) ? existingFile.size : 0;

  if ((!resume || invalidExisting) && existingFile.size > 0) {
    await root.removeEntry(safeKey).catch(() => {});
    handle = await root.getFileHandle(safeKey, { create: true });
    startOffset = 0;
  }

  const writable = await handle.createWritable({ keepExistingData: startOffset > 0 });
  if (startOffset > 0) {
    await writable.seek(startOffset);
  }

  // Read already-staged bytes if resuming so caller can feed them into StreamingSha256
  const readExistingPrefix = async (onChunk) => {
    if (startOffset === 0) return;
    const prev = await handle.getFile();
    const reader = prev.stream().getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk(value);
    }
  };

  return {
    mode: 'opfs',
    startOffset,
    readExistingPrefix,
    async write(chunk) {
      await writable.write(chunk);
    },
    async close() {
      await writable.close();
      const finalFile = await handle.getFile();
      const typedBlob = mime ? finalFile.slice(0, finalFile.size, mime) : finalFile;
      if (autoTriggerSave) {
        triggerBlobDownload(typedBlob, name);
      }
      // Clean up OPFS staging file after browser starts reading the Blob URL
      setTimeout(() => {
        root.removeEntry(safeKey).catch(() => {});
      }, 120_000);
      return typedBlob;
    },
    async abort(keepPartial = true) {
      try { await writable.close(); } catch {}
      if (!keepPartial) {
        await root.removeEntry(safeKey).catch(() => {});
      }
    },
  };
}

function openBlobSink({ name, mime, autoTriggerSave = true }) {
  let foldedBlobs = [];
  let pendingChunks = [];
  let pendingBytes = 0;

  const fold = () => {
    if (!pendingChunks.length) return;
    foldedBlobs.push(new Blob(pendingChunks));
    pendingChunks = [];
    pendingBytes = 0;
  };

  return {
    mode: 'blob',
    startOffset: 0,
    async readExistingPrefix() {},
    async write(chunk) {
      const copy = chunk instanceof Uint8Array ? new Uint8Array(chunk) : new Uint8Array(chunk);
      pendingChunks.push(copy);
      pendingBytes += copy.byteLength;
      if (pendingBytes >= FOLD_CHUNK_BYTES) fold();
    },
    async close() {
      fold();
      const blob = new Blob(foldedBlobs, mime ? { type: mime } : undefined);
      foldedBlobs = [];
      if (autoTriggerSave) {
        triggerBlobDownload(blob, name);
      }
      return blob;
    },
    async abort() {
      foldedBlobs = [];
      pendingChunks = [];
      pendingBytes = 0;
    },
  };
}

export async function openDownloadSink({
  fileId,
  name,
  mime,
  expectedSize = null,
  resume = true,
  autoTriggerSave = true,
  fileHandle = null,
}) {
  if (fileHandle) {
    return openFsSink({ handle: fileHandle });
  }
  if (typeof window !== 'undefined' && window.isSecureContext && typeof navigator?.storage?.getDirectory === 'function') {
    try {
      return await openOpfsSink({ fileId, name, mime, expectedSize, resume, autoTriggerSave });
    } catch {
      // Fall back to folded Blob if private/incognito mode or Safari blocks OPFS createWritable
    }
  }
  return openBlobSink({ name, mime, autoTriggerSave });
}
