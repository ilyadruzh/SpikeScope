// SPDX-License-Identifier: Apache-2.0
import { localRead } from '../diagnostic.mjs';

function validTrace(t) {
  const scores = (s) => Array.isArray(s) && s.length === 10 && s.every(Number.isSafeInteger);
  const indices = (a, n) =>
    Array.isArray(a) &&
    a.every((x, i) => Number.isInteger(x) && x >= 0 && x < n && (!i || x > a[i - 1]));
  if (
    !scores(t?.scores) ||
    t.classId !== t.scores.indexOf(Math.max(...t.scores)) ||
    !Array.isArray(t.steps) ||
    t.steps.length !== 8 ||
    !t.steps.every(
      (s, i) =>
        s?.step === i &&
        scores(s.scores) &&
        indices(s.active, 784) &&
        indices(s.fired, 256) &&
        Array.isArray(s.cells) &&
        s.cells.length === 256 &&
        s.cells.every(
          (c, j) =>
            c &&
            c.fired === s.fired.includes(j) &&
            Number.isSafeInteger(c.after) &&
            [0, 1, 2].includes(c.hold) &&
            (c.hold ? c.peak === null : Number.isSafeInteger(c.peak)),
        ),
    ) ||
    t.scores.some((v, i) => v !== t.steps[7].scores[i]) ||
    t.hiddenSpikes !== t.steps.reduce((n, s) => n + s.fired.length, 0) ||
    t.inputSpikes !== t.steps.reduce((n, s) => n + s.active.length, 0)
  )
    throw Error('Incomplete or inconsistent trace');
  return t;
}
export async function describe(origin) {
  const s = JSON.parse(await localRead(origin + '/source', {}, 512 * 1024));
  if (
    !['reference', 'rtl', 'uart'].includes(s?.source) ||
    !/^[0-9a-f]{48}$/.test(s.sessionId) ||
    typeof s.failed !== 'boolean' ||
    typeof s.busy !== 'boolean' ||
    typeof s.loaded !== 'boolean' ||
    (s.source !== 'rtl' && s.fixture != null)
  )
    throw Error('Source schema mismatch');
  if (
    s.source === 'uart' &&
    (!['image', 'program', 'connection'].every((k) => /^[0-9a-f]{64}$/.test(s.evidence?.[k])) ||
      !['sram', 'flash'].includes(s.evidence?.effect))
  )
    throw Error('Missing programming evidence');
  if (s.failed) throw Error('Session changed or failed');
  if (s.source === 'rtl') validTrace(s.fixture);
  return s;
}
export async function draw(origin, source, pixels) {
  if (source.source === 'rtl') throw Error('RTL replay uses a fixed input');
  if (source.busy) throw Error('Busy');
  if (!(pixels instanceof Uint8Array) || pixels.length !== 784) throw Error('Expected 784 pixels');
  const raw = await localRead(
    origin + '/draw',
    {
      method: 'POST',
      body: pixels,
      headers: {
        'content-type': 'application/octet-stream',
        'x-spikescope-session': source.sessionId,
        ...(typeof window === 'undefined' ? { origin } : {}),
      },
    },
    512 * 1024,
  );
  const rows = raw
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x));
  const last = rows.at(-1);
  if (last?.error) throw Error(last.error);
  const t = validTrace(last?.trace);
  if (source.source === 'uart') {
    if (!Number.isFinite(Date.parse(t.capturedAt))) throw Error('Missing UART capture time');
    const run = rows[0].run;
    if (
      rows.length !== 2 ||
      !run ||
      !['nonce', 'runId', 'weightWrites', 'classId', 'cycles', 'roundTripMs'].every(
        (k) => run[k] === t[k] && t[k] != null,
      ) ||
      ![t.computeMs, t.roundTripMs, t.readoutMs].every((v) => Number.isFinite(v) && v >= 0)
    )
      throw Error('Session changed or missing UART result');
  } else if (rows.length !== 1 || t.roundTripMs != null) throw Error('Source mismatch');
  return t;
}
