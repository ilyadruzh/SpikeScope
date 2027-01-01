// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { programmingEvidence } from './program.mjs';
import { openNative } from './device.mjs';
import { assertNative, capture, result, page, complete } from './native.mjs';
import {
  ResponseDecoder,
  decodeResponse,
  csrWeightBlocks,
  encodeLoadCounts,
  encodeLoadBlock,
  encodeCommit,
  encodeInfo,
  encodeStats,
} from './wire.ts';

const here = dirname(fileURLToPath(import.meta.url));
const project = dirname(here);

// Only the explicit startup option writes volatile weights. No HTTP endpoint
// can select a device, write weights, run a program or flash the board.
export async function loadWeights(exchange) {
  assertNative(await exchange(encodeInfo()));
  const raw = await readFile(join(here, 'e6.json'));
  if (
    createHash('sha256').update(raw).digest('hex') !==
    '6546ce54b7079a79c8c7b7de96f5d8f1d821eb7fe9b7c906040ae34bd051e4f9'
  )
    throw new Error('E6 weight file changed');
  const plan = csrWeightBlocks(JSON.parse(raw));
  const stats = async () => {
    const s = decodeResponse(await exchange(encodeStats()));
    if (s.kind !== 'stats' || s.busy) throw new Error('Expected idle board');
    return s;
  };
  const before = await stats();
  const send = async (request, value) => {
    const ack = decodeResponse(await exchange(request));
    if (ack.kind !== 'ack' || ack.status || ack.command !== request[1] || ack.value !== value)
      throw new Error('Weight transaction rejected. Reload all weights before use.');
  };
  await send(encodeLoadCounts(plan.counts), plan.inputTotal);
  for (const { lane, address, words } of plan.blocks)
    await send(
      encodeLoadBlock(lane, address, words),
      (((address + words.length) & 255) << 8) | lane,
    );
  await send(encodeCommit(plan.inputTotal), plan.inputTotal);
  const after = await stats();
  if (
    !after.weightsReady ||
    after.synTotal !== plan.inputTotal ||
    after.weightWrites !== (before.weightWrites + plan.totalBlockWords) >>> 0
  )
    throw new Error('Weight confirmation failed');
}

export function rtlCapture(text) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length !== 9) throw new Error('Expected nine RTL responses');
  const frames = lines.map((line) => {
    if (!/^(?:[0-9a-f]{2}){8,721}$/i.test(line)) throw new Error('Invalid RTL frame');
    const [frame] = new ResponseDecoder().push(Buffer.from(line, 'hex'));
    if (!frame || 2 * (frame.payload.length + 8) !== line.length)
      throw new Error('Bad RTL framing or CRC');
    return frame;
  });
  const run = result(frames[0], 0xfbce, Buffer.from('1032547698badcfe', 'hex'));
  return complete(
    run,
    frames.slice(1).map((f, i) => page(f, run.key, i)),
  );
}

