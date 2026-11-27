// deflate.ts — a DEFLATE encoder of my own, written from the format as the
// standard defines it (RFC 1951), for the png-squeeze-01 entry.
//
// The encoder compresses one byte stream by optimal parsing: a shortest-path
// pass over the input decides, at each position, between emitting a literal
// and emitting a length/distance match, with every transition priced by the
// Huffman code lengths the parse will actually use. The parse is then
// re-priced with the lengths it produced and run again, so the match choices
// and the codes converge. The stream is cut into fixed-size blocks, each
// written with its own dynamic Huffman code (or a fixed-Huffman block when
// that is smaller, or a stored block when the data does not compress).
// Nothing here is copied from any other implementation: the length and
// distance tables are the ones the format itself defines, and the Huffman
// builder is my own two-queue construction with the usual repair for the
// 15-bit length cap.
//
// This file is the entry's only dependency besides node:fs, node:path and
// node:zlib (used by main.ts). It is deterministic: no clock, no randomness,
// no environment reads.

// ---------------------------------------------------------------------------
// The format's own tables.

const MATCH_MAX = 258;
const MATCH_MIN = 3;
const WINDOW_SIZE = 32768;
const BLOCK_SIZE = 131072;
const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const CANDIDATE_CAP = 64;

// Length symbols 257..285: base length and extra bits, in the format's order.
const LENGTH_BASES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRAS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance symbols 0..29: base distance and extra bits.
const DISTANCE_BASES = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DISTANCE_EXTRAS = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Per-length symbol, extra-bit count and base length, indexed by length.
// The symbol runs to 285, past a byte's range, so the symbol table is
// 16-bit: a Uint8Array would silently wrap 257 to 1 and emit literal codes
// for matches.
function lengthLookups(): { symbol: Uint16Array; extra: Uint8Array; base: Uint16Array } {
  const symbol = new Uint16Array(MATCH_MAX + 1);
  const extra = new Uint8Array(MATCH_MAX + 1);
  const base = new Uint16Array(MATCH_MAX + 1);
  for (let s = 0; s < 29; s++) {
    const top = s === 28 ? MATCH_MAX : LENGTH_BASES[s + 1] - 1;
    for (let len = LENGTH_BASES[s]; len <= top; len++) {
      symbol[len] = 257 + s;
      extra[len] = LENGTH_EXTRAS[s];
      base[len] = LENGTH_BASES[s];
    }
  }
  return { symbol, extra, base };
}

// Per-distance symbol, extra-bit count and base distance, indexed by distance.
function distanceLookups(): { symbol: Uint8Array; extra: Uint8Array; base: Uint16Array } {
  const symbol = new Uint8Array(WINDOW_SIZE + 1);
  const extra = new Uint8Array(WINDOW_SIZE + 1);
  const base = new Uint16Array(WINDOW_SIZE + 1);
  for (let s = 0; s < 30; s++) {
    const top = s === 29 ? WINDOW_SIZE : DISTANCE_BASES[s + 1] - 1;
    for (let d = DISTANCE_BASES[s]; d <= top; d++) {
      symbol[d] = s;
      extra[d] = DISTANCE_EXTRAS[s];
      base[d] = DISTANCE_BASES[s];
    }
  }
  return { symbol, extra, base };
}

const LEN = lengthLookups();
const DIST = distanceLookups();

