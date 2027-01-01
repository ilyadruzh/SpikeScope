// SPDX-License-Identifier: Apache-2.0
// Transport-neutral capture. No model, trained weights or inference code here.
import { randomBytes } from 'node:crypto';
import {
  BOARD_PROFILE,
  CLOCK_HZ,
  CMD_RUN,
  CMD_ERROR,
  CMD_INFO,
  CMD_STATS,
  ERROR_CODES,
  ResponseDecoder,
  decodeResponse,
  encodeRequest,
  encodeRunFmt,
  encodeStats,
  packedDrawEncoding,
  supportsPackedDraw,
} from './wire.ts';

export const RUN = 10,
  PAGE = 11;
const bytes = (p) => new DataView(p.buffer, p.byteOffset, p.byteLength);
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
function requireValid(ok, what) {
  if (!ok) throw new Error('Invalid Native ' + what);
}

export function assertNative(frame) {
  const id = decodeResponse(frame);
  requireValid(
    frame.command === CMD_INFO &&
      id.kind === 'info' &&
      same(frame.payload.subarray(0, 4), [83, 78, 78, 49]) &&
      id.capabilities.includes('native_trace') &&
      supportsPackedDraw({ ...id, profile: BOARD_PROFILE }, id.capabilities),
    'E6 firmware or missing trace support',
  );
  return id;
}

// The code describes the actual event and stored potential. The missing field
// in each variant is fixed by the hardware representation, never integrated.
export function cell(record) {
  requireValid(Number.isInteger(record) && record >= 0 && record < 262144, 'record');
  const code = record >>> 16,
    value = record & 65535;
  const signed = (value << 16) >> 16;
  switch (code) {
    case 0:
      requireValid(signed < 1024, 'subthreshold voltage');
      return { peak: signed, after: signed, hold: 0, fired: false };
    case 1:
      requireValid(value >= 1024 && value <= 33662, 'spike');
      return { peak: value, after: 0, hold: 0, fired: true };
    case 2:
      requireValid(value >= 4096 && value < 32768, 'clipped voltage');
      return { peak: value - 65536, after: -32768, hold: 0, fired: false };
    case 3:
      requireValid(value === 1 || value === 2, 'hold');
      return { peak: null, after: 0, hold: value, fired: false };
  }
}

export function runRequest(id, pixels, nonce) {
  requireValid(
    Number.isInteger(id) && nonce instanceof Uint8Array && nonce.length === 8,
    'run key',
  );
  const fmt = packedDrawEncoding(pixels) === 'bitmap' ? 1 : 2;
  const body = encodeRunFmt(id, pixels, 255, fmt).subarray(4, -4);
  return encodeRequest(RUN, [...body.subarray(0, 4), ...nonce, ...body.subarray(4)]);
}

export function result(frame, id, nonce) {
  const p = frame.payload;
  requireValid(
    frame.command === RUN && p.length === 50 && same(p.subarray(34, 42), nonce),
    'run response',
  );
  const info = decodeResponse({ command: CMD_RUN, payload: p.subarray(0, 34) });
  requireValid(
    info.kind === 'run' &&
      info.status === 0 &&
      info.classId < 10 &&
      info.sampleId === id &&
      info.expected === 255 &&
      !info.match &&
      info.cycles > 0 &&
      info.scores.indexOf(Math.max(...info.scores)) === info.classId,
    'result',
  );
  return {
    ...info,
    key: Uint8Array.of(...p.subarray(34), ...p.subarray(2, 4)),
    runId: bytes(p).getUint32(42, true),
    weightWrites: bytes(p).getUint32(46, true),
    computeMs: (info.cycles * 1000) / CLOCK_HZ,
  };
}

export function page(frame, key, step) {
  const p = frame.payload;
  requireValid(
    frame.command === PAGE &&
      p.length === 713 &&
      key.length === 18 &&
      Number.isInteger(step) &&
      step >= 0 &&
      step < 8 &&
      same(p.subarray(0, 18), key) &&
      p[18] === step,
    'page identity or length',
  );
  const active = [],
    cells = [],
    fired = [];
  for (let i = 0; i < 784; i++) if (p[19 + (i >> 3)] & (1 << (i & 7))) active.push(i);
  for (let i = 0; i < 256; i++) {
    const bit = i * 18,
      pos = 117 + (bit >> 3);
    const word = (p[pos] | (p[pos + 1] << 8) | (p[pos + 2] << 16)) >>> (bit & 7);
    const c = cell(word & 0x3ffff);
    cells.push(c);
    if (c.fired) fired.push(i);
  }
  const scores = Array.from({ length: 10 }, (_, i) => bytes(p).getInt16(693 + 2 * i, true));
  return { step, active, cells, fired, scores };
}

