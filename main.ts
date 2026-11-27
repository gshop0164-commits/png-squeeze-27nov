// png-squeeze: lossless PNG re-encoder for 1280x720 screenshots.
// Pipeline (all written here, Node built-ins only):
//   decode the stored RGBA PNG -> analyse colours -> try colour forms
//   (palette by count / by luminance, grey, grey+alpha, RGB, RGBA, tRNS key)
//   -> per form try filter choices (fixed 0/1/2/4, min-sum, fewest-pairs)
//   -> screen each candidate with zlib level 6, then re-encode the winner
//   with a zopfli-style optimal-parsing deflate (lazy matching, two passes
//   with dynamic Huffman costs, dynamic-Huffman blocks) and with zlib
//   level 9, keeping the smallest file.
// Deterministic: no clock, no randomness, no environment reads.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------- CRC-32 / PNG chunk writing ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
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
  d[8] = 8; d[9] = colourType;
  return d;
}

// ---------- PNG decoding (only what the stored input needs) ----------
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  const idat = [];
  let width = 0, height = 0, colourType = 6;
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0); height = dv.getUint32(4); colourType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (colourType !== 6) throw new Error('input is not RGBA');
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    if (f === 0) { out.set(row); }
    else if (f === 1) {
      for (let i = 0; i < stride; i++) out[i] = (row[i] + (i >= 4 ? out[i - 4] : 0)) & 0xff;
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) out[i] = (row[i] + prev[i]) & 0xff;
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) out[i] = (row[i] + (((i >= 4 ? out[i - 4] : 0) + prev[i]) >> 1)) & 0xff;
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? out[i - 4] : 0, b = prev[i], c = i >= 4 ? prev[i - 4] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        out[i] = (row[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
    }
    prev = out.slice();
  }
  return { width, height, rgba };
}

// ---------- analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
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
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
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

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'] });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: [0, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------- filtering (branches hoisted out of the inner loops) ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < bpp; i++) out[i] = cur[i];
    for (let i = bpp; i < n; i++) out[i] = cur[i] - cur[i - bpp];
    return;
  }
  if (prev === null) {
    if (type === 2) { out.set(cur); return; }
    if (type === 3) {
      for (let i = 0; i < bpp; i++) out[i] = cur[i];
      for (let i = bpp; i < n; i++) out[i] = cur[i] - (cur[i - bpp] >> 1);
      return;
    }
    // paeth, no row above: predictor is the left pixel
    for (let i = 0; i < bpp; i++) out[i] = cur[i];
    for (let i = bpp; i < n; i++) out[i] = cur[i] - cur[i - bpp];
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < bpp; i++) out[i] = cur[i] - (prev[i] >> 1);
    for (let i = bpp; i < n; i++) out[i] = cur[i] - ((cur[i - bpp] + prev[i]) >> 1);
    return;
  }
  for (let i = 0; i < bpp; i++) out[i] = cur[i] - prev[i];
  for (let i = bpp; i < n; i++) {
    const a = cur[i - bpp], b = prev[i], c = prev[i - bpp];
    const p = a + b - c;
    const pa = p > a ? p - a : a - p, pb = p > b ? p - b : b - p, pc = p > c ? p - c : c - p;
    out[i] = cur[i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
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
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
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
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- optimal-parsing deflate (zopfli-style, written here) ----------
// DEFLATE tables.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_BOUNDS = LEN_BASE;
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}
// Fixed Huffman costs (bits), as in the DEFLATE spec.
const FIXED_LIT_LEN = new Float64Array(288);
const FIXED_DIST_LEN = new Float64Array(32);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
for (let i = 0; i < 32; i++) FIXED_DIST_LEN[i] = 5;

// Huffman code lengths from frequencies, capped at maxBits: build the tree,
// then apply zlib's gen_bitlen overflow redistribution and reassign lengths
// by decreasing frequency (deterministic: ties by symbol).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) count++;
  if (count === 0) return len;
  if (count === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { len[i] = 1; break; }
    return len;
  }
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) push({ f: freq[i], sym: i, left: null, right: null });
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ f: a.f + b.f, sym: -1, left: a, right: b });
  }
  const walk = (node, depth) => {
    if (node.sym >= 0) { len[node.sym] = depth; return; }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(heap[0], 0);
  // Lengths as a multiset, fixed to a complete code (Kraft sum exactly 1)
  // with every length <= maxBits, by integer arithmetic in units of 2^-maxBits.
  const target = 1 << maxBits;
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < n; i++) {
    if (len[i] === 0) continue;
    blCount[Math.min(len[i], maxBits)]++;
  }
  let kraft = 0;
  for (let b = 1; b <= maxBits; b++) kraft += blCount[b] * (1 << (maxBits - b));
  // Too much code space: lengthen the deepest lengthen-able leaves.
  while (kraft > target) {
    let d = maxBits - 1;
    while (blCount[d] === 0) d--;
    blCount[d]--;
    blCount[d + 1]++;
    kraft -= 1 << (maxBits - d - 1);
  }
  // Too little code space: shorten the deepest leaves until complete.
  while (kraft < target) {
    let d = maxBits;
    while (blCount[d] === 0) d--;
    blCount[d]--;
    blCount[d - 1]++;
    kraft += 1 << (maxBits - d);
  }
  // Reassign: most frequent symbols get the shortest lengths.
  {
    const syms = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
    syms.sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let i = 0; i < n; i++) len[i] = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let j = 0; j < blCount[bits]; j++) len[syms[k++]] = bits;
    }
  }
  return len;
}
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  let code = 0;
  const next = new Uint32Array(16);
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) {
    if (lengths[i] > 0) codes[i] = next[lengths[i]]++;
  }
  return codes;
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// Bit writer (LSB-first, as DEFLATE wants).
class BitWriter {
  constructor() { this.bytes = []; this.bitBuf = 0; this.bitLen = 0; }
  write(code, len) {
    this.bitBuf |= code << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }
  writeReversed(code, len) { this.write(reverseBits(code, len), len); }
  finish() {
    if (this.bitLen > 0) { this.bytes.push(this.bitBuf & 0xff); this.bitBuf = 0; this.bitLen = 0; }
    return new Uint8Array(this.bytes);
  }
}