// Fixed Huffman literal/length lengths, for the first pricing pass and for
// fixed blocks: 8 bits for 0..143 and 280..287, 9 for 144..255, 7 for 256..279.
function fixedLiteralLengths(): Uint8Array {
  const lens = new Uint8Array(288);
  for (let s = 0; s < 288; s++) lens[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return lens;
}
const FIXED_LIT_LENS = fixedLiteralLengths();

// ---------------------------------------------------------------------------
// Bit sink: DEFLATE packs bits least-significant-bit first inside each byte,
// and a Huffman code is emitted most-significant bit first.
class BitSink {
  private buffer: Uint8Array;
  private at = 0;
  private pending = 0;
  private pendingBits = 0;

  constructor(capacity: number) {
    this.buffer = new Uint8Array(capacity);
  }

  get bytePos(): number {
    return this.at;
  }
  set bytePos(value: number) {
    this.at = value;
  }
  get bitCount(): number {
    return this.pendingBits;
  }
  get bytesWritten(): number {
    return this.at + (this.pendingBits > 0 ? 1 : 0);
  }
  get data(): Uint8Array {
    return this.buffer;
  }

  bit(value: number): void {
    this.pending |= (value & 1) << this.pendingBits;
    if (++this.pendingBits === 8) {
      this.buffer[this.at++] = this.pending;
      this.pending = 0;
      this.pendingBits = 0;
    }
  }
  bits(value: number, count: number): void {
    for (let i = 0; i < count; i++) this.bit((value >>> i) & 1);
  }
  // Emit a canonical Huffman code of `length` bits, most-significant bit first.
  code(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.bit((value >>> i) & 1);
  }
  byteAlign(): void {
    if (this.pendingBits > 0) {
      this.buffer[this.at++] = this.pending;
      this.pending = 0;
      this.pendingBits = 0;
    }
  }
  putByte(value: number): void {
    this.buffer[this.at++] = value & 0xff;
  }
  putSlice(chunk: Uint8Array): void {
    this.buffer.set(chunk, this.at);
    this.at += chunk.length;
  }
}

// ---------------------------------------------------------------------------
// Huffman code lengths from symbol frequencies, capped at `cap` bits.
// Two-queue tree build (leaves arrive sorted, internal nodes are built in
// nondecreasing weight order, so both queues stay sorted), then the usual
// overflow repair: overlong codes are shortened two at a time and the freed
// capacity is spent one level shallower, and lengths are finally reassigned
// from the repaired per-length counts, shortest to the most frequent symbols.
function huffmanLengths(frequencies: ArrayLike<number>, cap: number): Uint8Array {
  const n = frequencies.length;
  const lengths = new Uint8Array(n);
  const live: number[] = [];
  for (let s = 0; s < n; s++) if (frequencies[s] > 0) live.push(s);
  if (live.length === 0) return lengths;
  if (live.length === 1) {
    lengths[live[0]] = 1;
    return lengths;
  }
  live.sort((a, b) => frequencies[a] - frequencies[b] || a - b);
  const total = 2 * live.length - 1;
  const weight = new Float64Array(total);
  const parent = new Int32Array(total).fill(-1);
  for (let i = 0; i < live.length; i++) weight[i] = frequencies[live[i]];
  const merged: number[] = [];
  let leaf = 0;
  let head = 0;
  let next = live.length;
  const takeSmallest = (): number => {
    const leafWeight = leaf < live.length ? weight[leaf] : Infinity;
    const queueWeight = head < merged.length ? weight[merged[head]] : Infinity;
    return leafWeight <= queueWeight ? leaf++ : merged[head++];
  };
  for (let k = 0; k < live.length - 1; k++) {
    const a = takeSmallest();
    const b = takeSmallest();
    parent[a] = next;
    parent[b] = next;
    weight[next] = weight[a] + weight[b];
    merged.push(next);
    next++;
  }
  for (let i = 0; i < live.length; i++) {
    let depth = 0;
    let node = i;
    while (parent[node] >= 0) {
      depth++;
      node = parent[node];
    }
    lengths[live[i]] = depth;
  }
  // Repair any length over the cap.
  const counts = new Int32Array(cap + 1);
  let overflow = 0;
  for (const s of live) {
    if (lengths[s] > cap) {
      overflow++;
      lengths[s] = cap;
    }
    counts[lengths[s]]++;
  }
  while (overflow > 0) {
    let level = cap - 1;
    while (level > 0 && counts[level] === 0) level--;
    counts[level]--;
    counts[level + 1] += 2;
    counts[cap]--;
    overflow -= 2;
  }
  if (counts.some((c) => c < 0)) throw new Error('invalid Huffman length counts');
  // Reassign lengths from the repaired counts, shortest to most frequent.
  const byFrequency = [...live].sort((a, b) => frequencies[b] - frequencies[a] || a - b);
  let cursor = 0;
  for (let len = 1; len <= cap; len++) {
    for (let k = 0; k < counts[len]; k++) lengths[byFrequency[cursor++]] = len;
  }
  return lengths;
}

// Canonical codes from lengths: codes are assigned in (length, symbol) order.
function codeTable(lengths: Uint8Array): Uint16Array {
  const codes = new Uint16Array(lengths.length);
  const order: number[] = [];
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) order.push(s);
  order.sort((a, b) => lengths[a] - lengths[b] || a - b);
  let code = 0;
  let previous = 0;
  for (const s of order) {
    code <<= lengths[s] - previous;
    codes[s] = code;
    code++;
    previous = lengths[s];
  }
  return codes;
}

