import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createGate, NORMALISED_HEADER, ROUTE_MARK_HEADER, STRIPPED_FORWARDING_HEADERS } from '../../packages/gozar-node/gate.mjs';
import { PROXIED_REQUEST, attachInventory, checkIngressRequest, classifyRequest, newRouteMark, refreshInventory, registerRouteMark, resetIngressRegistry, unregisterRouteMark } from '../../packages/gozar-node/ingress-registry.mjs';
import * as api from '../../packages/gozar-node/api.mjs';
import { createNamedAdapter } from '../../adapters/providers/cloudflare-named/index.mjs';
import { attachedStatus, closeAttachedRoute, openAttachedRoute } from '../../packages/gozar-node/attached-route.mjs';
import { attachedScratch, codeOf, query, scratch, stubAdapter, tokenStubs } from './route-schema-check.mjs';

const helperUrl = pathToFileURL(new URL('./route-schema-check.mjs', import.meta.url).pathname).href;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** An app that records, for every request, the headers it received and what `ingress(req)` says about them. */
async function recordingApp(t) {
  const seen = [];
  const app = http.createServer((request, response) => {
    seen.push({ headers: { ...request.headers }, rawHeaders: [...request.rawHeaders], classified: classifyRequest(request) });
    response.end('ok');
  });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  return { seen, port: app.address().port, last: () => seen.at(-1) };
}

/** One request written byte for byte, so a test can send header lines Node's client would normalise. */
function raw(port, headerLines, { path = '/mcp' } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    socket.on('data', chunk => { text += chunk; });
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(`GET ${path} HTTP/1.1\r\n${headerLines.join('\r\n')}\r\nConnection: close\r\n\r\n`));
  });
}
const rawGet = (port, headers = {}) => raw(port, [`Host: provider.example`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)]);

// Each test starts with nothing recorded and one home whose records hold no route, so the inventory is known.
test.beforeEach(async () => {
  resetIngressRegistry();
  attachInventory('/inventory-fixture', async () => []);
  assert.equal(await refreshInventory('/inventory-fixture'), true);
});
test.after(() => resetIngressRegistry());

test('a request proxied for a marked route carries the mark and classifies as that route', async t => {
  const app = await recordingApp(t), mark = newRouteMark();
  registerRouteMark({ routeKey: 'a', generation: 1, mark });
  const gate = await createGate(app.port, { mark }); t.after(() => gate.close());
  await rawGet(gate.port);
  assert.equal(app.last().headers[ROUTE_MARK_HEADER], mark);
  assert.deepEqual(app.last().classified, { through: 'route', routeKey: 'a' });
});

test('red: a forged gozar-route header, in any case and repeated, is replaced by exactly the gate\'s own', async t => {
  const app = await recordingApp(t), mark = newRouteMark();
  registerRouteMark({ routeKey: 'a', generation: 1, mark });
  const gate = await createGate(app.port, { mark }); t.after(() => gate.close());
  await raw(gate.port, ['Host: provider.example', 'Gozar-Route: forged-one', 'GOZAR-ROUTE: forged-two', 'gozar-route: forged-three']);
  const lines = app.last().rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === ROUTE_MARK_HEADER);
  assert.equal(lines.length, 1, 'the app sees one gozar-route line');
  assert.equal(app.last().headers[ROUTE_MARK_HEADER], mark);
  assert.equal(app.last().classified.through, 'route');
  // A forger who sends the header to a gate with a different route's mark gets that gate's mark, not theirs.
  const other = newRouteMark();
  registerRouteMark({ routeKey: 'b', generation: 1, mark: other });
  const otherGate = await createGate(app.port, { mark: other }); t.after(() => otherGate.close());
  await rawGet(otherGate.port, { 'gozar-route': mark });
  assert.deepEqual(app.last().classified, { through: 'route', routeKey: 'b' }, 'route a\'s mark sent to route b\'s gate does not pass as route a');
});

test('red: naming the mark in Connection does not let a caller drop it', async t => {
  const app = await recordingApp(t), mark = newRouteMark();
  const gate = await createGate(app.port, { mark }); t.after(() => gate.close());
  await raw(gate.port, ['Host: provider.example', 'Connection: Gozar-Route, close', 'Gozar-Route: forged']);
  assert.equal(app.last().headers[ROUTE_MARK_HEADER], mark);
  assert.ok(!/gozar-route/i.test(app.last().headers.connection ?? ''), 'the Connection header no longer names the mark');
});

