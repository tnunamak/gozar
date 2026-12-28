import http from 'node:http';
import { proofError } from './proof-failure.mjs';
import { gozarError } from './error-normalizer.mjs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export function validateLifetimeMs(value) {
  // null is a gate with no end time of its own; whoever holds the route ends it.
  if (value === null) return value;
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) throw new Error('lifetimeMs must be null or an integer in 1..2147483647');
  return value;
}

// Forwarding headers an inbound request may carry. The gate never passes them on: whatever a client or an
// intermediary wrote there is not evidence. It writes one normalised header of its own instead.
export const STRIPPED_FORWARDING_HEADERS = Object.freeze(['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host']);
export const NORMALISED_HEADER = 'x-forwarded-for';
// The reserved header a marked route carries. Whatever a caller wrote there is not evidence; the gate writes its own.
export const ROUTE_MARK_HEADER = 'gozar-route';
const ROUTE_MARK_SHAPE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url without padding

const portConflicts = new WeakSet();
export const isGatePortConflict = error => portConflicts.has(error);

/** Checks that a value is a route mark. The value is never part of the error. */
export function validateRouteMark(value) {
  if (typeof value !== 'string' || !ROUTE_MARK_SHAPE.test(value)) throw gozarError('invalid_input', 'A route mark is 32 random bytes as base64url');
  return value;
}

// `Connection` may name headers a hop must drop. The gate is a hop, so a caller must not use it to name the mark away.
function withoutMarkToken(connection) {
  if (typeof connection !== 'string') return connection;
  const kept = connection.split(',').map(token => token.trim()).filter(token => token && token.toLowerCase() !== ROUTE_MARK_HEADER);
  return kept.length ? kept.join(', ') : undefined;
}