// ---------------------------------------------------------------------------
// Match search and optimal parse of one block.

function tripleHash(data: Uint8Array, pos: number): number {
  return ((((data[pos] << 8) | data[pos + 1]) << 8 | data[pos + 2]) * 2654435761) >>> (32 - HASH_BITS);
}

interface MatchSearch {
  count: number;
  bestLength: number;
  bestDistance: number;
}

// Scratch space for one search's candidates, reused at every position so
// the search allocates nothing in the hot loop.
const CAND_LENGTHS = new Int32Array(CANDIDATE_CAP);
const CAND_DISTANCES = new Int32Array(CANDIDATE_CAP);

// Walk the hash chain at `pos` and collect the matches worth offering: one
// candidate per length (the nearest at that length), plus the longest match
// overall. A candidate that cannot beat the best length at a nearer distance
// is dominated — its match is no longer and no closer — so the full compare
// is skipped for it.
function findMatches(
  data: Uint8Array,
  pos: number,
  end: number,
  head: Int32Array,
  prev: Int32Array,
  limit: number,
): MatchSearch {
  let candCount = 0;
  const hash = tripleHash(data, pos);
  let p = head[hash];
  let bestLength = 0;
  let bestDistance = 0;
  let tried = 0;
  const maxLength = Math.min(MATCH_MAX, end - pos);
  while (p >= 0 && tried < limit) {
    const dist = pos - p;
    if (dist > WINDOW_SIZE) break;
    if (bestLength >= MATCH_MIN && dist >= bestDistance && data[p + bestLength] !== data[pos + bestLength]) {
      p = prev[p];
      tried++;
      continue;
    }
    let len = 0;
    while (len < maxLength && data[p + len] === data[pos + len]) len++;
    if (len >= MATCH_MIN) {
      if (len > bestLength || (len === bestLength && dist < bestDistance)) {
        bestLength = len;
        bestDistance = dist;
      }
      let slot = -1;
      for (let k = 0; k < candCount; k++) {
        if (CAND_LENGTHS[k] === len) {
          slot = k;
          break;
        }
      }
      if (slot >= 0) {
        if (dist < CAND_DISTANCES[slot]) CAND_DISTANCES[slot] = dist;
      } else if (candCount < limit) {
        CAND_LENGTHS[candCount] = len;
        CAND_DISTANCES[candCount] = dist;
        candCount++;
      }
    }
    if (len >= 64 && tried >= 3) break;
    if (bestLength >= maxLength) break;
    p = prev[p];
    tried++;
  }
  return { count: candCount, bestLength, bestDistance };
}

interface TokenStream {
  kinds: Int32Array; // 0 = literal, otherwise the match length
  values: Int32Array; // literal byte, or the match distance
  count: number;
  litFreq: Uint32Array;
  distFreq: Uint32Array;
}