test('a request that did not pass the gate has no mark and classifies as not-a-route', async t => {
  const app = await recordingApp(t);
  registerRouteMark({ routeKey: 'a', generation: 1, mark: newRouteMark() });
  await rawGet(app.port);
  assert.equal(app.last().headers[ROUTE_MARK_HEADER], undefined);
  assert.deepEqual(app.last().classified, { through: 'not-a-route' });
});

test('red: a wrong mark, two mark headers or an oversize value never classify as a route', async t => {
  const app = await recordingApp(t), mark = newRouteMark();
  registerRouteMark({ routeKey: 'a', generation: 1, mark });
  await rawGet(app.port, { [ROUTE_MARK_HEADER]: newRouteMark() });
  assert.deepEqual(app.last().classified, { through: 'not-a-route' }, 'wrong mark');
  await raw(app.port, ['Host: x', `gozar-route: ${mark}`, `Gozar-Route: ${mark}`]);
  assert.deepEqual(app.last().classified, { through: 'not-a-route' }, 'the right mark twice is a forged or confused chain');
  await rawGet(app.port, { [ROUTE_MARK_HEADER]: `${mark}${'A'.repeat(4000)}` });
  assert.deepEqual(app.last().classified, { through: 'not-a-route' }, 'oversize');
  await rawGet(app.port, { [ROUTE_MARK_HEADER]: `${mark}, ${mark}` });
  assert.deepEqual(app.last().classified, { through: 'not-a-route' }, 'a folded repeat');
  await rawGet(app.port, { [ROUTE_MARK_HEADER]: mark.toLowerCase() === mark ? mark.toUpperCase() : mark.toLowerCase() });
  assert.deepEqual(app.last().classified, { through: 'not-a-route' }, 'the mark is case sensitive');
  // Objects that are not requests, and a header whose value is not one string, are not routes either.
  for (const value of [undefined, null, {}, { headers: null }, { headers: { [ROUTE_MARK_HEADER]: [mark] } }, { headers: { [ROUTE_MARK_HEADER]: 7 } }, 'a string'])
    assert.deepEqual(classifyRequest(value), { through: 'not-a-route' });
  // A plain headers object works, and two spellings of the name are two header lines.
  assert.deepEqual(classifyRequest({ headers: { [ROUTE_MARK_HEADER]: mark } }), { through: 'route', routeKey: 'a' });
  assert.deepEqual(classifyRequest({ headers: { [ROUTE_MARK_HEADER]: mark, 'Gozar-Route': mark } }), { through: 'not-a-route' });
  // A non-ASCII value of the right character count is a wrong mark, not an exception.
  assert.deepEqual(classifyRequest({ headers: { [ROUTE_MARK_HEADER]: 'é'.repeat(mark.length) } }), { through: 'not-a-route' });
});

test('an unregistered route, and a route replaced by a later generation, stop classifying', async () => {
  const first = newRouteMark(), second = newRouteMark();
  const request = mark => ({ headers: { [ROUTE_MARK_HEADER]: mark } });
  registerRouteMark({ routeKey: 'a', generation: 1, mark: first });
  assert.equal(classifyRequest(request(first)).through, 'route');
  registerRouteMark({ routeKey: 'a', generation: 2, mark: second });
  assert.equal(classifyRequest(request(first)).through, 'not-a-route', 'the earlier generation\'s mark is gone');
  assert.equal(classifyRequest(request(second)).through, 'route');
  assert.equal(await codeOf(Promise.resolve().then(() => registerRouteMark({ routeKey: 'a', generation: 1, mark: first }))), 'route_conflict');
  assert.equal(classifyRequest(request(second)).through, 'route', 'a refused registration changes nothing');
  assert.equal(await codeOf(Promise.resolve().then(() => registerRouteMark({ routeKey: 'b', generation: 1, mark: second }))), 'invalid_input', 'one mark names one route');
  unregisterRouteMark('a', 1);
  assert.equal(classifyRequest(request(second)).through, 'route', 'forgetting an earlier generation leaves the later one');
  unregisterRouteMark('a', 2);
  assert.deepEqual(classifyRequest(request(second)), { through: 'not-a-route' });
});

