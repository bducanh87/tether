// Zero-dependency Pure-JS SVG QR Code Generator (ISO/IEC 18004, Byte Mode, ECC Level M, Versions 1..12)
// Supports URLs up to ~366 UTF-8 bytes completely offline under strict CSP.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// ECC Level M specification table for Versions 1..12:
// [totalCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataCwGroup1, numBlocksGroup2, dataCwGroup2, alignmentCoords]
const VERSION_TABLE_M = [
  null,
  [26, 10, 1, 16, 0, 0, []],
  [44, 16, 1, 28, 0, 0, [6, 18]],
  [70, 26, 1, 44, 0, 0, [6, 22]],
  [100, 18, 2, 32, 0, 0, [6, 26]],
  [134, 24, 2, 43, 0, 0, [6, 30]],
  [172, 16, 4, 27, 0, 0, [6, 34]],
  [196, 18, 4, 31, 0, 0, [6, 22, 38]],
  [242, 22, 2, 38, 2, 39, [6, 24, 42]],
  [292, 22, 3, 36, 2, 37, [6, 26, 46]],
  [346, 26, 4, 43, 1, 44, [6, 28, 50]],
  [404, 30, 1, 50, 4, 51, [6, 30, 54]],
  [466, 22, 6, 36, 2, 37, [6, 32, 58]],
];

function pickVersion(byteLen) {
  for (let v = 1; v <= 12; v++) {
    const [, , g1, d1, g2, d2] = VERSION_TABLE_M[v];
    const dataCap = g1 * d1 + g2 * d2;
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    const maxBytes = Math.floor((dataCap * 8 - headerBits) / 8);
    if (byteLen <= maxBytes) return v;
  }
  throw new Error('QR payload exceeds Version 12 capacity');
}

function encodeDataCodewords(bytes, version) {
  const [, , g1, d1, g2, d2] = VERSION_TABLE_M[version];
  const totalDataCw = g1 * d1 + g2 * d2;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Byte mode indicator (0100)
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalDataCw * 8;
  const term = Math.min(4, maxBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(totalDataCw);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    out[byteIdx++] = val;
  }
  const pads = [0xec, 0x11];
  let p = 0;
  while (byteIdx < totalDataCw) {
    out[byteIdx++] = pads[p++ & 1];
  }
  return out;
}

function interleaveBlocks(dataCw, version) {
  const [totalCw, ecPerBlock, g1, d1, g2, d2] = VERSION_TABLE_M[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let off = 0;
  for (let i = 0; i < g1; i++) {
    const blk = dataCw.subarray(off, off + d1);
    off += d1;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecPerBlock));
  }
  for (let i = 0; i < g2; i++) {
    const blk = dataCw.subarray(off, off + d2);
    off += d2;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecPerBlock));
  }

  const out = new Uint8Array(totalCw);
  let idx = 0;
  const maxDataLen = Math.max(d1, d2);
  for (let col = 0; col < maxDataLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) out[idx++] = blk[col];
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (const blk of ecBlocks) {
      out[idx++] = blk[col];
    }
  }
  return out;
}

function buildMatrix(version, codewords) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const placeFinder = (top, left) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        const dark = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6 && (dist === 3 || dist <= 1);
        setFunc(top + dy, left + dx, dark);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const align = VERSION_TABLE_M[version][6];
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) {
        continue;
      }
      const cy = align[i], cx = align[j];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(cy + dy, cx + dx, dist !== 1);
        }
      }
    }
  }

  // Dark module & reserved format areas
  setFunc(4 * version + 9, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!isFunc[8][i]) setFunc(8, i, false);
      if (!isFunc[i][8]) setFunc(i, 8, false);
    }
    if (i < 8) {
      if (!isFunc[8][size - 1 - i]) setFunc(8, size - 1 - i, false);
      if (!isFunc[size - 1 - i][8]) setFunc(size - 1 - i, 8, false);
    }
  }

  // Version info (Versions 7+)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, bit);
      setFunc(a, b, bit);
    }
  }

  // Data bit stream zig-zag placement
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (!isFunc[r][c] && bitIdx < totalBits) {
          const byte = codewords[bitIdx >>> 3];
          const bit = (byte >>> (7 - (bitIdx & 7))) & 1;
          modules[r][c] = bit;
          bitIdx++;
        }
      }
    }
  }

  return { size, modules, isFunc };
}

