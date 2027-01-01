/** Normative UART protocol for lif-snn-fpga. Pure TS, no Node imports. */
export const PROTOCOL_VERSION = 1;
export const BOARD_PROFILE = 'lif-snn-fpga/protocol-v1';
export const CLOCK_HZ = 27_000_000;
export const BAUD_RATE = 115_200;
export const REQUEST_SYNC = 0xa5;
export const RESPONSE_SYNC = 0x5a;
export const CMD_INFO = 0x01;
export const CMD_STATS = 0x02;
export const CMD_LOAD_COUNTS = 0x03;
export const CMD_LOAD_BLOCK = 0x04;
export const CMD_COMMIT = 0x05;
export const CMD_RUN = 0x06;
export const CMD_TRACE = 0x07;
export const CMD_CLEAR = 0x08;
export const CMD_RUN_FMT = 0x09;
export const CMD_ERROR = 0xff;
export const MAX_PAYLOAD = 800;
export const MAX_BLOCK_WORDS = 16;
export const MAX_SYNAPSES = 16_384;
export const DEFAULT_LANES = 2;
export const DEFAULT_HIDDEN = 256;
export const DEFAULT_TIME_STEPS = 8;

export const CAPABILITY_BITS: Array<[number, string]> = [
  [1 << 0, 'stats'],
  [1 << 1, 'load'],
  [1 << 2, 'commit'],
  [1 << 3, 'run'],
  [1 << 4, 'trace'],
  [1 << 5, 'clear'],
  [1 << 6, 'csr_format'],
  [1 << 7, 'native_trace'],
];

export const ERROR_CODES: Record<number, string> = {
  1: 'crc32 mismatch',
  2: 'unknown command',
  3: 'invalid argument',
  4: 'engine busy',
  5: 'weights not committed',
  6: 'weight capacity exceeded',
  7: 'payload length mismatch',
  8: 'snapshot unavailable or expired',
};

export interface SNNModelConfig {
  hidden: number;
  lanes: number;
  time_steps: number;
  data_bits?: number;
  threshold: number;
  leak_shift: number;
  refractory: number;
  max_synapses: number;
}

export interface ExportedModel {
  schema: string;
  profile: string;
  config: SNNModelConfig;
  lane_counts: number[];
  lane_words: number[][];
  model_id?: string;
  model_sha256?: string;
  metrics?: Record<string, unknown>;
  dataset?: Record<string, unknown>;
}

export type Frame = { command: number; payload: Uint8Array };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: ArrayLike<number>): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function encodeFrame(sync: number, command: number, payload: ArrayLike<number>): Uint8Array {
  if (payload.length > MAX_PAYLOAD) throw new Error(`payload exceeds ${MAX_PAYLOAD}`);
  const length = payload.length;
  const crcInput = new Uint8Array(3 + length);
  crcInput[0] = command & 0xff;
  crcInput[1] = length & 0xff;
  crcInput[2] = (length >>> 8) & 0xff;
  for (let i = 0; i < length; i++) crcInput[3 + i] = payload[i];
  const crc = crc32(crcInput);
  const out = new Uint8Array(1 + crcInput.length + 4);
  out[0] = sync;
  out.set(crcInput, 1);
  new DataView(out.buffer).setUint32(1 + crcInput.length, crc, true);
  return out;
}

export const encodeRequest = (command: number, payload: ArrayLike<number> = []): Uint8Array =>
  encodeFrame(REQUEST_SYNC, command, payload);

export class FrameDecoder {
  private buffer: number[] = [];
  private readonly syncByte: number;
  private readonly maxPayload: number;
  constructor(syncByte: number, maxPayload = MAX_PAYLOAD) {
    this.syncByte = syncByte;
    this.maxPayload = maxPayload;
  }

