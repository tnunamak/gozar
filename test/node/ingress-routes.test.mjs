// `ingress(req)` through the exported API only: a route started, observed, closed and read back after a restart by the
// public route calls, with a real detached session controller and its gate. Nothing here records a route by hand.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as gozar from '@tnunamak/gozar';
import { createTestingGozar, fakeRegistry } from '@tnunamak/gozar/testing';
import { query, scratch } from './route-schema-check.mjs';

const apiUrl = new URL('../../packages/gozar-node/api.mjs', import.meta.url).href;
const MARK = 'gozar-route';
const unmarked = { headers: {} };

/** An app that records, for every request, what `ingress(req)` says about it. */
async function recordingApp(t) {
  const seen = [], verifier = gozar.createServiceVerifier();
  const app = http.createServer((request, response) => { if (verifier(request, response)) return; seen.push(gozar.ingress(request)); response.end('fixture-app'); });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  return { seen, port: app.address().port };
}

/** A session provider whose transport is a fixture: the provider's public address leads to the route's gate. */
async function sessionHarness(t, home) {
  const registry = await fakeRegistry({ id: 'ingress-session', kinds: ['attached', 'session'], reach: 'internet', transport: 'https', protocols: [], dir: join(home, 'registry') });
  const transports = new Map(); let serial = 0;
  const effects = Object.entries({
    'recipe probe': async () => ({ ok: true }),
    'process-runtime open': async ({ origin, target }) => { const handle = `owned-${++serial}`; transports.set(handle, { origin, target }); return { handle, origin }; },
    'process-runtime read': async ({ handle }) => ({ present: transports.has(handle) }),
    'process-runtime close': async ({ handle }) => { transports.delete(handle); return { closed: true }; },
    'network fetch': async request => {
      const url = new URL(request.url), resource = [...transports.values()].find(item => item.origin === url.origin);
      if (!resource) throw new Error('no fixture resource');
      const response = await fetch(`http://${resource.target}${url.pathname}${url.search}`, { method: request.method, headers: request.headers });
      return { status: response.status, headers: Object.fromEntries(response.headers), chunks: [{ data: Buffer.from(await response.arrayBuffer()).toString('base64'), delayMs: 0 }] };
    },
  }).map(([name, handle]) => { const [kind, operation] = name.split(' '); return { kind, operation, handle }; });
  const harness = await createTestingGozar({ effects, manifest: registry.manifest, root: registry.root,
    identity: { instanceId: randomUUID(), bootId: randomUUID() }, hostCapabilities: Object.fromEntries(['runtime.attached', 'runtime.durable'].map(name => [name, { known: true, value: true }])) });
  t.after(() => harness.close().catch(() => {}));
  /** Sends one request through the route's gate, the way the provider forwards it. */
  const throughRoute = async () => {
    const [resource] = [...transports.values()];
    await (await fetch(`http://${resource.target}/through-route`, { headers: { [MARK]: 'forged' } })).text();
  };
  return { api: harness.gozar, throughRoute };
}

async function startSession(api, { home, port, app, mark, operationId }) {
  const q = query({ home, owner: `forward:${app}`, target: `127.0.0.1:${port}`, providerId: 'ingress-session', operationId,
    usage: { kind: 'session', lifetimeMs: 600_000 },
    requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'allow', protocols: [] } });
  const choice = (await api.catalogRoutes({ ...q, refresh: true })).candidates.find(row => row.providerId === 'ingress-session');
  assert.ok(choice?.candidateToken, JSON.stringify((await api.catalogRoutes(q)).candidates.map(row => [row.providerId, row.eligible, row.unmet])));
  const approval = { kind: 'route', candidateToken: choice.candidateToken, disclosureRevision: choice.disclosure.revision, consentFactsDigest: choice.consentFactsDigest };
  return api.expose({ ...q, approval, wait: 'verified', ...(mark ? { ingress: { mark } } : {}) });
}

async function filesHolding(directory, text) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    if ((await readFile(path)).includes(text)) found.push(path.slice(directory.length + 1));
  }
  return found;
}

