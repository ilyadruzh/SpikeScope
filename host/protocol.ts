/** Legacy API and offline reference. Native capture imports only the wire codec. */
export * from './wire.ts';
import { MAX_BLOCK_WORDS, unpackWord, type SNNModelConfig, type ExportedModel } from './wire.ts';

function retained(v: number, leakShift: number): number {
  if (leakShift === 0) return v;
  return v < 0 ? v - (v >> leakShift) : v + (-v >> leakShift);
}

export function lifStep(
  voltage: number,
  current: number,
  refractoryLeft: number,
  config: SNNModelConfig,
): { v: number; spike: number; refractory: number } {
  const leak = retained(voltage, config.leak_shift);
  const sum = leak + current;
  if (refractoryLeft > 0) return { v: 0, spike: 0, refractory: refractoryLeft - 1 };
  if (sum >= config.threshold) return { v: 0, spike: 1, refractory: config.refractory };
  const minValue = -(2 ** ((config.data_bits ?? 16) - 1));
  return { v: Math.max(sum, minValue), spike: 0, refractory: 0 };
}

export interface InferenceResult {
  class_id: number;
  scores: number[];
  hidden_spikes: number;
  input_spikes: number;
  trace: Array<{ step: number; neuron: number }>;
  trace_words: number[];
}

interface LaneWeightMatrices {
  countsKey: string;
  hidden: number;
  lanes: number;
  wIn: Int32Array;
  wOut: Int32Array;
}

const laneWeightMatrixCache = new WeakMap<number[][], LaneWeightMatrices>();

function laneWeightMatrices(
  config: SNNModelConfig,
  laneWords: number[][],
  laneCounts: number[],
): LaneWeightMatrices {
  const countsKey = laneCounts.join(',');
  const hit = laneWeightMatrixCache.get(laneWords);
  if (
    hit &&
    hit.countsKey === countsKey &&
    hit.hidden === config.hidden &&
    hit.lanes === config.lanes
  )
    return hit;
  const hidden = config.hidden;
  const wIn = new Int32Array(784 * hidden);
  const wOut = new Int32Array(hidden * 10);
  for (let lane = 0; lane < config.lanes; lane++) {
    for (let i = 0; i < laneCounts[lane]; i++) {
      const record = unpackWord(laneWords[lane][i]);
      if (record.kind === 0 && record.src < 784 && record.dst < hidden)
        wIn[record.src * hidden + record.dst] += record.weight;
      if (record.kind === 1 && record.src < hidden && record.dst < 10)
        wOut[record.src * 10 + record.dst] += record.weight;
    }
  }
  const built = { countsKey, hidden, lanes: config.lanes, wIn, wOut };
  laneWeightMatrixCache.set(laneWords, built);
  return built;
}

/** Logical state at a step boundary. This offline value is not an observation. */
export interface LaneStep {
  active: number[];
  fired: number[];
  scores: number[];
  cells: Array<{
    before: number;
    retained: number;
    raw: number;
    current: number;
    refractory: number;
    peak: number | null;
    after: number;
    fired: boolean;
  }>;
}

/** Inspect the same integer run, including steps beyond the UART trace prefix.
 * No buffer owned by the weight cache escapes to the caller. */
export function observeLaneModel(model: ExportedModel, pixels: ArrayLike<number>) {
  const { config, lane_words, lane_counts } = model;
  const steps: LaneStep[] = [];
  const result = runLanes(config, lane_words, lane_counts, pixels, steps);
  const { wIn, wOut } = laneWeightMatrices(config, lane_words, lane_counts);
  return {
    result,
    steps,
    threshold: config.threshold,
    weights: Array.from({ length: config.hidden }, (_, n) =>
      Array.from(wOut.slice(10 * n, 10 * n + 10)),
    ),
    inputs(step: number, neuron: number) {
      if (!Number.isInteger(neuron) || neuron < 0 || neuron >= config.hidden || !steps[step])
        throw new RangeError('invalid neuron or step');
      return steps[step].active
        .map((src) => ({ src, weight: wIn[src * config.hidden + neuron] }))
        .filter((link) => link.weight !== 0)
        .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight) || a.src - b.src);
    },
  };
}

