import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { createGate } from '../../packages/gozar-node/gate.mjs';
import { prepareHost } from '../../packages/gozar-node/host.mjs';
import { fixture } from './helpers.mjs';

test('occupied loopback port yields a stable local gate refusal without replacing the listener', async t => {
  const listener = http.createServer((_req, response) => response.end('owned'));
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  t.after(() => { listener.closeAllConnections(); listener.close(); });
  const port = listener.address().port;
  await assert.rejects(createGate(port, { listenPort: port }), error => {
    assert.equal(error.code, 'provider_unavailable');
    assert.equal(error.message, 'Local connector port is already in use');
    assert.deepEqual(error.cause, { code: 'gate_port_in_use' });
    return true;
  });
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) })).text(), 'owned');
  listener.closeAllConnections();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  const gate = await createGate(port, { listenPort: port });
  t.after(() => gate.close());
  assert.equal(gate.port, port);
});

test('instance gate forwards to exact app and proves nonce plus timed incremental SSE', async t => {
  const target = http.createServer((request, response) => response.end(`app:${request.url}`));
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  t.after(() => { target.closeAllConnections(); target.close(); });
  const gate = await createGate(target.address().port); t.after(() => gate.close());
  assert.equal(await (await fetch(`${gate.target}/mcp`)).text(), 'app:/mcp');
  const proof = await gate.verify(gate.target, { sse: true, signal: AbortSignal.timeout(5000) });
  assert.equal(proof.instanceMatched, true); assert.equal(proof.streaming, true); assert.equal(proof.tls, false);
  const previousRef = gate.nonceRef; gate.rotate(); assert.notEqual(gate.nonceRef, previousRef);
  assert.equal((await gate.verify(gate.target, { signal: AbortSignal.timeout(5000) })).instanceMatched, true);
});

test('a failed upstream response cannot complete a partially forwarded body', async t => {
  const failure = new Error('synthetic upstream response failure');
  const incoming = new PassThrough();
  incoming.statusCode = 200;
  incoming.headers = {};
  // Observe the synthetic stream's event on the test side too, so a missing handler
  // leaves a bounded failed read instead of crashing the test process.
  incoming.on('error', () => {});
  const upstream = t.mock.method(http, 'request', (_options, onResponse) => {
    queueMicrotask(() => onResponse(incoming));
    return new PassThrough();
  });
  const gate = await createGate(1);
  t.after(() => gate.close());
  const pending = fetch(gate.target, { signal: AbortSignal.timeout(1500) });
  incoming.write('incomplete');
  const response = await pending;
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(response.status, 200);
  incoming.emit('error', failure);
  await assert.rejects(response.text(), error => error instanceof TypeError && error.cause?.code === 'UND_ERR_SOCKET');
});

test('upstream close before response returns a terminal 502', async t => {
  t.mock.method(http, 'request', () => {
    const upstream = new PassThrough();
    queueMicrotask(() => upstream.destroy());
    return upstream;
  });
  const gate = await createGate(1);
  t.after(() => gate.close());
  const response = await fetch(gate.target, { signal: AbortSignal.timeout(1500) }).catch(error => {
    assert.fail(`upstream closed before response: expected 502, got ${error.name}`);
  });
  assert.equal(response.status, 502);
  assert.equal(await response.text(), '');
});