export async function createGate(targetPort, { lifetimeMs = 900_000, onExpire = () => {}, listenPort = 0, mark } = {}) {
  validateLifetimeMs(lifetimeMs);
  // A route without a mark behaves exactly as before. The mark stays in this closure: no property, snapshot or message carries it.
  const routeMark = mark === undefined ? undefined : validateRouteMark(mark);
  const stripped = routeMark === undefined ? STRIPPED_FORWARDING_HEADERS : Object.freeze([...STRIPPED_FORWARDING_HEADERS, ROUTE_MARK_HEADER]);
  let secretPath = `/.gozar-${randomBytes(24).toString('hex')}`;
  let nonce = randomBytes(32).toString('hex');
  let nonceRef = randomUUID(), verifierRef = randomUUID();
  const sockets = new Set();
  let open = true, closePromise;
  const server = http.createServer((request, response) => {
    if (!open) { response.writeHead(503); response.end(); return; }
    // Node keeps only the first Host in request.headers, and its client can synthesize a missing Host.
    if (!request.headers.host || request.headersDistinct.host?.length !== 1) { response.writeHead(400); response.end(); return; }
    if (request.url === `${secretPath}/identity`) {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ nonce })); return;
    }
    if (request.url === `${secretPath}/stream`) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      response.flushHeaders();
      let sequence = 0;
      const send = () => {
        response.write(`data: ${JSON.stringify({ nonce, sequence: sequence++ })}\n\n`);
        if (sequence === 3) { clearInterval(timer); response.end(); }
      };
      const timer = setInterval(send, 1000); send(); // Stay above short batching intervals; full-response buffering still fails verification.
      response.on('close', () => clearInterval(timer)); return;
    }
    // The upstream socket is loopback. Host still names the authority the client requested.
    const headers = { ...request.headers };
    for (const name of STRIPPED_FORWARDING_HEADERS) delete headers[name];
    // The only address the gate knows is its own peer; the app learns that one value and nothing a client wrote.
    headers[NORMALISED_HEADER] = String(request.socket.remoteAddress ?? '').replace(/^::ffff:/i, '');
    if (routeMark !== undefined) {
      // Node folds repeated headers and lower-cases every name, so one delete removes every casing and repeat of a forged header.
      delete headers[ROUTE_MARK_HEADER];
      if (headers.connection !== undefined) { const connection = withoutMarkToken(headers.connection); if (connection === undefined) delete headers.connection; else headers.connection = connection; }
      headers[ROUTE_MARK_HEADER] = routeMark;
    }
    const failed = () => {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) { response.destroy(); return; }
      response.writeHead(502); response.end();
    };
    const upstream = http.request({ hostname: '127.0.0.1', port: targetPort, method: request.method, path: request.url, headers }, result => {
      result.on('error', failed);
      response.writeHead(result.statusCode, result.headers); result.pipe(response);
    });
    upstream.on('error', failed);
    upstream.on('close', () => { if (!response.headersSent) failed(); });
    request.on('aborted', () => upstream.destroy()); response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(listenPort, '127.0.0.1', resolve); });
  } catch (error) {
    if (error?.code === 'EADDRINUSE') {
      const conflict = gozarError('provider_unavailable', 'Local connector port is already in use', null, { code: 'gate_port_in_use' });
      portConflicts.add(conflict);
      throw conflict;
    }
    throw error;
  }
  const port = server.address().port;
  const matches = value => typeof value === 'string' && value.length === nonce.length && timingSafeEqual(Buffer.from(value), Buffer.from(nonce));
  const expiresAtMs = lifetimeMs === null ? null : Date.now() + lifetimeMs;
  const deadline = lifetimeMs === null ? null
    : setTimeout(() => { open = false; for (const socket of sockets) socket.destroy(); onExpire(); }, lifetimeMs);
  deadline?.unref();
  return {
    port, lifetimeMs, expiresAtMs, target: `http://127.0.0.1:${port}`,
    get nonceRef() { return nonceRef; }, get verifierRef() { return verifierRef; },
    // The snapshot an Ingress is built from: which header the gate writes and which it strips.
    // The gate-to-app hop is loopback TCP, which proves nothing about the sender, so no boundary is claimed here.
    forwarding: Object.freeze({ header: Object.freeze({ name: NORMALISED_HEADER, format: 'ip-list', sanitization: 'strip-inbound-and-write',
      selection: 'rightmost-untrusted', trustedHops: 0 }), stripped }),
    challenge() { return { identityPath: `${secretPath}/identity`, streamPath: `${secretPath}/stream`, nonce }; },
    rotate() {
      secretPath = `/.gozar-${randomBytes(24).toString('hex')}`; nonce = randomBytes(32).toString('hex');
      nonceRef = randomUUID(); verifierRef = randomUUID();
      return { nonceRef, verifierRef };
    },
    // `fetchImpl` is a test seam: the global fetch is the only one production uses.
    // `progress` says which request is out, and that it was answered once it is; `fetch` tells no more than that.
    async verify(origin, { sse = false, signal, fetch: fetchImpl = fetch, progress = {} } = {}) {
      Object.assign(progress, { step: null, request: 'identity' });
      const identity = await fetchImpl(`${origin}${secretPath}/identity`, { redirect: 'error', signal });
      progress.step = 'answer';
      if (!identity.ok || !identity.headers.get('content-type')?.startsWith('application/json')) throw proofError(identity.ok ? 'BAD_CONTENT_TYPE' : `HTTP_${identity.status}`, 'Instance identity endpoint unavailable');
      const reader = identity.body.getReader();
      let body = '';
      try {
        for (;;) {
          const { value, done } = await reader.read(); if (done) break;
          if (Buffer.byteLength(body) + value.length > 1024) throw proofError('TOO_LARGE', 'Identity probe output limit exceeded');
          body += new TextDecoder().decode(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      let identityValue;
      try { identityValue = JSON.parse(body); } catch { throw proofError('BAD_ANSWER', 'Invalid instance proof response'); }
      if (body.length > 1024 || !matches(identityValue.nonce)) throw proofError('WRONG_INSTANCE', 'Origin points to a different instance');
      let streaming = false;
      if (sse) {
        Object.assign(progress, { step: null, request: 'stream' });
        const response = await fetchImpl(`${origin}${secretPath}/stream`, { redirect: 'error', signal, headers: { accept: 'text/event-stream' } });
        progress.step = 'answer';
        if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) throw proofError(response.ok ? 'NOT_A_STREAM' : `HTTP_${response.status}`, 'Timed SSE endpoint unavailable');
        const reader = response.body.getReader();
        let buffer = '', bytes = 0, sequence = 0, lastAt;
        try {
          for (;;) {
            const chunk = await reader.read(); if (chunk.done) break;
            bytes += chunk.value.length;
            if (bytes > 4096) throw proofError('TOO_LARGE', 'Timed SSE output limit exceeded');
            buffer += new TextDecoder().decode(chunk.value, { stream: true });
            while (buffer.includes('\n\n')) {
              const split = buffer.indexOf('\n\n'), frame = buffer.slice(0, split); buffer = buffer.slice(split + 2);
              if (!frame.startsWith('data: ')) throw proofError('BAD_FRAME', 'Unexpected SSE frame');
              let event;
              try { event = JSON.parse(frame.slice(6)); } catch { throw proofError('BAD_FRAME', 'Invalid timed SSE proof frame'); }
              const at = performance.now();
              if (!matches(event.nonce) || event.sequence !== sequence++ || (lastAt !== undefined && at - lastAt < 80)) throw proofError(!matches(event.nonce) ? 'WRONG_INSTANCE' : 'FRAMES_BUFFERED', 'Timed SSE frames buffered or instance changed');
              lastAt = at;
            }
          }
          streaming = sequence === 3;
          if (!streaming) throw proofError('STREAM_INCOMPLETE', 'Timed SSE sequence incomplete');
        } finally { await reader.cancel().catch(() => {}); }
      }
      return { tls: new URL(origin).protocol === 'https:', instanceMatched: true, sse: streaming, streaming,
        streamableHttp: false, oauthDcr: false };
    },
    close() {
      if (closePromise) return closePromise;
      open = false; clearTimeout(deadline);
      closePromise = new Promise(resolve => server.once('close', resolve)); server.close();
      for (const socket of sockets) socket.destroy();
      return closePromise;
    },
  };
}
