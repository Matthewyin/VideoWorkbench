// 零依赖标准 ISO/IEC 18004 二维码 SVG 生成器（Byte 模式，Version 1-10，EC L/M）

// GF(256) 对数与反对数表（本原多项式 x^8 + x^4 + x^3 + x^2 + 1 = 0x11d）
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

// 构造 Reed-Solomon 生成多项式 (x - α^0)(x - α^1)...(x - α^(degree-1))
function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(data.length + ecCount);
  rem.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = rem[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        rem[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return rem.slice(data.length);
}

// Version 1-10 RS 分块参数：[每块 EC 字节, 组1块数, 组1数据字节, 组2块数, 组2数据字节]
const RS_BLOCKS = {
  L: [
    null,
    [7, 1, 19, 0, 0],
    [10, 1, 34, 0, 0],
    [15, 1, 55, 0, 0],
    [20, 1, 80, 0, 0],
    [26, 1, 108, 0, 0],
    [18, 2, 68, 0, 0],
    [20, 2, 78, 0, 0],
    [24, 2, 97, 0, 0],
    [30, 2, 116, 0, 0],
    [18, 2, 68, 2, 69],
  ],
  M: [
    null,
    [10, 1, 16, 0, 0],
    [16, 1, 28, 0, 0],
    [26, 1, 44, 0, 0],
    [18, 2, 32, 0, 0],
    [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0],
    [18, 4, 31, 0, 0],
    [22, 2, 38, 2, 39],
    [22, 3, 36, 2, 37],
    [26, 4, 43, 1, 44],
  ],
};

// Version 1-10 校正图形中心坐标
const ALIGNMENT_POSITIONS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// EC 格式指示位（ISO/IEC 18004 表 25）
const EC_FORMAT_BITS = { L: 0b01, M: 0b00 };

function totalDataBytes(spec) {
  return spec[1] * spec[2] + spec[3] * spec[4];
}

function chooseVersion(byteLen, ecLevel) {
  const table = RS_BLOCKS[ecLevel];
  for (let v = 1; v <= 10; v++) {
    const cap = totalDataBytes(table[v]) - (v <= 9 ? 2 : 3);
    if (byteLen <= cap) return v;
  }
  return -1;
}

class BitBuffer {
  constructor() {
    this.bytes = [];
    this.bitLen = 0;
  }
  put(value, numBits) {
    for (let i = numBits - 1; i >= 0; i--) {
      this.putBit(((value >>> i) & 1) === 1);
    }
  }
  putBit(bit) {
    const idx = this.bitLen >>> 3;
    if (this.bytes.length <= idx) this.bytes.push(0);
    if (bit) this.bytes[idx] |= 0x80 >>> (this.bitLen & 7);
    this.bitLen++;
  }
}

function buildCodewords(utf8Bytes, version, ecLevel) {
  const spec = RS_BLOCKS[ecLevel][version];
  const dataCap = totalDataBytes(spec);
  const bb = new BitBuffer();

  // Byte 模式指示符 0100 + 字节长度 + 载荷
  bb.put(0b0100, 4);
  bb.put(utf8Bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < utf8Bytes.length; i++) {
    bb.put(utf8Bytes[i], 8);
  }

  // 结束符（最多 4 个 0 位）并补齐至字节边界
  const maxBits = dataCap * 8;
  const term = Math.min(4, maxBits - bb.bitLen);
  for (let i = 0; i < term; i++) bb.putBit(false);
  while (bb.bitLen % 8 !== 0) bb.putBit(false);

  // 按标准交替填充 0xEC 与 0x11
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bb.bytes.length < dataCap) {
    bb.bytes.push(padBytes[padIdx & 1]);
    padIdx++;
  }

  const dataBytes = Uint8Array.from(bb.bytes);
  const [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = spec;
  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1Blocks; i++) {
    const blk = dataBytes.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const blk = dataBytes.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecPerBlock));
  }

  // 按列交错数据码字与 EC 码字
  const out = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < dataBlocks.length; b++) {
      if (col < dataBlocks[b].length) out.push(dataBlocks[b][col]);
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (let b = 0; b < eccBlocks.length; b++) {
      out.push(eccBlocks[b][col]);
    }
  }
  return out;
}

