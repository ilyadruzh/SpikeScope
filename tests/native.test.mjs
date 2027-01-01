// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { rtlCapture, loadWeights, viewer } from '../host/server.mjs';
import { cell, runRequest, assertNative, capture, link } from '../host/native.mjs';
import { encodeFrame, ResponseDecoder, encodeInfo } from '../host/wire.ts';

const hex = readFileSync(process.env.SPIKESCOPE_HEX || 'native.hex', 'utf8');
const lines = hex.trim().split(/\r?\n/);
const frames = lines.map((line) => new ResponseDecoder().push(Buffer.from(line, 'hex'))[0]);
const expected = rtlCapture(hex);
const image = Uint8Array.from({ length: 784 }, (_, i) =>
  i === 0 || i === 783 || (i * 73) % 127 < 83 ? 255 : 0,
);
const info = () => ({
  command: 1,
  payload: Uint8Array.from([83, 78, 78, 49, 1, 1, 2, 8, 0, 1, 0, 64, 0, 128, 0, 4, 3, 2, 255, 0]),
});
function stats(writes = 1) {
  const p = new Uint8Array(28);
  p[8] = 1;
  p[25] = 1;
  new DataView(p.buffer).setUint32(16, writes, true);
  new DataView(p.buffer).setUint16(26, 30638, true);
  return { command: 2, payload: p };
}
// Bind the independently captured pin traffic to a fresh request, not a host inference.
function replay(mutate = () => {}) {
  let nonce, id;
  return async (request) => {
    if (request[1] === 1) return info();
    if (request[1] === 2) return stats();
    const run = request[1] === 10;
    if (run) {
      nonce = request.subarray(8, 16);
      id = request.subarray(4, 6);
    }
    const index = run ? 0 : 1 + request[22];
    const frame = structuredClone(frames[index]);
    frame.payload.set(nonce, run ? 34 : 0);
    frame.payload.set(id, run ? 2 : 16);
    mutate(frame.payload, index);
    return frame;
  };
}