// Shortest-path parse of one block. `litLens`/`distLens` price the
// transitions. Returns the token stream as two parallel arrays.
function shortestPath(
  data: Uint8Array,
  start: number,
  end: number,
  head: Int32Array,
  prev: Int32Array,
  litLens: Uint8Array,
  distLens: Uint8Array,
  candidateLimit: number,
): TokenStream {
  const n = end - start;
  const INF = 0x3fffffff;
  const cost = new Int32Array(n + 1);
  const arriveLength = new Int32Array(n + 1); // 0 = literal, else match length
  const arriveDistance = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) cost[i] = INF;
  // Price of each literal, and of a match of each length (literal/length
  // symbol bits + extra bits). A symbol the previous parse never used has
  // length 0 in these tables, which would price it as FREE and flood the
  // parse with it; price unused symbols at a plausible real cost instead
  // (the final code will have to give them a length if this parse uses them).
  const UNUSED_LIT = 12;
  const UNUSED_DIST = 8;
  const literalPrice = new Int32Array(256);
  for (let b = 0; b < 256; b++) literalPrice[b] = litLens[b] === 0 ? UNUSED_LIT : litLens[b];
  const lengthPrice = new Int32Array(MATCH_MAX + 1);
  for (let l = MATCH_MIN; l <= MATCH_MAX; l++) {
    const s = LEN.symbol[l];
    lengthPrice[l] = (litLens[s] === 0 ? UNUSED_LIT : litLens[s]) + LEN.extra[l];
  }
  // Price of a match at each distance (distance symbol bits + extra bits).
  const distancePrice = new Int32Array(WINDOW_SIZE + 1);
  for (let d = 1; d <= WINDOW_SIZE; d++) {
    const s = DIST.symbol[d];
    distancePrice[d] = (distLens[s] === 0 ? UNUSED_DIST : distLens[s]) + DIST.extra[d];
  }
  // Lengths worth trying for a match of length `top`: every short length,
  // then a log-spaced ladder — the cost of a longer match at the same
  // distance is almost always no worse, so the ladder loses almost nothing.
  const ladder = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 258];

  for (let i = 0; i < n; i++) {
    const base = cost[i];
    const pos = start + i;
    // Literal transition.
    const literalTotal = base + literalPrice[data[pos]];
    if (literalTotal < cost[i + 1]) {
      cost[i + 1] = literalTotal;
      arriveLength[i + 1] = 0;
      arriveDistance[i + 1] = data[pos];
    }
    // Match search, only when three bytes remain in the block.
    if (end - pos >= MATCH_MIN) {
      const found = findMatches(data, pos, end, head, prev, candidateLimit);
      // Register this position in the hash chains for later positions.
      const hash = tripleHash(data, pos);
      prev[pos] = head[hash];
      head[hash] = pos;
      // Offer every candidate at its own full length, and the longest
      // overall at ladder lengths as well: the dynamic program then picks
      // the combination that prices best, not just the longest match.
      for (let k = 0; k < found.count; k++) {
        const top = CAND_LENGTHS[k];
        const total = base + lengthPrice[top] + distancePrice[CAND_DISTANCES[k]];
        if (total < cost[i + top]) {
          cost[i + top] = total;
          arriveLength[i + top] = top;
          arriveDistance[i + top] = CAND_DISTANCES[k];
        }
      }
      if (found.bestLength >= MATCH_MIN) {
        const dc = distancePrice[found.bestDistance];
        for (const l of ladder) {
          if (l > found.bestLength) break;
          const total = base + lengthPrice[l] + dc;
          if (total < cost[i + l]) {
            cost[i + l] = total;
            arriveLength[i + l] = l;
            arriveDistance[i + l] = found.bestDistance;
          }
        }
      }
    } else if (end - pos >= 1 && pos + 2 < data.length) {
      // Too close to the block end for a match: still register the position.
      const hash = tripleHash(data, pos);
      prev[pos] = head[hash];
      head[hash] = pos;
    }
  }

  // Walk back from the block end to recover the token stream.
  const kinds = new Int32Array(n);
  const values = new Int32Array(n);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let count = 0;
  let i = n;
  while (i > 0) {
    const l = arriveLength[i];
    if (l === 0) {
      const b = arriveDistance[i];
      kinds[count] = 0;
      values[count] = b;
      litFreq[b]++;
      count++;
      i--;
    } else {
      const d = arriveDistance[i];
      kinds[count] = l;
      values[count] = d;
      litFreq[LEN.symbol[l]]++;
      distFreq[DIST.symbol[d]]++;
      count++;
      i -= l;
    }
  }
  // Reverse into forward order.
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    let t = kinds[a];
    kinds[a] = kinds[b];
    kinds[b] = t;
    t = values[a];
    values[a] = values[b];
    values[b] = t;
  }
  litFreq[256]++; // end of block
  return { kinds, values, count, litFreq, distFreq };
}