function bchFormatBits(ecLevel, maskId) {
  const data = (EC_FORMAT_BITS[ecLevel] << 3) | maskId;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function maskCondition(maskId, r, c) {
  switch (maskId) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function createEmptyMatrix(size) {
  return {
    size,
    // -1 未赋值，0 浅色，1 深色
    modules: Array.from({ length: size }, () => new Int8Array(size).fill(-1)),
    isFunc: Array.from({ length: size }, () => new Uint8Array(size)),
  };
}

function setFunc(grid, r, c, dark) {
  if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) return;
  grid.modules[r][c] = dark ? 1 : 0;
  grid.isFunc[r][c] = 1;
}

function placeFinder(grid, top, left) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setFunc(grid, r, c, inOuter && (onBorder || inCenter));
    }
  }
}

function placeAlignment(grid, centerR, centerC) {
  if (grid.isFunc[centerR][centerC]) return;
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunc(grid, centerR + dr, centerC + dc, dist !== 1);
    }
  }
}

function setupFunctionPatterns(grid, version) {
  const n = grid.size;
  placeFinder(grid, 0, 0);
  placeFinder(grid, 0, n - 7);
  placeFinder(grid, n - 7, 0);

  // 校正图形
  const pos = ALIGNMENT_POSITIONS[version];
  for (let i = 0; i < pos.length; i++) {
    for (let j = 0; j < pos.length; j++) {
      placeAlignment(grid, pos[i], pos[j]);
    }
  }

  // 时序图形
  for (let i = 8; i < n - 8; i++) {
    if (!grid.isFunc[6][i]) setFunc(grid, 6, i, i % 2 === 0);
    if (!grid.isFunc[i][6]) setFunc(grid, i, 6, i % 2 === 0);
  }

  // 固定深色模块
  setFunc(grid, 4 * version + 9, 8, true);

  // 预留格式信息区域（防止数据位写入）
  for (let i = 0; i < 9; i++) {
    if (!grid.isFunc[8][i]) setFunc(grid, 8, i, false);
    if (!grid.isFunc[i][8]) setFunc(grid, i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(grid, 8, n - 1 - i, false);
    setFunc(grid, n - 1 - i, 8, false);
  }

  // Version 7+ 写入版本信息
  if (version >= 7) {
    const bits = bchVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = i % 3;
      setFunc(grid, n - 11 + b, a, dark);
      setFunc(grid, a, n - 11 + b, dark);
    }
  }
}

function writeFormatBits(grid, ecLevel, maskId) {
  const n = grid.size;
  const bits = bchFormatBits(ecLevel, maskId);
  for (let i = 0; i < 15; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    // 纵向放置（左上 + 左下）
    if (i < 6) grid.modules[i][8] = dark ? 1 : 0;
    else if (i < 8) grid.modules[i + 1][8] = dark ? 1 : 0;
    else grid.modules[n - 15 + i][8] = dark ? 1 : 0;

    // 横向放置（右上 + 左上）
    if (i < 8) grid.modules[8][n - 1 - i] = dark ? 1 : 0;
    else if (i < 9) grid.modules[8][15 - i] = dark ? 1 : 0;
    else grid.modules[8][14 - i] = dark ? 1 : 0;
  }
}

function placeDataBits(grid, codewords, maskId) {
  const n = grid.size;
  let byteIdx = 0;
  let bitIdx = 7;
  let dirUp = true;

  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let step = 0; step < n; step++) {
      const r = dirUp ? n - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = right - dc;
        if (grid.isFunc[r][c]) continue;
        let dark = false;
        if (byteIdx < codewords.length) {
          dark = ((codewords[byteIdx] >>> bitIdx) & 1) === 1;
          bitIdx--;
          if (bitIdx < 0) {
            bitIdx = 7;
            byteIdx++;
          }
        }
        if (maskCondition(maskId, r, c)) dark = !dark;
        grid.modules[r][c] = dark ? 1 : 0;
      }
    }
    dirUp = !dirUp;
  }
}

