// Zero-dependency Multi-Resolution Windows .ico Generator for Tether
// Renders web/assets/icon.svg via Edge headless at 256x256, applies exact rounded-squircle
// anti-aliased alpha transparency, downscales crisp 16/24/32/48px layers, and writes:
//   - installer/tether-256.png (256x256 RGBA PNG for preview & documentation)
//   - installer/tether.ico     (16, 24, 32, 48px 32-bit BGRA DIB + 256px RGBA PNG — 100% NSIS & Windows compatible)

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const SVG_PATH = join(ROOT, 'web', 'assets', 'icon.svg');
const TMP_DIR = join(__dirname, '.tmp_ico');
const TMP_HTML = join(TMP_DIR, 'render.html');
const TMP_PNG = join(TMP_DIR, 'raw256.png');
const OUT_PNG = join(__dirname, 'tether-256.png');
const OUT_ICO = join(__dirname, 'tether.ico');

// ---- Minimal Pure-JS PNG Decoder & Encoder (8-bit RGBA/RGB) ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
}

function decodePng(buf) {
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idats = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const recon = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const xByte = raw[srcOff + x];
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
      const b = y > 0 ? recon[dstOff - stride + x] : 0;
      const c = (x >= bpp && y > 0) ? recon[dstOff - stride + x - bpp] : 0;
      let v = xByte;
      if (filter === 1) v = (xByte + a) & 0xff;
      else if (filter === 2) v = (xByte + b) & 0xff;
      else if (filter === 3) v = (xByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (xByte + paeth(a, b, c)) & 0xff;
      recon[dstOff + x] = v;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += bpp) {
    rgba[i * 4] = recon[p];
    rgba[i * 4 + 1] = recon[p + 1];
    rgba[i * 4 + 2] = recon[p + 2];
    rgba[i * 4 + 3] = bpp === 4 ? recon[p + 3] : 255;
  }
  return { width, height, rgba };
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4)
      .copy(raw, y * (1 + width * 4) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Apply exact anti-aliased rounded-square mask matching SVG rx=30/128 (r = 60px at 256px)
function applyRoundedRectAlpha(rgba, size, radius) {
  const out = new Uint8Array(rgba);
  const half = size / 2;
  const inner = half - radius;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Signed distance to rounded rectangle (with 4x4 supersampling for silky edges)
      let cov = 0;
      for (let sy = 0; sy < 4; sy++) {
        const py = Math.abs((y + (sy + 0.5) / 4) - half);
        for (let sx = 0; sx < 4; sx++) {
          const px = Math.abs((x + (sx + 0.5) / 4) - half);
          const dx = Math.max(px - inner, 0);
          const dy = Math.max(py - inner, 0);
          if (dx * dx + dy * dy <= radius * radius) cov++;
        }
      }
      const idx = (y * size + x) * 4;
      const maskA = Math.round((cov / 16) * 255);
      out[idx + 3] = Math.round((out[idx + 3] * maskA) / 255);
      if (out[idx + 3] === 0) {
        out[idx] = 0; out[idx + 1] = 0; out[idx + 2] = 0;
      }
    }
  }
  return out;
}

// Area-averaged premultiplied-alpha downscale (crisp & halo-free at 48, 32, 24, 16px)
function downscaleRgba(src, srcSize, dstSize) {
  const dst = new Uint8Array(dstSize * dstSize * 4);
  const scale = srcSize / dstSize;
  for (let y = 0; y < dstSize; y++) {
    const y0 = y * scale;
    const y1 = (y + 1) * scale;
    const iy0 = Math.floor(y0);
    const iy1 = Math.min(srcSize - 1, Math.ceil(y1) - 1);
    for (let x = 0; x < dstSize; x++) {
      const x0 = x * scale;
      const x1 = (x + 1) * scale;
      const ix0 = Math.floor(x0);
      const ix1 = Math.min(srcSize - 1, Math.ceil(x1) - 1);
      let r = 0, g = 0, b = 0, a = 0, wSum = 0;
      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
          const w = wx * wy;
          const idx = (sy * srcSize + sx) * 4;
          const sa = src[idx + 3] / 255;
          r += src[idx] * sa * w;
          g += src[idx + 1] * sa * w;
          b += src[idx + 2] * sa * w;
          a += sa * w;
          wSum += w;
        }
      }
      const outIdx = (y * dstSize + x) * 4;
      const avgA = wSum > 0 ? a / wSum : 0;
      if (avgA > 0.001) {
        dst[outIdx] = Math.min(255, Math.round((r / wSum) / avgA));
        dst[outIdx + 1] = Math.min(255, Math.round((g / wSum) / avgA));
        dst[outIdx + 2] = Math.min(255, Math.round((b / wSum) / avgA));
        dst[outIdx + 3] = Math.min(255, Math.round(avgA * 255));
      }
    }
  }
  return dst;
}