// Lazy matching with hash chains. Returns tokens: [literal] or [length, distance]
// encoded as {lit} / {len, dist} in two parallel arrays.
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
function hash3(d, i) {
  return ((Math.imul(((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]), 2654435761) >>> 17) & HASH_MASK);
}
function longestMatch(d, pos, head, prev, maxChain, goodLen, maxLen, startLen = 2, startDist = 0, w32 = null) {
  const limit = pos > 32768 ? pos - 32768 : 0;
  let bestLen = startLen, bestDist = startDist;
  let nearLen = 0, nearDist = 0;
  let cur = head[hash3(d, pos)];
  let chain = 0;
  const end = Math.min(pos + maxLen, d.length);
  while (cur >= limit && cur < pos && chain < maxChain) {
    chain++;
    let len = 0;
    // Skip quickly on the byte that usually differs (pos + bestLen): a
    // candidate must match there to beat the best length so far.
    if (d[cur + bestLen] === d[pos + bestLen] || bestLen === 2) {
      if (w32 !== null && (cur & 3) === (pos & 3)) {
        // Compare 4 bytes at a time. The words start r bytes before cur/pos
        // (r = the shared alignment), so k matching words mean 4k - r bytes
        // from cur/pos; the tail is finished byte by byte.
        const r = cur & 3;
        const c4 = cur >> 2, p4 = pos >> 2;
        const maxK = Math.min(w32.length - c4, w32.length - p4, (((end - pos) + r + 3) >> 2));
        let k = 0;
        while (k < maxK && w32[c4 + k] === w32[p4 + k]) k++;
        len = k * 4 - r;
        if (len < 0) len = 0;
        if (len > end - pos) len = end - pos;
      }
      while (pos + len < end && d[cur + len] === d[pos + len]) len++;
    }
    if (len > bestLen) {
      bestLen = len; bestDist = pos - cur;
      if (len >= goodLen) break;
    }
    if (pos - cur <= 64 && len > nearLen) { nearLen = len; nearDist = pos - cur; }
    cur = prev[cur & 32767];
  }
  return { len: bestLen, dist: bestDist, nearLen, nearDist };
}
function insertHash(d, pos, head, prev) {
  const h = hash3(d, pos);
  prev[pos & 32767] = head[h];
  head[h] = pos;
}

// Frequencies of a token stream.
function tokenFreqs(tok) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (let i = 0; i < tok.lits.length; i++) {
    if (tok.lens[i] === 0) litFreq[tok.lits[i]]++;
    else {
      litFreq[257 + lenCode(tok.lens[i])]++;
      distFreq[distCode(tok.dists[i])]++;
    }
  }
  litFreq[256] = 1; // end of block
  return { litFreq, distFreq };
}

