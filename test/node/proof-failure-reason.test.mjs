// A failed proof says where it failed: which step, a reason, how long it took and which limit ended it. It never changes
// what the proof decides, and it carries no path of the address and no token.
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import net from 'node:net';
import { chmod, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createGozar } from '@tnunamak/gozar';
import { createTestingGozar, fakeRegistry } from '@tnunamak/gozar/testing';
import { failedProof } from '../../packages/gozar-node/proof-failure.mjs';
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
  await prepareHost(driver, { bindings: {} }, { gate, probeExecutor: new PublicRelayVerifier({ nameServer: async () => null }) });
  driver.probeWaitMs = probeWaitMs;
  const running = driver.probe({ url: origin, vantage: 'public', probe: { ...driver.host.probe }, sse: true, timeoutMs });
  during(driver);
  return await running.then(() => assert.fail('the probe passed'), error => ({ error, gate }));
}

const identity = handler => options => dns(options) ?? handler(options);
const broken = () => { const stream = new Readable({ read() { this.destroy(systemError('ECONNRESET')); } }); return stream; };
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
  ['the name server’s answer is cut off', () => ({ chunks: broken() }), { step: 'name-server', reason: 'ECONNRESET', request: null }],
  ['the name server’s answer is too large', () => ({ chunks: [Buffer.alloc(40_000)] }), { step: 'name-server', reason: 'TOO_LARGE', request: null }],
  ['the name server’s answer is not JSON', () => ({ chunks: [Buffer.from('<html>')] }), { step: 'name-server', reason: 'BAD_ANSWER', request: null }],
  ['the name server’s answer has no status', options => dns(options, {}), { step: 'name-server', reason: 'BAD_ANSWER', request: null }],
  ['the name server’s answer is truncated', options => dns(options, { Status: 0, TC: true }), { step: 'name-server', reason: 'DNS_TRUNCATED', request: null }],
  ['the instance’s answer is cut off', identity(() => ({ chunks: broken() })), { step: 'answer', reason: 'ECONNRESET', request: 'identity' }],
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

test('a stream that skips a frame is a bad sequence, not a buffered stream', async t => {
  const nonce = 'made-up-nonce';
  network(t, identity(options => options.path === '/made-up/identity' ? { json: { nonce } }
    : { headers: { 'content-type': 'text/event-stream' }, chunks: [Buffer.from(`data: ${JSON.stringify({ nonce, sequence: 1 })}\n\n`)] }));
  await assert.rejects(new PublicRelayVerifier().verify({ origin, vantage: 'public', authorization: { allowPublicRelay: true, expiresAtMs: Date.now() + 5000 },
    challenge: { identityPath: '/made-up/identity', streamPath: '/made-up/stream', nonce }, requirements: { sse: true }, signal: AbortSignal.timeout(3000) }), { proofReason: 'BAD_SEQUENCE' });
});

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

// The controller looks again by itself a second or two after a check without a usable answer.
async function lookedAgain(status) {
  for (const end = Date.now() + 30_000; ;) {
    const view = await status();
    if (!view.verification.failure) return view;
    assert.ok(Date.now() < end, 'the controller looked again'); await new Promise(resolve => setTimeout(resolve, 100));
  }
}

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
  assert.deepEqual([failed.state, failed.published], ['usable', route.published], 'one failed look does not withdraw the address');
  assert.deepEqual([failed.verification.failure?.step, failed.verification.failure?.reason], ['answer', 'HTTP_502']);
  relay.mode = 'ok';
  const again = await lookedAgain(() => api.routeStatus({ home, handle: route.handle }));
  assert.equal(again.published, route.published);
  assert.equal(again.verification.status, 'verified');
  assert.equal(again.verification.failure, undefined);
  await api.closeRoute({ home, handle: route.handle, mode: 'remove' });
});

