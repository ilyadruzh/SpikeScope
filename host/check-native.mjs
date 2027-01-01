// SPDX-License-Identifier: Apache-2.0
// Run only against an already programmed, idle board. This file cannot program it.
import { programmingEvidence } from './program.mjs';
export { checkProgramming } from './program.mjs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { capture, assertNative } from './native.mjs';
import { encodeInfo, encodeStats, decodeResponse, packedDrawEncoding } from './wire.ts';
import { example } from './examples.mjs';
import { reference, compareTrace, modelHash, digest } from './reference.mjs';
import { loadWeights } from './server.mjs';
import { openNative } from './device.mjs';

export const vectors = () => [
  ['blank', new Uint8Array(784)],
  ['full', new Uint8Array(784).fill(255)],
  [
    'bins',
    Uint8Array.from(
      { length: 784 },
      (_, i) => [0, 31, 32, 63, 64, 127, 128, 223, 224, 255][i % 10],
    ),
  ],
  ...[0, 1, 2, 7].map((n) => ['stroke-' + n, example(n)]),
  ['repeat-2', example(2)],
];
function requireOk(ok, detail) {
  if (!ok) throw Error(detail);
}

export async function exercise(exchange, samples, progress = () => {}) {
  const stats = async () => {
    const s = decodeResponse(await exchange(encodeStats()));
    requireOk(
      s.kind === 'stats' && !s.busy && s.weightsReady && s.synTotal === 30638,
      'Expected idle E6 weights',
    );
    return s;
  };
  assertNative(await exchange(encodeInfo()));
  let previous = await stats();
  const rows = [];
  for (const [name, pixels] of samples) {
    const expected = reference(pixels);
    const read = await capture(exchange, pixels, rows.length + 1);
    const fields = compareTrace(read, expected);
    const now = await stats();
    requireOk(
      read.weightWrites === previous.weightWrites &&
        read.runId === (previous.samples + 1) >>> 0 &&
        now.samples === read.runId &&
        now.weightWrites === previous.weightWrites &&
        now.frameErrors === previous.frameErrors &&
        now.commandErrors === previous.commandErrors &&
        now.spikes === (previous.spikes + read.hiddenSpikes) >>> 0 &&
        now.uptimeCycles > previous.uptimeCycles,
      'Counters changed outside the expected run at ' + name,
    );
    const { classId, cycles, computeMs, roundTripMs, readoutMs, runId, nonce } = read;
    const row = {
      name,
      input: digest(pixels),
      encoding: packedDrawEncoding(pixels),
      fields,
      classId,
      cycles,
      computeMs,
      roundTripMs,
      readoutMs,
      runId,
      nonce,
      trace: digest(JSON.stringify(read.steps)),
    };
    rows.push(row);
    progress(row);
    previous = now;
  }
  requireOk(rows.length > 0, 'No comparisons');
  return rows;
}

export function mode(v) {
  if (v.plan && Object.keys(v).length === 1) return 'plan';
  if (v['confirm-hil'] && v.connection && v.tty && v.program && v.image && !v.plan) return 'board';
  throw Error(
    'Choose --plan alone or --confirm-hil --connection ID --tty PATH --program FILE --image FILE [--load-e6]',
  );
}
async function main() {
  const { values: v } = parseArgs({
    options: {
      plan: { type: 'boolean' },
      'confirm-hil': { type: 'boolean' },
      'load-e6': { type: 'boolean' },
      connection: { type: 'string' },
      tty: { type: 'string' },
      program: { type: 'string' },
      image: { type: 'string' },
    },
  });
  const selected = mode(v);
  const cases = vectors();
  if (selected === 'plan') {
    console.log(
      JSON.stringify({
        source: 'reference',
        hardwareTested: false,
        weights: modelHash,
        cases: cases.map(([name, pixels]) => ({
          name,
          input: digest(pixels),
          expected: reference(pixels).classId,
        })),
      }),
    );
    return;
  }
  const { image, program, connection, effect } = programmingEvidence(v);
  const { session, exchange } = await openNative(v);
  let rows;
  try {
    if (v['load-e6']) await loadWeights(exchange);
    rows = await exercise(exchange, cases, (row) => console.error(JSON.stringify(row)));
  } finally {
    await session.close();
  }
  console.log(
    JSON.stringify({
      schema: 'spikescope.hil.v1',
      status: 'passed',
      source: 'uart',
      time: new Date().toISOString(),
      image,
      program,
      connection,
      effect,
      referenceWeights: modelHash,
      uploadedHere: !!v['load-e6'],
      rows,
    }),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(JSON.stringify({ status: 'failed', error: error.message }));
    process.exitCode = 1;
  });