export function viewer(exchange, fixture, loaded = false, options = {}) {
  const { react, model, evidence, session } = options;
  if (fixture && exchange) throw Error('Cannot mix UART and replay');
  if (react && exchange && (!evidence || !session))
    throw Error('Missing programming evidence or active session');
  if (model && (exchange || fixture || !react))
    throw Error('Reference mode must be explicit and isolated');
  const source = model ? 'reference' : fixture ? 'rtl' : 'uart';
  const assets = react ? join(project, 'client', 'native-dist') : join(here, 'viewer');
  let busy = false,
    counter = 0,
    failed = false;
  session?.onClosed(() => {
    failed = true;
  });
  const sessionId = randomBytes(24).toString('hex');
  const content = new Map([
    ['/', [react ? 'native.html' : 'index.html', 'text/html']],
    ['/app.js', ['app.js', 'text/javascript']],
    ['/style.css', ['style.css', 'text/css']],
  ]);
  return createServer(async (req, res) => {
    const host = '127.0.0.1:' + res.socket.localPort;
    const stop = (status, detail) => {
      res.writeHead(status);
      res.end(detail);
    };
    if (req.headers.host !== host) return stop(403, 'Loopback only');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    try {
      if (req.method === 'GET' && content.has(req.url)) {
        const [file, type] = content.get(req.url);
        res.setHeader('Content-Type', type + '; charset=utf-8');
        return res.end(await readFile(join(assets, file)));
      }
      if (req.method === 'GET' && req.url === '/source') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(
          JSON.stringify({ source, fixture, loaded, sessionId, failed, busy, evidence }),
        );
      }
      if ((!exchange && !model) || req.method !== 'POST' || req.url !== '/draw')
        return stop(404, 'Unavailable');
      if (failed || req.headers['x-spikescope-session'] !== sessionId)
        return stop(409, 'Session changed or failed');
      if (
        req.headers.origin !== 'http://' + host ||
        req.headers['content-type'] !== 'application/octet-stream'
      )
        return stop(403, 'Local UI only');
      if (req.headers['content-length'] !== '784' || req.headers['transfer-encoding'])
        return stop(400, 'Expected 784 pixels');
      if (busy) return stop(409, 'Busy');
      busy = true;
      try {
        const chunks = [];
        for await (const b of req) chunks.push(b);
        const pixels = Buffer.concat(chunks);
        if (pixels.length !== 784) return stop(400, 'Incomplete drawing');
        res.setHeader('Content-Type', 'application/x-ndjson');
        const send = (obj) => res.write(JSON.stringify(obj) + '\n');
        try {
          const trace = model
            ? model(pixels)
            : await capture(exchange, pixels, ++counter & 65535, (run) => send({ run }));
          send({ trace: { ...trace, capturedAt: new Date().toISOString() } });
        } catch (err) {
          failed = true;
          send({ error: err.message });
        }
        res.end();
      } finally {
        busy = false;
      }
    } catch {
      if (!res.headersSent) stop(500, 'Viewer failed');
      else res.end();
    }
  });
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      rtl: { type: 'string' },
      react: { type: 'boolean' },
      reference: { type: 'boolean' },
      connection: { type: 'string' },
      tty: { type: 'string' },
      program: { type: 'string' },
      image: { type: 'string' },
      'load-e6': { type: 'boolean' },
      port: { type: 'string', default: '8891' },
    },
  });
  const port = Number(v.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid port');
  let session, server;
  if ((v.program || v.image) && (!v.react || v.reference || v.rtl))
    throw Error('Programming proof is only for React UART sessions');
  if (v.react) {
    for (const name of ['native.html', 'app.js', 'style.css'])
      await readFile(join(project, 'client', 'native-dist', name));
  }
  if (v.reference) {
    if (!v.react || v.rtl || v.connection || v.tty || v['load-e6'])
      throw Error('Use --reference with --react and no device or RTL options');
    const { reference } = await import('./reference.mjs');
    server = viewer(null, null, false, { react: true, model: reference });
  } else if (v.rtl) {
    if (v.connection || v.tty || v['load-e6']) throw new Error('RTL replay cannot use hardware');
    server = viewer(null, rtlCapture(await readFile(v.rtl, 'utf8')), false, { react: v.react });
  } else {
    const evidence = v.react ? programmingEvidence(v) : undefined;
    const device = await openNative(v);
    session = device.session;
    const { exchange } = device;
    try {
      assertNative(await exchange(encodeInfo()));
      if (v['load-e6']) await loadWeights(exchange);
      const s = decodeResponse(await exchange(encodeStats()));
      if (s.kind !== 'stats' || !s.weightsReady)
        throw new Error('No committed weights. Use --load-e6 to reload volatile weights.');
      server = viewer(exchange, null, !!v['load-e6'], { react: v.react, evidence, session });
    } catch (err) {
      await session.close();
      throw err;
    }
  }
  const shutdown = () => {
    server.close();
    server.closeAllConnections();
  };
  server.on('close', () => session?.close().catch(console.error));
  server.on('error', (err) => {
    console.error(err.message);
    process.exitCode = 1;
    shutdown();
  });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  server.listen(port, '127.0.0.1', () => console.log('http://127.0.0.1:' + port));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