export function inferLaneModel(
  config: SNNModelConfig,
  laneWords: number[][],
  laneCounts: number[],
  pixels: ArrayLike<number>,
): InferenceResult {
  return runLanes(config, laneWords, laneCounts, pixels);
}

function runLanes(
  config: SNNModelConfig,
  laneWords: number[][],
  laneCounts: number[],
  pixels: ArrayLike<number>,
  steps?: LaneStep[],
): InferenceResult {
  if (pixels.length !== 784) throw new RangeError('pixels must have length 784');
  const hidden = config.hidden;
  const { wIn, wOut } = laneWeightMatrices(config, laneWords, laneCounts);
  const voltage = new Int32Array(hidden);
  const refrac = new Int32Array(hidden);
  const scores = new Int32Array(10);
  const thresholdStep = Math.floor(256 / config.time_steps);
  let hiddenSpikes = 0;
  let inputSpikes = 0;
  const trace: Array<{ step: number; neuron: number }> = [];
  for (let step = 0; step < config.time_steps; step++) {
    const snapshot: LaneStep | undefined = steps && {
      active: [],
      fired: [],
      scores: [],
      cells: [],
    };
    const current = new Int32Array(hidden);
    for (let src = 0; src < 784; src++) {
      if (pixels[src] < (step + 1) * thresholdStep) continue;
      snapshot?.active.push(src);
      inputSpikes++;
      for (let neuron = 0; neuron < hidden; neuron++) current[neuron] += wIn[src * hidden + neuron];
    }
    const spikes = new Uint8Array(hidden);
    for (let neuron = 0; neuron < hidden; neuron++) {
      const input = Math.max(-32768, Math.min(32767, current[neuron]));
      const next = lifStep(voltage[neuron], input, refrac[neuron], config);
      if (snapshot) {
        const rest = retained(voltage[neuron], config.leak_shift);
        snapshot.cells.push({
          before: voltage[neuron],
          retained: rest,
          raw: current[neuron],
          current: input,
          refractory: refrac[neuron],
          peak: refrac[neuron] ? null : rest + input,
          after: next.v,
          fired: !!next.spike,
        });
        if (next.spike) snapshot.fired.push(neuron);
      }
      voltage[neuron] = next.v;
      refrac[neuron] = next.refractory;
      spikes[neuron] = next.spike;
      if (next.spike) {
        hiddenSpikes++;
        if (trace.length < 64) trace.push({ step, neuron });
      }
    }
    for (let src = 0; src < hidden; src++) {
      if (!spikes[src]) continue;
      for (let cls = 0; cls < 10; cls++) scores[cls] += wOut[src * 10 + cls];
    }
    for (let cls = 0; cls < 10; cls++) scores[cls] = Math.max(-32768, Math.min(32767, scores[cls]));
    if (snapshot) {
      snapshot.scores = Array.from(scores);
      steps!.push(snapshot);
    }
  }
  let best = 0;
  for (let cls = 1; cls < 10; cls++) if (scores[cls] > scores[best]) best = cls;
  return {
    class_id: best,
    scores: Array.from(scores),
    hidden_spikes: hiddenSpikes,
    input_spikes: inputSpikes,
    trace,
    trace_words: trace.map((item) => ((item.neuron << 8) | item.step) >>> 0),
  };
}

export interface CsrSimulatedMemories {
  inMem: Uint32Array[];
  ptrMem: Uint32Array[];
  woutMem: Uint8Array[];
}