// ---------------------------------------------------------------------------
// Dynamic block header: the literal/length + distance code lengths, encoded
// with run-length codes 16/17/18, and the code-length Huffman code.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface HeaderPlan {
  litLens: Uint8Array;
  distLens: Uint8Array;
  clLens: Uint8Array;
  clCodes: Uint16Array;
  runSymbols: number[];
  runExtras: number[];
  hlit: number;
  hdist: number;
  hclen: number;
  headerBits: number;
}

function encodeLengthRuns(litLens: Uint8Array, distLens: Uint8Array, hlit: number, hdist: number): HeaderPlan {
  const all = new Uint8Array(hlit + hdist);
  all.set(litLens.subarray(0, hlit), 0);
  all.set(distLens.subarray(0, hdist), hlit);
  const runSymbols: number[] = [];
  const runExtras: number[] = [];
  const clFreq = new Uint32Array(19);
  const push = (sym: number, extra: number): void => {
    runSymbols.push(sym);
    runExtras.push(extra);
    clFreq[sym]++;
  };
  let i = 0;
  while (i < all.length) {
    const value = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === value) run++;
    if (value === 0) {
      let remaining = run;
      while (remaining >= 11) {
        const chunk = Math.min(remaining, 138);
        push(18, chunk - 11);
        remaining -= chunk;
      }
      if (remaining >= 3) {
        push(17, remaining - 3);
        remaining = 0;
      }
      while (remaining-- > 0) push(0, 0);
    } else {
      push(value, 0);
      let remaining = run - 1;
      while (remaining >= 3) {
        const chunk = Math.min(remaining, 6);
        push(16, chunk - 3);
        remaining -= chunk;
      }
      while (remaining-- > 0) push(value, 0);
    }
    i += run;
  }
  const clLens = huffmanLengths(clFreq, 7);
  const clCodes = codeTable(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (let k = 0; k < runSymbols.length; k++) {
    headerBits += clLens[runSymbols[k]];
    if (runSymbols[k] === 16) headerBits += 2;
    else if (runSymbols[k] === 17) headerBits += 3;
    else if (runSymbols[k] === 18) headerBits += 7;
  }
  return { litLens, distLens, clLens, clCodes, runSymbols, runExtras, hlit, hdist, hclen, headerBits };
}

function planDynamicHeader(litFreq: Uint32Array, distFreq: Uint32Array): HeaderPlan {
  let litLens = huffmanLengths(litFreq, 15);
  let distLens = huffmanLengths(distFreq, 15);
  // A code with fewer than two used symbols is not a valid dynamic code:
  // give a second symbol length 1 so the header stays well formed.
  const ensureTwo = (lens: Uint8Array, hi: number): Uint8Array => {
    let used = 0;
    let first = -1;
    for (let s = 0; s < hi; s++) {
      if (lens[s] > 0) {
        used++;
        if (first < 0) first = s;
      }
    }
    if (used < 2) {
      const out = Uint8Array.from(lens);
      for (let s = 0; s < hi; s++) {
        if (s !== first && out[s] === 0) {
          out[s] = 1;
          break;
        }
      }
      return out;
    }
    return lens;
  };
  litLens = ensureTwo(litLens, 286);
  distLens = ensureTwo(distLens, 30);
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const plan = encodeLengthRuns(litLens, distLens, hlit, hdist);
  plan.litLens = litLens;
  plan.distLens = distLens;
  return plan;
}