function drawFormatBits(modules, size, mask) {
  // ECC Level M = 00
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  const getBit = (i) => ((bits >>> i) & 1);
  for (let i = 0; i <= 5; i++) modules[8][i] = getBit(i);
  modules[8][7] = getBit(6);
  modules[8][8] = getBit(7);
  modules[7][8] = getBit(8);
  for (let i = 9; i < 15; i++) modules[14 - i][8] = getBit(i);

  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = getBit(i);
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = getBit(i);
  modules[size - 8][8] = 1;
}

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penaltyScore(m, size) {
  let score = 0;
  // Adjacent runs
  for (let r = 0; r < size; r++) {
    let runH = 1, runV = 1;
    for (let c = 1; c < size; c++) {
      if (m[r][c] === m[r][c - 1]) {
        runH++;
        if (runH === 5) score += 3;
        else if (runH > 5) score += 1;
      } else runH = 1;

      if (m[c][r] === m[c - 1][r]) {
        runV++;
        if (runV === 5) score += 3;
        else if (runV > 5) score += 1;
      } else runV = 1;
    }
  }
  // 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
    }
  }
  return score;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const version = pickVersion(bytes.length);
  const dataCw = encodeDataCodewords(bytes, version);
  const allCw = interleaveBlocks(dataCw, version);
  const { size, modules, isFunc } = buildMatrix(version, allCw);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;

  for (let mask = 0; mask < 8; mask++) {
    const copy = modules.map((row) => row.slice());
    const fn = MASK_FNS[mask];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && fn(r, c)) copy[r][c] ^= 1;
      }
    }
    drawFormatBits(copy, size, mask);
    const sc = penaltyScore(copy, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestGrid = copy;
    }
  }

  return { version, mask: bestMask, size, modules: bestGrid };
}

export function renderQrSvg(text, { margin = 3, fg = 'currentColor', bg = 'transparent' } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const full = size + margin * 2;
  let d = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        d += `M${c + margin} ${r + margin}h1v1h-1z`;
      }
    }
  }
  const bgRect = bg !== 'transparent' ? `<rect width="${full}" height="${full}" fill="${bg}" rx="2"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="QR Code">${bgRect}<path d="${d}" fill="${fg}"/></svg>`;
}

// ============================================================================
// Multi-Pass QR Decoder Helpers (Handles Dark-Mode Monitor Photos & LCD Moiré)
// ============================================================================