test('a registered route that bypasses the gate makes every unmarked answer unknown, and only until it is unregistered', async () => {
  const mark = newRouteMark();
  registerRouteMark({ routeKey: 'a', generation: 1, mark });
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'not-a-route' });
  registerRouteMark({ routeKey: 'ungated', generation: 1, ungated: true });
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'unknown' });
  assert.deepEqual(classifyRequest({ headers: { [ROUTE_MARK_HEADER]: newRouteMark() } }), { through: 'unknown' }, 'a wrong mark may have come the ungated way');
  assert.deepEqual(classifyRequest({ headers: { [ROUTE_MARK_HEADER]: mark } }), { through: 'route', routeKey: 'a' }, 'a valid mark still names its route');
  assert.equal(await codeOf(Promise.resolve().then(() => registerRouteMark({ routeKey: 'ungated', generation: 2, ungated: true, mark }))), 'invalid_input');
  unregisterRouteMark('ungated', 1);
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'not-a-route' });
});

test('a generation is replaced or forgotten only exactly: a late teardown, an earlier ungated record or a disagreeing replay never loses the live one', async () => {
  const first = newRouteMark(), second = newRouteMark();
  const request = mark => ({ headers: { [ROUTE_MARK_HEADER]: mark } });
  registerRouteMark({ routeKey: 'a', generation: 2, mark: second });
  // An earlier generation, marked or not, cannot replace the live one.
  assert.equal(await codeOf(Promise.resolve().then(() => registerRouteMark({ routeKey: 'a', generation: 1, ungated: true }))), 'route_conflict');
  assert.equal(classifyRequest(request(second)).through, 'route');
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'not-a-route' });
  // A teardown of the earlier generation arriving late forgets nothing.
  unregisterRouteMark('a', 1);
  assert.equal(classifyRequest(request(second)).through, 'route');
  // The live generation recorded again with another mark, or without one, is ambiguous: neither mark, nor no mark, is trusted.
  assert.equal(await codeOf(Promise.resolve().then(() => registerRouteMark({ routeKey: 'a', generation: 2, mark: first }))), 'route_conflict');
  for (const mark of [first, second]) assert.deepEqual(classifyRequest(request(mark)), { through: 'unknown' });
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'unknown' });
  // The same record again agrees and changes nothing; an ungated replay of a marked generation is a disagreement too.
  unregisterRouteMark('a', 2);
  const third = newRouteMark();
  registerRouteMark({ routeKey: 'c', generation: 1, mark: third });
  registerRouteMark({ routeKey: 'c', generation: 1, mark: third });
  assert.equal(classifyRequest(request(third)).through, 'route');
  assert.equal(await codeOf(Promise.resolve().then(() => registerRouteMark({ routeKey: 'c', generation: 1, ungated: true }))), 'route_conflict');
  assert.deepEqual(classifyRequest(request(third)), { through: 'unknown' });
});

test('the answer is unknown until every home is read, while a start is in flight, and after a read fails', async () => {
  const { beginRouteStart, inventoryChanged } = await import('../../packages/gozar-node/ingress-registry.mjs');
  resetIngressRegistry();
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'unknown' }, 'no home has been read');
  let fail = true;
  attachInventory('/inventory-a', async () => { if (fail) throw new Error('unreadable'); return []; });
  assert.equal(await refreshInventory('/inventory-a'), false);
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'unknown' }, 'an unreadable home');
  fail = false;
  assert.equal(await refreshInventory('/inventory-a'), true);
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'not-a-route' });
  const end = beginRouteStart();
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'unknown' }, 'a start in flight');
  end();
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'not-a-route' });
  // A second home that is not read yet makes the whole answer unknown.
  let release;
  const held = new Promise(resolve => { release = resolve; });
  attachInventory('/inventory-b', () => held);
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'unknown' });
  release([{ handle: { kind: 'durable', id: 'kept', generation: 3 }, cleanup: { state: 'none' } }]);
  await refreshInventory('/inventory-b');
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'unknown' }, 'a durable route reaches the app without a mark');
  // A failure with no route view makes the home be read again; the confirmed removal it then finds forgets the route.
  attachInventory('/inventory-b', async () => [{ handle: { kind: 'durable', id: 'kept', generation: 3 }, cleanup: { state: 'confirmed' } }]);
  inventoryChanged('/inventory-b');
  await refreshInventory('/inventory-b');
  assert.deepEqual(classifyRequest({ headers: {} }), { through: 'not-a-route' });
});