/** A fresh process, as after a restart: what `ingress` says before and after its first `exposure` read. */
function afterRestart(home, app, mark) {
  const source = `const gozar = await import(${JSON.stringify(apiUrl)});
const marked = { headers: { ${JSON.stringify(MARK)}: process.env.FIXTURE_MARK } }, unmarked = { headers: {} };
const before = [gozar.ingress(marked), gozar.ingress(unmarked)];
const exposure = await gozar.exposure({ app: ${JSON.stringify(app)} });
process.stdout.write(JSON.stringify({ before, exposure, after: [gozar.ingress(marked), gozar.ingress(unmarked)] }));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { env: { ...process.env, GOZAR_HOME: home, FIXTURE_MARK: mark }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}: ${err}`)));
  });
}

test('a marked session route through the public API: its requests name the route, a direct request is not-a-route, and only bootstrap.json holds the mark', { timeout: 120_000 }, async t => {
  const home = await scratch(t), app = 'ingress-app', mark = randomBytes(32).toString('base64url');
  const previous = process.env.GOZAR_HOME;
  process.env.GOZAR_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.GOZAR_HOME; else process.env.GOZAR_HOME = previous; });
  const { seen, port } = await recordingApp(t);
  const { api, throughRoute } = await sessionHarness(t, home);
  // Nothing has been read yet in this process: no request is called local.
  assert.deepEqual(gozar.ingress(unmarked), { through: 'unknown' });

  const route = await startSession(api, { home, port, app, mark, operationId: 'marked-start' });
  assert.equal(route.state, 'usable', JSON.stringify(route));
  await throughRoute();
  assert.deepEqual(seen.at(-1), { through: 'route', routeKey: JSON.stringify(['session', route.handle.id]) }, 'the gate wrote the route\'s own mark over the forged one');

  // `exposure` reads the home's saved routes, so the next answer is from the whole inventory.
  const exposure = await gozar.exposure({ app });
  assert.notEqual(exposure, 'none', 'the route of this app is exposed');
  await (await fetch(`http://127.0.0.1:${port}/direct`)).text();
  assert.deepEqual(seen.at(-1), { through: 'not-a-route' }, 'every route the home holds writes a mark, so a direct request came through none of them');
  assert.equal(gozar.mayTreatAsLocal({ ingress: seen.at(-1), exposure }), false, 'but the app is exposed, so it is not local');

  // The mark is kept by the controller's private bootstrap and nowhere else under the home, the operation record included.
  assert.deepEqual((await filesHolding(home, mark)).map(path => path.split('/').at(-1)), ['bootstrap.json']);

  // After a restart, the saved records rebuild the same answer: unknown until the first read, then the route by its mark.
  const restarted = await afterRestart(home, app, mark);
  assert.deepEqual(restarted.before, [{ through: 'unknown' }, { through: 'unknown' }]);
  assert.deepEqual(restarted.after, [{ through: 'route', routeKey: JSON.stringify(['session', route.handle.id]) }, { through: 'not-a-route' }]);

  // A replay of the same operation with another mark is a different intent, refused before anything changes.
  const replay = await startSession(api, { home, port, app, mark: randomBytes(32).toString('base64url'), operationId: 'marked-start' }).catch(error => error);
  assert.equal(replay.code, 'operation_conflict');

  const closed = await api.closeRoute({ home, handle: route.handle, mode: 'remove' });
  assert.equal(closed.cleanup.state, 'confirmed');
  assert.deepEqual(gozar.ingress({ headers: { [MARK]: mark } }), { through: 'not-a-route' }, 'a removed route\'s mark no longer names it');
  const after = await gozar.exposure({ app });
  assert.equal(after, 'none');
  assert.equal(gozar.mayTreatAsLocal({ ingress: gozar.ingress(unmarked), exposure: after }), true);
});

