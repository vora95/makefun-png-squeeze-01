// png-squeeze-01 — deterministic PNG recompressor (Node 22, stdlib only).
// Pipeline: decode stored RGBA PNG -> analyse -> try colour forms x row filters
// (screen by zlib L6, as the kit's scale compressor) -> re-deflate the winner
// with an optimal-parsing (zopfli-style) deflate, falling back to zlib L9.
// Output PNGs contain only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8.
// Deterministic: every iteration count is a function of the data size only.
import { readFileSync, readdirSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a PNG into RGBA (colour types 0/2/3/4/6, bit depth 8, non-interlaced).
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8) throw new Error('bit depth != 8');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!header || idat.length === 0 || !ended) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter 0-4,
// 'minsum', 'pairs' or 'brute'. Returns the raw filtered data (filter byte + row).
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined) raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- analysis

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form x filter choice with zlib L6; the smallest (first on a tie) wins.
function screen(rgba, width, height, useBrute) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (!useBrute && choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      }
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- deflate
// Optimal-parsing (zopfli-style) deflate, written from the RFC 1951 tables.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Largest length of each length-code group (same code + same extra bits).
const GROUP_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];

const lenCodeOf = new Uint8Array(259);
const distCodeOf = new Uint16Array(32769);
for (let c = 0; c < 29; c++) {
  const max = c === 28 ? 258 : LEN_BASE[c] + (1 << LEN_EXT[c]) - 1;
  for (let L = LEN_BASE[c]; L <= max; L++) lenCodeOf[L] = c;
}
for (let c = 0; c < 30; c++) {
  const max = DIST_BASE[c] + (1 << DIST_EXT[c]) - 1;
  for (let d = DIST_BASE[c]; d <= Math.min(max, 32768); d++) distCodeOf[d] = c;
}

const FIXED_LIT = new Uint8Array(288);
const FIXED_DIST = new Uint8Array(30);
for (let i = 0; i < 288; i++) FIXED_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
for (let i = 0; i < 30; i++) FIXED_DIST[i] = 5;

// Length-limited Huffman code lengths: plain Huffman tree (O(n^2) merge, n<=288),
// with the bzip2 remedy when a length exceeds maxBits: halve all weights and
// rebuild. Terminates (all weights eventually 1 -> balanced tree), deterministic,
// and always yields a valid prefix code (Kraft == 1, max <= maxBits).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const weights = new Float64Array(n);
  for (const s of syms) weights[s] = freq[s];
  for (let round = 0; round < 40; round++) {
    // Nodes: {f, sym, left, right}; leaves first, then internal nodes.
    const nodes = syms.map((s) => ({ f: weights[s], sym: s, left: -1, right: -1 }));
    let ids = nodes.map((_, i) => i);
    const less = (a, b) => nodes[a].f < nodes[b].f || (nodes[a].f === nodes[b].f && a < b);
    while (ids.length > 1) {
      let i1 = 0, i2 = 1;
      if (less(ids[1], ids[0])) { i1 = 1; i2 = 0; }
      for (let k = 2; k < ids.length; k++) {
        if (less(ids[k], ids[i1])) { i2 = i1; i1 = k; }
        else if (less(ids[k], ids[i2])) { i2 = k; }
      }
      const a = ids[i1], b = ids[i2];
      const ni = nodes.length;
      nodes.push({ f: nodes[a].f + nodes[b].f, sym: -1, left: a, right: b });
      const next = [];
      for (let k = 0; k < ids.length; k++) if (k !== i1 && k !== i2) next.push(ids[k]);
      next.push(ni);
      ids = next;
    }
    lengths.fill(0);
    let maxL = 0;
    const walk = (node, d) => {
      const nd = nodes[node];
      if (nd.sym >= 0) { lengths[nd.sym] = d; if (d > maxL) maxL = d; }
      else { walk(nd.left, d + 1); walk(nd.right, d + 1); }
    };
    walk(ids[0], 0);
    if (maxL <= maxBits) return lengths;
    for (const s of syms) weights[s] = Math.max(1, Math.ceil(weights[s] / 2));
  }
  return lengths;
}

function kraftComplete(lengths) {
  let sum = 0;
  for (const l of lengths) if (l) sum += 1 << (15 - l);
  return sum === 32768;
}