test('a route without a mark is unchanged: the gate neither strips nor writes gozar-route', async t => {
  const app = await recordingApp(t);
  const gate = await createGate(app.port); t.after(() => gate.close());
  await rawGet(gate.port, { [ROUTE_MARK_HEADER]: 'caller-value' });
  assert.equal(app.last().headers[ROUTE_MARK_HEADER], 'caller-value');
  assert.deepEqual([...gate.forwarding.stripped], [...STRIPPED_FORWARDING_HEADERS]);
  await assert.rejects(createGate(app.port, { mark: 'not-a-mark' }), error => error.code === 'invalid_input' && !error.message.includes('not-a-mark'));
});

test('the typed description of the proxied request matches what the gate does', async t => {
  const app = await recordingApp(t), mark = newRouteMark();
  const gate = await createGate(app.port, { mark }); t.after(() => gate.close());
  const everything = Object.fromEntries([...PROXIED_REQUEST.stripped, ...PROXIED_REQUEST.whenMarked.stripped].map(name => [name, '203.0.113.99']));
  await raw(gate.port, ['Host: tunnel-name.provider.example', ...Object.entries(everything).map(([name, value]) => `${name}: ${value}`)]);
  const received = app.last().headers;
  assert.equal(PROXIED_REQUEST.host, 'as-sent-by-provider');
  assert.equal(received.host, 'tunnel-name.provider.example', 'Host is kept as the provider sent it');
  for (const name of [...PROXIED_REQUEST.stripped, ...PROXIED_REQUEST.whenMarked.stripped].filter(name => !PROXIED_REQUEST.written.concat(PROXIED_REQUEST.whenMarked.written).some(item => item.name === name)))
    assert.equal(received[name], undefined, `${name} is stripped`);
  assert.equal(received[NORMALISED_HEADER], '127.0.0.1', 'x-forwarded-for is the gate\'s own peer');
  assert.deepEqual(PROXIED_REQUEST.written, [{ name: NORMALISED_HEADER, value: 'gate-peer-address' }]);
  assert.deepEqual(PROXIED_REQUEST.whenMarked, { stripped: [ROUTE_MARK_HEADER], written: [{ name: ROUTE_MARK_HEADER, value: 'route-mark' }] });
  assert.deepEqual([...gate.forwarding.stripped], [...PROXIED_REQUEST.stripped, ...PROXIED_REQUEST.whenMarked.stripped]);
  assert.equal(JSON.stringify(PROXIED_REQUEST).includes(mark), false);
  assert.ok(Object.isFrozen(PROXIED_REQUEST) && Object.isFrozen(PROXIED_REQUEST.whenMarked));
});

test('the gate holds the mark in no property, snapshot or error', async t => {
  const app = await recordingApp(t), mark = newRouteMark();
  const gate = await createGate(app.port, { mark }); t.after(() => gate.close());
  const visible = JSON.stringify({ gate, forwarding: gate.forwarding, challenge: gate.challenge(), keys: Object.getOwnPropertyNames(gate) });
  assert.equal(visible.includes(mark), false);
  assert.equal(await codeOf(Promise.resolve().then(() => registerRouteMark({ routeKey: 'a', generation: 1, mark: `${mark}x` }))), 'invalid_input');
  const failure = await Promise.resolve().then(() => checkIngressRequest({ ingress: { mark: `${mark}x` } })).catch(error => error);
  assert.equal(failure.code, 'invalid_input');
  assert.equal(JSON.stringify({ message: failure.message, ...failure }).includes(mark), false);
});

test('the expose request field ingress: { mark } is checked before anything is spent', () => {
  const mark = newRouteMark();
  assert.equal(checkIngressRequest({}), undefined);
  assert.equal(checkIngressRequest({ ingress: { mark } }), mark);
  for (const ingress of [null, 'x', [], {}, { mark: 7 }, { mark: mark.slice(1) }, { mark, extra: true }, { mark: `${mark.slice(1)}+` }, { mark: `${mark.slice(1)}=` }])
    assert.throws(() => checkIngressRequest({ ingress }), { code: 'invalid_input' });
  assert.equal(typeof api.ingress, 'function');
  assert.deepEqual(api.ingress({ headers: {} }), classifyRequest({ headers: {} }));
  assert.equal(api.proxiedRequest, PROXIED_REQUEST);
  assert.equal(Buffer.from(newRouteMark(), 'base64url').length, 32);
});