export function simulateCsrBlockWrites(
  lanes: number,
  perLane: number,
  localCap: number,
  blocks: Array<{ lane: number; address: number; words: number[] }>,
): CsrSimulatedMemories {
  const inMem = Array.from({ length: lanes }, () => new Uint32Array(localCap));
  const ptrMem = Array.from({ length: lanes }, () => new Uint32Array(perLane + 1));
  const woutMem = Array.from({ length: lanes }, () => new Uint8Array(perLane * 10));
  for (const b of blocks) {
    if (b.lane < 0 || b.lane >= lanes) throw new Error('block lane out of range');
    if (b.words.length < 1 || b.words.length > MAX_BLOCK_WORDS)
      throw new Error('block word count invalid');
    const region = b.address >>> 14;
    let off = b.address & 0x3fff;
    if ((b.address & 0x3fff) + b.words.length > 16384)
      throw new Error('block crosses region boundary');
    for (const w of b.words) {
      const word = w >>> 0;
      if (region === 0) {
        const src = (word >>> 8) & 0x3ff;
        if (word >>> 18 !== 0) throw new Error('in_mem word upper bits nonzero');
        if (src >= 784) throw new Error('in_mem src out of range');
        if (off >= localCap) throw new Error('in_mem write past localCap');
        inMem[b.lane][off] = word & 0x3ffff;
      } else if (region === 1) {
        if (word > localCap) throw new Error('ptr word invalid');
        if (off > perLane) throw new Error('ptr write past perLane');
        ptrMem[b.lane][off] = word;
      } else if (region === 2) {
        if (word >>> 8 !== 0) throw new Error('wout word upper bits nonzero');
        if (off >= perLane * 10) throw new Error('wout write past end');
        woutMem[b.lane][off] = word & 0xff;
      } else throw new Error('reserved CSR region 3');
      off += 1;
    }
  }
  return { inMem, ptrMem, woutMem };
}

export function inferFromCsrMemories(
  config: SNNModelConfig,
  mem: CsrSimulatedMemories,
  pixels: ArrayLike<number>,
): InferenceResult {
  if (pixels.length !== 784) throw new RangeError('pixels must have length 784');
  const perLane = config.hidden / config.lanes;
  const voltage = new Int32Array(config.hidden);
  const refrac = new Int32Array(config.hidden);
  const scores = new Int32Array(10);
  const thresholdStep = Math.floor(256 / config.time_steps);
  let hiddenSpikes = 0;
  let inputSpikes = 0;
  const trace: Array<{ step: number; neuron: number }> = [];
  for (let step = 0; step < config.time_steps; step++) {
    const threshold = (step + 1) * thresholdStep;
    const current = new Int32Array(config.hidden);
    for (let lane = 0; lane < config.lanes; lane++) {
      for (let ld = 0; ld < perLane; ld++) {
        let acc = 0;
        const start = mem.ptrMem[lane][ld];
        const end = mem.ptrMem[lane][ld + 1];
        for (let k = start; k < end; k++) {
          const w18 = mem.inMem[lane][k];
          const src = (w18 >>> 8) & 0x3ff;
          const raw = w18 & 0xff;
          const weight = raw & 0x80 ? raw - 256 : raw;
          if (pixels[src] >= threshold) acc += weight;
        }
        current[lane * perLane + ld] = Math.max(-32768, Math.min(32767, acc));
      }
    }
    for (let i = 0; i < 784; i++) if (pixels[i] >= threshold) inputSpikes++;
    const spikes = new Uint8Array(config.hidden);
    for (let n = 0; n < config.hidden; n++) {
      const next = lifStep(voltage[n], current[n], refrac[n], config);
      voltage[n] = next.v;
      refrac[n] = next.refractory;
      spikes[n] = next.spike;
      if (next.spike) {
        hiddenSpikes++;
        if (trace.length < 64) trace.push({ step, neuron: n });
      }
    }
    for (let lane = 0; lane < config.lanes; lane++) {
      for (let h = 0; h < perLane; h++) {
        if (!spikes[lane * perLane + h]) continue;
        for (let cls = 0; cls < 10; cls++) {
          const raw = mem.woutMem[lane][h * 10 + cls];
          scores[cls] += raw & 0x80 ? raw - 256 : raw;
        }
      }
    }
    for (let cls = 0; cls < 10; cls++) scores[cls] = Math.max(-32768, Math.min(32767, scores[cls]));
  }
  let best = 0;
  for (let cls = 1; cls < 10; cls++) if (scores[cls] > scores[best]) best = cls;
  return {
    class_id: best,
    scores: Array.from(scores),
    hidden_spikes: hiddenSpikes,
    input_spikes: inputSpikes,
    trace,
    trace_words: trace.map((item) => ((item.neuron << 8) | item.step) >>> 0),
  };
}