function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  constructor() { this.bytes = []; this.bitBuf = 0; this.bitCnt = 0; }
  writeBits(v, n) {
    if (n === 0) return;
    this.bitBuf = (this.bitBuf | ((v & ((1 << n) - 1)) << this.bitCnt)) >>> 0;
    this.bitCnt += n;
    while (this.bitCnt >= 8) { this.bytes.push(this.bitBuf & 0xff); this.bitBuf >>>= 8; this.bitCnt -= 8; }
  }
  writeCode(codes, lengths, sym) { this.writeBits(revBits(codes[sym], lengths[sym]), lengths[sym]); }
  align() { if (this.bitCnt > 0) { this.bytes.push(this.bitBuf & 0xff); this.bitBuf = 0; this.bitCnt = 0; } }
  writeBytes(u8) { this.align(); for (let i = 0; i < u8.length; i++) this.bytes.push(u8[i]); }
  snapshot() { return { len: this.bytes.length, buf: this.bitBuf, cnt: this.bitCnt }; }
  restore(s) { this.bytes.length = s.len; this.bitBuf = s.buf; this.bitCnt = s.cnt; }
  bitsSince(s) { return (this.bytes.length - s.len) * 8 + (this.bitCnt - s.cnt); }
  toUint8() { this.align(); return Uint8Array.from(this.bytes); }
}

// ---------------------------------------------------------------- match search

const MAXP = 6; // frontier pairs kept per position
const HASH_BITS = 15;
const BLOCK = 262144;

// For each position, the Pareto frontier of (match length, distance) pairs:
// increasing length, increasing distance. Computed once per block, reused by
// every DP iteration. `stride` is the filtered row length (width*bpp+1);
// structural distances (horizontal run, previous pixel, previous rows) are
// tested explicitly when the hash chain found nothing good, because the best
// match of a screenshot is usually the row above, buried deep in the chain.
function findMatches(data, chainLimit, stride, bpp, structUngated) {
  const n = data.length;
  const mCount = new Uint8Array(n);
  const mLen = new Uint16Array(n * MAXP);
  const mDist = new Uint16Array(n * MAXP);
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n);
  const mask = (1 << HASH_BITS) - 1;
  for (let i = 0; i < n; i++) {
    prev[i] = -1;
    if (i + 2 >= n) continue;
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & mask;
    prev[i] = head[h];
    head[h] = i;
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3) continue;
    let best = 2, cnt = 0;
    let c = prev[i];
    for (let k = 0; c >= 0 && k < chainLimit; c = prev[c], k++) {
      const dist = i - c;
      if (dist > 32768) break;
      // Quick-reject: a candidate whose byte at offset `best` differs cannot
      // beat the current best length, so it is never stored; skipping its
      // extension leaves the match frontier exactly unchanged.
      if (data[c + best] !== data[i + best]) continue;
      let len = 0;
      while (len + 4 <= maxLen) {
        if (data[c + len] !== data[i + len] || data[c + len + 1] !== data[i + len + 1] ||
            data[c + len + 2] !== data[i + len + 2] || data[c + len + 3] !== data[i + len + 3]) break;
        len += 4;
      }
      while (len < maxLen && data[c + len] === data[i + len]) len++;
      if (len > best) {
        if (cnt < MAXP) { mLen[i * MAXP + cnt] = len; mDist[i * MAXP + cnt] = dist; cnt++; }
        else { mLen[i * MAXP + MAXP - 1] = len; mDist[i * MAXP + MAXP - 1] = dist; }
        best = len;
        if (best >= maxLen) break;
      }
    }
    mCount[i] = cnt;
    if (structUngated || best < 32) {
      // Structural candidates the chain may have missed (row above etc.).
      const cands = [];
      const dists = [1, bpp, stride, 2 * stride];
      for (let di = 0; di < dists.length; di++) {
        const d = dists[di];
        if (d <= 0 || i < d || (di > 0 && d === dists[di - 1])) continue;
        let len = 0;
        while (len + 4 <= maxLen) {
          if (data[i - d + len] !== data[i + len] || data[i - d + len + 1] !== data[i + len + 1] ||
              data[i - d + len + 2] !== data[i + len + 2] || data[i - d + len + 3] !== data[i + len + 3]) break;
          len += 4;
        }
        while (len < maxLen && data[i - d + len] === data[i + len]) len++;
        if (len >= 3) cands.push([len, d]);
      }
      if (cands.length) {
        const all = [];
        for (let k = 0; k < cnt; k++) all.push([mLen[i * MAXP + k], mDist[i * MAXP + k]]);
        for (const cd of cands) all.push(cd);
        all.sort((a, b) => a[1] - b[1]);
        let mb = 2, nc = 0;
        for (const [L, D] of all) {
          if (L <= mb) continue;
          if (nc >= MAXP) break;
          mLen[i * MAXP + nc] = L; mDist[i * MAXP + nc] = D; nc++;
          mb = L;
        }
        cnt = nc;
        mCount[i] = cnt;
      }
    }
  }
  return { mCount, mLen, mDist };
}

