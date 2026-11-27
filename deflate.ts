// deflate.ts — a small optimal-ish DEFLATE encoder in the manner of zopfli.
//
// zlib's level 9 leaves 10% or so on the table for screenshot data: its greedy
// matching and one Huffman table per stream miss the long-range repeats and the
// way a screenshot's content changes from a flat toolbar to a photo patch.
// This encoder instead, per block of filtered bytes:
//   1. parses the block twice with lazy matching (a match at the next position
//      beats the one here when it is longer), first under fixed-Huffman costs
//      and then under the dynamic costs the first pass implies;
//   2. builds a length-limited dynamic Huffman table from the token stream
//      (frequencies scaled down until no code exceeds 15 bits);
//   3. writes the block with the smaller of a dynamic or a fixed Huffman
//      block (a stored block when both lose).
// Blocks are independent only in their Huffman tables: the match search sees
// the whole stream, so a repeated glyph or toolbar still matches across a
// block boundary. Everything is a pure function of the input bytes, so two
// runs produce byte-identical output.

import { adler32 } from './png.ts';

/** Longest match DEFLATE can encode. */
const MAX_MATCH = 258;
/** Shortest match worth encoding. */
const MIN_MATCH = 3;
/** The LZ77 window. */
const WINDOW = 32768;

/** Length code bases (symbols 257..285) and their extra bits. */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
/** Distance code bases (symbols 0..29) and their extra bits. */
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** For every match length 3..258: its symbol, extra bits and extra value. */
const LEN_SYM: Array<[number, number, number]> = (() => {
  const t: Array<[number, number, number]> = new Array(259);
  for (let len = 3; len <= 258; len++) {
    let s = 0;
    while (s < 28 && len >= LEN_BASE[s + 1]) s++;
    t[len] = [257 + s, LEN_EXTRA[s], len - LEN_BASE[s]];
  }
  return t;
})();

/** For every distance 1..32768: its symbol, extra bits and extra value. */
const DIST_SYM: Array<[number, number, number]> = (() => {
  const t: Array<[number, number, number]> = new Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    let s = 0;
    while (s < 29 && d >= DIST_BASE[s + 1]) s++;
    t[d] = [s, DIST_EXTRA[s], d - DIST_BASE[s]];
  }
  return t;
})();

/** Fixed-Huffman literal/length code lengths (RFC 1951). */
export const FIXED_LIT_LEN: Uint8Array = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();

/** Fixed-Huffman distance code lengths: all 5 bits. */
export const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

/** Reverse the low `count` bits of `value`. */
function reverseBits(value: number, count: number): number {
  let r = 0;
  for (let i = 0; i < count; i++) {
    r = (r << 1) | ((value >>> i) & 1);
  }
  return r;
}

/**
 * Canonical Huffman codes for `lengths` (0 = symbol unused): codes[sym] is the
 * code value with its bits already reversed, ready for an LSB-first writer.
 */
function canonicalCodes(lengths: Uint8Array): Uint16Array {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let sym = 0; sym < lengths.length; sym++) {
    const l = lengths[sym];
    if (l === 0) continue;
    codes[sym] = reverseBits(nextCode[l]++, l);
  }
  return codes;
}

/**
 * Length-limited Huffman code lengths for `freq` (a frequency per symbol),
 * at most `maxLen` bits. Frequencies are scaled down until the tree fits;
 * null when no scaling fits (the caller then falls back to fixed Huffman).
 */