// Emit one block's tokens with a dynamic header, or a fixed-Huffman block,
// whichever is smaller in bits; if both would be larger than the raw bytes,
// store the block uncompressed instead (so no input can ever make the
// encoder grow the stream past its own buffer). Returns the bit count written.
function writeBlock(
  sink: BitSink,
  tokens: TokenStream,
  isFinal: boolean,
  data: Uint8Array,
  start: number,
  end: number,
): number {
  const startBits = sink.bytePos * 8 + sink.bitCount;
  const plan = planDynamicHeader(tokens.litFreq, tokens.distFreq);
  const litCodes = codeTable(plan.litLens);
  const distCodes = codeTable(plan.distLens);
  // Bit cost of the tokens under the dynamic code.
  let dynamicBits = plan.headerBits;
  let fixedBits = 3;
  const fixedCodes = codeTable(FIXED_LIT_LENS);
  for (let t = 0; t < tokens.count; t++) {
    if (tokens.kinds[t] === 0) {
      const b = tokens.values[t];
      dynamicBits += plan.litLens[b];
      fixedBits += FIXED_LIT_LENS[b];
    } else {
      const l = tokens.kinds[t];
      const d = tokens.values[t];
      dynamicBits += plan.litLens[LEN.symbol[l]] + LEN.extra[l] + plan.distLens[DIST.symbol[d]] + DIST.extra[d];
      fixedBits += FIXED_LIT_LENS[LEN.symbol[l]] + LEN.extra[l] + 5 + DIST.extra[d];
    }
  }
  dynamicBits += plan.litLens[256];
  fixedBits += FIXED_LIT_LENS[256];
  const rawBits = (end - start) * 8;
  if (Math.min(dynamicBits, fixedBits) > rawBits + 40) {
    // Store the block raw, in stored sub-blocks of at most 65,535 bytes.
    let at = start;
    for (;;) {
      const chunk = Math.min(65535, end - at);
      const last = at + chunk >= end;
      sink.bit(isFinal && last ? 1 : 0);
      sink.bits(0, 2); // BTYPE 00, stored
      sink.byteAlign();
      sink.putByte(chunk & 0xff);
      sink.putByte((chunk >>> 8) & 0xff);
      sink.putByte((~chunk) & 0xff);
      sink.putByte(((~chunk) >>> 8) & 0xff);
      sink.putSlice(data.subarray(at, at + chunk));
      at += chunk;
      if (last) break;
    }
    return sink.bytePos * 8 + sink.bitCount - startBits;
  }
  if (fixedBits <= dynamicBits) {
    sink.bit(isFinal ? 1 : 0);
    sink.bits(1, 2); // BTYPE 01, fixed Huffman
    for (let t = 0; t < tokens.count; t++) {
      if (tokens.kinds[t] === 0) {
        const b = tokens.values[t];
        sink.code(fixedCodes[b], FIXED_LIT_LENS[b]);
      } else {
        const l = tokens.kinds[t];
        const d = tokens.values[t];
        const ls = LEN.symbol[l];
        sink.code(fixedCodes[ls], FIXED_LIT_LENS[ls]);
        sink.bits(l - LEN.base[l], LEN.extra[l]);
        const ds = DIST.symbol[d];
        sink.code(ds, 5); // fixed distance codes are the 5-bit symbol itself, most-significant bit first
        sink.bits(d - DIST.base[d], DIST.extra[d]);
      }
    }
    sink.code(fixedCodes[256], FIXED_LIT_LENS[256]);
  } else {
    sink.bit(isFinal ? 1 : 0);
    sink.bits(2, 2); // BTYPE 10, dynamic Huffman
    sink.bits(plan.hlit - 257, 5);
    sink.bits(plan.hdist - 1, 5);
    sink.bits(plan.hclen - 4, 4);
    for (let k = 0; k < plan.hclen; k++) sink.bits(plan.clLens[CL_ORDER[k]], 3);
    for (let k = 0; k < plan.runSymbols.length; k++) {
      const s = plan.runSymbols[k];
      sink.code(plan.clCodes[s], plan.clLens[s]);
      if (s === 16) sink.bits(plan.runExtras[k], 2);
      else if (s === 17) sink.bits(plan.runExtras[k], 3);
      else if (s === 18) sink.bits(plan.runExtras[k], 7);
    }
    for (let t = 0; t < tokens.count; t++) {
      if (tokens.kinds[t] === 0) {
        const b = tokens.values[t];
        sink.code(litCodes[b], plan.litLens[b]);
      } else {
        const l = tokens.kinds[t];
        const d = tokens.values[t];
        const ls = LEN.symbol[l];
        sink.code(litCodes[ls], plan.litLens[ls]);
        sink.bits(l - LEN.base[l], LEN.extra[l]);
        const ds = DIST.symbol[d];
        sink.code(distCodes[ds], plan.distLens[ds]);
        sink.bits(d - DIST.base[d], DIST.extra[d]);
      }
    }
    sink.code(litCodes[256], plan.litLens[256]);
  }
  return sink.bytePos * 8 + sink.bitCount - startBits;
}

