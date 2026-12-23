// Zero-dependency Streaming ZIP Builder (PKZIP Store Method 0 + IEEE CRC-32 + UTF-8 Paths)
// Packages multiple Blobs/Uint8Arrays (including nested folder paths) into a single downloadable Blob.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32Update(crc, chunk) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i++) {
    c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >>> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function sanitizeZipPath(rawPath) {
  const parts = String(rawPath || 'file')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..');
  return parts.length ? parts.join('/') : 'file';
}

export async function buildZipBlob(entries) {
  // entries: Array<{ name: string, path?: string, blob: Blob | Uint8Array, lastModified?: number }>
  if (entries.length > 0xffff) {
    throw new Error('ZIP32 supports at most 65,535 entries');
  }
  const enc = new TextEncoder();
  const outParts = [];
  const centralDir = [];
  let offset = 0;

  for (const item of entries) {
    const relPath = sanitizeZipPath(item.path ? `${item.path}/${item.name}` : item.name);
    const nameBytes = enc.encode(relPath);
    const date = item.lastModified ? new Date(item.lastModified) : new Date();
    const { dosTime, dosDate } = dosDateTime(date);

    let size = 0;
    let crc = 0;
    let bodyPart;

    if (item.blob instanceof Uint8Array) {
      size = item.blob.byteLength;
      crc = crc32Update(0, item.blob);
      bodyPart = item.blob;
    } else {
      const blob = item.blob;
      size = blob.size;
      const reader = blob.stream().getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        crc = crc32Update(crc, value);
      }
      bodyPart = blob;
    }

    if (size > 0xffffffff || offset + 30 + nameBytes.length + size > 0xffffffff) {
      throw new Error('Archive exceeds 4 GiB ZIP32 limit — download individual large files directly');
    }

    // Local File Header (30 bytes + filename)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lfh.buffer);
    ldv.setUint32(0, 0x04034b50, true); // Local file header signature
    ldv.setUint16(4, 20, true);         // Version needed (2.0)
    ldv.setUint16(6, 0x0800, true);     // UTF-8 filename flag
    ldv.setUint16(8, 0, true);          // Method 0: Store
    ldv.setUint16(10, dosTime, true);
    ldv.setUint16(12, dosDate, true);
    ldv.setUint32(14, crc >>> 0, true);
    ldv.setUint32(18, size >>> 0, true);
    ldv.setUint32(22, size >>> 0, true);
    ldv.setUint16(26, nameBytes.length, true);
    ldv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    const localOffset = offset;
    outParts.push(lfh, bodyPart);
    offset += lfh.byteLength + size;

    // Central Directory Header (46 bytes + filename)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cdh.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint16(12, dosTime, true);
    cdv.setUint16(14, dosDate, true);
    cdv.setUint32(16, crc >>> 0, true);
    cdv.setUint32(20, size >>> 0, true);
    cdv.setUint32(24, size >>> 0, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint16(30, 0, true);
    cdv.setUint16(32, 0, true);
    cdv.setUint16(34, 0, true);
    cdv.setUint16(36, 0, true);
    cdv.setUint32(38, 0, true);
    cdv.setUint32(42, localOffset >>> 0, true);
    cdh.set(nameBytes, 46);
    centralDir.push(cdh);
  }

  let cdSize = 0;
  for (const c of centralDir) {
    outParts.push(c);
    cdSize += c.byteLength;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, cdSize >>> 0, true);
  edv.setUint32(16, offset >>> 0, true);
  edv.setUint16(20, 0, true);
  outParts.push(eocd);

  return new Blob(outParts, { type: 'application/zip' });
}