  push(chunk: Uint8Array): Frame[] {
    for (const byte of chunk) this.buffer.push(byte);
    const frames: Frame[] = [];
    while (this.buffer.length) {
      if (this.buffer[0] !== this.syncByte) {
        this.buffer.shift();
        continue;
      }
      if (this.buffer.length < 4) break;
      const length = this.buffer[2] | (this.buffer[3] << 8);
      if (length > this.maxPayload) {
        this.buffer.shift();
        continue;
      }
      const total = 1 + 3 + length + 4;
      if (this.buffer.length < total) break;
      const raw = this.buffer.slice(0, total);
      this.buffer.splice(0, total);
      const view = new DataView(Uint8Array.from(raw).buffer);
      const expected = view.getUint32(4 + length, true);
      const command = raw[1];
      if (crc32(raw.slice(1, 4 + length)) !== expected) continue;
      frames.push({ command, payload: Uint8Array.from(raw.slice(4, 4 + length)) });
    }
    return frames;
  }
}

export const ResponseDecoder = class extends FrameDecoder {
  constructor() {
    super(RESPONSE_SYNC, MAX_PAYLOAD);
  }
};

export function packWord(kind: 0 | 1, src: number, dst: number, weight: number): number {
  if (
    (kind !== 0 && kind !== 1) ||
    src < 0 ||
    src >= 1024 ||
    dst < 0 ||
    dst >= 512 ||
    weight < -128 ||
    weight > 127
  )
    throw new RangeError('invalid synapse word');
  return ((kind << 28) | (src << 18) | (dst << 9) | ((weight & 0xff) << 1)) >>> 0;
}

export function unpackWord(word: number): {
  kind: number;
  src: number;
  dst: number;
  weight: number;
} {
  const value = word >>> 0;
  const raw = (value >>> 1) & 0xff;
  return {
    kind: (value >>> 28) & 0xf,
    src: (value >>> 18) & 0x3ff,
    dst: (value >>> 9) & 0x1ff,
    weight: raw & 0x80 ? raw - 256 : raw,
  };
}

export function weightBlocks(model: ExportedModel): {
  counts: number[];
  blocks: Array<{ lane: number; address: number; words: number[] }>;
} {
  if (model.schema !== 'lif-snn-fpga.model.v1' || laneShapeInvalid(model))
    throw new Error('invalid model schema or lane shape');
  const perLane = model.config.hidden / model.config.lanes;
  if (!Number.isInteger(perLane) || perLane < 1 || perLane > 512)
    throw new Error('hidden/lanes must be an integer in 1..512');
  const localCap = model.config.max_synapses / model.config.lanes;
  for (let lane = 0; lane < model.config.lanes; lane++) {
    if (model.lane_counts[lane] > localCap)
      throw new Error(`lane ${lane} exceeds local capacity ${localCap}`);
    let seenOutput = false;
    for (let i = 0; i < model.lane_counts[lane]; i++) {
      const word = model.lane_words[lane][i];
      if (!Number.isInteger(word) || word < 0 || word > 0xffffffff)
        throw new Error('synapse word must be uint32');
      const rec = unpackWord(word);
      if (rec.kind === 0 && Math.floor(rec.dst / perLane) !== lane)
        throw new Error(
          `input synapse dst=${rec.dst} belongs to lane ${Math.floor(rec.dst / perLane)}, stored in lane ${lane}`,
        );
      if (rec.kind !== 0 && rec.kind !== 1) throw new Error(`invalid synapse kind ${rec.kind}`);
      if (rec.kind === 1) seenOutput = true;
      else if (seenOutput)
        throw new Error(
          `lane ${lane} index ${i}: input synapse placed after output synapse (input prefix required)`,
        );
    }
  }
  const blocks: Array<{ lane: number; address: number; words: number[] }> = [];
  for (let lane = 0; lane < model.config.lanes; lane++) {
    for (let address = 0; address < model.lane_counts[lane]; address += MAX_BLOCK_WORDS)
      blocks.push({
        lane,
        address,
        words: model.lane_words[lane].slice(address, address + MAX_BLOCK_WORDS),
      });
  }
  return { counts: model.lane_counts, blocks };
}

function laneShapeInvalid(model: ExportedModel): boolean {
  return (
    model.lane_words.length !== model.config.lanes ||
    model.lane_counts.length !== model.config.lanes ||
    model.lane_words.some((words, lane) => words.length !== model.lane_counts[lane])
  );
}