export function findBrightQrRegion(rgba, width, height) {
  const N = 16;
  if (!rgba || width < N || height < N) return null;
  const grid = new Float64Array(N * N);
  let maxLum = 0;
  let totalSum = 0;

  for (let gy = 0; gy < N; gy++) {
    const y0 = Math.floor((gy * height) / N);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / N));
    for (let gx = 0; gx < N; gx++) {
      const x0 = Math.floor((gx * width) / N);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / N));
      let sum = 0;
      let count = 0;
      const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
      const stepX = Math.max(1, Math.floor((x1 - x0) / 8));
      for (let y = y0; y < y1; y += stepY) {
        const rowOff = y * width * 4;
        for (let x = x0; x < x1; x += stepX) {
          const i = rowOff + x * 4;
          sum += 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
          count++;
        }
      }
      const avg = count ? sum / count : 0;
      grid[gy * N + gx] = avg;
      if (avg > maxLum) maxLum = avg;
      totalSum += avg;
    }
  }

  const meanLum = totalSum / (N * N);
  if (maxLum < 100 || meanLum > maxLum * 0.85) return null;

  // QR interiors average ~50% black + 50% white modules, so use a threshold relative
  // to both peak and background mean so dark-mode monitor QR cards stay intact.
  const thresh = Math.max(85, Math.min(maxLum * 0.55, Math.max(110, meanLum * 2.5)));
  let seed = -1;
  let bestVal = -1;
  for (let i = 0; i < N * N; i++) {
    if (grid[i] > bestVal) {
      bestVal = grid[i];
      seed = i;
    }
  }
  if (seed < 0 || grid[seed] < thresh) return null;

  // BFS flood-fill connected bright component (isolates the QR card from small UI highlights)
  const visited = new Uint8Array(N * N);
  const queue = [seed];
  visited[seed] = 1;
  let minGx = N;
  let maxGx = -1;
  let minGy = N;
  let maxGy = -1;
  let cellCount = 0;

  while (queue.length > 0) {
    const idx = queue.pop();
    const gx = idx % N;
    const gy = (idx - gx) / N;
    cellCount++;
    if (gx < minGx) minGx = gx;
    if (gx > maxGx) maxGx = gx;
    if (gy < minGy) minGy = gy;
    if (gy > maxGy) maxGy = gy;

    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const nx = gx + dx;
      const ny = gy + dy;
      if (nx < 0 || ny < 0 || nx >= N || ny >= N) continue;
      const nIdx = ny * N + nx;
      if (!visited[nIdx] && grid[nIdx] >= thresh) {
        visited[nIdx] = 1;
        queue.push(nIdx);
      }
    }
  }

  if (cellCount === 0) return null;

  const x = minGx / N;
  const y = minGy / N;
  const w = (maxGx + 1 - minGx) / N;
  const h = (maxGy + 1 - minGy) / N;
  const area = w * h;
  if (area < 0.015 || area > 0.85) return null;

  // Expand by at least 1 grid cell (or 25%) to keep straddling QR quiet zones intact
  const padX = Math.max(1 / N, w * 0.25);
  const padY = Math.max(1 / N, h * 0.25);
  const nx = Math.max(0, x - padX);
  const ny = Math.max(0, y - padY);
  const nx2 = Math.min(1, x + w + padX);
  const ny2 = Math.min(1, y + h + padY);
  return { x: nx, y: ny, w: nx2 - nx, h: ny2 - ny };
}

export function enhanceQrContrast(rgba, width, height, smooth = false) {
  const n = width * height;
  const lum = new Uint8Array(n);
  const hist = new Uint32Array(256);

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const g = Math.round(0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]);
    lum[i] = g;
  }

  let src = lum;
  if (smooth && width > 2 && height > 2) {
    // Lightweight separable [1, 2, 1] / 4 blur to suppress LCD subpixel moiré stripes
    const tmp = new Uint8Array(n);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      tmp[row] = lum[row];
      for (let x = 1; x < width - 1; x++) {
        tmp[row + x] = (lum[row + x - 1] + (lum[row + x] << 1) + lum[row + x + 1]) >> 2;
      }
      tmp[row + width - 1] = lum[row + width - 1];
    }
    const outLum = new Uint8Array(n);
    for (let x = 0; x < width; x++) {
      outLum[x] = tmp[x];
      for (let y = 1; y < height - 1; y++) {
        const idx = y * width + x;
        outLum[idx] = (tmp[idx - width] + (tmp[idx] << 1) + tmp[idx + width]) >> 2;
      }
      outLum[(height - 1) * width + x] = tmp[(height - 1) * width + x];
    }
    src = outLum;
  }

  for (let i = 0; i < n; i++) hist[src[i]]++;

  const loTarget = Math.floor(n * 0.03);
  const hiTarget = Math.floor(n * 0.97);
  let acc = 0;
  let lo = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= loTarget) {
      lo = v;
      break;
    }
  }
  acc = 0;
  let hi = 255;
  for (let v = 255; v >= 0; v--) {
    acc += hist[v];
    if (acc >= n - hiTarget) {
      hi = v;
      break;
    }
  }

  const span = Math.max(1, hi - lo);
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    let val = Math.round(((src[i] - lo) * 255) / span);
    if (val < 0) val = 0;
    else if (val > 255) val = 255;
    const p = i * 4;
    out[p] = val;
    out[p + 1] = val;
    out[p + 2] = val;
    out[p + 3] = 255;
  }
  return out;
}

