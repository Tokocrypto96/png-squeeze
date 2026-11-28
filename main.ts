// png-squeeze: lossless PNG recompressor for 1280x720 screenshots.
// Own implementation:
//  - decode (inflate + unfilter) to RGBA;
//  - colour-type reduction (palette / grey / grey+alpha / RGB / RGBA, exact);
//  - per-row filter search: one pass computes all five filters per row and
//    keeps them; the four strategies (fixed None/Up/Paeth, min-sum) are
//    assembled by copying and ranked by zlib level 6 size;
//  - the winner is encoded with zlib level 9 at memLevels 4/5/6 (plus the
//    filtered strategy for large RGB), and — only for a winning RGB
//    candidate zlib already squeezes below 2% — a lazy-matching LZ77
//    tokenizer (hash chains) with a hand-written dynamic-Huffman DEFLATE
//    encoder; the smaller of the two is written.
// Deterministic: no clock, no environment variation, no reads outside
// /input and /bot. Node 22, standard library only.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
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
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG writer ----------
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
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
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decoder ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
const CHANS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const start = at;
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') header = { w: view.getUint32(start + 8), h: view.getUint32(start + 12), ct: data[9] };
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { w, h, ct } = header;
  const bpp = CHANS[ct];
  const stride = w * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = w * h;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, w, h };
}

// ---------- Filters ----------
// Filter one row of `cur` (bpp bytes per pixel) with filter `type` into `out`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
// One pass over the image: compute all five filtered rows, keep them in
// `all` (5 buffers), accumulate per-filter byte histograms, and record the
// min-sum choice per row. Returns { all, hist, minsum }.
function filterPass(samples, width, height, bpp) {
  const stride = width * bpp;
  const all = [];
  for (let t = 0; t < 5; t++) all.push(new Uint8Array(height * stride));
  const hist = [];
  for (let t = 0; t < 5; t++) hist.push(new Float64Array(256));
  const minsum = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity;
    let bt = 0;
    for (let t = 0; t < 5; t++) {
      const out = all[t].subarray(y * stride, (y + 1) * stride);
      filterRow(t, cur, prev, bpp, out);
      const h = hist[t];
      let s = 0;
      for (let i = 0; i < stride; i++) {
        const v = out[i];
        h[v]++;
        s += v < 128 ? v : 256 - v;
      }
      if (s < best) { best = s; bt = t; }
    }
    minsum[y] = bt;
  }
  return { all, hist, minsum, stride };
}
// Assemble a filtered raw stream from `fp` using per-row filter choices
// given by `choose(y)` (0..4).
function assembleRaw(fp, height, choose) {
  const raw = new Uint8Array(height * (fp.stride + 1));
  for (let y = 0; y < height; y++) {
    const t = choose(y);
    raw[y * (fp.stride + 1)] = t;
    raw.set(fp.all[t].subarray(y * fp.stride, (y + 1) * fp.stride), y * (fp.stride + 1) + 1);
  }
  return raw;
}
// Pick the best filter strategy for a candidate by zlib level 6 size.
// Returns the winning filtered raw stream. Only four strategies are
// tried: on the practice set the winner was always fixed None (0), Up (2)
// or Paeth (4), or min-sum — fixed Sub (1) and Average (3) never won in
// 13/13 candidates, and min-sum can still pick a Sub/Average row.
function bestFiltered(samples, width, height, bpp) {
  const fp = filterPass(samples, width, height, bpp);
  const strategies = [];
  for (const t of [0, 2, 4]) strategies.push(((tt) => () => tt)(t));
  strategies.push((y) => fp.minsum[y]);
  let bestRaw = null;
  let bestSize = Infinity;
  for (const choose of strategies) {
    const raw = assembleRaw(fp, height, choose);
    const z = deflateSync(raw, { level: 6, memLevel: 9 });
    if (z.length < bestSize) { bestSize = z.length; bestRaw = raw; }
  }
  return bestRaw;
}