export function complete(run, steps) {
  requireValid(
    steps.length === 8 &&
      steps.every((s, i) => s.step === i && s.cells.length === 256) &&
      same(run.scores, steps[7].scores) &&
      steps.reduce((n, s) => n + s.fired.length, 0) === run.hiddenSpikes &&
      steps.reduce((n, s) => n + s.active.length, 0) === run.inputSpikes,
    'totals or final scores',
  );
  for (let i = 0; i < 8; i++)
    for (let j = 0; j < 256; j++) {
      const prev = steps[i - 1]?.cells[j];
      requireValid(
        steps[i].cells[j].hold === (prev?.fired ? 2 : prev?.hold === 2 ? 1 : 0),
        'recovery sequence',
      );
    }
  const { key, ...data } = run;
  return { ...data, nonce: Buffer.from(key.subarray(0, 8)).toString('hex'), steps };
}

// One outstanding transaction. A framing or transport failure poisons the
// stream. Never match a late response to a later drawing.
export function link(transport, timeout = 2500) {
  let pending, failed;
  function abort(err) {
    failed = err ?? new Error('UART closed');
    const op = pending;
    pending = undefined;
    if (op) {
      clearTimeout(op.timer);
      op.reject(failed);
    }
  }
  transport.onClosed(abort);
  transport.onData((chunk) => {
    if (!pending) return abort(new Error('Unsolicited UART data'));
    const op = pending;
    op.size += chunk.length;
    if (op.size > 808) return abort(new Error('Oversize frame'));
    const frames = op.decoder.push(chunk);
    if (!frames.length) return;
    const frame = frames[0];
    if (
      frames.length !== 1 ||
      op.size !== frame.payload.length + 8 ||
      (frame.command !== op.cmd && frame.command !== CMD_ERROR)
    )
      return abort(new Error('Unexpected UART response'));
    clearTimeout(op.timer);
    pending = undefined;
    if (frame.command === CMD_ERROR)
      op.reject(new Error(ERROR_CODES[frame.payload[1]] ?? 'Board error'));
    else op.resolve(frame);
  });
  return async (request) => {
    if (failed) throw failed;
    if (pending) throw new Error('UART busy');
    return new Promise((resolve, reject) => {
      pending = {
        resolve,
        reject,
        cmd: request[1],
        decoder: new ResponseDecoder(),
        size: 0,
        timer: setTimeout(() => abort(new Error('UART timeout or CRC error')), timeout),
      };
      transport.write(request).catch(abort);
    });
  };
}

export async function capture(exchange, pixels, id, onResult = () => {}) {
  const info = await exchange(encodeRequest(CMD_INFO));
  assertNative(info);
  const stats = decodeResponse(await exchange(encodeStats()));
  requireValid(
    stats.kind === 'stats' && stats.weightsReady && !stats.busy,
    'weights or board readiness',
  );
  const nonce = randomBytes(8);
  const request = runRequest(id, pixels, nonce);
  const t = performance.now();
  const run = result(await exchange(request), id, nonce);
  requireValid(
    run.weightWrites === stats.weightWrites && run.runId === (stats.samples + 1) >>> 0,
    'run sequence',
  );
  const t1 = performance.now();
  const { key, ...infoRun } = run;
  onResult({ ...infoRun, roundTripMs: t1 - t });
  const steps = [];
  for (let i = 0; i < 8; i++) {
    const reply = await exchange(encodeRequest(PAGE, [...key, i]));
    const decoded = page(reply, key, i);
    // Cross-check the submitted quantization bins. Never synthesize a missing bitmap.
    const active = new Set(decoded.active);
    for (let pixel = 0; pixel < 784; pixel++)
      requireValid(active.has(pixel) === ((pixels[pixel] >>> 5) > i), 'input echo');
    steps.push(decoded);
  }
  return { ...complete(run, steps), roundTripMs: t1 - t, readoutMs: performance.now() - t1 };
}