export function encodeLoadBlock(lane: number, address: number, words: number[]): Uint8Array {
  if (
    !Number.isInteger(lane) ||
    !Number.isInteger(address) ||
    address < 0 ||
    words.length < 1 ||
    words.length > MAX_BLOCK_WORDS
  )
    throw new RangeError('invalid block range');
  const body = new Uint8Array(4 + words.length * 4);
  body[0] = lane;
  new DataView(body.buffer).setUint16(1, address, true);
  body[3] = words.length;
  const view = new DataView(body.buffer);
  words.forEach((word, i) => view.setUint32(4 + i * 4, word >>> 0, true));
  return encodeRequest(CMD_LOAD_BLOCK, body);
}

export const encodeInfo = (): Uint8Array => encodeRequest(CMD_INFO);
export const encodeStats = (): Uint8Array => encodeRequest(CMD_STATS);
export const encodeTrace = (): Uint8Array => encodeRequest(CMD_TRACE);
export const encodeCommit = (total: number): Uint8Array => {
  const p = new Uint8Array(2);
  new DataView(p.buffer).setUint16(0, total, true);
  return encodeRequest(CMD_COMMIT, p);
};
export const encodeLoadCounts = (counts: number[]): Uint8Array => {
  const p = new Uint8Array(counts.length * 2);
  const view = new DataView(p.buffer);
  counts.forEach((count, i) => view.setUint16(i * 2, count, true));
  return encodeRequest(CMD_LOAD_COUNTS, p);
};
export interface CsrWeightPlan {
  counts: number[];
  blocks: Array<{ lane: number; address: number; words: number[] }>;
  inputTotal: number;
  totalBlockWords: number;
  format: 'csr18-dense-wout';
}

export const CSR_REGION_IN = 0x0000;
export const CSR_REGION_PTR = 0x4000;
export const CSR_REGION_WOUT = 0x8000;

export function csrWeightBlocks(model: ExportedModel, localCap = 16_384): CsrWeightPlan {
  if (model.schema !== 'lif-snn-fpga.model.v1' || laneShapeInvalid(model))
    throw new Error('invalid model schema or lane shape');
  const perLane = model.config.hidden / model.config.lanes;
  if (!Number.isInteger(perLane) || perLane < 1 || perLane > 204)
    throw new Error('csr packer supports integer per-lane hidden in 1..204');
  if (!Number.isInteger(localCap) || localCap < 1 || localCap > 16_384)
    throw new RangeError('csr localCap must be in 1..16384');
  const hidden = model.config.hidden;
  const wOutMat = new Int32Array(hidden * 10);
  const laneIn: Array<Array<{ localDst: number; src: number; weight: number }>> = Array.from(
    { length: model.config.lanes },
    () => [],
  );
  for (let lane = 0; lane < model.config.lanes; lane++) {
    let seenOutput = false;
    for (let i = 0; i < model.lane_counts[lane]; i++) {
      const rec = unpackWord(model.lane_words[lane][i]);
      if (rec.kind === 0) {
        if (seenOutput) throw new Error(`lane ${lane}: input synapse after output synapse`);
        if (Math.floor(rec.dst / perLane) !== lane)
          throw new Error(`input synapse dst=${rec.dst} does not belong to lane ${lane}`);
        if (rec.src >= 784) throw new Error(`input synapse src=${rec.src} out of range`);
        laneIn[lane].push({ localDst: rec.dst - lane * perLane, src: rec.src, weight: rec.weight });
      } else if (rec.kind === 1) {
        seenOutput = true;
        if (rec.src >= hidden || rec.dst >= 10)
          throw new Error(`output synapse endpoint (${rec.src},${rec.dst}) out of range`);
        wOutMat[rec.src * 10 + rec.dst] += rec.weight;
      } else throw new Error(`invalid synapse kind ${rec.kind}`);
    }
  }
  for (let i = 0; i < wOutMat.length; i++)
    if (wOutMat[i] < -128 || wOutMat[i] > 127)
      throw new Error(`summed dense output weight at ${i} exceeds int8 range`);

  const counts: number[] = [];
  const blocks: Array<{ lane: number; address: number; words: number[] }> = [];
  let inputTotal = 0;
  const pushBlocks = (lane: number, base: number, allWords: number[]) => {
    for (let off = 0; off < allWords.length; off += MAX_BLOCK_WORDS)
      blocks.push({ lane, address: base + off, words: allWords.slice(off, off + MAX_BLOCK_WORDS) });
  };
  for (let lane = 0; lane < model.config.lanes; lane++) {
    const byDst: Array<Array<{ src: number; weight: number }>> = Array.from(
      { length: perLane },
      () => [],
    );
    for (const item of laneIn[lane])
      byDst[item.localDst].push({ src: item.src, weight: item.weight });
    const ptr: number[] = [0];
    const entries: number[] = [];
    for (let d = 0; d < perLane; d++) {
      byDst[d].sort((a, b) => a.src - b.src);
      for (const item of byDst[d]) entries.push(((item.src << 8) | (item.weight & 0xff)) >>> 0);
      ptr.push(entries.length);
    }
    if (entries.length > localCap)
      throw new Error(
        `lane ${lane} CSR input entries ${entries.length} exceed localCap ${localCap}`,
      );
    const wOutWords: number[] = [];
    for (let h = 0; h < perLane; h++)
      for (let cls = 0; cls < 10; cls++)
        wOutWords.push(wOutMat[(lane * perLane + h) * 10 + cls] & 0xff);
    counts.push(entries.length);
    inputTotal += entries.length;
    pushBlocks(lane, CSR_REGION_PTR, ptr);
    pushBlocks(lane, CSR_REGION_IN, entries);
    pushBlocks(lane, CSR_REGION_WOUT, wOutWords);
  }
  if (inputTotal <= 0 || inputTotal > 65_535)
    throw new Error('invalid total input CSR synapse count');
  const totalBlockWords = blocks.reduce((acc, b) => acc + b.words.length, 0);
  return { counts, blocks, inputTotal, totalBlockWords, format: 'csr18-dense-wout' };
}