// --- End to end: a real detached controller, a real gate, and the files it leaves in the home ---

/** A controller module whose stub adapter records the address its provider would forward to. The gate is on: no `validation: 'none'`. */
async function gatedController(t, { failCreate = false } = {}) {
  const dir = await scratch(t), seen = join(dir, 'gate-target.txt'), module = join(dir, 'controller.mjs');
  await writeFile(module, `import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { properties, stubAdapter } from ${JSON.stringify(helperUrl)};
export default async function () {
  // The proof names this controller's identity; the owner side would write it from the embedding host.
  const file = process.argv[3] + '/bootstrap.json', bootstrap = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...bootstrap, identity: { instanceId: 'fixture-instance', bootId: randomUUID() } }));
  const caps = properties(), adapter = stubAdapter('stub-a'), { create } = adapter;
  // The provider's origin is the gate itself, so the controller's own proof reaches the gate it started.
  adapter.create = async (ctx, plan) => { writeFileSync(${JSON.stringify(seen)}, plan.effects[0].target);
    ${failCreate ? "throw Object.assign(new Error('provider refused'), { code: 'setup_required' });" : ''}
    const origin = 'http://' + plan.effects[0].target;
    return { ...await create(ctx, plan), origin, identity: { origin } }; };
  adapter.verify = (ctx, receipt) => ctx.verifyChallenge(receipt.origin);
  // An http origin is admitted only for a route that stays on this device.
  adapter.runtimeFacts = async () => ({ properties: { ...caps, transport: 'http', reach: 'this-device' }, ingress: null, limits: { recommendedPollIntervalMs: 5000, idleTimeoutMs: null } });
  return { adapters: [adapter], effectContext: () => ({}),
    readContext: { now: () => Date.now(), configuration: async () => null, probe: async () => ({ ok: true }), verifyChallenge: async () => ({ status: 'verified' }) } };
}
`);
  return { module, gatePort: async () => Number((await readFile(seen, 'utf8')).split(':').at(-1)) };
}

async function openMarkedRoute(t, { mark, appPort, failCreate = false } = {}) {
  const home = await attachedScratch(t), controller = await gatedController(t, { failCreate }), tokens = tokenStubs();
  const q = query({ home, usage: { kind: 'attached' }, target: `127.0.0.1:${appPort}` });
  const { token } = await tokens.issue({ home, binding: tokens.consentBinding(q, home, 'disc-stub-a'), grant: { adapterId: 'stub-a', planDigest: `plan-stub-a-${q.target}`, observedResource: 'res-stub-a' } });
  const adapter = stubAdapter('stub-a');
  const plan = adapter.plan;
  adapter.plan = async (ctx, ask) => ({ ...await plan(ctx, ask), effects: [{ kind: 'stub', operation: 'create', target: ask.target }] });
  const request = { ...q, approval: { candidateToken: token, disclosureRevision: 'disc-stub-a' }, wait: 'verified', ...(mark ? { ingress: { mark } } : {}) };
  const deps = { adapters: [adapter], redeem: tokens.redeem, consentBinding: tokens.consentBinding, platform: 'linux', controllerModule: controller.module, leaseExpiryMs: 5000,
    heartbeatMs: 500, startTimeoutMs: 30_000, readContext: { now: () => Date.now(), configuration: async () => null, probe: async () => ({ ok: true }), verifyChallenge: async () => ({ status: 'verified' }) } };
  return { home, controller, request, deps };
}

async function filesUnder(directory) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await filesUnder(path)); else if (entry.isFile()) found.push(path);
  }
  return found;
}