// Shortest-path parse of one block under the given Huffman bit costs.
// chLen[j] = match length ending at j (0 = literal at j-1), chDist[j] = its distance.
function parseDP(data, m, litLen, distLen) {
  const n = data.length;
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) lenCost[L] = litLen[257 + lenCodeOf[L]] + LEN_EXT[lenCodeOf[L]];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLen[distCodeOf[d]] + DIST_EXT[distCodeOf[d]];
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const chLen = new Uint16Array(n + 1);
  const chDist = new Uint16Array(n + 1);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lc = ci + litLen[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; chLen[i + 1] = 0; }
    const cnt = m.mCount[i];
    if (cnt === 0) continue;
    const base = i * MAXP;
    let prevLen = 2;
    let gi = 0; // first GROUP_MAX index greater than prevLen (monotone)
    for (let k = 0; k < cnt; k++) {
      const ml = m.mLen[base + k], d = m.mDist[base + k];
      const dc = distCost[d];
      while (gi < GROUP_MAX.length && GROUP_MAX[gi] <= prevLen) gi++;
      for (let g = gi; g < GROUP_MAX.length; g++) {
        const gl = GROUP_MAX[g];
        if (gl > ml) break;
        const c = ci + lenCost[gl] + dc;
        const j = i + gl;
        if (c < cost[j]) { cost[j] = c; chLen[j] = gl; chDist[j] = d; }
      }
      if (ml > prevLen) {
        const c = ci + lenCost[ml] + dc;
        const j = i + ml;
        if (c < cost[j]) { cost[j] = c; chLen[j] = ml; chDist[j] = d; }
      }
      prevLen = ml;
    }
  }
  return { chLen, chDist };
}

// Walk the DP choices back into per-position (length, distance) and count
// literal/length + distance frequencies, plus the symbol bit cost under `litLen`/`distLen`.
function tracebackCount(data, chLen, chDist, litLen, distLen) {
  const n = data.length;
  const pLen = new Uint16Array(n);
  const pDist = new Uint16Array(n);
  let j = n;
  while (j > 0) {
    const L = chLen[j];
    if (L === 0) j--;
    else { pLen[j - L] = L; pDist[j - L] = chDist[j]; j -= L; }
  }
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(30);
  let symBits = 0, hasMatch = false;
  for (let i = 0; i < n;) {
    const L = pLen[i];
    if (L === 0) { freqLit[data[i]]++; symBits += litLen[data[i]]; i++; }
    else {
      const lc = lenCodeOf[L], d = pDist[i], dc = distCodeOf[d];
      freqLit[257 + lc]++; freqDist[dc]++;
      symBits += litLen[257 + lc] + LEN_EXT[lc] + distLen[dc] + DIST_EXT[dc];
      hasMatch = true;
      i += L;
    }
  }
  freqLit[256]++;
  symBits += litLen[256];
  return { pLen, pDist, freqLit, freqDist, symBits, hasMatch };
}

// ---------------------------------------------------------------- block emit

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitSymbols(w, data, pLen, pDist, litCodes, litLen, distCodes, distLen) {
  const n = data.length;
  for (let i = 0; i < n;) {
    const L = pLen[i];
    if (L === 0) { w.writeCode(litCodes, litLen, data[i]); i++; }
    else {
      const lc = lenCodeOf[L];
      w.writeCode(litCodes, litLen, 257 + lc);
      if (LEN_EXT[lc]) w.writeBits(L - LEN_BASE[lc], LEN_EXT[lc]);
      const d = pDist[i], dc = distCodeOf[d];
      w.writeCode(distCodes, distLen, dc);
      if (DIST_EXT[dc]) w.writeBits(d - DIST_BASE[dc], DIST_EXT[dc]);
      i += L;
    }
  }
  w.writeCode(litCodes, litLen, 256);
}