function computePenalty(modules) {
  const n = modules.length;
  let penalty = 0;

  // 规则 1：同行或同列连续 5 个及以上同色模块
  for (let r = 0; r < n; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // 规则 2：2x2 同色块
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // 规则 3：类似定位符的 1:1:3:1:1 模式
  const checkPattern = (line) => {
    for (let i = 0; i <= n - 11; i++) {
      const p1 =
        line[i] === 1 && line[i + 1] === 0 && line[i + 2] === 1 && line[i + 3] === 1 &&
        line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 &&
        line[i + 7] === 0 && line[i + 8] === 0 && line[i + 9] === 0 && line[i + 10] === 0;
      const p2 =
        line[i] === 0 && line[i + 1] === 0 && line[i + 2] === 0 && line[i + 3] === 0 &&
        line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 1 &&
        line[i + 8] === 1 && line[i + 9] === 0 && line[i + 10] === 1;
      if (p1 || p2) penalty += 40;
    }
  };
  const colBuf = new Int8Array(n);
  for (let r = 0; r < n; r++) checkPattern(modules[r]);
  for (let c = 0; c < n; c++) {
    for (let r = 0; r < n; r++) colBuf[r] = modules[r][c];
    checkPattern(colBuf);
  }

  // 规则 4：深色模块占比偏离 50%
  let darkCount = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c] === 1) darkCount++;
    }
  }
  const pct = (darkCount * 100) / (n * n);
  const prev5 = Math.floor(pct / 5) * 5;
  const next5 = prev5 + 5;
  penalty += Math.min(Math.abs(prev5 - 50), Math.abs(next5 - 50)) * 2;

  return penalty;
}

export function encodeQrMatrix(text, { ecLevel = "M" } = {}) {
  const input = String(text ?? "");
  const utf8 = Buffer.from(input, "utf8");
  let level = ecLevel === "L" ? "L" : "M";
  let version = chooseVersion(utf8.length, level);
  // 载荷过长且指定 M 时自动回退到 L（最高 Version 10-L 271 字节）
  if (version < 0 && level === "M") {
    level = "L";
    version = chooseVersion(utf8.length, level);
  }
  if (version < 0) {
    throw new Error(`QR payload too long (${utf8.length} bytes, max 271 bytes)`);
  }

  const size = 4 * version + 17;
  const codewords = buildCodewords(utf8, version, level);

  let bestPenalty = Infinity;
  let bestModules = null;
  for (let maskId = 0; maskId < 8; maskId++) {
    const grid = createEmptyMatrix(size);
    setupFunctionPatterns(grid, version);
    placeDataBits(grid, codewords, maskId);
    writeFormatBits(grid, level, maskId);
    const p = computePenalty(grid.modules);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestModules = grid.modules;
    }
  }

  return { version, ecLevel: level, size, modules: bestModules };
}

export function renderQrSvg(text, { size = 220, margin = 4, ecLevel = "M" } = {}) {
  const qr = encodeQrMatrix(text, { ecLevel });
  const quiet = Math.max(0, Number(margin) || 0);
  const viewSize = qr.size + quiet * 2;
  const pxSize = Math.max(64, Math.round(Number(size) || 220));

  // 按行合并连续深色模块为单个 path，体积更小且边缘锐利
  const parts = [];
  for (let r = 0; r < qr.size; r++) {
    const row = qr.modules[r];
    let c = 0;
    while (c < qr.size) {
      if (row[c] === 1) {
        const start = c;
        while (c < qr.size && row[c] === 1) c++;
        const run = c - start;
        parts.push(`M${start + quiet} ${r + quiet}h${run}v1h-${run}z`);
      } else {
        c++;
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" width="${pxSize}" height="${pxSize}" shape-rendering="crispEdges" role="img" aria-label="局域网扫码登录二维码"><rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/><path fill="#1f1d1a" d="${parts.join("")}"/></svg>`;
}