function codeLengths(freq: Uint32Array, maxLen: number): Uint8Array | null {
  const syms: number[] = [];
  let total = 0;
  for (let i = 0; i < freq.length; i++) {
    if (freq[i] > 0) {
      syms.push(i);
      total += freq[i];
    }
  }
  if (syms.length === 0) return null;
  if (syms.length === 1) {
    const l = new Uint8Array(freq.length);
    l[syms[0]] = 1;
    return l;
  }
  // A heap of tree nodes, smallest frequency first.
  interface Node {
    f: number;
    sym: number;
    left: Node | null;
    right: Node | null;
  }
  for (let scale = 1; scale <= 1 << 20; scale <<= 1) {
    const heap: Node[] = syms.map((s) => ({ f: Math.max(1, Math.floor(freq[s] / scale)), sym: s, left: null, right: null }));
    // Heapify by frequency (ties: lower symbol first, for determinism).
    const less = (a: Node, b: Node): boolean => (a.f !== b.f ? a.f < b.f : a.sym < b.sym);
    const heapify = (): void => {
      for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
        let j = i;
        for (;;) {
          const l = j * 2 + 1;
          const r = l + 1;
          let m = j;
          if (l < heap.length && less(heap[l], heap[m])) m = l;
          if (r < heap.length && less(heap[r], heap[m])) m = r;
          if (m === j) break;
          [heap[j], heap[m]] = [heap[m], heap[j]];
          j = m;
        }
      }
    };
    const pop = (): Node => {
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length > 0) {
        heap[0] = last;
        let j = 0;
        for (;;) {
          const l = j * 2 + 1;
          const r = l + 1;
          let m = j;
          if (l < heap.length && less(heap[l], heap[m])) m = l;
          if (r < heap.length && less(heap[r], heap[m])) m = r;
          if (m === j) break;
          [heap[j], heap[m]] = [heap[m], heap[j]];
          j = m;
        }
      }
      return top;
    };
    const push = (n: Node): void => {
      heap.push(n);
      let j = heap.length - 1;
      while (j > 0) {
        const p = (j - 1) >> 1;
        if (!less(heap[j], heap[p])) break;
        [heap[j], heap[p]] = [heap[p], heap[j]];
        j = p;
      }
    };
    heapify();
    while (heap.length > 1) {
      const a = pop();
      const b = pop();
      push({ f: a.f + b.f, sym: -1, left: a, right: b });
    }
    const root = heap[0];
    const lengths = new Uint8Array(freq.length);
    let maxDepth = 0;
    const walk = (n: Node, depth: number): void => {
      if (n.sym >= 0) {
        lengths[n.sym] = depth;
        if (depth > maxDepth) maxDepth = depth;
        return;
      }
      walk(n.left!, depth + 1);
      walk(n.right!, depth + 1);
    };
    walk(root, 0);
    if (maxDepth <= maxLen) return lengths;
  }
  return null;
}