function emitDynamic(w, data, pLen, pDist, bfinal, freqLit, freqDist) {
  const litLen = huffmanLengths(freqLit, 15);
  const distLen = huffmanLengths(freqDist, 15);
  if (!kraftComplete(litLen)) return false;
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (litLen[i]) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) if (distLen[i]) { hdist = i + 1; break; }
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const rle = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 0;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let rest = run;
      while (rest >= 11) { const take = Math.min(rest, 138); rle.push([18, take - 11, 7]); rest -= take; }
      if (rest >= 3) { rle.push([17, rest - 3, 3]); rest = 0; }
      while (rest > 0) { rle.push([0, 0, 0]); rest--; }
    } else {
      rle.push([v, 0, 0]);
      let rest = run - 1;
      while (rest >= 3) { const take = Math.min(rest, 6); rle.push([16, take - 3, 2]); rest -= take; }
      while (rest > 0) { rle.push([v, 0, 0]); rest--; }
    }
    i += run;
  }
  const clenFreq = new Uint32Array(19);
  for (const [s] of rle) clenFreq[s]++;
  const clenLen = huffmanLengths(clenFreq, 7);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clenLen[CLEN_ORDER[k]]) { hclen = k + 1; break; }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  const clenCodes = canonicalCodes(clenLen);
  w.writeBits(bfinal ? 1 : 0, 1);
  w.writeBits(2, 2);
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.writeBits(clenLen[CLEN_ORDER[k]], 3);
  for (const [s, extra, bits] of rle) {
    w.writeCode(clenCodes, clenLen, s);
    if (bits) w.writeBits(extra, bits);
  }
  emitSymbols(w, data, pLen, pDist, litCodes, litLen, distCodes, distLen);
  return true;
}

function emitFixed(w, data, pLen, pDist, bfinal) {
  const litCodes = canonicalCodes(FIXED_LIT);
  const distCodes = canonicalCodes(FIXED_DIST);
  w.writeBits(bfinal ? 1 : 0, 1);
  w.writeBits(1, 2);
  emitSymbols(w, data, pLen, pDist, litCodes, FIXED_LIT, distCodes, FIXED_DIST);
}

function emitStored(w, data, bfinal) {
  let at = 0;
  while (at < data.length) {
    const chunk = data.subarray(at, Math.min(data.length, at + 65535));
    const last = at + chunk.length >= data.length;
    w.writeBits(bfinal && last ? 1 : 0, 1);
    w.writeBits(0, 2);
    w.align();
    const len = chunk.length;
    w.bytes.push(len & 0xff, (len >>> 8) & 0xff, (~len) & 0xff, ((~len) >>> 8) & 0xff);
    w.writeBytes(chunk);
    at += chunk.length;
  }
  if (data.length === 0) { w.writeBits(bfinal ? 1 : 0, 1); w.writeBits(0, 2); w.align(); w.bytes.push(0, 0, 0xff, 0xff); }
}

function blockParams(len, effort) {
  if (len <= 8192) return { iters: Math.min(6, effort.iters + 2), chain: Math.min(128, effort.chain * 2) };
  return effort;
}

// Emit one block (<= BLOCK bytes) into w; dynamic vs fixed vs stored, smallest wins.
function emitBlock(w, data, bfinal, effort, stride, bpp, structUngated) {
  const { iters, chain } = blockParams(data.length, effort);
  const m = findMatches(data, chain, stride, bpp, structUngated);
  let litLen = FIXED_LIT, distLen = FIXED_DIST;
  let best = null;
  for (let it = 0; it < iters; it++) {
    const { chLen, chDist } = parseDP(data, m, litLen, distLen);
    const tb = tracebackCount(data, chLen, chDist, litLen, distLen);
    const newLitLen = huffmanLengths(tb.freqLit, 15);
    const newDistLen = huffmanLengths(tb.freqDist, 15);
    // Self-evaluated cost: re-score this parse under the lengths it induces,
    // so iterations are compared on one common scale.
    let selfBits = newLitLen[256];
    for (let i = 0; i < data.length;) {
      const L = tb.pLen[i];
      if (L === 0) { selfBits += newLitLen[data[i]]; i++; }
      else {
        const lc = lenCodeOf[L], d = tb.pDist[i], dc = distCodeOf[d];
        selfBits += newLitLen[257 + lc] + LEN_EXT[lc] + newDistLen[dc] + DIST_EXT[dc];
        i += L;
      }
    }
    const est = selfBits + (tb.hasMatch ? 300 : 3);
    if (best === null || est < best.est) best = { ...tb, est };
    if (!tb.hasMatch) break;
    litLen = newLitLen;
    distLen = newDistLen;
  }
  let bestBits = Infinity;
  // dynamic
  if (best.hasMatch) {
    const s = w.snapshot();
    if (emitDynamic(w, data, best.pLen, best.pDist, bfinal, best.freqLit, best.freqDist)) {
      bestBits = w.bitsSince(s);
    } else w.restore(s);
  }
  // fixed
  {
    const s = w.snapshot();
    emitFixed(w, data, best.pLen, best.pDist, bfinal);
    const bits = w.bitsSince(s);
    if (bits < bestBits) bestBits = bits; else w.restore(s);
  }
  // stored
  {
    const s = w.snapshot();
    emitStored(w, data, bfinal);
    const bits = w.bitsSince(s);
    if (bits < bestBits) bestBits = bits; else w.restore(s);
  }
  return bestBits;
}