export function decodeQrFromCanvasSource(drawCrop, srcW, srcH, jsQrFn) {
  if (!drawCrop || !jsQrFn || srcW < 1 || srcH < 1) return null;

  const tryJsQr = (buf, w, h) => {
    const hit = jsQrFn(buf, w, h, { inversionAttempts: 'attemptBoth' });
    return hit?.data || null;
  };

  const renderScaled = (sx, sy, sw, sh, maxDim) => {
    const scale = Math.min(1, maxDim / Math.max(sw, sh, 1));
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));
    return drawCrop(sx, sy, sw, sh, dw, dh);
  };

  // Pass 1: Full frame at 1200px
  const full1200 = renderScaled(0, 0, srcW, srcH, 1200);
  if (full1200) {
    const d = tryJsQr(full1200.data, full1200.width, full1200.height);
    if (d) return d;
  }

  // Pass 2: Full frame at 720px (suppresses close-up LCD moiré & sensor noise)
  const full720 = renderScaled(0, 0, srcW, srcH, 720);
  if (full720) {
    const d = tryJsQr(full720.data, full720.width, full720.height);
    if (d) return d;
  }

  // Pass 3: Auto bright-region ROI crop from full-res source (dark-mode monitor photos)
  const roiSource = full720 || full1200;
  if (roiSource) {
    const region = findBrightQrRegion(roiSource.data, roiSource.width, roiSource.height);
    if (region) {
      const sx = Math.max(0, Math.floor(region.x * srcW));
      const sy = Math.max(0, Math.floor(region.y * srcH));
      const sw = Math.max(1, Math.min(srcW - sx, Math.ceil(region.w * srcW)));
      const sh = Math.max(1, Math.min(srcH - sy, Math.ceil(region.h * srcH)));
      const roi = renderScaled(sx, sy, sw, sh, 640);
      if (roi) {
        let d = tryJsQr(roi.data, roi.width, roi.height);
        if (d) return d;
        d = tryJsQr(enhanceQrContrast(roi.data, roi.width, roi.height, false), roi.width, roi.height);
        if (d) return d;
        d = tryJsQr(enhanceQrContrast(roi.data, roi.width, roi.height, true), roi.width, roi.height);
        if (d) return d;
      }
    }
  }

  // Pass 4: Higher-res full frame at 1800px for distant/small QR codes
  if (Math.max(srcW, srcH) > 1250) {
    const full1800 = renderScaled(0, 0, srcW, srcH, 1800);
    if (full1800) {
      const d = tryJsQr(full1800.data, full1800.width, full1800.height);
      if (d) return d;
    }
  }

  // Pass 5: Centered square crops (65% and 45%)
  const minSide = Math.min(srcW, srcH);
  for (const frac of [0.65, 0.45]) {
    const side = Math.max(1, Math.round(minSide * frac));
    const sx = Math.floor((srcW - side) / 2);
    const sy = Math.floor((srcH - side) / 2);
    const crop = renderScaled(sx, sy, side, side, 720);
    if (crop) {
      let d = tryJsQr(crop.data, crop.width, crop.height);
      if (d) return d;
      d = tryJsQr(enhanceQrContrast(crop.data, crop.width, crop.height, false), crop.width, crop.height);
      if (d) return d;
    }
  }

  // Pass 6: Contrast-stretched + de-moiré pass on 720px full frame
  if (full720) {
    const stretched = enhanceQrContrast(full720.data, full720.width, full720.height, true);
    const d = tryJsQr(stretched, full720.width, full720.height);
    if (d) return d;
  }

  return null;
}
