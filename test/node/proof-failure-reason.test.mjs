// A failed proof says where it failed: which step, a reason, how long it took and which limit ended it. It never changes
// what the proof decides, and it carries no path of the address and no token.
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { createTestingGozar, fakeRegistry } from '@tnunamak/gozar/testing';
import { PublicRelayVerifier } from '../../packages/gozar-node/public-relay.mjs';
import { prepareHost } from '../../packages/gozar-node/host.mjs';
import { createGate } from '../../packages/gozar-node/gate.mjs';
import { fixture } from './helpers.mjs';
import { scratch, query } from './route-schema-check.mjs';

const origin = 'https://service.example';
const systemError = (code, message = `made-up ${code}`) => Object.assign(new Error(message), { code });

// A stand-in for the network under `https.request`. An answer of `null` never comes. `fail` ends the request after the
// socket reached `at`: nothing, `connect` or `secureConnect`.
function network(t, handler) {
  t.mock.method(https, 'request', (options, onResponse) => {
    const request = new EventEmitter();
    let response;
    request.end = () => queueMicrotask(() => {
      const answer = handler(options) ?? { at: 'secureConnect', silent: true };
      const socket = new EventEmitter();
      request.emit('socket', socket);
      for (const event of ['connect', 'secureConnect']) {
        if (answer.fail && answer.at !== event && !(event === 'connect' && answer.at === 'secureConnect')) break;
        socket.emit(event);
      }
      if (answer.fail) { request.emit('error', answer.fail); return; }
      if (answer.silent) return;
      response = Readable.from(answer.chunks ?? [Buffer.from(JSON.stringify(answer.json ?? {}))], { objectMode: false });
      response.statusCode = answer.status ?? 200;
      response.headers = answer.headers ?? { 'content-type': 'application/json' };
      let peer = options.hostname;
      options.lookup(options.hostname, { all: true }, (_error, addresses) => { peer = addresses[0].address; });
      response.socket = { remoteAddress: peer, authorized: true, getProtocol: () => 'TLSv1.3' };
      onResponse(response);
    });
    request.destroy = error => { if (error) queueMicrotask(() => request.emit('error', error)); response?.destroy(); return request; };
    return request;
  });
}
const dns = (options, document = { Status: 0, Answer: [{ type: 1, data: '8.8.8.8' }] }) => options.hostname !== '1.1.1.1' ? undefined
  : { json: Number(new URL(options.path, 'https://1.1.1.1').searchParams.get('type')) === 1 ? document : { Status: document.Status, Answer: [] } };

// The probe a session asks its driver for, run through the public relay verifier.
async function publicProbe(t, { timeoutMs = 300, probeWaitMs = 20_000, during = () => {} } = {}) {
  const { driver } = await fixture(t, {});
  const gate = await createGate(1);
  t.after(() => gate.close());
  driver.targetPort = gate.port;
  driver.origin = origin;
  await prepareHost(driver, { bindings: {} }, { gate, probeExecutor: new PublicRelayVerifier() });
  driver.probeWaitMs = probeWaitMs;
  const running = driver.probe({ url: origin, vantage: 'public', probe: { ...driver.host.probe }, sse: true, timeoutMs });
  during(driver);
  return await running.then(() => assert.fail('the probe passed'), error => ({ error, gate }));
}

const identity = handler => options => dns(options) ?? handler(options);
for (const [name, handler, expected] of [
  ['the name server is silent', () => null, { step: 'name-server', reason: 'TIMEOUT', request: null }],
  ['the name server has no address', options => dns(options, { Status: 3 }), { step: 'name-server', reason: 'DNS_NO_ADDRESS', request: null }],
  ['the name server answers with a private address', options => dns(options, { Status: 0, Answer: [{ type: 1, data: '10.0.0.1' }] }), { step: 'name-server', reason: 'DNS_PRIVATE_ADDRESS', request: null }],
  ['the connection is refused', identity(() => ({ fail: systemError('ECONNREFUSED') })), { step: 'connect', reason: 'ECONNREFUSED', request: 'identity' }],
  ['TLS is wrong', identity(() => ({ at: 'connect', fail: systemError('ERR_TLS_CERT_ALTNAME_INVALID') })), { step: 'tls', reason: 'ERR_TLS_CERT_ALTNAME_INVALID', request: 'identity' }],
  ['the request is cut off', identity(() => ({ at: 'secureConnect', fail: systemError('ECONNRESET') })), { step: 'request', reason: 'ECONNRESET', request: 'identity' }],
  ['the answer is late', identity(() => null), { step: 'request', reason: 'TIMEOUT', request: 'identity' }],
  ['the answer is an error page', identity(() => ({ status: 502 })), { step: 'answer', reason: 'HTTP_502', request: 'identity' }],
  ['the answer is from another instance', identity(() => ({ json: { nonce: 'someone-else' } })), { step: 'answer', reason: 'WRONG_INSTANCE', request: 'identity' }],
]) {
  test(`a failed public proof names the step when ${name}`, async t => {
    network(t, handler);
    const { error, gate } = await publicProbe(t);
    assert.equal(error.message, 'Trusted outside validation pending or failed', 'what the caller decides on is unchanged');
    const { step, reason, request, elapsedMs, limit } = error.proof ?? {};
    assert.deepEqual({ step, reason, request }, expected);
    assert.ok(Number.isInteger(elapsedMs) && elapsedMs >= 0);
    assert.deepEqual(limit, reason === 'TIMEOUT' ? { name: 'request', ms: 300 } : null);
    const said = JSON.stringify(error.proof);
    for (const secret of [gate.challenge().identityPath, gate.challenge().nonce, '.gozar-', 'made-up']) assert.ok(!said.includes(secret), said);
  });
}