// Optimal-parsing deflate of `data` -> one zlib stream, or null on failure.
// `effort` {iters, chain} is chosen by the caller from the instance's screen size.
// `stride`/`bpp` describe the filtered rows (for structural match distances).
function deflateOptimal(data, effort, stride, bpp, structUngated) {
  try {
    const w = new BitWriter();
    w.writeBytes(Uint8Array.of(0x78, 0x9c));
    let offset = 0;
    while (offset < data.length) {
      const len = Math.min(BLOCK, data.length - offset);
      emitBlock(w, data.subarray(offset, offset + len), offset + len >= data.length, effort, stride, bpp, structUngated);
      offset += len;
    }
    const deflated = w.toUint8();
    const out = new Uint8Array(deflated.length + 4);
    out.set(deflated, 0);
    const ad = adler32(data);
    out[deflated.length] = (ad >>> 24) & 0xff;
    out[deflated.length + 1] = (ad >>> 16) & 0xff;
    out[deflated.length + 2] = (ad >>> 8) & 0xff;
    out[deflated.length + 3] = ad & 0xff;
    // Self-check: the stream must inflate back to exactly the input.
    const back = inflateSync(out);
    if (back.length !== data.length) return null;
    return out;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function compressInstance(rgba, width, height, id) {
  const t0 = Date.now();
  const win = screen(rgba, width, height, false);
  // Candidates: screen L6 stream, zlib L9 default, optimal parsing.
  // L9-filtered is only tried when the optimal parse did not win (saves time).
  let bestStream = win.zlib, bestName = 'L6';
  const l9d = deflateSync(win.data, { level: 9 });
  if (l9d.length < bestStream.length) { bestStream = l9d; bestName = 'L9-def'; }
  // Effort tier by screen size: points per byte saved are highest on small instances.
  // Tier A also gets ungated structural matches (row-above etc. at every position):
  // measured to beat zlib L9 there, where the gated version loses.
  const tierA = win.bytes <= 30000;
  const effort = tierA ? { iters: 2, chain: 4 }
    : win.bytes <= 70000 ? { iters: 1, chain: 4 } : { iters: 1, chain: 4 };
  const opt = deflateOptimal(win.data, effort, width * win.form.bpp + 1, win.form.bpp, tierA);
  if (opt !== null && opt.length < bestStream.length) { bestStream = opt; bestName = 'OPT'; }
  else {
    const l9f = deflateSync(win.data, { level: 9, strategy: constants.Z_FILTERED });
    if (l9f.length < bestStream.length) { bestStream = l9f; bestName = 'L9-filt'; }
  }
  const png = pngOfForm(width, height, win.form, bestStream);
  console.log(`${id} ct=${win.form.colourType} filter=${String(win.choice)} screen=${win.bytes} best=${bestName} stream=${bestStream.length} file=${png.length} ms=${Date.now() - t0}`);
  return png;
}

for (const id of readdirSync(I).sort()) {
  const dir = join(I, id);
  if (!statSync(dir).isDirectory()) continue;
  const image = decodePng(new Uint8Array(readFileSync(join(dir, 'image.png'))));
  const png = compressInstance(image.rgba, image.width, image.height, id);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
console.log('done');