test('settings that cannot be read for a moment leave the address in doubt, and never ask for a new approval', async t => {
  const { api, home, expose } = await session(t, 'ok');
  const route = await expose(), status = () => api.routeStatus({ home, handle: route.handle });
  const settings = `${home}/embedding-state.json`;
  await chmod(settings, 0o666); // Gozar refuses to read it like this
  const first = await status();
  assert.deepEqual([first.state, first.published, first.verification.failure?.reason, first.consentChange], ['usable', route.published, 'SETTINGS_UNREADABLE', undefined]);
  // It stays unreadable: withdrawn after the quick looks, still without a question to the person.
  let gone;
  for (const end = Date.now() + 40_000; ;) { gone = await status(); if (gone.published === null) break; assert.ok(Date.now() < end, 'withdrawn at last'); await new Promise(resolve => setTimeout(resolve, 200)); }
  assert.deepEqual([gone.state, gone.verification.failure?.reason, gone.consentChange], ['unverified', 'SETTINGS_UNREADABLE', undefined]);
  await chmod(settings, 0o600);
  const back = await status();
  assert.deepEqual([back.state, back.published, back.verification.failure, back.consentChange], ['usable', route.published, undefined, undefined]);
  await api.closeRoute({ home, handle: route.handle, mode: 'remove' });
});

test('a consent review during the doubt withdraws the address until it is approved', async t => {
  const { api, home, relay, expose } = await session(t, 'ok');
  const route = await expose(), at = { home, handle: route.handle };
  relay.mode = 'bad gateway';
  assert.equal((await api.routeStatus(at)).published, route.published, 'in doubt');
  const review = await api.reviewRouteConsent(at);
  relay.mode = 'ok';
  await new Promise(resolve => setTimeout(resolve, 2_500)); // longer than the first planned look
  const waiting = await api.routeStatus(at);
  assert.deepEqual([waiting.published, waiting.consentChange?.reason], [null, 'review-requested']);
  const again = await api.approveRouteConsent({ ...at, approvalToken: review.approvalToken, consentFactsDigest: review.consentFactsDigest });
  assert.deepEqual([again.published, again.verification.failure, again.consentChange], [route.published, undefined, undefined]);
  await api.closeRoute({ ...at, mode: 'remove' });
});

// ---- an adapter's own proof -------------------------------------------------------------------------------------------
// The echo fixture, given a re-check whose answer the test chooses through a file beside the provider.
const REFRESHING = `
import provider from './index.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const file = name => new URL('./' + name, import.meta.url);
export default {...provider,
  async plan(ctx, request) {
    if (existsSync(file('broken'))) throw Object.assign(new Error('made-up later fault'), { code: 'EPIPE' });
    return provider.plan(ctx, request);
  },
  async prepareProof(ctx, request, attempt) {
    const proof = await provider.prepareProof(ctx, request, attempt);
    return {...proof, async refresh({ origin, attempt: current }) {
      const mode = existsSync(file('mode')) ? readFileSync(file('mode'), 'utf8') : 'ok';
      if (mode === 'throws') { await new Promise(resolve => setTimeout(resolve, 60)); throw Object.assign(new Error('made-up refusal'), { code: 'ECONNRESET' }); }
      if (mode === 'resume') { writeFileSync(file('mode'), 'ok'); const real = Date.now; Date.now = () => real() + 3_600_000; }
      const answer = { status: 'verified', attemptId: current.id, endpoint: origin, checkedAt: new Date(Date.now()).toISOString(),
        validUntil: new Date(Date.now() + 5000).toISOString(), vantage: 'this-device', checks: ['nonce'], facts: [] };
      const failure = { step: 'connect', request: 'identity', reason: 'ECONNREFUSED', elapsedMs: 5, limit: null };
      if (mode === 'stated') return {...answer, status: 'unverified', failure };
      if (mode === 'stated-then-broken') { writeFileSync(file('broken'), ''); return {...answer, status: 'unverified', failure }; }
      if (mode === 'unsaid') return {...answer, status: 'unverified' };
      if (mode === 'junk') return {...answer, status: 'unverified', failure: { step: '/made-up/path', request: 'made-up', reason: 'see https://made-up', elapsedMs: 'soon', limit: { name: 'made-up', ms: -1 }, note: 'made-up' } };
      return answer;
    }};
  },
};
`;