export function blocksForCapabilities(
  model: ExportedModel,
  capabilities: readonly string[],
  localCap = 16_384,
): { counts: number[]; blocks: Array<{ lane: number; address: number; words: number[] }> } {
  if (capabilities.includes('csr_format')) {
    const plan = csrWeightBlocks(model, localCap);
    return { counts: plan.counts, blocks: plan.blocks };
  }
  return weightBlocks(model);
}

export const encodeClear = (mode: 0 | 1): Uint8Array => {
  if (mode !== 0 && mode !== 1) throw new RangeError('clear mode must be 0 or 1');
  return encodeRequest(CMD_CLEAR, Uint8Array.of(mode));
};

export type DrawEncoding = 'raw' | 'levels3' | 'bitmap';

// v1 has no RUN_FMT capability bit. Restrict automatic use to the tested
// E6 INFO tuple. csr_format alone describes weights, not the pixel decoder.
export function supportsPackedDraw(id: Record<string, unknown>, caps: readonly string[]) {
  return (
    id.profile === BOARD_PROFILE &&
    id.version === 1 &&
    id.protocol === PROTOCOL_VERSION &&
    id.lanes === 2 &&
    id.hidden === 256 &&
    id.timeSteps === 8 &&
    id.localCapacity === 16384 &&
    id.maxSynapses === 32768 &&
    id.threshold === 1024 &&
    id.leakShift === 3 &&
    id.refractory === 2 &&
    ['run', 'stats', 'trace', 'csr_format'].every((c) => caps.includes(c))
  );
}

// The eight comparisons use thresholds 32,64,...,256. Bitmap decoding
// produces 0/255. It preserves every comparison only in the two outer bins.
export function packedDrawEncoding(pixels: ArrayLike<number>): 'bitmap' | 'levels3' {
  if (pixels.length !== 784) throw new RangeError('pixels must have length 784');
  let binary = true;
  for (let i = 0; i < pixels.length; i++) {
    const px = pixels[i];
    if (!Number.isInteger(px) || px < 0 || px > 255) throw new RangeError('pixels must be bytes');
    if (px >= 32 && px < 224) binary = false;
  }
  return binary ? 'bitmap' : 'levels3';
}

