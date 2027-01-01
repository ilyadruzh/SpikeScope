// SPDX-License-Identifier: Apache-2.0
import { readFile, stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { example } from '../host/examples.mjs';
import { describe, draw } from './src/native/api.mjs';
import { localOrigin, diagnostic } from './src/diagnostic.mjs';

async function main() {
  const { positionals, values: v } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string', default: '8891' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
      example: { type: 'string' },
      pixels: { type: 'string' },
      'expect-session': { type: 'string' },
    },
  });
  const help =
    'node scope-cli.mjs status|replay|run [--port PORT] [--example 2 | --pixels FILE] [--expect-session ID] [--json]';
  if (v.help) return console.log(help);
  const [action] = positionals;
  if (
    positionals.length !== 1 ||
    !['status', 'run', 'replay'].includes(action) ||
    (action === 'run' ? Number(!!v.example) + Number(!!v.pixels) !== 1 : v.example || v.pixels)
  )
    throw Error(help);
  const origin = localOrigin(v.port);
  const { fixture, ...source } = await describe(origin);
  if (v['expect-session'] !== undefined && v['expect-session'] !== source.sessionId)
    throw Error('Session changed');
  if (action === 'status')
    return console.log(
      v.json
        ? JSON.stringify(source)
        : Object.entries(source)
            .map(([k, x]) => k + ' ' + (typeof x === 'object' ? JSON.stringify(x) : x))
            .join('\n'),
    );
  let trace;
  if (action === 'replay') {
    if (!fixture) throw Error('Select an RTL capture to replay');
    trace = fixture;
  } else {
    if (source.source === 'uart' && !v['expect-session'])
      throw Error('For UART, pass --expect-session ID from status');
    if (v.pixels && (await stat(v.pixels)).size !== 784)
      throw Error('Expected a 784-byte input file');
    trace = await draw(origin, source, v.pixels ? await readFile(v.pixels) : example(v.example));
  }
  if (v.json)
    return console.log(JSON.stringify({ source: source.source, evidence: source.evidence, trace }));
  if (source.evidence)
    console.log(
      'Programming evidence',
      JSON.stringify(source.evidence),
      'Snapshot',
      trace.capturedAt,
    );
  console.log(
    'Source',
    source.source,
    '· prediction',
    trace.classId,
    '· hidden spikes',
    trace.hiddenSpikes,
  );
  console.log('Step    Input   Fired   Leader   Score');
  for (const s of trace.steps) {
    const best = Math.max(...s.scores);
    console.log(
      [s.step + 1, s.active.length, s.fired.length, s.scores.indexOf(best), best]
        .map((x) => String(x).padStart(5))
        .join('   '),
    );
  }
  if (trace.computeMs != null) console.log('Compute (ms)', trace.computeMs.toFixed(3));
  if (trace.roundTripMs != null)
    console.log(
      'Run incl. compute (ms)',
      trace.roundTripMs.toFixed(3),
      '· page readout (ms)',
      trace.readoutMs.toFixed(3),
    );
}
main().catch((e) => {
  console.error(diagnostic(e));
  process.exitCode = 1;
});
