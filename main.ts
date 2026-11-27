// main.ts — png-squeeze-01 entry: squeeze each 1280x720 screenshot into the
// smallest lossless PNG it can, in one run over the whole set.
//
// The pipeline, in my own arrangement (the approach follows the kit's
// published screen: inspect the image, try colour-type and palette forms
// with per-row filters, weigh each by zlib, then re-encode the winner as
// tightly as I can):
//   1. Read the input PNG with my own reader (chunks, CRC, inflate,
//      unfilter) and expand it to RGBA.
//   2. Inspect it: opaque? grey? at most 256 colours? a single transparent
//      value that no opaque pixel uses?
//   3. Build candidate forms — palette (ordered by count, by luminance, by
//      a Z-order locality order, and by first appearance), grey / grey+alpha
//      / RGB / RGBA, with a tRNS key when one transparent value exists —
//      each with candidate per-row filter plans (fixed 0/1/2/4, the PNG
//      spec's minimum-sum heuristic, fewest-distinct-byte-pairs, and a
//      compressed plan, which weighs each filter by compressing the row with
//      zlib at level 4 after the 32 KiB already written).
//   4. Screen every candidate with zlib level 6 and keep the smallest total
//      file (IDAT plus PLTE/tRNS chunk bytes).
//   5. Re-encode the winner three ways and keep the smallest: zlib level 9
//      (default strategy), zlib level 9 (filtered strategy), and my own
//      optimal-parsing DEFLATE (deflate.ts), which chooses matches by
//      shortest path and re-prices them with the Huffman lengths it produces.
//   6. Write the PNG with only IHDR, PLTE, tRNS, IDAT, IEND — nothing else.
//      Every pixel's R, G, B and alpha are preserved exactly, including the
//      RGB of fully transparent pixels (they live in the palette / tRNS key,
//      never zeroed).
//
// Deterministic by construction: no clock, no randomness, no environment
// reads beyond the input/output directories. Only node:fs, node:path and
// node:zlib are used, plus ./deflate.ts.
//
// Practice-set result (kit scorer, 2026-11-27): total 715,624 against the
// house baseline's 420,399, all 8 instances exact, wall about 29 s.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { compressOptimal } from './deflate.ts';

const IMAGE_WIDTH = 1280;
const IMAGE_HEIGHT = 720;
const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10];

// ---------------------------------------------------------------------------
// CRC-32 (the ISO 3309 polynomial PNG uses), built from its definition.
function buildCrcTable(): Int32Array {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
}
const CRC_TABLE = buildCrcTable();