/**
 * Compact-format RUN command (board command 0x09, standard RUN 0x06 reply):
 * - mode 1: 98-byte pixel bitmap (bit (px >= 128) at byte p>>3, bit p&7). The board feeds
 *   equivalent pixels (bit ? 255 : 0), so host reference must use bitmapEquivalentPixels().
 * - mode 2: 392-byte nibble-packed 3-bit levels (px >> 5 in bits [2:0] of each 4-bit nibble,
 *   even pixel in high nibble, odd in low nibble). Board feeds (px >> 5) * 32, which is
 *   mathematically bit-identical to raw px for threshold code (step+1)*(256/TIME_STEPS),
 *   so host reference uses original raw pixels unchanged.
 */
export function bitmapEquivalentPixels(pixels: ArrayLike<number>): number[] {
  if (pixels.length !== 784) throw new RangeError('pixels must have length 784');
  const out = new Array<number>(784);
  for (let i = 0; i < 784; i++) {
    const px = pixels[i];
    if (!Number.isInteger(px) || px < 0 || px > 255) throw new RangeError('pixels must be bytes');
    out[i] = px >= 128 ? 255 : 0;
  }
  return out;
}

export function encodeRunFmt(
  sampleId: number,
  pixels: ArrayLike<number>,
  expected = 255,
  mode: 1 | 2 = 2,
): Uint8Array {
  if (
    pixels.length !== 784 ||
    sampleId < 0 ||
    sampleId > 65535 ||
    (expected !== 255 && (expected < 0 || expected > 9)) ||
    (mode !== 1 && mode !== 2)
  )
    throw new RangeError('invalid compact run arguments');
  for (let i = 0; i < 784; i++) {
    const px = pixels[i];
    if (!Number.isInteger(px) || px < 0 || px > 255) throw new RangeError('pixels must be bytes');
  }
  const p = new Uint8Array(mode === 1 ? 102 : 396);
  new DataView(p.buffer).setUint16(0, sampleId, true);
  p[2] = expected;
  p[3] = mode;
  if (mode === 1) {
    for (let i = 0; i < 784; i++) {
      if (pixels[i] >= 128) p[4 + (i >> 3)] |= 1 << (i & 7);
    }
  } else {
    for (let i = 0; i < 784; i += 2) {
      const hi = (pixels[i] >> 5) & 7;
      const lo = (pixels[i + 1] >> 5) & 7;
      p[4 + (i >> 1)] = (hi << 4) | lo;
    }
  }
  return encodeRequest(CMD_RUN_FMT, p);
}

export function encodeRun(sampleId: number, pixels: ArrayLike<number>, expected = 255): Uint8Array {
  if (
    pixels.length !== 784 ||
    sampleId < 0 ||
    sampleId > 65535 ||
    (expected !== 255 && (expected < 0 || expected > 9))
  )
    throw new RangeError('invalid run_sample arguments');
  const p = new Uint8Array(787);
  new DataView(p.buffer).setUint16(0, sampleId, true);
  p[2] = expected;
  for (let i = 0; i < 784; i++) {
    const pixel = pixels[i];
    if (!Number.isInteger(pixel) || pixel < 0 || pixel > 255)
      throw new RangeError('pixels must be bytes');
    p[3 + i] = pixel;
  }
  return encodeRequest(CMD_RUN, p);
}

export type BoardResponse =
  | {
      kind: 'info';
      version: number;
      protocol: number;
      lanes: number;
      timeSteps: number;
      hidden: number;
      localCapacity: number;
      maxSynapses: number;
      threshold: number;
      leakShift: number;
      refractory: number;
      capabilities: string[];
    }
  | {
      kind: 'stats';
      uptimeCycles: bigint;
      samples: number;
      spikes: number;
      weightWrites: number;
      frameErrors: number;
      commandErrors: number;
      busy: number;
      weightsReady: boolean;
      synTotal: number;
    }
  | { kind: 'ack'; command: number; status: number; value: number }
  | {
      kind: 'run';
      status: number;
      classId: number;
      sampleId: number;
      scores: number[];
      hiddenSpikes: number;
      inputSpikes: number;
      cycles: number;
      expected: number;
      match: number;
    }
  | { kind: 'trace'; words: number[]; items: Array<{ step: number; neuron: number }> }
  | { kind: 'error'; original: number; code: number };

