// SPDX-License-Identifier: Apache-2.0
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { link } from './native.mjs';
import { BAUD_RATE } from './wire.ts';

// Never guess a port. The native child validates device/role and owns both interfaces.
export async function openNative({ connection, tty }) {
  const { FPGA_CLI_BIN: executable, FPGA_CLI_ROOT: root } = process.env;
  if (!connection || ![root, executable, tty].every((x) => x && isAbsolute(x)))
    throw Error(
      'Set FPGA_CLI_ROOT and FPGA_CLI_BIN. Select --connection and an absolute --tty for UART.',
    );
  const { NativeTransport } = await import(pathToFileURL(join(root, 'tools/client/transport.ts')));
  const project = fileURLToPath(new URL('../', import.meta.url));
  const session = new NativeTransport({
    project,
    executable,
    path: tty,
    connection,
    baudRate: BAUD_RATE,
  });
  const exchange = link(session);
  await session.open();
  return { session, exchange };
}
