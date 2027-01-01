// Same actionable advice in the browser and the terminal. No device access or retry.
const remedies = [
  [
    /jtag.*(uart|serial)|interface.*role|wrong.interface|not.a.uart/i,
    'Select the verified UART interface of this adapter. Never select a port by its number.',
  ],
  [
    /jtag|idcode|chain/i,
    'The USB adapter alone does not establish FPGA identity. Stop and verify the JTAG chain before programming.',
  ],
  [
    /ambiguous|multiple|more than one/i,
    'Select one connection by adapter identity and verify the interface role.',
  ],
  [
    /denied|permission|eacces|eperm/i,
    'Check device permissions and the user group. Do not run the UI as root.',
  ],
  [
    /busy|locked|lease|claimed|session.active|in use/i,
    'Wait for the current operation or close the other port owner. Nothing was retried.',
  ],
  [
    /crc|framing|timeout|timed out|unexpected uart|oversize/i,
    'Check the baud rate and firmware protocol. Reopen the session and verify its state before sending another command.',
  ],
  [
    /weight/i,
    'Check the model and committed weights. Loading weights is a separate explicit operation.',
  ],
  [
    /firmware|profile|capabilit|unsupported|identity|schema|mismatch/i,
    'Check the target, protocol version and advertised capabilities before continuing.',
  ],
  [
    /session.changed|stale|disconnected|closed|epipe|eio|enodev|native.exit|removed/i,
    'This session is stale. Verify the device again. No pending commands will be replayed.',
  ],
  [
    /unavailable|enoent|not found|no port|executable/i,
    'Check the configured transport, executable and adapter path. Do not guess the next serial port.',
  ],
  [
    /fetch|econnrefused|network|offline/i,
    'Check the local service and port. A browser connection alone cannot confirm hardware.',
  ],
];
export function diagnostic(value) {
  const message = (value instanceof Error ? value.message : String(value))
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .slice(0, 600);
  const advice = remedies.find(([pattern]) => pattern.test(message))?.[1];
  return advice ? message + ' — ' + advice : message;
}
export function localOrigin(port) {
  if (!/^[1-9]\d{3,4}$/.test(port) || +port < 1024 || +port > 65535)
    throw Error('Choose a loopback --port from 1024 to 65535');
  return 'http://127.0.0.1:' + port;
}
export async function localRead(url, options = {}, maxBytes = 8 * 1024 * 1024) {
  const reply = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  let size = 0,
    text = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const part of reply.body) {
    size += part.length;
    if (size > maxBytes) throw Error('Oversize console response');
    text += decoder.decode(part, { stream: true });
  }
  text += decoder.decode();
  if (!reply.ok) throw Error('HTTP ' + reply.status + ' ' + text.slice(0, 400));
  return text;
}
