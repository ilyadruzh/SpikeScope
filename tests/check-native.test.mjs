// Protocol doubles exercise the checker. Real RTL RAM is covered by compare-rtl.mjs.
import test from 'node:test';
import { strict as assert } from 'node:assert';
import { exercise, mode, checkProgramming, vectors } from '../host/check-native.mjs';
import { reference, compareTrace } from '../host/reference.mjs';
import { example } from '../host/examples.mjs';

test('nothing opens by default or with partial/implied consent', () => {
  assert.equal(mode({ plan: true }), 'plan');
  const complete = {
    'confirm-hil': true,
    connection: 'test',
    tty: 'test',
    program: 'result',
    image: 'image',
  };
  assert.equal(mode(complete), 'board');
  for (const k of Object.keys(complete)) assert.throws(() => mode({ ...complete, [k]: undefined }));
  for (const k of ['connection', 'load-e6', 'tty', 'program', 'image', 'confirm-hil'])
    assert.throws(() => mode({ plan: true, [k]: true }));
});
test('bind successful programming to the image and USB epoch, reject stale claims', () => {
  const sha = '5'.repeat(64);
  const program = {
    status: 'passed',
    hardware_observation: {
      stage: 'programming',
      effect: 'sram',
      input_sha256: sha,
      input_format: 'bitstream.fs',
      exit_code: 0,
      timed_out: false,
      target_claims: ['configured board: tangprimer20k'],
      probe_assessment: {
        schema: 'af.jtag-probe-assessment.v1',
        status: 'observed',
        stage: 'complete',
        jtag_started: true,
        selected_connection: 'a',
        identity_changed: false,
        preflight: { connection_id: 'a' },
        postflight: { connection_id: 'a' },
        chain: [{ idcode: '0x0000081b' }],
      },
    },
  };
  checkProgramming(program, 'a', sha);
  assert.throws(() => checkProgramming(program, 'b', sha));
  assert.throws(() => checkProgramming(program, 'a', '1'.repeat(64)));
  for (const change of [
    { effect: 'jtag' },
    { exit_code: 1 },
    { timed_out: true },
    { target_claims: [] },
    { stage: 'unknown' },
    { probe_assessment: null },
  ])
    assert.throws(() =>
      checkProgramming(
        { ...program, hardware_observation: { ...program.hardware_observation, ...change } },
        'a',
        sha,
      ),
    );
  for (const mutate of [
    (p) => (p.postflight.connection_id = 'b'),
    (p) => p.chain.push({}),
    (p) => (p.status = 'blocked'),
    (p) => (p.selected_connection = 'b'),
    (p) => (p.jtag_started = false),
    (p) => (p.issue = {}),
    (p) => (p.identity_changed = true),
    (p) => (p.chain[0].idcode = '0xdead'),
  ]) {
    const bad = structuredClone(program);
    mutate(bad.hardware_observation.probe_assessment);
    assert.throws(() => checkProgramming(bad, 'a', sha));
  }
});
test('trace comparison pinpoints silent errors despite a correct final class', () => {
  const oracle = reference(example(2));
  for (const key of ['peak', 'after', 'hold', 'fired']) {
    const t = structuredClone(oracle);
    t.steps[3].cells[101][key] = 9999;
    assert.throws(() => compareTrace(t, oracle), /steps\[3\].cells\[101\]/);
  }
  for (const mutate of [
    (t) => t.steps.pop(),
    (t) => t.steps.reverse(),
    (t) => t.steps[1].active.pop(),
    (t) => t.steps[0].scores[5]++,
    (t) => t.steps[5].fired.push(255),
    (t) => t.scores[0]++,
    (t) => t.inputSpikes++,
    (t) => t.hiddenSpikes++,
    (t) => (t.classId = 4),
  ]) {
    const t = structuredClone(oracle);
    mutate(t);
    assert.throws(() => compareTrace(t, oracle));
  }
});

function double(cases, fault = '') {
  let idx = 0,
    current,
    key,
    spikes = 0,
    tick = 0;
  return async (request) => {
    const command = request[1];
    let p;
    if (command === 1) p = Buffer.from('534e4e310101020800010040008000040302ff00', 'hex');
    else if (command === 2) {
      p = Buffer.alloc(28);
      p.writeUInt32LE(++tick, 0);
      p.writeUInt32LE(idx, 8);
      p.writeUInt32LE(spikes, 12);
      p.writeUInt32LE(33456, 16);
      p[25] = 1;
      p.writeUInt16LE(30638, 26);
      if (idx && fault === 'counter') p[20] = 1;
    } else if (command === 10) {
      current = reference(cases[idx++][1]);
      spikes += current.hiddenSpikes;
      const id = Buffer.from(request.slice(4, 6));
      p = Buffer.alloc(50);
      p[1] = current.classId;
      p.set(id, 2);
      current.scores.forEach((score, i) => p.writeInt16LE(score, 4 + i * 2));
      p.writeUInt16LE(current.hiddenSpikes, 24);
      p.writeUInt16LE(current.inputSpikes, 26);
      p.writeUInt32LE(100, 28);
      p[32] = 255;
      p.set(request.slice(8, 16), 34);
      p.writeUInt32LE(idx, 42);
      p.writeUInt32LE(33456, 46);
      key = Buffer.concat([p.slice(34), id]);
    } else {
      assert.equal(command, 11);
      const step = request[22],
        s = current.steps[step];
      p = Buffer.alloc(713);
      p.set(key);
      p[18] = step;
      s.active.forEach((i) => (p[19 + (i >> 3)] |= 1 << (i & 7)));
      s.cells.forEach(({ hold, fired, peak, after }, i) => {
        const code = hold
          ? 196608 + hold
          : fired
            ? 65536 + peak
            : peak !== after
              ? 196608 + peak
              : after & 65535;
        for (let j = 0; j < 18; j++)
          if (code & (1 << j)) p[117 + ((i * 18 + j) >> 3)] |= 1 << ((i * 18 + j) & 7);
      });
      s.scores.forEach((score, i) => p.writeInt16LE(score, 693 + 2 * i));
      if (fault === 'cell' && step === 2) p[117] ^= 1;
      if (fault === 'stale') p[0] ^= 32;
      if (fault === 'page') p[18]++;
    }
    return { command, payload: p };
  };
}
test('full campaign on a protocol double, corruptions fail closed', async () => {
  const cases = vectors();
  const rows = await exercise(double(cases), cases);
  assert.equal(rows.length, 8);
  assert.deepEqual(new Set(rows.map((r) => r.encoding)), new Set(['bitmap', 'levels3']));
  assert.equal(rows[5].trace, rows[7].trace);
  assert.notEqual(rows[5].nonce, rows[7].nonce);
  for (const fault of ['cell', 'counter', 'stale', 'page']) {
    const rows = [];
    await assert.rejects(
      exercise(double(cases, fault), cases, (r) => rows.push(r)),
      /cells|Counters|identity/,
    );
    assert.equal(rows.length, 0);
  }
});