// ---------- Colour-type reduction ----------
function candidates(rgba, w, h) {
  const n = w * h;
  const out = [];
  let grey = true;
  let alphaAll255 = true;
  const alphaVals = new Set();
  const colourCount = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) alphaAll255 = false;
    alphaVals.add(a);
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    const e = colourCount.get(key);
    if (e === undefined) colourCount.set(key, { count: 1, first: i });
    else e.count++;
  }

  if (colourCount.size <= 256) {
    const entries = [...colourCount.entries()].map(([key, v]) => ({ key, ...v }));
    entries.sort((x, y) => y.count - x.count || x.first - y.first);
    const idx = new Map();
    const plte = new Uint8Array(entries.length * 3);
    const trns = new Uint8Array(entries.length);
    entries.forEach((e, k) => {
      idx.set(e.key, k);
      plte[k * 3] = (e.key >>> 24) & 0xff;
      plte[k * 3 + 1] = (e.key >>> 16) & 0xff;
      plte[k * 3 + 2] = (e.key >>> 8) & 0xff;
      trns[k] = e.key & 0xff;
    });
    let tlen = entries.length;
    while (tlen > 0 && trns[tlen - 1] === 255) tlen--;
    const samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      samples[i] = idx.get(key);
    }
    out.push({ ct: 3, samples, bpp: 1, plte, trns: tlen > 0 ? trns.subarray(0, tlen) : null });
  }

  if (grey) {
    const greySamples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) greySamples[i] = rgba[d];
    if (alphaAll255) {
      out.push({ ct: 0, samples: greySamples, bpp: 1, plte: null, trns: null });
    } else if (alphaVals.size === 2 && alphaVals.has(0) && alphaVals.has(255)) {
      let transGrey = -1;
      let ok = true;
      for (let i = 0, d = 0; i < n && ok; i++, d += 4) {
        if (rgba[d + 3] === 0) {
          if (transGrey === -1) transGrey = rgba[d];
          else if (rgba[d] !== transGrey) ok = false;
        }
      }
      if (ok && transGrey >= 0) {
        out.push({ ct: 0, samples: greySamples, bpp: 1, plte: null, trns: new Uint8Array([0, transGrey]) });
      }
    }
    const ga = new Uint8Array(n * 2);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      ga[s] = rgba[d];
      ga[s + 1] = rgba[d + 3];
    }
    out.push({ ct: 4, samples: ga, bpp: 2, plte: null, trns: null });
  } else if (alphaAll255) {
    const rgb = new Uint8Array(n * 3);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgb[s] = rgba[d]; rgb[s + 1] = rgba[d + 1]; rgb[s + 2] = rgba[d + 2];
    }
    out.push({ ct: 2, samples: rgb, bpp: 3, plte: null, trns: null });
  } else if (alphaVals.size === 2 && alphaVals.has(0) && alphaVals.has(255)) {
    let transKey = -1;
    let ok = true;
    for (let i = 0, d = 0; i < n && ok; i++, d += 4) {
      if (rgba[d + 3] === 0) {
        const k = (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (transKey === -1) transKey = k;
        else if (k !== transKey) ok = false;
      }
    }
    if (ok && transKey >= 0) {
      const rgb = new Uint8Array(n * 3);
      for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
        rgb[s] = rgba[d]; rgb[s + 1] = rgba[d + 1]; rgb[s + 2] = rgba[d + 2];
      }
      const trns = new Uint8Array(6);
      trns[1] = (transKey >>> 16) & 0xff;
      trns[3] = (transKey >>> 8) & 0xff;
      trns[5] = transKey & 0xff;
      out.push({ ct: 2, samples: rgb, bpp: 3, plte: null, trns });
    }
  }

  out.push({ ct: 6, samples: rgba, bpp: 4, plte: null, trns: null });
  return out;
}
// Drop candidates a cheaper one dominates: RGBA never wins when a reduced
// form exists; grey+alpha never wins when a palette exists.
function pruneCandidates(list) {
  const hasReduced = list.some((c) => c.ct !== 6);
  let r = hasReduced ? list.filter((c) => c.ct !== 6) : list;
  const hasPal = r.some((c) => c.ct === 3);
  if (hasPal) r = r.filter((c) => c.ct !== 4);
  return r;
}

// ---------- DEFLATE: tables ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCodeOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return [lo, len - LEN_BASE[lo]];
}
function distCodeOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return [lo, d - DIST_BASE[lo]];
}