// Classic 32-bit BGRA DIB entry (BITMAPINFOHEADER + bottom-up BGRA + 1bpp AND mask)
function encodeIcoDib(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // XOR + AND mask height
  header.writeUInt16LE(1, 12);      // planes
  header.writeUInt16LE(32, 14);     // 32-bit BGRA
  header.writeUInt32LE(0, 16);      // BI_RGB
  const xorBytes = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y; // bottom-up
    for (let x = 0; x < size; x++) {
      const si = (srcRow * size + x) * 4;
      const di = (y * size + x) * 4;
      xorBytes[di] = rgba[si + 2];     // B
      xorBytes[di + 1] = rgba[si + 1]; // G
      xorBytes[di + 2] = rgba[si];     // R
      xorBytes[di + 3] = rgba[si + 3]; // A
    }
  }
  const andRowStride = Math.ceil(size / 32) * 4;
  const andMask = Buffer.alloc(andRowStride * size);
  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y;
    for (let x = 0; x < size; x++) {
      if (rgba[(srcRow * size + x) * 4 + 3] < 128) {
        andMask[y * andRowStride + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  header.writeUInt32LE(xorBytes.length + andMask.length, 20);
  return Buffer.concat([header, xorBytes, andMask]);
}

function packIco(entries) {
  // entries: Array<{ size: number, data: Buffer }>
  const count = entries.length;
  const hdr = Buffer.alloc(6 + count * 16);
  hdr.writeUInt16LE(0, 0);     // reserved
  hdr.writeUInt16LE(1, 2);     // type = 1 (ICO)
  hdr.writeUInt16LE(count, 4);

  let offset = hdr.length;
  for (let i = 0; i < count; i++) {
    const { size, data } = entries[i];
    const base = 6 + i * 16;
    hdr[base] = size >= 256 ? 0 : size;
    hdr[base + 1] = size >= 256 ? 0 : size;
    hdr[base + 2] = 0;
    hdr[base + 3] = 0;
    hdr.writeUInt16LE(1, base + 4);
    hdr.writeUInt16LE(32, base + 6);
    hdr.writeUInt32LE(data.length, base + 8);
    hdr.writeUInt32LE(offset, base + 12);
    offset += data.length;
  }
  return Buffer.concat([hdr, ...entries.map((e) => e.data)]);
}

function main() {
  mkdirSync(TMP_DIR, { recursive: true });
  const svg = readFileSync(SVG_PATH, 'utf8');
  writeFileSync(
    TMP_HTML,
    `<!doctype html><html><head><style>html,body{margin:0;padding:0;width:256px;height:256px;overflow:hidden;background:#08101c;}svg{display:block;width:256px;height:256px;}</style></head><body>${svg}</body></html>`
  );

  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const prof = join(TMP_DIR, 'prof');
  const htmlUrl = 'file:///' + TMP_HTML.replace(/\\/g, '/');
  const res = spawnSync(edge, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--user-data-dir=${prof}`,
    '--window-size=256,256',
    '--force-device-scale-factor=1',
    `--screenshot=${TMP_PNG}`,
    htmlUrl,
  ], { stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Edge headless exited with ${res.status}`);
  }

  const decoded = decodePng(readFileSync(TMP_PNG));
  if (decoded.width !== 256 || decoded.height !== 256) {
    throw new Error(`Unexpected rendered size ${decoded.width}x${decoded.height}`);
  }

  // Exact rounded squircle transparency matching SVG rx="30" on 128px viewBox (radius = 60px at 256px)
  const rgba256 = applyRoundedRectAlpha(decoded.rgba, 256, 60);
  const png256 = encodePng(256, 256, rgba256);
  writeFileSync(OUT_PNG, png256);

  const entries = [
    { size: 16, data: encodeIcoDib(16, downscaleRgba(rgba256, 256, 16)) },
    { size: 24, data: encodeIcoDib(24, downscaleRgba(rgba256, 256, 24)) },
    { size: 32, data: encodeIcoDib(32, downscaleRgba(rgba256, 256, 32)) },
    { size: 48, data: encodeIcoDib(48, downscaleRgba(rgba256, 256, 48)) },
    { size: 64, data: encodeIcoDib(64, downscaleRgba(rgba256, 256, 64)) },
    { size: 256, data: png256 },
  ];
  const ico = packIco(entries);
  writeFileSync(OUT_ICO, ico);

  rmSync(TMP_DIR, { recursive: true, force: true });
  console.log(`Generated ${OUT_PNG} (${png256.length} B) and ${OUT_ICO} (${ico.length} B, ${entries.length} sizes)`);
}

main();