async function refreshing(t) {
  const clock = Date.now;
  t.after(() => { Date.now = clock; });
  const removeHome = [];
  const home = await scratch({ after: remove => removeHome.push(remove) }), id = 'own-proof', owner = 'own-proof-owner';
  const registry = await fakeRegistry({ dir: `${home}/registry`, id, kinds: ['attached', 'session'], reach: 'this-device', transport: 'tcp', protocols: [], proofProtocol: 'echo' });
  // Closed in the order the fixture needs: the route, then the app, then the provider it was opened through.
  let route, api, app;
  const sockets = new Set();
  t.after(async () => {
    if (route) await api.closeRoute({ home, handle: route.handle, mode: 'remove' });
    for (const socket of sockets) socket.destroy();
    if (app) await new Promise(resolve => app.close(resolve));
    await registry.cleanup();
    for (const remove of removeHome) await remove();
  });
  const folder = `${registry.root}/providers/${id}`;
  await writeFile(`${folder}/observed.mjs`, REFRESHING);
  const manifest = structuredClone(registry.manifest);
  manifest.providers[0].module = `providers/${id}/observed.mjs`;
  app = net.createServer(socket => { sockets.add(socket); socket.on('error', () => {}); socket.pipe(socket); });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  api = createGozar({ manifest, root: registry.root, identity: { instanceId: randomUUID(), bootId: randomUUID() } });
  const wanted = query({ home, owner, target: `127.0.0.1:${app.address().port}`, providerId: id, usage: { kind: 'session', lifetimeMs: 60_000 }, requirements: { reach: 'this-device', transport: 'any', payloadAccess: 'allow-provider', address: 'any', setup: 'allow', protocols: [] } });
  const choice = (await api.catalogRoutes(wanted)).candidates[0];
  assert.ok(choice?.candidateToken, JSON.stringify(choice));
  route = await api.expose({ ...wanted, operationId: 'own-proof', wait: 'verified', approval: { kind: 'route', candidateToken: choice.candidateToken, disclosureRevision: choice.disclosure.revision, consentFactsDigest: choice.consent.consentFactsDigest } });
  const recheck = async mode => {
    await writeFile(`${folder}/mode`, mode);
    return (await api.routeStatus({ home, handle: route.handle })).verification;
  };
  const settled = async mode => {
    await writeFile(`${folder}/mode`, mode);
    return (await lookedAgain(() => api.routeStatus({ home, handle: route.handle }))).verification;
  };
  return { recheck, settled };
}
const stated = { step: 'connect', request: 'identity', reason: 'ECONNREFUSED', elapsedMs: 5, limit: null };

test('a re-check by the adapter records its reason, and a passing one forgets it', async t => {
  const { recheck, settled } = await refreshing(t);
  assert.deepEqual((await recheck('stated')).failure, stated);
  const passed = await settled('ok');
  assert.equal(passed.status, 'verified');
  assert.equal(passed.failure, undefined);
  const unsaid = (await recheck('unsaid')).failure;
  assert.deepEqual([unsaid?.step, unsaid?.reason], ['check', 'NOT_VERIFIED']);
});

test('a re-check that throws says what was thrown and how long it took', async t => {
  const { recheck } = await refreshing(t);
  await recheck('unsaid');
  const { failure } = await recheck('throws');
  assert.deepEqual([failure?.step, failure?.reason], ['check', 'ECONNRESET']);
  assert.ok(failure.elapsedMs >= 50, String(failure.elapsedMs));
});

test('a connection error that is thrown while the address is published leaves it in doubt', async t => {
  const { recheck, settled } = await refreshing(t);
  const doubt = await recheck('throws');
  assert.deepEqual([doubt.status, doubt.failure?.reason], ['verified', 'ECONNRESET']);
  assert.deepEqual([(await settled('ok')).status], ['verified']);
});

test('a reason already recorded is kept when something later in the same re-check throws', async t => {
  const { recheck } = await refreshing(t);
  assert.deepEqual((await recheck('stated-then-broken')).failure, stated);
});

test('a passing re-check that a resume sets aside says so', async t => {
  const { recheck } = await refreshing(t);
  const verification = await recheck('resume');
  assert.equal(verification.status, 'unverified');
  assert.deepEqual([verification.failure?.step, verification.failure?.reason], ['check', 'OBSERVATION_DISCARDED']);
});

test('a reason an adapter states is taken field by field', async t => {
  const { recheck } = await refreshing(t);
  assert.deepEqual((await recheck('junk')).failure, { step: 'check', request: null, reason: 'ERROR', elapsedMs: 0, limit: null });
});

test('a reason an outside validator states is taken field by field', () => {
  const error = Object.assign(new Error('x'), { proof: { step: '/made-up', request: 'made-up', reason: 'made-up text', limit: { name: 'made-up', ms: 1 } }, code: 'ECONNRESET' });
  assert.deepEqual(failedProof(error, { elapsedMs: 3 }), { step: 'request', request: null, reason: 'ECONNRESET', elapsedMs: 3, limit: null });
});
