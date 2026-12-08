'use strict';

/**
 * Pure JavaScript ISO/IEC 18004 QR Code SVG generator (zero dependencies, 100% offline).
 * Encodes UTF-8 strings in Byte mode with Error Correction Level M (15% recovery),
 * supporting QR Versions 1–12 (up to 287 UTF-8 bytes) with optimal mask selection.
 */

// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignCenters]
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

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree) {
  let result = [1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = new Array(result.length + 1).fill(0);
    for (let j = 0; j < result.length; j++) {
      next[j] ^= result[j];
      next[j + 1] ^= gfMul(result[j], root);
    }
    result = next;
    root = gfMul(root, 0x02);
  }
  return result.slice(1); // omit leading 1
}

function rsRemainder(data, divisor) {
  const rem = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < divisor.length; i++) {
      rem[i] ^= gfMul(divisor[i], factor);
    }
  }
  return rem;
}

function appendBits(bits, val, len) {
  for (let i = len - 1; i >= 0; i--) {
    bits.push((val >>> i) & 1);
  }
}

function selectVersion(byteLen) {
  for (let v = 1; v < VERSION_TABLE_M.length; v++) {
    const [, , g1b, g1d, g2b, g2d] = VERSION_TABLE_M[v];
    const capacityBits = (g1b * g1d + g2b * g2d) * 8;
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= capacityBits) return v;
  }
  throw new Error('QR payload too long (max 287 bytes)');
}

function buildCodewords(bytes, version) {
  const [, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = VERSION_TABLE_M[version];
  const totalData = g1Blocks * g1Data + g2Blocks * g2Data;
  const capacityBits = totalData * 8;

  const bits = [];
  appendBits(bits, 0b0100, 4); // Byte mode
  appendBits(bits, bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) appendBits(bits, b, 8);

  // Terminator (up to 4 zeros)
  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  // Pad to byte boundary
  appendBits(bits, 0, (8 - (bits.length % 8)) % 8);
  // Pad bytes 0xEC / 0x11
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) {
    appendBits(bits, pad, 8);
  }

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataBytes.push(b);
  }

  // Split into RS blocks & compute EC
  const divisor = rsDivisor(ecPerBlock);
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1Blocks; i++) {
    const blk = dataBytes.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, divisor));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const blk = dataBytes.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, divisor));
  }

  // Interleave data codewords, then EC codewords
  const out = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of ecBlocks) {
      out.push(blk[i]);
    }
  }
  return out;
}

function drawFunctionPatterns(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));

  const setFunc = (x, y, dark) => {
    if (x >= 0 && x < size && y >= 0 && y < size) {
      modules[y][x] = Boolean(dark);
      isFunc[y][x] = true;
    }
  };

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Finder patterns (3 corners) + white separator
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunc(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Alignment patterns
  const align = VERSION_TABLE_M[version][6];
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) {
        continue;
      }
      const cx = align[j];
      const cy = align[i];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunc(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // Reserve format info bits
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(size - 1 - i, 8, false);
    setFunc(8, size - 1 - i, false);
  }
  // Dark module
  setFunc(8, size - 8, true);

  // Version info (version >= 7)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  return { size, modules, isFunc };
}

function drawFormatBits(modules, size, mask) {
  // EC Level M format indicator = 0b00
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const getBit = (i) => ((bits >>> i) & 1) !== 0;

  // First copy (around top-left finder)
  for (let i = 0; i <= 5; i++) modules[i][8] = getBit(i);
  modules[7][8] = getBit(6);
  modules[8][8] = getBit(7);
  modules[8][7] = getBit(8);
  for (let i = 9; i < 15; i++) modules[8][14 - i] = getBit(i);

  // Second copy (top-right and bottom-left)
  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = getBit(i);
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = getBit(i);
  modules[size - 8][8] = true;
}

function placeCodewords(modules, isFunc, size, codewords) {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunc[y][x] && bitIdx < totalBits) {
          const bit = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
          modules[y][x] = bit;
          bitIdx++;
        }
      }
    }
  }
}

function maskCondition(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(modules, isFunc, size, mask) {
  const out = modules.map((row) => row.slice());
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!isFunc[y][x] && maskCondition(mask, x, y)) {
        out[y][x] = !out[y][x];
      }
    }
  }
  drawFormatBits(out, size, mask);
  return out;
}

function computePenalty(m, size) {
  let score = 0;
  // Rule 1: runs of >= 5 same color
  const scoreLine = (get) => {
    let runColor = get(0);
    let runLen = 1;
    for (let i = 1; i < size; i++) {
      const c = get(i);
      if (c === runColor) {
        runLen++;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runColor = c;
        runLen = 1;
      }
    }
  };
  for (let y = 0; y < size; y++) scoreLine((x) => m[y][x]);
  for (let x = 0; x < size; x++) scoreLine((y) => m[y][x]);

  // Rule 2: 2x2 blocks
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = m[y][x];
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) {
        score += 3;
      }
    }
  }

  // Rule 4: dark/light balance
  let dark = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (m[y][x]) dark++;
    }
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  if (k > 0) score += k * 10;

  return score;
}

function generateQrMatrix(text) {
  const bytes = Array.from(Buffer.from(String(text), 'utf8'));
  const version = selectVersion(bytes.length);
  const codewords = buildCodewords(bytes, version);
  const { size, modules, isFunc } = drawFunctionPatterns(version);
  placeCodewords(modules, isFunc, size, codewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(modules, isFunc, size, mask);
    const penalty = computePenalty(candidate, size);
    if (penalty < bestScore) {
      bestScore = penalty;
      bestMask = mask;
      bestGrid = candidate;
    }
  }
  return { size, version, mask: bestMask, modules: bestGrid };
}

function generateQrSvg(text, { margin = 3, darkColor = '#111827', lightColor = '#FFFFFF' } = {}) {
  const { size, modules } = generateQrMatrix(text);
  const viewSize = size + margin * 2;
  const parts = [];

  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (modules[y][x]) {
        let w = 1;
        while (x + w < size && modules[y][x + w]) w++;
        parts.push(`M${x + margin},${y + margin}h${w}v1h-${w}z`);
        x += w;
      } else {
        x++;
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="${lightColor}"/>` +
    `<path d="${parts.join('')}" fill="${darkColor}"/>` +
    `</svg>`
  );
}

module.exports = {
  generateQrMatrix,
  generateQrSvg,
};