// ---------- Huffman lengths (heap tree; flatten frequencies if too deep) ----------
function huffLengths(freq, maxBits) {
  const n = freq.length;
  const build = (f) => {
    const heap = [];
    const push = (fr, s) => {
      heap.push([fr, s]);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] < heap[i][0] || (heap[p][0] === heap[i][0] && heap[p][1] <= heap[i][1])) break;
        const tmp = heap[p]; heap[p] = heap[i]; heap[i] = tmp;
        i = p;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && (heap[l][0] < heap[m][0] || (heap[l][0] === heap[m][0] && heap[l][1] < heap[m][1]))) m = l;
          if (r < heap.length && (heap[r][0] < heap[m][0] || (heap[r][0] === heap[m][0] && heap[r][1] < heap[m][1]))) m = r;
          if (m === i) break;
          const tmp = heap[m]; heap[m] = heap[i]; heap[i] = tmp;
          i = m;
        }
      }
      return top;
    };
    const len = new Uint8Array(n);
    const nodes = [];
    let nn = 0;
    for (let s = 0; s < n; s++) if (f[s] > 0) { nodes.push({ f: f[s], sym: s, left: -1, right: -1 }); push(f[s], nn++); }
    if (nn === 0) return len;
    if (nn === 1) { len[nodes[heap[0][1]].sym] = 1; return len; }
    while (heap.length > 1) {
      const [f1, i1] = pop(), [f2, i2] = pop();
      nodes.push({ f: f1 + f2, sym: -1, left: i1, right: i2 });
      push(f1 + f2, nn++);
    }
    const root = heap[0][1];
    const stack = [[root, 0]];
    while (stack.length) {
      const [ni, d] = stack.pop();
      const nd = nodes[ni];
      if (nd.sym >= 0) len[nd.sym] = d;
      else { stack.push([nd.left, d + 1]); stack.push([nd.right, d + 1]); }
    }
    return len;
  };
  let add = 0;
  for (;;) {
    const f = add === 0 ? freq : Float64Array.from(freq, (v) => (v > 0 ? v + add : 0));
    const len = build(f);
    let mx = 0;
    for (let s = 0; s < n; s++) if (len[s] > mx) mx = len[s];
    if (mx <= maxBits) return len;
    add = add === 0 ? 1 : add * 2;
  }
}
function canonCodes(len) {
  const n = len.length;
  const codes = new Int32Array(n);
  const blCount = new Int32Array(16);
  for (let s = 0; s < n; s++) blCount[len[s]]++;
  blCount[0] = 0;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let s = 0; s < n; s++) if (len[s] > 0) codes[s] = next[len[s]]++;
  // Bit-reversed codes: DEFLATE writes a Huffman code most-significant bit
  // first, so emitting the reversed code LSB-first writes the same bits.
  const rev = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    const l = len[s];
    let c = codes[s];
    let r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>= 1; }
    rev[s] = r;
  }
  return { codes, rev };
}

// ---------- Bit writer ----------
class BitW {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  bits(v, count) {
    this.acc |= v << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>= 8; this.nbits -= 8; }
  }
  code(c, len) {
    for (let i = len - 1; i >= 0; i--) this.bits((c >> i) & 1, 1);
  }
  flush() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  result() { return new Uint8Array(this.bytes); }
}