// Encode one dynamic-Huffman block of tokens [from, to); isFinal selects BFINAL.
function encodeBlock(w, tok, from, to, litLen, distLen) {
  encodeBlockImpl(w, tok, from, to, litLen, distLen, true);
}
function encodeBlockNonFinal(w, tok, from, to, litLen, distLen) {
  encodeBlockImpl(w, tok, from, to, litLen, distLen, false);
}
// zlib wrapper: 2-byte header (0x78 0x9c), deflate stream, adler32.
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function wrapZlib(deflated, raw) {
  const out = new Uint8Array(deflated.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflated, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler32(raw));
  return out;
}

// Longest match (length, distance) at every position, via the same hash
// chains as the lazy matcher. lens[i] = 0 where no match of length >= 3 starts.
function computeMatches(d) {
  const n = d.length;
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  const nearLens = new Uint16Array(n);
  const nearDists = new Uint16Array(n);
  const w32 = new Uint32Array(d.buffer, d.byteOffset, d.length >> 2);

  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(32768).fill(-1);
  for (let pos = 0; pos + 3 <= n; pos++) {
    let len = 0, dist = 0;
    // Continue the previous position's match for free: its first len-1 bytes
    // are already known to match at the same distance, then extend it.
    if (pos > 0 && lens[pos - 1] > 1) {
      len = lens[pos - 1] - 1;
      dist = dists[pos - 1];
      while (len < 258 && pos + len < n && d[pos + len] === d[pos - dist + len]) len++;
    }
    // A chain search when the continuation is short, pruned by it: a
    // candidate must beat the continuation to be considered.
    if (len < 128) {
      const m = longestMatch(d, pos, head, prev, 256, 258, 258, len, dist, w32);
      if (m.len > len) { len = m.len; dist = m.dist; }
      if (m.nearLen >= 3) { nearLens[pos] = m.nearLen; nearDists[pos] = m.nearDist; }
    }
    if (len >= 3) { lens[pos] = len; dists[pos] = dist; }
    insertHash(d, pos, head, prev);
  }
  return { lens, dists, nearLens, nearDists };
}

// Shortest-path parse of `d` given per-symbol bit costs: at each position the
// choice is a literal or the longest match starting there. Returns tokens.
function dpParse(d, lens, dists, litCost, distCost, nearLens = null, nearDists = null) {
  const n = d.length;
  const lenBits = new Float64Array(259);
  for (let L = 3; L <= 258; L++) {
    const c = lenCode(L);
    lenBits[L] = litCost[257 + c] + LEN_EXTRA[c];
  }
  const distBits = new Float64Array(32769);
  for (let D = 1; D <= 32768; D++) {
    const c = distCode(D);
    distBits[D] = distCost[c] + DIST_EXTRA[c];
  }
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lit = ci + litCost[d[i]];
    if (lit < cost[i + 1]) { cost[i + 1] = lit; choiceLen[i + 1] = 0; }
    const L = lens[i];
    if (nearLens !== null && nearLens[i] >= 3 && nearLens[i] !== L) {
      const nl = nearLens[i];
      const mc = ci + lenBits[nl] + distBits[nearDists[i]];
      const j = i + nl;
      if (mc < cost[j]) { cost[j] = mc; choiceLen[j] = nl; choiceDist[j] = nearDists[i]; }
    }
    if (L >= 3) {
      // Every length-code boundary up to L, plus L itself: a shorter match
      // can be cheaper overall when it lands on a better next position.
      const db = distBits[dists[i]];
      for (let k = 0; k < LEN_BOUNDS.length; k++) {
        const l = LEN_BOUNDS[k];
        if (l > L) break;
        const mc = ci + lenBits[l] + db;
        const j = i + l;
        if (mc < cost[j]) { cost[j] = mc; choiceLen[j] = l; choiceDist[j] = dists[i]; }
      }
      if (L !== LEN_BOUNDS[LEN_BOUNDS.length - 1] && !LEN_BOUNDS.includes(L)) {
        const mc = ci + lenBits[L] + db;
        const j = i + L;
        if (mc < cost[j]) { cost[j] = mc; choiceLen[j] = L; choiceDist[j] = dists[i]; }
      }
    }
  }
  // Backtrack.
  const lits = [], lensOut = [], distsOut = [];
  let j = n;
  while (j > 0) {
    const L = choiceLen[j];
    if (L === 0) { lits.push(d[j - 1]); lensOut.push(0); distsOut.push(0); j--; }
    else { lits.push(-1); lensOut.push(L); distsOut.push(choiceDist[j]); j -= L; }
  }
  lits.reverse(); lensOut.reverse(); distsOut.reverse();
  return { lits, lens: lensOut, dists: distsOut };
}