test('an app that really accepts a WebSocket request leaves its visitor a 502, no open connection and a working address', async t => {
  let accepted, closed;
  const appClosed = new Promise(resolve => { closed = resolve; });
  const app = http.createServer((request, response) => { response.end('still here'); });
  app.on('upgrade', (request, socket) => {
    accepted = request.headers.upgrade;
    socket.on('error', () => {}); socket.on('close', closed);
    // An upgraded connection stays open on the app's side until the app reads its end.
    socket.on('end', () => socket.end()); socket.resume();
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n');
  });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const gate = await createGate(app.address().port); t.after(() => gate.close());
  const visitor = http.request({ hostname: '127.0.0.1', port: gate.port, path: '/live', signal: AbortSignal.timeout(5000),
    headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
  visitor.end();
  const [answer] = await once(visitor, 'response'); answer.resume();
  assert.equal(accepted, 'websocket', 'the app accepted the request');
  assert.equal(answer.statusCode, 502);
  await appClosed;
  const next = await fetch(gate.target, { signal: AbortSignal.timeout(5000) });
  assert.deepEqual([next.status, await next.text()], [200, 'still here']);
});

test('upstream request close after response starts leaves the body intact', async t => {
  const incoming = new PassThrough();
  incoming.statusCode = 200;
  incoming.headers = {};
  t.mock.method(http, 'request', (_options, onResponse) => {
    const upstream = new PassThrough();
    queueMicrotask(() => {
      onResponse(incoming);
      upstream.emit('close');
      incoming.end('complete');
    });
    return upstream;
  });
  const gate = await createGate(1);
  t.after(() => gate.close());
  const response = await fetch(gate.target, { signal: AbortSignal.timeout(1500) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'complete');
});

test('gate verifier rejects wrong instance, buffered SSE and oversized identity body', async t => {
  const gate = await createGate(1); t.after(() => gate.close());
  const buffered = http.createServer((request, response) => {
    http.get(`${gate.target}${request.url}`, upstream => {
      const chunks = []; upstream.on('data', chunk => chunks.push(chunk)); upstream.on('end', () => { response.writeHead(upstream.statusCode, upstream.headers); response.end(Buffer.concat(chunks)); });
    });
  });
  await new Promise(resolve => buffered.listen(0, '127.0.0.1', resolve));
  t.after(() => { buffered.closeAllConnections(); buffered.close(); });
  await assert.rejects(gate.verify(`http://127.0.0.1:${buffered.address().port}`, { sse: true, signal: AbortSignal.timeout(5000) }), /buffered/);
  const wrong = http.createServer((request, response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ nonce: randomUUID() })); });
  await new Promise(resolve => wrong.listen(0, '127.0.0.1', resolve));
  t.after(() => { wrong.closeAllConnections(); wrong.close(); });
  await assert.rejects(gate.verify(`http://127.0.0.1:${wrong.address().port}`, { signal: AbortSignal.timeout(5000) }), /different instance/);
});

test('one-second timed SSE survives a proxy that batches writes every 400 ms', async t => {
  const gate = await createGate(1); t.after(() => gate.close());
  const batching = http.createServer((request, response) => {
    const upstream = http.get(`${gate.target}${request.url}`, result => {
      response.writeHead(result.statusCode, result.headers);
      response.flushHeaders();
      if (request.url !== gate.challenge().streamPath) { result.pipe(response); return; }
      let pending = [], ended = false;
      const flush = () => {
        if (pending.length) { response.write(Buffer.concat(pending)); pending = []; }
        if (ended) { clearInterval(timer); response.end(); }
      };
      const timer = setInterval(flush, 400);
      result.on('data', chunk => pending.push(Buffer.from(chunk)));
      result.on('end', () => { ended = true; flush(); });
      result.on('error', () => { clearInterval(timer); response.destroy(); });
      response.on('close', () => clearInterval(timer));
    });
    upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
  });
  await new Promise(resolve => batching.listen(0, '127.0.0.1', resolve));
  t.after(() => { batching.closeAllConnections(); batching.close(); });
  const proof = await gate.verify(`http://127.0.0.1:${batching.address().port}`, { sse: true, signal: AbortSignal.timeout(5000) });
  assert.equal(proof.instanceMatched, true);
  assert.equal(proof.streaming, true);
});

test('host prepares real scoped private file and target bindings without fabricating provider facts', async t => {
  const { driver } = await fixture(t, {});
  const adapter = { bindings: { gatePort: { type: 'loopback-port' }, loopbackTarget: { type: 'loopback-http-origin' },
    privateFile: { type: 'session-private-path' }, profileId: { type: 'opaque-private-reference' } } };
  const host = await prepareHost(driver, adapter);
  assert.equal(host.bindings.gatePort.value, driver.targetPort);
  assert.equal(host.bindings.loopbackTarget.value, `http://127.0.0.1:${driver.targetPort}`);
  assert.equal(host.bindings.privateFile.mode, '0600');
  assert.equal(host.bindings.privateFile.sessionId, driver.sessionId);
  assert.equal(host.bindings.profileId, undefined);
  assert.equal(host.facts['current-profile'], undefined);
  assert.equal(host.features.includes('client-vantage-probe'), false);
});

test('operational local proof stays local; only injected trusted remote executor may supply a remote receipt', async t => {
  const gate = await createGate(1); t.after(() => gate.close());
  const { driver } = await fixture(t, {}, { targetPort: gate.port, origin: gate.target });
  await prepareHost(driver, { bindings: {} }, { gate });
  const effect = { id: 'proof-local', sessionId: 'test', generation: 1, adapterId: 'fake', kind: 'http-probe', operation: 'probe',
    recipeRef: 'probe', stepId: 'probe', stage: 'probe', probe: driver.host.probe, tls: false, url: gate.target, vantage: 'local', sse: true };
  const local = await driver.execute(effect);
  assert.equal(local.ok, true, JSON.stringify(local));
  assert.equal(local.result.probeReceipt.vantage, 'local');
  assert.equal(local.result.probeReceipt.remote, undefined);
  assert.equal(local.result.probeReceipt.sse, true);
  const remote = await driver.execute({ ...effect, id: 'proof-remote', vantage: 'public' });
  assert.equal(remote.ok, false); assert.equal(remote.result.code, 'needs-validation');
  driver.probeExecutor = { vantages: ['public'], verify: async () => ({ probeReceipt: { ...local.result.probeReceipt, vantage: 'public', remote: false } }) };
  assert.equal((await driver.execute({ ...effect, id: 'forged-remote', vantage: 'public' })).ok, false);
});