test('the UART fixture covers the full input, two lanes, held cells, clamps and all scores', () => {
  assert.equal(expected.classId, 7);
  assert.equal(expected.inputSpikes, 3598);
  assert.equal(expected.hiddenSpikes, 288);
  assert.equal(expected.cycles, 55691);
  assert.equal(expected.steps.flatMap((s) => s.cells).filter((c) => c.hold).length, 513);
  assert.equal(expected.steps.flatMap((s) => s.cells).filter((c) => c.peak < -32768).length, 6);
  assert.equal(expected.steps[0].cells[1].peak, 1024);
  assert.equal(expected.steps[1].cells[1].hold, 2);
  for (let step = 0; step < 8; step++) {
    const s = expected.steps[step];
    assert.equal(s.cells.length, 256);
    assert.equal(s.scores.length, 10);
    const packed = BigInt(
      '0x' +
        Buffer.from(frames[step + 1].payload.subarray(117, 693))
          .reverse()
          .toString('hex'),
    );
    s.cells.forEach((c, j) => {
      const encoded = c.hold
        ? (3 << 16) | c.hold
        : c.fired
          ? 65536 + c.peak
          : c.after !== c.peak
            ? 196608 + c.peak
            : c.after & 65535;
      assert.equal(encoded, Number((packed >> BigInt(18 * j)) & 262143n));
    });
  }
});
test('reject invalid records, stale firmware and bad request shape', () => {
  for (const value of [-1, 262144, 1024, 65536, 65536 + 33663, 131072, 196608, 196611])
    assert.throws(() => cell(value));
  assert.equal(cell(65536 + 33662).peak, 33662);
  assert.equal(cell(131072 + 4096).peak, -61440);
  const bad = info();
  bad.payload[18] = 127;
  assert.throws(() => assertNative(bad));
  bad.payload[18] = 255;
  bad.payload[0] = 0;
  assert.throws(() => assertNative(bad));
  const nonce = new Uint8Array(8);
  assert.equal(runRequest(0, image, nonce).length, 118);
  const gray = image.slice();
  gray[6] = 128;
  assert.equal(runRequest(65535, gray, nonce).length, 412);
  assert.throws(() => runRequest(0, image, nonce.slice(1)));
});
test('loss, duplicate, CRC, request binding, totals, score and recovery mutations', async () => {
  assert.throws(() => rtlCapture(lines.slice(1).join('\n')));
  for (let i = 0; i < 9; i++) {
    const bad = lines.slice();
    bad[i] = bad[i].slice(0, -2) + (bad[i].endsWith('ff') ? '00' : 'ff');
    assert.throws(() => rtlCapture(bad.join('\n')));
    if (i > 0) {
      bad[i] = lines[i === 8 ? 1 : i + 1];
      assert.throws(() => rtlCapture(bad.join('\n')));
    }
  }
  const valid = await capture(replay(), image, 42);
  assert.deepEqual(valid.steps, expected.steps);
  await assert.rejects(capture(replay(), new Uint8Array(784), 42), /input echo/);
  for (const [index, position] of [
    [0, 2],
    [0, 24],
    [0, 26],
    [0, 34],
    [0, 42],
    [0, 46],
    [1, 19],
    [8, 693],
    [2, 119],
    ...Array.from({ length: 19 }, (_, i) => [1, i]),
  ]) {
    await assert.rejects(
      capture(
        replay((p, i) => {
          if (i === index) p[position] ^= position === 119 ? 4 : 1;
        }),
        image,
        14,
      ),
      'corruption at ' + index + '/' + position,
    );
  }
});
test('fragments reassemble and CRC failures poison late replies', async () => {
  let receive;
  const bytes = encodeFrame(90, 1, info().payload);
  const transport = {
    onData: (f) => (receive = f),
    onClosed: () => {},
    write: async () => {
      for (const byte of bytes) receive(Uint8Array.of(byte));
    },
  };
  const send = link(transport, 35);
  assert.deepEqual(await send(encodeInfo()), info());
  bytes[5] ^= 1;
  await assert.rejects(send(encodeInfo()), /CRC/);
  await assert.rejects(send(encodeInfo()), /CRC/);
});
test('upload uses pinned CSR blocks, verifies every ACK and stops on first failure', async () => {
  let writes = 0,
    blocks = 0;
  const exchange = async (r) => {
    const cmd = r[1];
    if (cmd === 1) return info();
    if (cmd === 2) return stats(writes);
    let value = 30638;
    if (cmd === 4) {
      const n = r[7];
      assert.ok(n >= 1 && n <= 16);
      assert.equal(r.length, 12 + n * 4);
      value = ((r[5] + n) & 255) * 256 + r[4];
      writes += n;
      blocks++;
    } else assert.ok(cmd === 3 || cmd === 5);
    return { command: cmd, payload: Uint8Array.of(0, value, value >> 8, 0) };
  };
  await loadWeights(exchange);
  assert.equal(writes, 33456);
  assert.equal(blocks, 2094);
  await assert.rejects(
    loadWeights(async (r) => {
      const f = await exchange(r);
      if (f.command === 4) f.payload[1] ^= 1;
      return f;
    }),
    /transaction/,
  );
  assert.equal(blocks, 2095);
});
if (process.env.SPIKESCOPE_LOOPBACK === '1')
  test('loopback origin, session and body gates, a real NDJSON response, fail closed', async (t) => {
    const server = viewer(replay(), null);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const { sessionId } = await (await fetch(origin + '/source')).json();
    const post = (body, extra = {}) =>
      fetch(origin + '/draw', {
        method: 'POST',
        headers: {
          origin,
          'X-SpikeScope-Session': sessionId,
          'Content-Type': 'application/octet-stream',
          ...extra,
        },
        body,
      });
    assert.equal((await post(image, { origin: 'http://example.invalid' })).status, 403);
    assert.equal((await post(image, { 'X-SpikeScope-Session': 'stale' })).status, 409);
    assert.equal((await post(image.slice(1))).status, 400);
    const [summary, trace] = (await (await post(image)).text()).trim().split('\n').map(JSON.parse);
    assert.equal(summary.run.classId, 7);
    assert.deepEqual(trace.trace.steps, expected.steps);
    assert.match(await (await post(new Uint8Array(784))).text(), /input echo/);
    assert.equal((await post(image)).status, 409);
  });