test('a probe that is cancelled still says which request was waiting', async t => {
  let asked;
  const waiting = new Promise(resolve => { asked = resolve; });
  network(t, identity(() => { asked(); return null; }));
  const { error } = await publicProbe(t, { timeoutMs: 20_000, during: driver => { void waiting.then(() => setImmediate(() => driver.cancelProbes())); } });
  assert.deepEqual([error.proof?.step, error.proof?.request, error.proof?.reason], ['request', 'identity', 'CANCELLED']);
});

test('the probe’s own time limit is named', async t => {
  network(t, identity(() => null));
  const { error } = await publicProbe(t, { timeoutMs: 20_000, probeWaitMs: 5000 });
  assert.deepEqual([error.proof?.step, error.proof?.reason, error.proof?.limit], ['request', 'TIMEOUT', { name: 'probe', ms: 5000 }]);
});

// ---- the route view ---------------------------------------------------------------------------------------------------
// A session route through Gozar's own controller, with the relay answering as `relay.mode` says.
async function session(t, mode) {
  const home = await scratch(t), id = 'proof-reason', owner = 'proof-reason-owner', relay = { mode };
  const registry = await fakeRegistry({ dir: `${home}/registry`, id, kinds: ['attached', 'session'], reach: 'this-device', transport: 'http', protocols: [] });
  t.after(registry.cleanup);
  const app = http.createServer((request, response) => response.end('app'));
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { app.closeAllConnections(); app.close(resolve); }));
  const ledger = new Map();
  const forward = (target, url, headers) => new Promise((resolve, reject) => {
    const [host, port] = target.split(':');
    http.get({ host, port: Number(port), path: url.pathname + url.search, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk)).once('error', reject).once('end', () => resolve({ status: response.statusCode, headers: response.headers, chunks: [{ data: Buffer.concat(chunks).toString('base64'), delayMs: 0 }] }));
    }).once('error', reject);
  });
  const harness = await createTestingGozar({ manifest: registry.manifest, root: registry.root, identity: { instanceId: randomUUID(), bootId: randomUUID() },
    hostCapabilities: Object.fromEntries(['runtime.attached', 'runtime.durable'].map(name => [name, { known: true, value: true }])),
    effects: [
      { kind: 'process-runtime', operation: 'open', handle: async input => { const handle = randomUUID(); ledger.set(handle, { origin: input.origin, target: input.target, present: true }); return { handle }; } },
      { kind: 'process-runtime', operation: 'read', handle: async ({ handle }) => ({ present: ledger.get(handle)?.present === true }) },
      { kind: 'process-runtime', operation: 'close', handle: async ({ handle }) => { ledger.get(handle).present = false; return { closed: true }; } },
      { kind: 'network', operation: 'fetch', handle: async request => {
        if (relay.mode === 'bad gateway') return { status: 502, headers: {}, chunks: [] };
        const url = new URL(request.url), row = [...ledger.values()].find(item => item.present && new URL(item.origin).origin === url.origin);
        return forward(row.target, url, request.headers);
      } },
    ] });
  t.after(() => harness.close());
  const api = harness.gozar, target = `127.0.0.1:${app.address().port}`;
  const wanted = query({ home, owner, target, providerId: id, usage: { kind: 'session', lifetimeMs: 60_000 }, requirements: { reach: 'this-device', transport: 'any', payloadAccess: 'allow-provider', address: 'any', setup: 'allow', protocols: [] } });
  const choice = (await api.catalogRoutes(wanted)).candidates[0];
  const expose = () => api.expose({ ...wanted, operationId: 'proof-reason', wait: 'verified', approval: { kind: 'route', candidateToken: choice.candidateToken, disclosureRevision: choice.disclosure.revision, consentFactsDigest: choice.consent.consentFactsDigest } });
  return { api, home, relay, expose };
}

test('a route that is refused at its first proof carries the reason', async t => {
  const { expose } = await session(t, 'bad gateway');
  const error = await expose().then(() => assert.fail('the route opened'), failure => failure);
  assert.equal(error.code, 'verification_failed');
  const { verification } = error.route;
  assert.equal(verification.status, 'unverified');
  assert.deepEqual([verification.failure?.step, verification.failure?.request, verification.failure?.reason], ['answer', 'identity', 'HTTP_502']);
});

test('a re-check that fails carries the reason, and a re-check that passes drops it', async t => {
  const { api, home, relay, expose } = await session(t, 'ok');
  const route = await expose();
  assert.equal(route.verification.status, 'verified');
  assert.equal(route.verification.failure, undefined);
  relay.mode = 'bad gateway';
  const failed = await api.routeStatus({ home, handle: route.handle });
  assert.equal(failed.state, 'unverified');
  assert.deepEqual([failed.verification.failure?.step, failed.verification.failure?.reason], ['answer', 'HTTP_502']);
  relay.mode = 'ok';
  const again = await api.routeStatus({ home, handle: route.handle });
  assert.equal(again.verification.status, 'verified');
  assert.equal(again.verification.failure, undefined);
  await api.closeRoute({ home, handle: route.handle, mode: 'remove' });
});