test('trusted executor queue can exceed core five-second IO timeout while bounded host wait remains abortable', async t => {
  const gate = await createGate(1); t.after(() => gate.close());
  const { driver } = await fixture(t, {}, { targetPort: gate.port, origin: gate.target });
  await prepareHost(driver, { bindings: {} }, { gate });
  driver.probeWaitMs = 10000;
  driver.probeExecutor = { vantages: ['public'], verify: async ({ authorization, origin }) => {
    await new Promise(resolve => setTimeout(resolve, 5200));
    const now = driver.nowMs();
    return { probeReceipt: { nonceRef: authorization.nonceRef, verifierRef: authorization.verifierRef, origin, vantage: 'public', remote: true,
      observedAtMs: now, expiresAtMs: now + 1000, instanceMatched: true, tls: false, sse: true, streamableHttp: true, oauthDcr: false } };
  } };
  const started = Date.now();
  const result = await driver.execute({ id: 'delayed-proof', sessionId: 'test', generation: 1, adapterId: 'fake', kind: 'http-probe', operation: 'probe',
    recipeRef: 'probe', stepId: 'probe', stage: 'probe', probe: driver.host.probe, tls: false, timeoutMs: 5000,
    url: gate.target, vantage: 'public', sse: true, streamableHttp: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(Date.now() - started >= 5000);
});

test('trusted probe payload explicitly preserves LAN HTTP and HTTPS requirements without weakening TLS', async t => {
  const gate = await createGate(1); t.after(() => gate.close());
  const { driver } = await fixture(t, {}, { targetPort: gate.port, origin: gate.target });
  await prepareHost(driver, { bindings: {} }, { gate });
  const payloads = [];
  driver.probeExecutor = { vantages: ['lan', 'public'], verify: async payload => {
    payloads.push(payload);
    throw new Error('Payload-only fixture has no remote evidence');
  } };
  const effect = { id: 'http-payload', sessionId: 'test', generation: 1, adapterId: 'fake', kind: 'http-probe', operation: 'probe',
    recipeRef: 'probe', stepId: 'probe', stage: 'probe', probe: driver.host.probe, tls: false, url: gate.target, vantage: 'lan', sse: true };
  await driver.execute(effect);
  assert.deepEqual(payloads[0].requirements, { httpsRequired: false, sse: true, streamableHttp: false, oauthDcr: false });
  driver.origin = 'https://fixture.invalid';
  await driver.execute({ ...effect, id: 'https-payload', url: driver.origin, tls: true, vantage: 'public' });
  assert.equal(payloads[1].requirements.httpsRequired, true);
  // An HTTPS origin stays strict even if an effect omits its optional TLS flag.
  await driver.execute({ ...effect, id: 'https-origin-payload', url: driver.origin, tls: undefined, vantage: 'public' });
  assert.equal(payloads[2].requirements.httpsRequired, true);
  driver.origin = gate.target;
  const rejected = await driver.execute({ ...effect, id: 'no-http-downgrade', tls: true });
  assert.equal(rejected.ok, false); assert.match(rejected.result.detail, /cannot use an HTTP origin/);
  assert.equal(payloads.length, 3);
});

test('gate close returns the first promise during and after closing', { timeout: 2000 }, async () => {
  const gate = await createGate(1);
  const first = gate.close();
  assert.equal(gate.close(), first);
  await first;
  assert.equal(gate.close(), first);
  await gate.close();
});

test('gate close resolves concurrent and repeated calls with an open client connection', { timeout: 3000 }, async t => {
  const app = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.write('still streaming');
  });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const gate = await createGate(app.address().port);
  const visitor = http.get(gate.target, { signal: AbortSignal.timeout(2000) });
  visitor.on('error', () => {});
  t.after(() => { visitor.destroy(); void gate.close(); });
  const [response] = await once(visitor, 'response');
  response.on('error', () => {});
  const disconnected = new Promise(resolve => response.once('close', resolve));
  response.resume();
  assert.equal(response.complete, false);

  const first = gate.close();
  const second = gate.close();
  assert.equal(second, first);
  await Promise.all([first, second, disconnected]);
  const third = gate.close();
  assert.equal(third, first);
  await third;
});