const STATS_REPLY_SIZE = 28;
const RUN_REPLY_SIZE = 34;
export const TRACE_LIMIT = 32;
const traceSize = (count: number) => 1 + count * Uint32Array.BYTES_PER_ELEMENT;

// Serialized size of the three request/reply pairs used by the drawing panel.
// The board protocol defines message sizes, the panel only supplies the count.
export function drawWireBytes(events: number, encoding: DrawEncoding = 'raw'): number {
  if (!Number.isInteger(events) || events < 0 || events > TRACE_LIMIT) {
    throw new RangeError('invalid v1 trace length');
  }
  if (!['raw', 'bitmap', 'levels3'].includes(encoding))
    throw new RangeError('unknown draw encoding');
  const pixels = new Uint8Array(784);
  const run =
    encoding === 'raw'
      ? encodeRun(0, pixels)
      : encodeRunFmt(0, pixels, 255, encoding === 'bitmap' ? 1 : 2);
  const replySize = (command: number, size: number) =>
    encodeFrame(RESPONSE_SYNC, command, new Uint8Array(size)).byteLength;
  return (
    encodeStats().byteLength +
    replySize(CMD_STATS, STATS_REPLY_SIZE) +
    run.byteLength +
    replySize(CMD_RUN, RUN_REPLY_SIZE) +
    encodeTrace().byteLength +
    replySize(CMD_TRACE, traceSize(events))
  );
}

export function decodeResponse(frame: Frame): BoardResponse {
  const p = frame.payload;
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  if (frame.command === CMD_ERROR) return { kind: 'error', original: p[0] ?? 0, code: p[1] ?? 0 };
  if (frame.command === CMD_INFO && p.length === 20) {
    return {
      kind: 'info',
      version: p[4],
      protocol: p[5],
      lanes: p[6],
      timeSteps: p[7],
      hidden: view.getUint16(8, true),
      localCapacity: view.getUint16(10, true),
      maxSynapses: view.getUint16(12, true),
      threshold: view.getUint16(14, true),
      leakShift: p[16],
      refractory: p[17],
      capabilities: CAPABILITY_BITS.filter(([bit]) => (view.getUint16(18, true) & bit) !== 0).map(
        ([, name]) => name,
      ),
    };
  }
  if (frame.command === CMD_STATS && p.length === STATS_REPLY_SIZE) {
    return {
      kind: 'stats',
      uptimeCycles: view.getBigUint64(0, true),
      samples: view.getUint32(8, true),
      spikes: view.getUint32(12, true),
      weightWrites: view.getUint32(16, true),
      frameErrors: view.getUint16(20, true),
      commandErrors: view.getUint16(22, true),
      busy: p[24],
      weightsReady: p[25] !== 0,
      synTotal: view.getUint16(26, true),
    };
  }
  if (
    (frame.command === CMD_LOAD_COUNTS ||
      frame.command === CMD_LOAD_BLOCK ||
      frame.command === CMD_COMMIT ||
      frame.command === CMD_CLEAR) &&
    p.length === 4
  ) {
    return {
      kind: 'ack',
      command: frame.command,
      status: p[0],
      value: (p[1] | (p[2] << 8) | (p[3] << 16)) >>> 0,
    };
  }
  if (frame.command === CMD_RUN && p.length === RUN_REPLY_SIZE) {
    return {
      kind: 'run',
      status: p[0],
      classId: p[1],
      sampleId: view.getUint16(2, true),
      scores: Array.from({ length: 10 }, (_, i) => view.getInt16(4 + i * 2, true)),
      hiddenSpikes: view.getUint16(24, true),
      inputSpikes: view.getUint16(26, true),
      cycles: view.getUint32(28, true),
      expected: p[32],
      match: p[33],
    };
  }
  if (frame.command === CMD_TRACE && p.length >= 1 && p.length === traceSize(p[0])) {
    const words = Array.from({ length: p[0] }, (_, i) => view.getUint32(1 + i * 4, true));
    return {
      kind: 'trace',
      words,
      items: words.map((word) => ({ step: word & 0xff, neuron: (word >>> 8) & 0xffff })),
    };
  }
  return { kind: 'error', original: frame.command, code: 7 };
}