test('end to end: a controller started with ingress: { mark } stamps routed requests, and the mark is written only to its private bootstrap', async t => {
  const app = await recordingApp(t), mark = randomBytes(32).toString('base64url');
  registerRouteMark({ routeKey: 'a', generation: 1, mark });
  const { home, controller, request, deps } = await openMarkedRoute(t, { mark, appPort: app.port });
  const view = await openAttachedRoute(request, deps);
  assert.equal(view.state, 'usable');
  const gatePort = await controller.gatePort();
  await raw(gatePort, ['Host: provider.example', 'Gozar-Route: forged']);
  assert.equal(app.last().headers[ROUTE_MARK_HEADER], mark);
  assert.deepEqual(app.last().classified, { through: 'route', routeKey: 'a' });
  const status = await attachedStatus({ home, handle: view.handle });
  for (const text of [JSON.stringify(view), JSON.stringify(status)]) assert.equal(text.includes(mark), false, 'no RouteView carries the mark');
  await sleep(200);
  const holders = [];
  for (const path of await filesUnder(home)) if ((await readFile(path)).includes(mark)) holders.push(path.slice(home.length + 1));
  assert.deepEqual(holders.map(path => path.split('/').at(-1)), ['bootstrap.json'], 'the mark is in the bootstrap and nowhere else under the home');
  assert.equal((await stat(join(home, holders[0]))).mode & 0o777, 0o600);
  assert.ok(!(await readFile(join(home, 'attached', view.handle.id, 'controller-stderr.log'))).includes(mark), 'not in the controller log');
  await closeAttachedRoute({ home, handle: view.handle, mode: 'remove' });
});

test('end to end: a request that says nothing about ingress starts a controller whose gate is unchanged', async t => {
  const app = await recordingApp(t);
  const { home, controller, request, deps } = await openMarkedRoute(t, { appPort: app.port });
  const view = await openAttachedRoute(request, deps);
  await rawGet(await controller.gatePort(), { 'gozar-route': 'caller-value' });
  assert.equal(app.last().headers[ROUTE_MARK_HEADER], 'caller-value');
  assert.equal(JSON.parse(await readFile(join(home, 'attached', view.handle.id, 'bootstrap.json'), 'utf8')).ingressMark, undefined);
  await closeAttachedRoute({ home, handle: view.handle, mode: 'remove' });
});

test('end to end: a refused start and an invalid mark leave the mark out of the error, the operation record and the logs', async t => {
  const app = await recordingApp(t), mark = randomBytes(32).toString('base64url');
  const bad = await openMarkedRoute(t, { appPort: app.port });
  const rejected = await api.expose({ ...bad.request, ingress: { mark: `${mark}!` } }).then(() => null, error => error);
  assert.equal(rejected.code, 'invalid_input', rejected.message);
  assert.equal(JSON.stringify({ message: rejected.message, ...rejected }).includes(mark), false);
  const failing = await openMarkedRoute(t, { mark, appPort: app.port, failCreate: true });
  const failure = await openAttachedRoute(failing.request, failing.deps).then(() => null, error => error);
  assert.equal(failure.code, 'setup_required');
  assert.equal(JSON.stringify({ message: failure.message, route: failure.route, ...failure }).includes(mark), false, 'the error carries no mark');
  await sleep(300);
  const holders = [];
  for (const path of await filesUnder(failing.home)) if ((await readFile(path)).includes(mark)) holders.push(path.split('/').at(-1));
  assert.deepEqual(holders, ['bootstrap.json']);
});

test('the Cloudflare named route builds its own gate, and it stamps the mark the controller hands it', async t => {
  const app = await recordingApp(t), mark = newRouteMark();
  const reservation = net.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const adapter = createNamedAdapter({ detectBinary: async () => true, startConnector: async () => assert.fail('no connector') });
  const context = { platform: 'linux', now: Date.now, configuration: async () => ({ token: 'fixture-only', origin: 'https://named.example.invalid', 'gate-port': String(port) }) };
  const request = { target: `127.0.0.1:${app.port}`, usage: { kind: 'attached' }, requirements: { protocols: [] } };
  const marked = await adapter.prepareProof(context, request, {}, { ingressMark: mark });
  await rawGet(port);
  assert.equal(app.last().headers[ROUTE_MARK_HEADER], mark);
  await marked.close();
  const plain = await adapter.prepareProof(context, request, {}, {});
  t.after(() => plain.close());
  await rawGet(port, { [ROUTE_MARK_HEADER]: 'caller-value' });
  assert.equal(app.last().headers[ROUTE_MARK_HEADER], 'caller-value', 'without a mark the gate is unchanged');
});