// Encode a token stream as one zlib stream (dynamic-Huffman blocks).
function encodeTokens(tok, raw) {
  const w = new BitWriter();
  const BLOCK = 120000;
  for (let from = 0; from < tok.lits.length; from += BLOCK) {
    const to = Math.min(tok.lits.length, from + BLOCK);
    const sub = { lits: tok.lits.slice(from, to), lens: tok.lens.slice(from, to), dists: tok.dists.slice(from, to) };
    const f = tokenFreqs(sub);
    const ll = huffmanLengths(f.litFreq, 15);
    const dl = huffmanLengths(f.distFreq, 15);
    if (to >= tok.lits.length) encodeBlock(w, tok, from, to, ll, dl);
    else encodeBlockNonFinal(w, tok, from, to, ll, dl);
  }
  return wrapZlib(w.finish(), raw);
}

// Full optimal-parsing deflate of `raw`; returns a zlib stream (Uint8Array).
// Matches are computed once; the parse runs twice, first with fixed Huffman
// costs, then with the dynamic costs of the first parse's tokens.
function optimalDeflate(raw) {
  const { lens, dists, nearLens, nearDists } = computeMatches(raw);
  let tok = dpParse(raw, lens, dists, FIXED_LIT_LEN, FIXED_DIST_LEN, nearLens, nearDists);
  const f1 = tokenFreqs(tok);
  const ll = huffmanLengths(f1.litFreq, 15);
  const dl = huffmanLengths(f1.distFreq, 15);
  const lc = new Float64Array(288), dc = new Float64Array(32);
  for (let i = 0; i < 288; i++) lc[i] = ll[i] || 15;
  for (let i = 0; i < 32; i++) dc[i] = dl[i] || 15;
  const tok2 = dpParse(raw, lens, dists, lc, dc, nearLens, nearDists);
  const a = encodeTokens(tok, raw);
  const b = encodeTokens(tok2, raw);
  return a.length <= b.length ? a : b;
}

function encodeBlockImpl(w, tok, from, to, litLen, distLen, isFinal) {
  // A block with no matches still needs one usable distance code.
  if (!distLen.some((l) => l > 0)) distLen = Uint8Array.of(1);
  const litCode = canonicalCodes(litLen);
  const distCodeArr = canonicalCodes(distLen);
  let litMax = 288, distMax = 32;
  while (litMax > 0 && litLen[litMax - 1] === 0) litMax--;
  while (distMax > 0 && distLen[distMax - 1] === 0) distMax--;
  if (litMax < 1) litMax = 1;
  if (distMax < 1) distMax = 1;
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const seq = [];
  for (let i = 0; i < litMax; i++) seq.push(litLen[i]);
  for (let i = 0; i < distMax; i++) seq.push(distLen[i]);
  const cl2 = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); cl2.push([18, 7, take - 11]); r -= take; }
      if (r >= 3) { cl2.push([17, 3, r - 3]); r = 0; }
      while (r > 0) { cl2.push([0, 0, 0]); r--; }
    } else {
      cl2.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); cl2.push([16, 2, take - 3]); r -= take; }
      while (r > 0) { cl2.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of cl2) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[order[hclen - 1]] === 0) hclen--;
  w.write(isFinal ? 1 : 0, 1);
  w.write(2, 2);
  w.write(litMax - 257, 5);
  w.write(distMax - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[order[k]], 3);
  for (const [s, eb, ev] of cl2) {
    w.writeReversed(clCode[s], clLen[s]);
    if (eb > 0) w.write(ev, eb);
  }
  for (let k = from; k < to; k++) {
    if (tok.lens[k] === 0) {
      const sym = tok.lits[k];
      w.writeReversed(litCode[sym], litLen[sym]);
    } else {
      const lc = lenCode(tok.lens[k]);
      const dc = distCode(tok.dists[k]);
      w.writeReversed(litCode[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc]) w.write(tok.lens[k] - LEN_BASE[lc], LEN_EXTRA[lc]);
      w.writeReversed(distCodeArr[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) w.write(tok.dists[k] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeReversed(litCode[256], litLen[256]);
}

// ---------- screening + final encode ----------
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function encodeOne(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  // Re-encode the winner as well as possible.
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  const z9f = deflateSync(best.data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
  let zlib = z9.length <= z9f.length ? z9 : z9f;
  const opt = optimalDeflate(best.data);
  if (opt.length < zlib.length) zlib = opt;
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = encodeOne(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
  console.error(`${id}: ${png.length} bytes`);
}