test('an unmarked route keeps every request unknown until its removal is confirmed, and a durable route refuses a mark', { timeout: 120_000 }, async t => {
  const home = await scratch(t), app = 'unmarked-app', mark = randomBytes(32).toString('base64url');
  const previous = process.env.GOZAR_HOME;
  process.env.GOZAR_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.GOZAR_HOME; else process.env.GOZAR_HOME = previous; });
  const { seen, port } = await recordingApp(t);
  const { api, throughRoute } = await sessionHarness(t, home);

  // A durable route and an owner-run route reach the app without the gate: a mark is refused before the approval is spent.
  const durable = await api.ensureRoute(query({ home, owner: `forward:${app}`, target: `127.0.0.1:${port}`, usage: { kind: 'durable', routeId: 'kept' },
    approval: { kind: 'route', candidateToken: 'unused', disclosureRevision: 'unused', consentFactsDigest: 'unused' }, ingress: { mark } })).catch(error => error);
  assert.equal(durable.code, 'invalid_input');

  const route = await startSession(api, { home, port, app, operationId: 'unmarked-start' });
  assert.equal(route.state, 'usable');
  await throughRoute();
  assert.deepEqual(seen.at(-1), { through: 'unknown' }, 'a route without a mark: its requests cannot be told apart');
  await gozar.exposure({ app });
  await (await fetch(`http://127.0.0.1:${port}/direct`)).text();
  assert.deepEqual(seen.at(-1), { through: 'unknown' }, 'nor can a direct request, while that route may be up');
  assert.deepEqual(await filesHolding(home, mark), [], 'the refused mark was written nowhere');

  assert.equal((await api.closeRoute({ home, handle: route.handle, mode: 'remove' })).cleanup.state, 'confirmed');
  await gozar.exposure({ app });
  assert.deepEqual(gozar.ingress(unmarked), { through: 'not-a-route' }, 'once its removal is confirmed');
});

test('an owner-run address refuses a mark before its approval is spent, and its saved record holds only its route fields', { timeout: 120_000 }, async t => {
  const home = await scratch(t), mark = randomBytes(32).toString('base64url');
  const { createServiceVerifier } = gozar;
  const verifier = createServiceVerifier();
  const app = http.createServer((req, res) => { if (!verifier(req, res)) res.end('owner app'); });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const target = `127.0.0.1:${app.address().port}`, origin = 'https://owner.fixture.invalid';
  const harness = await createTestingGozar({ effects: [{ kind: 'network', operation: 'fetch', handle: async request => {
    const url = new URL(request.url);
    const response = await fetch(`http://${target}${url.pathname}${url.search}`, { headers: request.headers });
    return { status: response.status, headers: Object.fromEntries(response.headers), chunks: [{ data: Buffer.from(await response.arrayBuffer()).toString('base64'), delayMs: 0 }] };
  } }] });
  t.after(() => harness.close().catch(() => {}));
  const api = harness.gozar;
  const q = query({ home, target, origin, providerId: 'own-address', usage: { kind: 'session', lifetimeMs: 60_000 },
    requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'allow', protocols: [] } });
  const choice = (await api.catalogRoutes(q)).candidates[0];
  const request = { ...q, approval: { kind: 'route', candidateToken: choice.candidateToken, disclosureRevision: choice.disclosure.revision, consentFactsDigest: choice.consentFactsDigest } };
  const refused = await api.expose({ ...request, wait: 'verified', ingress: { mark } }).catch(error => error);
  assert.equal(refused.code, 'invalid_input', refused.message);
  // The same approval still works: nothing was spent.
  const route = await api.expose({ ...request, wait: 'verified', futureField: 'not kept' });
  assert.equal(route.handle.kind, 'external');
  const [saved] = await readdir(join(home, 'services')).then(names => names.filter(name => name.endsWith('.json')));
  const record = JSON.parse(await readFile(join(home, 'services', saved), 'utf8'));
  assert.deepEqual(Object.keys(record.embedding.request).sort(), ['home', 'origin', 'owner', 'providerId', 'requirements', 'schemaVersion', 'target', 'usage']);
  assert.deepEqual(await filesHolding(home, mark), []);
  assert.equal((await api.closeRoute({ home, handle: route.handle, mode: 'remove' })).cleanup.state, 'confirmed');
});