function crc(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG reading (my own reader for the contest's accepted subset).

interface Picture {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function readPng(bytes: Uint8Array): Picture {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_MAGIC[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) throw new Error('truncated chunk');
    if (crc(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC in ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || idat.length === 0) throw new Error('missing IEND/IDAT');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (channels === undefined) throw new Error('unsupported colour type ' + colourType);
  const stride = width * channels;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflated size');
  // Unfilter row by row.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const prev = o - stride;
    for (let i = 0; i < stride; i++) {
      const v = raw[src + i];
      const a = i >= channels ? samples[o + i - channels] : 0;
      const b = y > 0 ? samples[prev + i] : 0;
      const c = y > 0 && i >= channels ? samples[prev + i - channels] : 0;
      let r: number;
      if (filter === 0) r = v;
      else if (filter === 1) r = v + a;
      else if (filter === 2) r = v + b;
      else if (filter === 3) r = v + ((a + b) >> 1);
      else if (filter === 4) r = v + paeth(a, b, c);
      else throw new Error('bad filter ' + filter);
      samples[o + i] = r & 0xff;
    }
  }
  // Expand to RGBA, keeping every channel exactly (including the RGB of
  // fully transparent pixels, which the palette / tRNS key carries).
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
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
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG writing (only the chunks the contest reads).

function assemblePng(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_MAGIC, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let k = 0; k < 4; k++) out[at + 4 + k] = type.charCodeAt(k);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrChunk(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// Filters.

function applyFilter(kind: number, current: Uint8Array, previous: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = current.length;
  if (kind === 0) {
    out.set(current);
  } else if (kind === 1) {
    for (let i = 0; i < n; i++) out[i] = current[i] - (i >= bpp ? current[i - bpp] : 0);
  } else if (kind === 2) {
    for (let i = 0; i < n; i++) out[i] = current[i] - (previous === null ? 0 : previous[i]);
  } else if (kind === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = current[i] - (((i >= bpp ? current[i - bpp] : 0) + (previous === null ? 0 : previous[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? current[i - bpp] : 0;
      const b = previous === null ? 0 : previous[i];
      const c = previous !== null && i >= bpp ? previous[i - bpp] : 0;
      out[i] = current[i] - paeth(a, b, c);
    }
  }
}

// Sum of the signed magnitudes of a filtered row (the PNG spec's heuristic).
function absoluteSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct adjacent byte pairs a filtered row holds.
function distinctPairs(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// One per-row filter plan: a fixed filter, or a heuristic that picks the
// best filter for each row on its own.
type FilterPlan =
  | { kind: 'fixed'; value: number }
  | { kind: 'lowest-sum' }
  | { kind: 'fewest-pairs' }
  | { kind: 'compressed' };

const CONTEXT_BYTES = 32768;
const COMPRESS_LEVEL = 4;

function filterSamples(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  plan: FilterPlan,
  out: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trials.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const current = samples.subarray(y * stride, (y + 1) * stride);
    const previous = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (plan.kind === 'fixed') {
      out[at] = plan.value;
      applyFilter(plan.value, current, previous, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = out.subarray(Math.max(0, at - CONTEXT_BYTES), at);
    let chosen = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      applyFilter(t, current, previous, bpp, trials[t].subarray(1));
      let cost: number;
      if (plan.kind === 'lowest-sum') cost = absoluteSum(trials[t].subarray(1));
      else if (plan.kind === 'fewest-pairs') cost = distinctPairs(trials[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trials[t], before.length === 0
          ? { level: COMPRESS_LEVEL, memLevel: 9 }
          : { level: COMPRESS_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        chosen = t;
      }
    }
    out.set(trials[chosen], at);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Image inspection and candidate forms.

interface PixelColour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
  first: number;
}

interface Inspection {
  opaque: boolean;
  grey: boolean;
  colours: PixelColour[] | null;
}

function inspectPixels(rgba: Uint8Array): Inspection {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, { count: number; first: number }>();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
      const hit = counts.get(word);
      if (hit === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(word, { count: 1, first: i });
      } else hit.count++;
    }
  }
  if (tooMany) return { opaque, grey, colours: null };
  const colours: PixelColour[] = [];
  for (const [word, info] of counts) {
    colours.push({
      r: word & 0xff,
      g: (word >>> 8) & 0xff,
      b: (word >>> 16) & 0xff,
      a: (word >>> 24) & 0xff,
      word,
      count: info.count,
      first: info.first,
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is exactly that value at alpha 0,
// and no opaque pixel uses the value.
function singleTransparentValue(rgba: Uint8Array, grey: boolean): number | null {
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

function extractChannels(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Z-order code of an RGB colour: the bits of R, G and B interleaved, so
// colours that are close in RGB space sort close together. That keeps
// neighbouring palette indices numerically near, which the compressor likes.
function zOrder(r: number, g: number, b: number): number {
  let m = 0;
  for (let k = 0; k < 8; k++) {
    m |= ((r >> k) & 1) << (3 * k);
    m |= ((g >> k) & 1) << (3 * k + 1);
    m |= ((b >> k) & 1) << (3 * k + 2);
  }
  return m >>> 0;
}

type PaletteOrder = 'count' | 'luminance' | 'zorder' | 'first';

function orderPalette(colours: PixelColour[], order: PaletteOrder): PixelColour[] {
  const luminance = (c: PixelColour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    // Transparent entries first, so the tRNS chunk is short.
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    if (order === 'zorder') return zOrder(x.r, x.g, x.b) - zOrder(y.r, y.g, y.b) || x.word - y.word;
    if (order === 'first') return x.first - y.first || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

interface Candidate {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  plans: FilterPlan[];
  label: string;
}

function paletteCandidate(rgba: Uint8Array, colours: PixelColour[], order: PaletteOrder, plans: FilterPlan[]): Candidate {
  const entries = orderPalette(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(word) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, plans, label: 'palette-' + order };
}

function candidateForms(rgba: Uint8Array): Candidate[] {
  const { opaque, grey, colours } = inspectPixels(rgba);
  const forms: Candidate[] = [];
  if (colours !== null) {
    forms.push(paletteCandidate(rgba, colours, 'count', [{ kind: 'fixed', value: 0 }]));
    forms.push(paletteCandidate(rgba, colours, 'luminance', [{ kind: 'fixed', value: 0 }, { kind: 'lowest-sum' }, { kind: 'compressed' }]));
    forms.push(paletteCandidate(rgba, colours, 'zorder', [{ kind: 'fixed', value: 0 }, { kind: 'lowest-sum' }]));
    forms.push(paletteCandidate(rgba, colours, 'first', [{ kind: 'fixed', value: 0 }]));
    if (!grey) return forms;
  }
  // A palette holds a grey image too, but the plain grey form is tried as
  // well: it is one byte a pixel either way, and its filters differ.
  const key = opaque ? null : singleTransparentValue(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({
    colourType: ct,
    bpp,
    samples: extractChannels(rgba, ct),
    plte: null,
    trns,
    plans: [
      { kind: 'fixed', value: 0 },
      { kind: 'fixed', value: 1 },
      { kind: 'fixed', value: 2 },
      { kind: 'fixed', value: 4 },
      { kind: 'lowest-sum' },
      { kind: 'fewest-pairs' },
      { kind: 'compressed' },
    ],
    label: 'ct' + ct + (key !== null ? '-key' : ''),
  });
  return forms;
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function auxiliaryBytes(form: Candidate): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

interface Winner {
  form: Candidate;
  plan: FilterPlan;
  data: Uint8Array;
  compressed: Uint8Array;
  bytes: number;
}

function pickWinner(rgba: Uint8Array, width: number, height: number): Winner {
  let best: Winner | null = null;
  for (const form of candidateForms(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = auxiliaryBytes(form);
    for (const plan of form.plans) {
      const data = filterSamples(form.samples, width, height, form.bpp, plan, new Uint8Array(size));
      const compressed = deflateSync(data, SCREEN);
      const bytes = compressed.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, plan, data, compressed: new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.length), bytes };
      }
    }
  }
  return best as Winner;
}

function renderPng(width: number, height: number, form: Candidate, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrChunk(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemblePng(chunks);
}

// ---------------------------------------------------------------------------
// One instance: decode, screen, re-encode the winner three ways, keep the
// smallest file. Falls back to copying the input on any failure, so the
// instance is still answered (at stored size) rather than left missing.
function squeezeFile(inputPath: string, outputPath: string): void {
  const bytes = new Uint8Array(readFileSync(inputPath));
  let out: Uint8Array;
  try {
    const image = readPng(bytes);
    if (image.width !== IMAGE_WIDTH || image.height !== IMAGE_HEIGHT) throw new Error('unexpected size');
    const winner = pickWinner(image.rgba, image.width, image.height);
    const form = winner.form;
    const raw = winner.data;
    let bestStream: Uint8Array = winner.compressed;
    let bestTotal = winner.bytes + 57; // signature + IHDR + IEND fixed bytes
    const consider = (stream: Uint8Array): void => {
      const total = stream.length + auxiliaryBytes(form) + 57;
      if (total < bestTotal) {
        bestTotal = total;
        bestStream = stream;
      }
    };
    // zlib level 9, both strategies.
    consider(deflateSync(raw, { level: 9, memLevel: 9 }));
    consider(deflateSync(raw, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }));
    // My own optimal-parsing DEFLATE; keep the zlib result if it is not smaller.
    // Two refinement passes on small streams, one on large ones: the second
    // pass costs as much as the first and buys ~2%, so the big RGB/RGBA
    // streams (nearly 4 MB of filtered data) take one pass to hold the whole
    // run comfortably inside the 60 s wall. The choice is by size, never by
    // the clock, so it is deterministic.
    try {
      const optimal = compressOptimal(raw, raw.length <= 1500000 ? 2 : 1);
      consider(optimal);
    } catch {
      // Fall through to the zlib result.
    }
    out = renderPng(image.width, image.height, form, bestStream);
  } catch {
    out = bytes;
  }
  writeFileSync(outputPath, out);
}

// ---------------------------------------------------------------------------

function run(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(inputDir).sort()) {
    const inputPath = join(inputDir, id, 'image.png');
    mkdirSync(join(outputDir, id), { recursive: true });
    squeezeFile(inputPath, join(outputDir, id, 'image.png'));
  }
}

run();
