// SPDX-License-Identifier: Apache-2.0
// Reference calculations only. Never substitute these values for a missing UART page.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { observeLaneModel, packedDrawEncoding } from './protocol.ts';

export const digest = (data) => createHash('sha256').update(data).digest('hex');
export const modelHash = '6546ce54b7079a79c8c7b7de96f5d8f1d821eb7fe9b7c906040ae34bd051e4f9';
let weights;
export function reference(pixels) {
  packedDrawEncoding(pixels);
  if (!weights) {
    const data = readFileSync(new URL('e6.json', import.meta.url));
    if (digest(data) !== modelHash) throw Error('Reference weights changed');
    weights = JSON.parse(data);
  }
  const { steps, result } = observeLaneModel(weights, pixels);
  return {
    classId: result.class_id,
    inputSpikes: result.input_spikes,
    hiddenSpikes: result.hidden_spikes,
    scores: result.scores,
    steps: steps.map(({ active, fired, scores, cells }, step) => ({
      step,
      active,
      fired,
      scores,
      cells: cells.map(({ peak, after, fired, refractory }) => ({
        peak,
        after,
        fired,
        hold: refractory,
      })),
    })),
  };
}

// Whole trace equality with an address for the first difference. Extra telemetry
// (nonce, timing and counters) is checked separately by the transport.
export function compareTrace(actual, expected) {
  function equal(a, b, path) {
    if (Array.isArray(b)) {
      if (!Array.isArray(a) || a.length !== b.length) throw Error(path + ' length mismatch');
      b.forEach((v, i) => equal(a[i], v, path + '[' + i + ']'));
    } else if (b !== null && typeof b === 'object') {
      for (const [k, v] of Object.entries(b)) equal(a?.[k], v, path + '.' + k);
    } else if (a !== b) throw Error(path + ' expected ' + String(b) + ' received ' + String(a));
  }
  equal(actual, expected, 'trace');
  return { steps: 8, inputBits: 6272, cells: 2048, scores: 80 };
}