// Adler-32, in the usual chunked form.
export function adlerChecksum(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  let i = 0;
  while (i < data.length) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Compress `data` with optimal parsing and return a whole zlib stream
 * (2-byte header, the DEFLATE blocks, Adler-32). `passes` counts the
 * shortest-path runs: the first is priced by fixed Huffman lengths, each
 * later one by the lengths the previous parse produced. `refineCandidates`
 * caps the chain walk of the refinement passes (the first pass always uses
 * the full walk): a refinement pass mostly re-prices matches the first pass
 * already found, so a short walk there buys nearly the same improvement
 * for much less work.
 */
export function compressOptimal(data: Uint8Array, passes = 2, refineCandidates = CANDIDATE_CAP): Uint8Array {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // Generous bit budget: twice the raw size plus slack, so even an
  // incompressible block (fixed Huffman, ~9 bits a byte) fits with room.
  const sink = new BitSink(2 * n + 65536 + Math.ceil(n / BLOCK_SIZE) * 4096);
  const blocks: { start: number; end: number }[] = [];
  for (let s = 0; s < n; s += BLOCK_SIZE) blocks.push({ start: s, end: Math.min(n, s + BLOCK_SIZE) });
  if (n === 0) blocks.push({ start: 0, end: 0 });
  for (let bi = 0; bi < blocks.length; bi++) {
    const { start, end } = blocks[bi];
    const isFinal = bi === blocks.length - 1;
    // Reset the hash chains at each block start: matches may still reach
    // into earlier blocks through `prev`, but the heads start fresh so the
    // parse of one block never depends on how far an earlier block's walk
    // went — the work per block stays bounded and deterministic.
    head.fill(-1);
    let litLens: Uint8Array = FIXED_LIT_LENS;
    let distLens = new Uint8Array(30).fill(5);
    let tokens: TokenStream | null = null;
    for (let p = 0; p < passes; p++) {
      // Rebuild the chains for this block from the data before it, so a
      // re-parse sees exactly the same match candidates as the first.
      head.fill(-1);
      for (let j = Math.max(0, start - WINDOW_SIZE); j < start; j++) {
        if (j + 2 >= start) break;
        const h = tripleHash(data, j);
        prev[j] = head[h];
        head[h] = j;
      }
      tokens = shortestPath(data, start, end, head, prev, litLens, distLens, p === 0 ? CANDIDATE_CAP : refineCandidates);
      if (p + 1 < passes) {
        litLens = huffmanLengths(tokens.litFreq, 15);
        distLens = huffmanLengths(tokens.distFreq, 15);
      }
    }
    writeBlock(sink, tokens as TokenStream, isFinal, data, start, end);
  }
  sink.byteAlign();
  const bodyLength = sink.bytePos;
  const out = new Uint8Array(bodyLength + 6);
  out.set(sink.data.subarray(0, bodyLength), 2);
  out[0] = 0x78;
  out[1] = 0x9c;
  const checksum = adlerChecksum(data);
  out[bodyLength + 2] = (checksum >>> 24) & 0xff;
  out[bodyLength + 3] = (checksum >>> 16) & 0xff;
  out[bodyLength + 4] = (checksum >>> 8) & 0xff;
  out[bodyLength + 5] = checksum & 0xff;
  return out;
}
