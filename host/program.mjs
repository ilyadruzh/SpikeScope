// SPDX-License-Identifier: Apache-2.0
// Verify supplied evidence before acquiring a lease. This is not FPGA readback.
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
const hash = (data) => createHash('sha256').update(data).digest('hex');
function requireOk(ok, message) {
  if (!ok) throw Error(message);
}

export function checkProgramming(record, connection, sha) {
  const hw = record?.hardware_observation;
  const p = hw?.probe_assessment;
  requireOk(
    /^[a-f0-9]{64}$/.test(sha) &&
      record.status === 'passed' &&
      hw?.input_sha256 === sha &&
      hw.input_format === 'bitstream.fs' &&
      hw.stage === 'programming' &&
      ['sram', 'flash'].includes(hw.effect) &&
      hw.exit_code === 0 &&
      hw.timed_out === false &&
      Array.isArray(hw.target_claims) &&
      hw.target_claims.includes('configured board: tangprimer20k') &&
      p?.schema === 'af.jtag-probe-assessment.v1' &&
      p.status === 'observed' &&
      p.stage === 'complete' &&
      p.jtag_started === true &&
      p.selected_connection === connection &&
      !p.issue &&
      !p.error &&
      Array.isArray(p.chain) &&
      p.chain.length === 1 &&
      p.chain[0].idcode === '0x0000081b' &&
      p.preflight?.connection_id === connection &&
      p.postflight?.connection_id === connection &&
      p.identity_changed === false &&
      !p.postflight_issue,
    'Missing or mismatched programming evidence',
  );
}

export function programmingEvidence({ program, image, connection }) {
  if (!program || !image || !connection)
    throw Error('UART requires --program FILE --image FILE and --connection ID');
  function bounded(path, limit) {
    const file = statSync(path);
    if (!file.isFile() || !file.size || file.size > limit) throw Error('Invalid evidence file');
    return readFileSync(path);
  }
  const bytes = bounded(program, 16777216),
    firmware = hash(bounded(image, 67108864));
  const record = JSON.parse(bytes);
  checkProgramming(record, connection, firmware);
  return {
    image: firmware,
    program: hash(bytes),
    connection: hash(connection),
    effect: record.hardware_observation.effect,
  };
}