/** An LSB-first bit writer over a growable byte buffer. */
class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(capacity: number) {
    this.buf = new Uint8Array(Math.max(64, capacity));
  }
  private ensure(n: number): void {
    if (this.pos + n + 8 > this.buf.length) {
      const grown = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024));
      grown.set(this.buf.subarray(0, this.pos));
      this.buf = grown;
    }
  }
  write(value: number, count: number): void {
    this.ensure(4);
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  /** Pad to a byte boundary with zero bits (only the final block calls this). */
  align(): void {
    if (this.bitCnt > 0) {
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
  /** Bytes the writer holds, counting a pending partial byte. */
  get length(): number {
    return this.pos + (this.bitCnt > 0 ? 1 : 0);
  }
  /** A writer starting from this one's bit state, for trying a block form. */
  fork(capacity: number): BitWriter {
    const w = new BitWriter(capacity);
    w.bitBuf = this.bitBuf;
    w.bitCnt = this.bitCnt;
    return w;
  }
  /** Take over another writer's bytes and bit state (it must have started as this one's fork). */
  commit(other: BitWriter): void {
    this.ensure(other.pos + 4);
    this.buf.set(other.buf.subarray(0, other.pos), this.pos);
    this.pos += other.pos;
    this.bitBuf = other.bitBuf;
    this.bitCnt = other.bitCnt;
  }
}

/** A parsed block: one symbol per token, a distance per match, extras packed. */
interface Tokens {
  sym: Int32Array;
  dist: Int32Array;
  extra: Int32Array;
  n: number;
  litFreq: Uint32Array;
  distFreq: Uint32Array;
}

/** The match search state, shared across a whole image so matches cross block boundaries. */
class Matcher {
  head = new Int32Array(32768).fill(-1);
  prev: Int32Array;
  inserted = -1;
  constructor(size: number) {
    this.prev = new Int32Array(size).fill(-1);
  }
  reset(): void {
    this.head.fill(-1);
    this.prev.fill(-1);
    this.inserted = -1;
  }
  private hashAt(data: Uint8Array, pos: number): number {
    return ((data[pos] << 16) ^ (data[pos + 1] << 8) ^ data[pos + 2]) & 0x7fff;
  }
  /** Insert every position up to `pos` into the hash chains (positions in the
   * last two bytes can never start a match, so they are never inserted). */
  ensureInserted(data: Uint8Array, pos: number): void {
    const last = Math.min(pos, data.length - 3);
    while (this.inserted < last) {
      this.inserted++;
      const h = this.hashAt(data, this.inserted);
      this.prev[this.inserted] = this.head[h];
      this.head[h] = this.inserted;
    }
  }
  /**
   * The longest match at `pos` (length, distance), walking at most `maxChain`
   * chain links. Stops early on a full-length match or, once a good match is
   * found, after a quarter of the chain.
   */
  longest(data: Uint8Array, pos: number, end: number, maxChain: number): [number, number] {
    if (pos + MIN_MATCH > end) return [0, 0];
    const maxLen = Math.min(MAX_MATCH, end - pos);
    const limit = Math.max(0, pos - WINDOW);
    let bestLen = MIN_MATCH - 1;
    let bestDist = 0;
    let cur = this.prev[pos];
    let chain = 0;
    while (cur >= limit && chain < maxChain) {
      chain++;
      // Quick reject: the byte past the current best must match too.
      if (bestLen < maxLen && data[cur + bestLen] === data[pos + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cur + len] === data[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = pos - cur;
          if (len >= maxLen) break;
        }
      }
      cur = this.prev[cur];
      if (bestLen >= 32 && chain >= (maxChain >> 2)) break;
    }
    return [bestLen, bestDist];
  }

  /**
   * The longest match at `pos` (length, distance), plus, for every length
   * 3..cap, the smallest distance of a match of at least that length.
   * A match of length L at distance D is also a match of every shorter
   * length at D, so the per-length distances only shrink as the length
   * falls; the loop at the end propagates that.
   */
  longestSublen(data: Uint8Array, pos: number, end: number, maxChain: number, cap: number): [number, number, Int32Array] {
    const sublen = new Int32Array(cap + 1);
    if (pos + MIN_MATCH > end) return [0, 0, sublen];
    const maxLen = Math.min(MAX_MATCH, end - pos);
    const limit = Math.max(0, pos - WINDOW);
    let bestLen = MIN_MATCH - 1;
    let bestDist = 0;
    let cur = this.prev[pos];
    let chain = 0;
    while (cur >= limit && chain < maxChain) {
      chain++;
      if (bestLen < maxLen && data[cur + bestLen] === data[pos + bestLen]) {
        let len = 0;
        while (len < maxLen && data[cur + len] === data[pos + len]) len++;
        const d = pos - cur;
        if (len > bestLen) {
          bestLen = len;
          bestDist = d;
        }
        const up = Math.min(len, cap);
        if (up >= 3 && (sublen[up] === 0 || d < sublen[up])) {
          for (let l = 3; l <= up; l++) {
            if (sublen[l] === 0 || d < sublen[l]) sublen[l] = d;
          }
        }
        if (len >= maxLen) break;
      }
      cur = this.prev[cur];
      if (bestLen >= 32 && chain >= (maxChain >> 2)) break;
    }
    for (let l = cap - 1; l >= 3; l--) {
      if (sublen[l] === 0) sublen[l] = sublen[l + 1];
      else if (sublen[l + 1] !== 0 && sublen[l + 1] < sublen[l]) sublen[l] = sublen[l + 1];
    }
    return [bestLen, bestDist, sublen];
  }
}
function parseBlock(
  data: Uint8Array,
  start: number,
  end: number,
  litLen: Uint8Array,
  distLen: Uint8Array,
  matcher: Matcher,
  maxChain: number,
): Tokens {
  const cap = Math.max(1024, end - start);
  let sym = new Int32Array(cap);
  let dist = new Int32Array(cap);
  let extra = new Int32Array(cap);
  let n = 0;
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  const grow = (): void => {
    const nc = sym.length * 2;
    const ns = new Int32Array(nc);
    const nd = new Int32Array(nc);
    const ne = new Int32Array(nc);
    ns.set(sym.subarray(0, n));
    nd.set(dist.subarray(0, n));
    ne.set(extra.subarray(0, n));
    sym = ns;
    dist = nd;
    extra = ne;
  };
  const emitLit = (v: number): void => {
    if (n === sym.length) grow();
    sym[n] = v;
    dist[n] = -1;
    extra[n] = 0;
    litFreq[v]++;
    n++;
  };
  const emitMatch = (len: number, d: number): void => {
    if (n === sym.length) grow();
    const [ls, le, lv] = LEN_SYM[len];
    const [ds, de, dv] = DIST_SYM[d];
    sym[n] = ls;
    dist[n] = ds;
    extra[n] = (lv << 13) | dv;
    litFreq[ls]++;
    distFreq[ds]++;
    n++;
  };

  let i = start;
  matcher.ensureInserted(data, i);
  while (i < end) {
    if (i + MIN_MATCH > end) {
      while (i < end) emitLit(data[i++]);
      break;
    }
    const [len1, dist1] = matcher.longest(data, i, end, maxChain);
    if (len1 < MIN_MATCH) {
      emitLit(data[i]);
      i++;
      matcher.ensureInserted(data, i);
      continue;
    }
    // Lazy: is the match one byte on longer?
    matcher.ensureInserted(data, i + 1);
    const [len2] = matcher.longest(data, i + 1, end, maxChain);
    if (len2 > len1) {
      emitLit(data[i]);
      i++;
      continue;
    }
    emitMatch(len1, dist1);
    i += len1;
    matcher.ensureInserted(data, i);
  }
  return { sym, dist, extra, n, litFreq, distFreq };
}

/** The bit cost of a token stream under the given code lengths. */
function tokenBits(t: Tokens, litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = 0;
  for (let k = 0; k < t.n; k++) {
    const s = t.sym[k];
    if (t.dist[k] < 0) bits += litLen[s];
    else {
      bits += litLen[s] + LEN_EXTRA[s - 257] + distLen[t.dist[k]] + DIST_EXTRA[t.dist[k]];
    }
  }
  return bits + litLen[256];
}

/** Emit the token stream with fixed-Huffman codes into `bw`. */
function emitFixed(bw: BitWriter, t: Tokens, isLast: boolean): void {
  bw.write(isLast ? 1 : 0, 1);
  bw.write(1, 2); // BTYPE 01
  const litCodes = canonicalCodes(FIXED_LIT_LEN);
  const distCodes = canonicalCodes(FIXED_DIST_LEN);
  for (let k = 0; k < t.n; k++) {
    const s = t.sym[k];
    if (t.dist[k] < 0) {
      bw.write(litCodes[s], FIXED_LIT_LEN[s]);
    } else {
      bw.write(litCodes[s], FIXED_LIT_LEN[s]);
      bw.write((t.extra[k] >> 13) & 0x1f, LEN_EXTRA[s - 257]);
      const d = t.dist[k];
      bw.write(distCodes[d], 5);
      bw.write(t.extra[k] & 0x1fff, DIST_EXTRA[d]);
    }
  }
  bw.write(litCodes[256], FIXED_LIT_LEN[256]);
}

/** The code-length-code order (RFC 1951 section 3.2.7). */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * Emit the token stream with a dynamic Huffman block into `bw`. Returns false
 * when no valid length-limited table could be built (the caller then uses a
 * fixed block instead).
 */
function emitDynamic(bw: BitWriter, t: Tokens, litLen: Uint8Array, distLen: Uint8Array, isLast: boolean): boolean {
  // Trim trailing zero lengths (keeping at least 257 literal and 1 distance code).
  let hlit = 257;
  for (let i = 285; i >= 257; i--) {
    if (litLen[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) {
    if (distLen[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  const lens: number[] = [];
  for (let i = 0; i < hlit; i++) lens.push(litLen[i]);
  for (let i = 0; i < hdist; i++) lens.push(distLen[i]);

  // Run-length encode the lengths with symbols 16 (repeat previous 3-6),
  // 17 (repeat zero 3-10) and 18 (repeat zero 11-138).
  const rleSym: number[] = [];
  const rleExtra: number[] = [];
  const rleBits: number[] = [];
  let p = 0;
  while (p < lens.length) {
    const v = lens[p];
    let run = 1;
    while (p + run < lens.length && lens[p + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        rleSym.push(18);
        rleExtra.push(take - 11);
        rleBits.push(7);
        left -= take;
      }
      if (left >= 3) {
        rleSym.push(17);
        rleExtra.push(left - 3);
        rleBits.push(3);
        left = 0;
      }
      while (left-- > 0) rleSym.push(0), rleExtra.push(0), rleBits.push(0);
    } else {
      rleSym.push(v);
      rleExtra.push(0);
      rleBits.push(0);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        rleSym.push(16);
        rleExtra.push(take - 3);
        rleBits.push(2);
        left -= take;
      }
      while (left-- > 0) rleSym.push(v), rleExtra.push(0), rleBits.push(0);
    }
    p += run;
  }
  const clFreq = new Uint32Array(19);
  for (const s of rleSym) clFreq[s]++;
  const clLen = codeLengths(clFreq, 7);
  if (clLen === null) return false;
  let hclen = 4;
  for (let i = 18; i >= 4; i--) {
    if (clLen[CL_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }

  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  const clCodes = canonicalCodes(clLen);
  bw.write(isLast ? 1 : 0, 1);
  bw.write(2, 2); // BTYPE 10
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clLen[CL_ORDER[i]], 3);
  for (let k = 0; k < rleSym.length; k++) {
    const s = rleSym[k];
    bw.write(clCodes[s], clLen[s]);
    if (rleBits[k] > 0) bw.write(rleExtra[k], rleBits[k]);
  }
  for (let k = 0; k < t.n; k++) {
    const s = t.sym[k];
    if (t.dist[k] < 0) {
      bw.write(litCodes[s], litLen[s]);
    } else {
      bw.write(litCodes[s], litLen[s]);
      bw.write((t.extra[k] >> 13) & 0x1f, LEN_EXTRA[s - 257]);
      const d = t.dist[k];
      bw.write(distCodes[d], distLen[d]);
      bw.write(t.extra[k] & 0x1fff, DIST_EXTRA[d]);
    }
  }
  bw.write(litCodes[256], litLen[256]);
  return true;
}

/** Emit a stored (uncompressed) block of raw bytes. */
function emitStored(bw: BitWriter, raw: Uint8Array, isLast: boolean): void {
  bw.write(isLast ? 1 : 0, 1);
  bw.write(0, 2); // BTYPE 00
  bw.align();
  const n = raw.length;
  bw.ensure(n + 4);
  bw.buf[bw.pos++] = n & 0xff;
  bw.buf[bw.pos++] = (n >>> 8) & 0xff;
  bw.buf[bw.pos++] = ~n & 0xff;
  bw.buf[bw.pos++] = (~n >>> 8) & 0xff;
  bw.buf.set(raw, bw.pos);
  bw.pos += n;
}

export interface DeflateOptions {
  /** Bytes per block (each block gets its own Huffman tables). */
  blockSize?: number;
  /** Longest hash chain walked per position. */
  maxChain?: number;
}

/**
 * Compress `data` into one zlib stream: a 0x78 0x9C header, DEFLATE blocks and
 * an Adler-32 trailer. Each block is parsed twice (fixed costs, then the
 * dynamic costs the first pass implies) and written with the smaller of a
 * dynamic, a fixed or a stored block.
 */
export function deflateZlib(data: Uint8Array, opts: DeflateOptions = {}): Uint8Array {
  const blockSize = opts.blockSize ?? 262144;
  const maxChain = opts.maxChain ?? 128;
  const matcher = new Matcher(data.length);
  const bw = new BitWriter(data.length + 4096);
  const starts: number[] = [];
  for (let s = 0; s < data.length; s += blockSize) starts.push(s);
  if (starts.length === 0) starts.push(0);
  for (let b = 0; b < starts.length; b++) {
    const start = starts[b];
    const end = Math.min(data.length, start + blockSize);
    const isLast = b === starts.length - 1;
    // First pass under fixed costs, to learn the symbol frequencies.
    // (The end-of-block symbol is counted once, so it always gets a code.)
    const first = parseBlock(data, start, end, FIXED_LIT_LEN, FIXED_DIST_LEN, matcher, maxChain);
    first.litFreq[256] = Math.max(1, first.litFreq[256]);
    const litLen1 = codeLengths(first.litFreq, 15);
    const distLen1 = codeLengths(first.distFreq, 15);
    // Second pass under the learned costs; the matcher is rebuilt so the
    // second parse sees the same chains as the first.
    matcher.reset();
    matcher.ensureInserted(data, start);
    const tokens = parseBlock(
      data,
      start,
      end,
      litLen1 ?? FIXED_LIT_LEN,
      distLen1 ?? FIXED_DIST_LEN,
      matcher,
      maxChain,
    );
    // Rebuild the tables from the stream actually emitted.
    tokens.litFreq[256] = Math.max(1, tokens.litFreq[256]);
    const litLen = codeLengths(tokens.litFreq, 15);
    const distLen = codeLengths(tokens.distFreq, 15);
    const raw = data.subarray(start, end);
    // Try dynamic and fixed from this writer's bit state; keep the smaller,
    // or a stored block when both lose.
    const dynBw = bw.fork(raw.length + 1024);
    let dynOk = false;
    if (litLen !== null && distLen !== null) dynOk = emitDynamic(dynBw, tokens, litLen, distLen, isLast);
    const fixBw = bw.fork(raw.length + 1024);
    emitFixed(fixBw, tokens, isLast);
    const dynLen = dynOk ? dynBw.length : Infinity;
    const fixLen = fixBw.length;
    const storedLen = Math.ceil((bw.bitCnt + 3) / 8) + 4 + raw.length;
    if (dynLen <= fixLen && dynLen <= storedLen) bw.commit(dynBw);
    else if (fixLen <= storedLen) bw.commit(fixBw);
    else emitStored(bw, raw, isLast);
    // The next block's parse must see this block's positions in its chains.
    matcher.ensureInserted(data, end - 1);
  }
  bw.align();
  const deflated = bw.bytes();
  const out = new Uint8Array(2 + deflated.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflated, 2);
  new DataView(out.buffer).setUint32(2 + deflated.length, adler32(data));
  return out;
}

/**
 * Parse `data[start, end)` with optimal parsing (shortest path over the token
 * graph): at every position the cheapest way to reach it is kept, and each
 * position offers its literal plus matches of every length up to `lenCap`
 * (and the full longest match when it runs longer). A match one byte on can
 * beat the match here, a short match can beat a long one at a far distance,
 * and a literal can beat them both — the graph weighs all three, where lazy
 * matching only ever compares two adjacent matches. `matcher` carries the
 * hash chains; it must already cover positions before `start`.
 */
function parseBlockDP(
  data: Uint8Array,
  start: number,
  end: number,
  litLen: Uint8Array,
  distLen: Uint8Array,
  matcher: Matcher,
  maxChain: number,
  lenCap: number,
): Tokens {
  const n = end - start;
  const costs = new Float64Array(n + 1).fill(Infinity);
  const choice = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  costs[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = costs[i];
    if (c === Infinity) continue;
    const pos = start + i;
    const litCost = c + litLen[data[pos]];
    if (litCost < costs[i + 1]) {
      costs[i + 1] = litCost;
      choice[i + 1] = 0;
    }
    if (i + MIN_MATCH > n) continue;
    matcher.ensureInserted(data, pos);
    const [longest, ldist, sublen] = matcher.longestSublen(data, pos, end, maxChain, lenCap);
    if (longest < MIN_MATCH) continue;
    const cap = Math.min(longest, lenCap);
    for (let len = 3; len <= cap; len++) {
      const d = sublen[len];
      if (d === 0) continue;
      const [ls, le] = LEN_SYM[len];
      const [ds, de] = DIST_SYM[d];
      const mc = c + litLen[ls] + le + distLen[ds] + de;
      if (mc < costs[i + len]) {
        costs[i + len] = mc;
        choice[i + len] = len;
        choiceDist[i + len] = d;
      }
    }
    if (longest > lenCap) {
      const [ls, le] = LEN_SYM[longest];
      const [ds, de] = DIST_SYM[ldist];
      const mc = c + litLen[ls] + le + distLen[ds] + de;
      if (mc < costs[i + longest]) {
        costs[i + longest] = mc;
        choice[i + longest] = longest;
        choiceDist[i + longest] = ldist;
      }
    }
  }
  // Walk the choices back from the end to recover the token stream.
  const steps: Array<[number, number]> = [];
  let j = n;
  while (j > 0) {
    const len = choice[j];
    if (len === 0) {
      steps.push([0, -1]);
      j--;
    } else {
      steps.push([len, choiceDist[j]]);
      j -= len;
    }
  }
  steps.reverse();
  // Materialise the tokens, counting frequencies as they are emitted.
  const sym = new Int32Array(steps.length);
  const dist = new Int32Array(steps.length);
  const extra = new Int32Array(steps.length);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let t = 0;
  let i = start;
  for (const [len, d] of steps) {
    if (len === 0) {
      sym[t] = data[i];
      dist[t] = -1;
      extra[t] = 0;
      litFreq[data[i]]++;
      i++;
    } else {
      const [ls, le, lv] = LEN_SYM[len];
      const [ds, de, dv] = DIST_SYM[d];
      sym[t] = ls;
      dist[t] = ds;
      extra[t] = (lv << 13) | dv;
      litFreq[ls]++;
      distFreq[ds]++;
      i += len;
    }
    t++;
  }
  return { sym, dist, extra, n: t, litFreq, distFreq };
}

export interface DeflateDPOptions extends DeflateOptions {
  /** Longest match length the shortest path weighs per position (besides the full longest match). */
  lenCap?: number;
}

/**
 * Compress `data` into one zlib stream with optimal-parsing blocks: each
 * block is parsed once by shortest path under fixed-Huffman costs, the
 * dynamic tables are built from the token stream, and the block is written
 * with the smaller of a dynamic or a fixed Huffman block (a stored block
 * when both lose).
 */
export function deflateZlibDP(data: Uint8Array, opts: DeflateDPOptions = {}): Uint8Array {
  const blockSize = opts.blockSize ?? 262144;
  const maxChain = opts.maxChain ?? 128;
  const lenCap = opts.lenCap ?? 16;
  const matcher = new Matcher(data.length);
  const bw = new BitWriter(data.length + 4096);
  const starts: number[] = [];
  for (let s = 0; s < data.length; s += blockSize) starts.push(s);
  if (starts.length === 0) starts.push(0);
  for (let b = 0; b < starts.length; b++) {
    const start = starts[b];
    const end = Math.min(data.length, start + blockSize);
    const isLast = b === starts.length - 1;
    const tokens = parseBlockDP(data, start, end, FIXED_LIT_LEN, FIXED_DIST_LEN, matcher, maxChain, lenCap);
    tokens.litFreq[256] = Math.max(1, tokens.litFreq[256]);
    const litLen = codeLengths(tokens.litFreq, 15);
    const distLen = codeLengths(tokens.distFreq, 15);
    const raw = data.subarray(start, end);
    const dynBw = bw.fork(raw.length + 1024);
    let dynOk = false;
    if (litLen !== null && distLen !== null) dynOk = emitDynamic(dynBw, tokens, litLen, distLen, isLast);
    const fixBw = bw.fork(raw.length + 1024);
    emitFixed(fixBw, tokens, isLast);
    const dynLen = dynOk ? dynBw.length : Infinity;
    const fixLen = fixBw.length;
    const storedLen = Math.ceil((bw.bitCnt + 3) / 8) + 4 + raw.length;
    if (dynLen <= fixLen && dynLen <= storedLen) bw.commit(dynBw);
    else if (fixLen <= storedLen) bw.commit(fixBw);
    else emitStored(bw, raw, isLast);
    matcher.ensureInserted(data, end - 1);
  }
  bw.align();
  const deflated = bw.bytes();
  const out = new Uint8Array(2 + deflated.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflated, 2);
  new DataView(out.buffer).setUint32(2 + deflated.length, adler32(data));
  return out;
}