// ---------- Lazy LZ77 tokenizer ----------
function makeMatcher(data) {
  const n = data.length;
  const HEAD = new Int32Array(32768).fill(-1);
  const PREV = new Int32Array(n).fill(-1);
  const buf = new Uint8Array(n + 8);
  buf.set(data);
  const u32 = new Uint32Array(buf.buffer, 0, Math.ceil((n + 8) / 4));
  const get32 = (a) => {
    const i = a >> 2, s = (a & 3) * 8;
    if (s === 0) return u32[i];
    return (u32[i] >>> s) | (u32[i + 1] << (32 - s));
  };
  const matchLen = (a, b, limit) => {
    let l = 0;
    const max = Math.min(limit, n - b);
    while (l + 4 <= max) {
      if (get32(a + l) !== get32(b + l)) break;
      l += 4;
    }
    while (l < max && buf[a + l] === buf[b + l]) l++;
    return l;
  };
  const hashAt = (i) => {
    const x = ((buf[i] * 31 + buf[i + 1]) * 31 + buf[i + 2]) >>> 0;
    return ((x * 2654435761) >>> 17) & 0x7fff;
  };
  const insert = (i) => {
    if (i + 2 < n) {
      const h = hashAt(i);
      PREV[i] = HEAD[h];
      HEAD[h] = i;
    }
  };
  const longest = (i, maxChain) => {
    const h = hashAt(i);
    let bestLen = 0, bestDist = 0;
    let cur = HEAD[h], chain = 0;
    const limit = Math.min(258, n - i);
    let chainMax = maxChain;
    while (cur !== -1 && chain < chainMax) {
      const dist = i - cur;
      if (dist > 32768) break;
      if (buf[cur + 2] === buf[i + 2]) {
        const l = matchLen(cur, i, limit);
        if (l > bestLen) {
          bestLen = l; bestDist = dist;
          if (l >= 258) break;
          if (l >= 32) chainMax = maxChain >> 2;
        }
      }
      cur = PREV[cur];
      chain++;
    }
    return [bestLen, bestDist];
  };
  return { insert, longest, n };
}
// Pass 1: plain lazy (longer match at i+1 wins). Pass 2 (costs given):
// cost-aware lazy using the first pass's Huffman bit lengths.
function tokenize(data, maxChain, costs) {
  const { insert, longest, n } = makeMatcher(data);
  const toks = [];
  let i = 0;
  const litCost = costs ? costs.lit : null;
  const lenCost = costs ? costs.len : null;
  const distCost = costs ? costs.dist : null;
  const matchCost = (len, dist) => {
    const [li] = lenCodeOf(len);
    return lenCost[257 + li] + LEN_EXT[li] + distCost[distCodeOf(dist)[0]];
  };
  while (i < n) {
    if (i + 2 >= n) { toks.push(data[i]); i++; continue; }
    const [len, dist] = longest(i, maxChain);
    if (len >= 3) {
      insert(i);
      // A long match is taken at once: the next position cannot beat it
      // enough to be worth a second hash-chain walk.
      let take = true;
      if (len < 64) {
        const [len2, dist2] = longest(i + 1, maxChain);
        if (costs) {
          // One-step lookahead by true bit cost: taking the match now must
          // beat a literal now plus the match at i+1 (when there is one).
          // Note: the continuation at i+1 must be its match, not a literal:
          // a literal there covers one byte and leaves the run uncovered,
          // which would make deferring look cheap at every position.
          const costNow = matchCost(len, dist);
          const costLater = litCost[data[i]] + (len2 >= 3 ? matchCost(len2, dist2) : litCost[data[i + 1]]);
          take = costNow <= costLater;
        } else if (len2 > len) take = false;
      }
      if (take) {
        toks.push({ len, dist });
        for (let k = 1; k < len; k++) insert(i + k);
        i += len;
      } else {
        toks.push(data[i]);
        i++;
      }
    } else {
      toks.push(data[i]);
      insert(i);
      i++;
    }
  }
  return toks;
}
function tokenStats(toks) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(32);
  for (const t of toks) {
    if (typeof t === 'number') litFreq[t]++;
    else { litFreq[257 + lenCodeOf(t.len)[0]]++; distFreq[distCodeOf(t.dist)[0]]++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

// ---------- Dynamic-Huffman DEFLATE encoder (block-split) ----------
// Encodes `toks` as dynamic-Huffman blocks of at most `blockSize` tokens
// (Infinity: one block). Block splitting adapts the Huffman tables to the
// image's regions; the caller tries a couple of sizes and keeps the best.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function encodeBlocks(toks, blockSize) {
  const blocks = [];
  for (let s = 0; s < toks.length; s += blockSize) blocks.push(toks.slice(s, s + blockSize));
  const w = new BitW();
  blocks.forEach((bt, bi) => {
    const last = bi === blocks.length - 1;
    const { litFreq, distFreq } = tokenStats(bt);
    const litLen = huffLengths(litFreq, 15);
    const distLen = huffLengths(distFreq, 15);
    let hlit = 288;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 32;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const all = new Uint8Array(hlit + hdist);
    all.set(litLen.subarray(0, hlit));
    all.set(distLen.subarray(0, hdist), hlit);
    const clSyms = [];
    const clFreq = new Int32Array(19);
    let i = 0;
    while (i < all.length) {
      const v = all[i];
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) { const take = Math.min(r, 138); clSyms.push([18, take]); clFreq[18]++; r -= take; }
        if (r >= 3) { clSyms.push([17, r]); clFreq[17]++; r = 0; }
        while (r > 0) { clSyms.push([0, 0]); clFreq[0]++; r--; }
      } else {
        clSyms.push([v, 0]); clFreq[v]++;
        let r = run - 1;
        while (r >= 3) { const take = Math.min(r, 6); clSyms.push([16, take]); clFreq[16]++; r -= take; }
        while (r > 0) { clSyms.push([v, 0]); clFreq[v]++; r--; }
      }
      i += run;
    }
    const clLen = huffLengths(clFreq, 7);
    const clCode = canonCodes(clLen).rev;
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    const litCode = canonCodes(litLen).rev;
    const distCode = canonCodes(distLen).rev;
    w.bits(last ? 1 : 0, 1);
    w.bits(2, 2);
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    w.bits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.bits(clLen[CL_ORDER[k]], 3);
    for (const [sym, extra] of clSyms) {
      w.bits(clCode[sym], clLen[sym]);
      if (sym === 16) w.bits(extra - 3, 2);
      else if (sym === 17) w.bits(extra - 3, 3);
      else if (sym === 18) w.bits(extra - 11, 7);
    }
    for (const t of bt) {
      if (typeof t === 'number') w.bits(litCode[t], litLen[t]);
      else {
        const [li, le] = lenCodeOf(t.len);
        w.bits(litCode[257 + li], litLen[257 + li]);
        if (LEN_EXT[li]) w.bits(le, LEN_EXT[li]);
        const [di, de] = distCodeOf(t.dist);
        w.bits(distCode[di], distLen[di]);
        if (DIST_EXT[di]) w.bits(de, DIST_EXT[di]);
      }
    }
    w.bits(litCode[256], litLen[256]);
  });
  w.flush();
  return w.result();
}
function zlibWrap(def, raw) {
  const out = new Uint8Array(2 + def.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(def, 2);
  const ad = adler32(raw);
  out[2 + def.length] = (ad >>> 24) & 0xff;
  out[3 + def.length] = (ad >>> 16) & 0xff;
  out[4 + def.length] = (ad >>> 8) & 0xff;
  out[5 + def.length] = ad & 0xff;
  return out;
}
// Encode a filtered stream with zlib level 9 only. A sweep over the
// practice set's winning raws showed memLevel 4/5/6 beat 7/8/9 on every
// instance (each of 4, 5 and 6 wins somewhere: grey wins at 4, flat at 5,
// rich/alpha at 6), while memLevel 1-3 and smaller windowBits are worse.
// Strategy 1 (filtered) only ever helps large RGB streams, so it is
// tried only for those.
function zlibBest(raw, wantS1) {
  let best = null;
  for (const mem of [5, 6, 4]) {
    const z = deflateSync(raw, { level: 9, memLevel: mem });
    if (best === null || z.length < best.length) best = z;
  }
  if (wantS1) {
    const z = deflateSync(raw, { level: 9, memLevel: 6, strategy: 1 });
    if (z.length < best.length) best = z;
  }
  return best;
}
// Encode a filtered stream with the hand-written lazy LZ77 tokenizer
// (one pass) and block-split dynamic DEFLATE. On the practice set this
// only ever beats the zlib variants above on rich RGB (i002, +368 bytes);
// it loses on every flat/palette, alpha and grey raw, so the caller gates
// it to that case. A second cost-aware tokenize pass was removed: it
// never won on any of the 8 practice instances and cost a full second
// tokenization each time.
function handBest(raw) {
  const n = raw.length;
  const maxChain = n <= 1200000 ? 4096 : n <= 3000000 ? 2048 : 1024;
  let best = null;
  const toks1 = tokenize(raw, maxChain, null);
  for (const b of [1024, 2048, 4096, 8192]) {
    const mine = zlibWrap(encodeBlocks(toks1, b), raw);
    if (best === null || mine.length < best.length) best = mine;
  }
  return best;
}

// ---------- Encode one candidate ----------
// Phase 1 (cheap): filter search + zlib variants only. Returns the PNG
// plus the raw stream and zlib length, so the caller can decide whether
// the hand encoder is worth trying on this candidate at all.
function pngWith(c, w, h, z) {
  const chunks = [['IHDR', ihdrOf(w, h, c.ct)]];
  if (c.plte) chunks.push(['PLTE', c.plte]);
  if (c.trns) chunks.push(['tRNS', c.trns]);
  chunks.push(['IDAT', z]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
function encodeCandidate(c, w, h) {
  const raw = bestFiltered(c.samples, w, h, c.bpp);
  const z = zlibBest(raw, c.ct === 2 && raw.length > 1200000);
  return { png: pngWith(c, w, h, z), raw, ct: c.ct, zlibLen: z.length, cand: c };
}

// ---------- Main ----------
for (const id of readdirSync(IN).sort()) {
  const { rgba, w, h } = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  // Phase 1: zlib-only over every colour-type candidate.
  let best = null;
  let bestCand = null;
  for (const c of pruneCandidates(candidates(rgba, w, h))) {
    const r = encodeCandidate(c, w, h);
    if (best === null || r.png.length < best.length) { best = r.png; bestCand = r; }
  }
  // Phase 2: hand encoder, only on the winning candidate, only for RGB
  // streams zlib already compresses below 2% — the one case where lazy
  // matching has ever beaten zlib on this generator's images.
  if (bestCand.ct === 2 && bestCand.zlibLen / bestCand.raw.length < 0.02) {
    const mine = handBest(bestCand.raw);
    if (mine.length < bestCand.zlibLen) best = pngWith(bestCand.cand, w, h, mine);
  }
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), best);
}
