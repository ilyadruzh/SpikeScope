// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { example } from '../host/examples.mjs';
import { reference } from '../host/reference.mjs';
import { viewer } from '../host/server.mjs';
import { draw, describe } from '../client/src/native/api.mjs';
import { diagnostic, localOrigin, localRead } from '../client/src/diagnostic.mjs';

const origin = localOrigin('8891'),
  pixels = example(2);
const source = {
  source: 'reference',
  sessionId: 'a'.repeat(48),
  busy: false,
  loaded: false,
  failed: false,
};
test('loopback selection, response budgets, no silent source substitution', async (t) => {
  for (const port of ['123', '0001', '68899', '1234/test', '1234@another', '0', '1e4'])
    assert.throws(() => localOrigin(port));
  let body = source;
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    return new Response(JSON.stringify(body));
  });
  assert.deepEqual(await describe(origin), source);
  await assert.rejects(localRead(origin, {}, 8), /Oversize/);
  for (const item of [
    { source: 'mock' },
    { sessionId: 'expired' },
    { failed: true },
    { fixture: {} },
    { source: 'rtl' },
  ]) {
    body = { ...source, ...item };
    await assert.rejects(describe(origin));
  }
  mock.mock.resetCalls();
  for (const item of [{ source: 'rtl' }, { busy: true }])
    await assert.rejects(draw(origin, { ...source, ...item }, pixels));
  await assert.rejects(draw(origin, source, pixels.subarray(1)));
  assert.equal(mock.mock.callCount(), 0);
});
test('draw exactly once, expose interrupted, incomplete or stale results', async (t) => {
  let body,
    code = 200;
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, origin + '/draw');
    assert.equal(options.headers['x-spikescope-session'], source.sessionId);
    assert.equal(options.body.length, 784);
    return new Response(body, { status: code });
  });
  const trace = reference(pixels);
  body = JSON.stringify({ trace });
  assert.deepEqual(await draw(origin, source, pixels), trace);
  await assert.rejects(draw(origin, { ...source, source: 'uart' }, pixels), /UART/);
  const run = {
    nonce: 'abc',
    runId: 1,
    weightWrites: 23,
    classId: trace.classId,
    cycles: 100,
    roundTripMs: 20,
  };
  const measured = {
    ...trace,
    ...run,
    capturedAt: new Date().toISOString(),
    computeMs: 1,
    readoutMs: 555,
  };
  body = JSON.stringify({ run }) + '\n' + JSON.stringify({ trace: measured });
  assert.equal((await draw(origin, { ...source, source: 'uart' }, pixels)).readoutMs, 555);
  body = JSON.stringify({ run }) + '\n' + JSON.stringify({ trace: { ...measured, runId: 2 } });
  await assert.rejects(draw(origin, { ...source, source: 'uart' }, pixels), /Session/);
  for (const mutate of [
    (t) => t.steps.pop(),
    (t) => t.steps[0].cells.pop(),
    (t) => t.steps[0].fired.push(256),
    (t) => t.steps[3].scores.pop(),
    (t) => t.hiddenSpikes++,
  ]) {
    const bad = structuredClone(trace);
    mutate(bad);
    body = JSON.stringify({ trace: bad });
    await assert.rejects(draw(origin, source, pixels), /inconsistent/);
  }
  body = JSON.stringify({ error: 'CRC error' });
  await assert.rejects(draw(origin, source, pixels), /CRC/);
  code = 409;
  body = 'Session changed';
  mock.mock.resetCalls();
  await assert.rejects(draw(origin, source, pixels), /409/);
  assert.equal(mock.mock.callCount(), 1);
});
test('operator guidance retains evidence and strips terminal controls', () => {
  for (const [text, part] of [
    ['JTAG as UART', 'verified UART'],
    ['IDCODE', 'chain'],
    ['EACCES', 'permissions'],
    ['Busy', 'retried'],
    ['CRC', 'baud'],
    ['Session changed', 'stale'],
    ['EPIPE', 'stale'],
    ['firmware', 'capabilities'],
    ['ambiguous', 'identity'],
    ['fetch failed', 'local service'],
  ]) {
    const d = diagnostic(text + '\x1b');
    assert.ok(d.includes(part), d);
    assert.ok(!d.includes('\x1b'));
  }
});
test(
  'real HTTP and CLI, CPU only, stale sessions denied',
  { skip: process.env.SPIKESCOPE_LOOPBACK !== '1' },
  async () => {
    const svc = viewer(null, null, false, { react: true, model: reference });
    svc.listen(0, '127.0.0.1');
    await once(svc, 'listening');
    const port = String(svc.address().port),
      origin = localOrigin(port);
    const cli = async (...args) =>
      JSON.parse(
        (
          await promisify(execFile)(process.execPath, [
            fileURLToPath(new URL('../client/scope-cli.mjs', import.meta.url)),
            ...args,
            '--port',
            port,
            '--json',
          ])
        ).stdout,
      );
    try {
      const src = await cli('status');
      assert.equal(src.source, 'reference');
      const row = await cli('run', '--example', '2');
      assert.equal(row.trace.classId, 2);
      assert.equal(row.trace.hiddenSpikes, 195);
      await assert.rejects(cli('run', '--example', '2', '--expect-session', 'stale'));
      await assert.rejects(draw(origin, { ...src, sessionId: 'b'.repeat(48) }, pixels), /409/);
      assert.equal(
        (
          await fetch(origin + '/draw', {
            method: 'POST',
            headers: { 'x-spikescope-session': src.sessionId },
            body: pixels,
          })
        ).status,
        403,
      );
      assert.equal((await fetch(origin + '/host/e6.json')).status, 404);
    } finally {
      svc.close();
      svc.closeAllConnections();
    }
  },
);

test(
  'UART needs evidence, closed transports revoke the session without another board request',
  { skip: process.env.SPIKESCOPE_LOOPBACK !== '1' },
  async () => {
    let close,
      count = 0;
    const exchange = async () => {
      count++;
      throw Error('unexpected access');
    };
    assert.throws(() => viewer(exchange, null, false, { react: true }), /evidence/);
    const evidence = {
      image: 'a'.repeat(64),
      program: 'b'.repeat(64),
      connection: 'c'.repeat(64),
      effect: 'sram',
    };
    const svc = viewer(exchange, null, false, {
      react: true,
      evidence,
      session: { onClosed: (fn) => (close = fn) },
    });
    svc.listen(0, '127.0.0.1');
    await once(svc, 'listening');
    try {
      const origin = localOrigin(String(svc.address().port));
      const src = await describe(origin);
      assert.deepEqual(src.evidence, evidence);
      close();
      await assert.rejects(describe(origin), /Session/);
      await assert.rejects(draw(origin, src, pixels), /409/);
      assert.equal(count, 0);
    } finally {
      svc.close();
      svc.closeAllConnections();
    }
  },
);
