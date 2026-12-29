// Durable routes against a fake Tailscale LocalAPI on a unix socket (fake-localapi.mjs).
// These tests prove contract behaviour against the fake, not real provider atomicity or
// reboot behaviour. Every route operation runs in a fresh child process, so each step
// rehydrates from the record and provider state alone. A `tailscale` stub on PATH records
// any CLI call; durable paths must never make one.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, chmod, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRouteApi } from '../../packages/gozar-node/route-api.mjs';
import { sessionRecipeEffects } from '../../packages/gozar-node/session-recipe.mjs';
import { createServiceVerifier } from '../../packages/gozar-node/service.mjs';
import { portHolders, reserveSession, statusRoutes } from '../../packages/gozar-node/durable-route.mjs';
import { selectAdoptable } from '../../adapters/providers/_shared/tailscale-adopt.mjs';
import { serveListener } from '../../adapters/providers/_shared/tailscale-localapi.mjs';
import { redeemConsentToken, consentBinding } from '../../packages/gozar-node/consent-token.mjs';
import { processIdentity } from '../../packages/gozar-node/process-identity.mjs';
import { assertShape } from './route-schema-check.mjs';
import { startFakeLocalApi, forwardTarget, switchAccount } from './fake-localapi.mjs';

const exec = promisify(execFile);
const here = path => fileURLToPath(new URL(path, import.meta.url));
const cli = here('../../bin/gozar.mjs'), runner = here('./durable-runner.mjs'), network = here('./durable-network.mjs');
const packageUrl = name => here(`../../packages/gozar-node/${name}`);
const requirements = { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'stable', setup: 'none', protocols: [] };
const dnsName = 'node.tailnet.test', secondName = 'second.tailnet.test';
const listen = (server, port = 0) => new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
const close = server => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };
let root, certificate, helper;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'gozar-durable-'));
  certificate = { cert: join(root, 'cert.pem'), key: join(root, 'key.pem') };
  // Operations the shared runner does not have: mint a consent token (what the catalog does), read
  // plan facts, inspect a legacy route. Each runs in a fresh process like every other operation.
  helper = join(root, 'helper-runner.mjs');
  await writeFile(helper, `import { durablePlanFacts } from ${JSON.stringify(packageUrl('durable-route.mjs'))};
import { issueConsentToken, consentBinding } from ${JSON.stringify(packageUrl('consent-token.mjs'))};
import { inspectLegacyRoute } from ${JSON.stringify(packageUrl('legacy-import.mjs'))};
import { canonicalHome } from ${JSON.stringify(packageUrl('service-state.mjs'))};
import { loadAdapters } from ${JSON.stringify(packageUrl('adapter-runtime.mjs'))};
import { adoptDisclosureRevision, consentDisclosureRevision } from ${JSON.stringify(packageUrl('adopt-disclosure.mjs'))};
const [operation, input] = process.argv.slice(2);
const args = JSON.parse(input);
try {
  let result;
  if (operation === 'issue') {
    const { home, query, adapterId, intent, disclosureRevision, grant: override, ttlMs } = args;
    const facts = override?.skipFacts ? {} : await durablePlanFacts({ home, adapterId, target: query.target, origin: query.origin ?? null });
    const grant = { adapterId, planDigest: facts.planDigest, observedResource: facts.observedResource, ...override };
    delete grant.skipFacts;
    const binding = consentBinding({ ...query, intent }, await canonicalHome(home, true), disclosureRevision);
    result = { ...await issueConsentToken({ home, binding, grant, ttlMs }), grant };
  } else if (operation === 'facts') result = await durablePlanFacts(args);
  else if (operation === 'adoptRevision') {
    const adapters = await loadAdapters();
    result = consentDisclosureRevision(adapters.find(item => item.id === args.adapterId).definition, args.intent ?? 'adopt');
  }
  else if (operation === 'inspect') result = await inspectLegacyRoute(args);
  else throw Object.assign(new Error(operation + ' is not implemented'), { code: 'not_implemented' });
  console.log(JSON.stringify({ result }));
} catch (error) {
  console.log(JSON.stringify({ error: { code: error.code ?? null, message: error.message, provider: error.provider ?? null, nextAction: error.nextAction ?? null } }));
}
`);
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', certificate.key, '-out', certificate.cert,
    '-days', '1', '-subj', `/CN=${dnsName}`, '-addext', `subjectAltName=DNS:${dnsName},DNS:${secondName}`]);
});
after(() => rm(root, { recursive: true, force: true }));

// One isolated world: fake LocalAPI, the app (with the service verifier) and a loopback HTTPS
// ingress per candidate port that forwards according to the fake serve config.
async function world(t, provider = {}) {
  const base = await mkdtemp(join(root, 'w-'));
  const bin = join(base, 'bin'), home = join(base, 'home'), socket = join(base, 'ts.sock'), cliLog = join(base, 'cli.log');
  await mkdir(bin, { mode: 0o700 }); await mkdir(home, { mode: 0o700 });
  await writeFile(join(bin, 'tailscale'), `#!/bin/sh\necho "$*" >> "${cliLog}"\nexit 97\n`); await chmod(join(bin, 'tailscale'), 0o755);
  const fake = await startFakeLocalApi(socket, provider);
  t.after(() => fake.close());
  const state = fake.state;
  const verifier = createServiceVerifier();
  const app = http.createServer((req, res) => { if (!verifier(req, res)) res.end('app'); });
  await listen(app); t.after(() => close(app));
  const routes = {};
  // 9443 is the private Serve adapter's adopt-only legacy slot (test 32).
  for (const port of [443, 8443, 9443, 10000]) {
    const ingress = https.createServer({ cert: await readFile(certificate.cert), key: await readFile(certificate.key) }, (req, res) => {
      if (state.relayDown) { res.writeHead(503); res.end(); return; }
      const proxy = forwardTarget(state.config, state.dnsName, port);
      if (!proxy) { res.writeHead(404); res.end(); return; }
      const upstream = http.request(new URL(req.url, proxy), { method: req.method, headers: req.headers }, response => {
        res.writeHead(response.statusCode, response.headers); response.pipe(res);
      });
      upstream.on('error', () => { res.writeHead(502); res.end(); });
      req.pipe(upstream);
    });
    await listen(ingress); t.after(() => close(ingress));
    for (const name of [dnsName, secondName]) routes[`${name}:${port}`] = ingress.address().port;
  }
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GOZAR_TAILSCALED_SOCKET: socket, GOZAR_HOME: home,
    NODE_EXTRA_CA_CERTS: certificate.cert, GOZAR_TEST_NETWORK: JSON.stringify(routes) };
  const child = async (args, extraEnv = {}) => {
    const pending = exec(process.execPath, ['--import', network, ...args], { env: { ...env, ...extraEnv }, timeout: 60000 });
    state.client = pending.child;
    try { const { stdout } = await pending; return { code: 0, stdout }; }
    catch (error) { if (error.stdout === undefined) throw error; return { code: error.code, signal: error.signal, stdout: error.stdout }; }
  };
  const helperOperations = new Set(['issue', 'facts', 'inspect', 'adoptRevision']);
  const run = async (operation, input = {}, extraEnv) => {
    const reply = await child([helperOperations.has(operation) ? helper : runner, operation, JSON.stringify({ home, ...input })], extraEnv);
    return reply.signal ? { crashed: reply.signal } : JSON.parse(reply.stdout);
  };
  const gozar = async (...args) => {
    const reply = await child([cli, ...args]);
    return { code: reply.code, signal: reply.signal, stdout: reply.stdout, json: args.includes('--json') && !reply.signal ? JSON.parse(reply.stdout) : null };
  };
  const target = `127.0.0.1:${app.address().port}`;
  // The consumer contract's request: a Query with durable usage, and no adapter. Approval comes from `mint`.
  const query = (extra = {}) => ({ schemaVersion: 1, owner: 'example-app', target, usage: { kind: 'durable', routeId: 'coordinator' }, requirements, home, ...extra });
  const request = query();
  // What the catalog does: observe, then issue a single-use token whose grant names the adapter.
  const mint = async (extra = {}, { adapterId = 'tailscale-funnel', intent = 'create', disclosureRevision, grant, ttlMs } = {}) => {
    const q = query(extra);
    disclosureRevision ??= (await run('adoptRevision', { adapterId, intent })).result;
    const reply = await run('issue', { query: q, adapterId, intent, disclosureRevision, grant, ttlMs });
    if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error);
    return { query: q, approval: { candidateToken: reply.result.token, disclosureRevision }, grant: reply.result.grant };
  };
  const ensure = async (extra = {}, options) => { const m = await mint(extra, options); return run('ensure', { ...m.query, approval: m.approval }); };
  const adopt = async (extra = {}, options) => {
    const m = await mint({ origin: origin(), ...extra }, { intent: 'adopt', ...options });
    return run('adopt', { ...m.query, handover: { from: 'example-app', generation: 1 }, approval: m.approval });
  };
  const origin = () => `https://${dnsName}:8443`;
  const records = async () => (await readdir(join(home, 'routes')).catch(() => [])).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
  const record = async () => JSON.parse(await readFile(join(home, 'routes', (await records())[0]), 'utf8'));
  const cliCalls = async () => (await readFile(cliLog, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const edit = change => { change(state); state.etag++; };
  return { home, run, gozar, state, provider: async () => state, edit, target, request, query, mint, ensure, adopt, records, record, cliCalls, app,
    writes: () => state.writes, origin: `https://${dnsName}:8443` };
}
const foreignRule = (port, proxy) => ({ config }) => {
  (config.TCP ??= {})[port] = { HTTPS: true };
  (config.Web ??= {})[`${dnsName}:${port}`] = { Handlers: { '/': { Proxy: proxy } } };
};
const listener = proxy => ({ Handlers: { '/': { Proxy: proxy } } });

test('public durable ensure rejects bad input before writing a reservation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'gozar-invalid-ensure-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let reads = 0;
  const api = createRouteApi({ adapters: [], embeddingServices: { async readConfiguration() {
    reads++; return { scopeId: 'test-scope', revision: 'test-revision' };
  } } });
  await assert.rejects(api.ensureRoute({ schemaVersion: 1, home, owner: 'test-host', providerId: 'test-provider',
    operationId: 'invalid-target', target: 'not-loopback:80', usage: { kind: 'durable', routeId: 'test-route' }, requirements }),
  { code: 'invalid_input' });
  assert.equal(reads, 0, 'invalid input must not open a configuration');
  const operations = await readdir(join(home, 'operations')).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  assert.ok(!operations.some(name => name.endsWith('.json')), 'no operation reservation was recorded');
});

test('remove keeps an unconfirmed durable record that has neither ownership pin', async t => {
  const w = await world(t);
  assert.ok((await w.ensure()).result);
  const record = await w.record();
  const [name] = await w.records();
  await writeFile(join(w.home, 'routes', name), JSON.stringify({ ...record, intent: null, receipt: null }));
  const before = w.writes();
  const released = await w.run('release', { routeId: record.routeId });
  assert.equal(released.result?.removed, false);
  assert.equal(released.result?.providerRemoved, false);
  assert.deepEqual(released.result?.cleanupDebt, { reason: 'missing-ownership-receipt', port: null });
  assert.equal(w.writes(), before);
  assert.equal((await w.record()).state, 'releasing');
  assert.deepEqual((await w.record()).cleanupDebt, released.result.cleanupDebt);
});

// Allocation and pinning

test('1. ensure creates a background rule by compare-and-set, writes a receipt, verifies through the challenge, and records gozar-owned', async t => {
  const w = await world(t);
  const created = await w.ensure();
  assert.equal(created.error, undefined, JSON.stringify(created));
  const route = created.result.route;
  assert.equal(route.state, 'usable');
  assert.equal(route.origin, w.origin);
  assert.equal(route.ownership, 'gozar-owned');
  assert.equal(route.lifetime, 'provider-persistent');
  assert.equal(route.verification.status, 'verified');
  assert.equal(route.verification.method, 'challenge');
  assert.equal(w.writes().length, 1);
  assert.deepEqual(w.writes()[0], { TCP: { 8443: { HTTPS: true } }, Web: { [`${dnsName}:8443`]: listener(`http://${w.target}`) }, AllowFunnel: { [`${dnsName}:8443`]: true } });
  // Every write carried If-Match; the record is private and carries intent and a receipt.
  const path = join(w.home, 'routes', (await w.records())[0]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const record = await w.record();
  assert.deepEqual(record.intent, { dnsName, account: 'a1b2', port: 8443, mode: 'funnel', origin: w.origin, slotWasEmpty: true,
    rule: { tcp: { HTTPS: true }, web: listener(`http://${w.target}`), funnel: true } });
  assert.deepEqual(record.receipt.rule, record.intent.rule);
  assert.equal(record.receipt.port, 8443);
  // The grant named the adapter; the record pins it with the digest of the plan the user approved.
  assert.equal(record.adapterId, 'tailscale-funnel');
  assert.match(record.planDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(record).includes('candidateToken'), false);
  // A fresh process rehydrates the route from the record alone and re-verifies it.
  const status = await w.run('status', {});
  assert.equal(status.result.routes[0].state, 'usable');
  assert.equal(status.result.routes[0].verification.status, 'verified');
  // Another fresh process removes exactly that rule from the receipt.
  const released = await w.run('release', { routeId: 'coordinator' });
  assert.deepEqual(released.result, { schemaVersion: 1, routeId: 'coordinator', removed: true, providerRemoved: true, cleanupDebt: null });
  assert.deepEqual((await w.provider()).config, {});
  assert.deepEqual(await w.records(), []);
  assert.deepEqual(await w.cliCalls(), []);
});

test('2. a second ensure with the same tuple reuses the rule and makes no mutation', async t => {
  const w = await world(t);
  const first = await w.ensure();
  // A later identical ensure needs no token: the record is the pin.
  const second = await w.run('ensure', w.request);
  assert.equal(second.result.route.state, 'usable');
  assert.equal(second.result.route.origin, first.result.route.origin);
  assert.equal(second.result.route.createdAt, first.result.route.createdAt);
  assert.equal(w.writes().length, 1);
});

test('3. a pinned origin with a different node DNS name gives address_changed and no mutation', async t => {
  const w = await world(t);
  await w.ensure();
  w.state.dnsName = 'renamed.tailnet.test';
  const reply = await w.run('ensure', w.request);
  assert.equal(reply.error.code, 'address_changed');
  assert.equal(w.writes().length, 1);
  assert.equal((await w.run('status', {})).result.routes[0].state, 'address_changed');
});

test('3b. after a node rename, release removes the rule under the recorded name', async t => {
  const w = await world(t);
  await w.ensure();
  w.state.dnsName = 'renamed.tailnet.test';
  const released = await w.run('release', { routeId: 'coordinator' });
  assert.deepEqual(released.result, { schemaVersion: 1, routeId: 'coordinator', removed: true, providerRemoved: true, cleanupDebt: null });
  assert.deepEqual((await w.provider()).config, {});
  assert.deepEqual(await w.records(), []);
});

test('3c. after a node rename, an equal rule another program wrote under the new name survives release', async t => {
  const w = await world(t);
  await w.ensure();
  const port = Number(new URL(w.origin).port || 443);
  w.edit(state => {
    state.dnsName = 'renamed.tailnet.test';
    state.config.Web[`renamed.tailnet.test:${port}`] = structuredClone(state.config.Web[`${dnsName}:${port}`]);
  });
  const theirs = structuredClone(w.state.config.Web[`renamed.tailnet.test:${port}`]);
  const released = await w.run('release', { routeId: 'coordinator' });
  assert.equal(released.result.providerRemoved, true);
  const config = (await w.provider()).config;
  assert.equal(config.Web?.[`${dnsName}:${port}`], undefined, 'our rule under the recorded name is gone');
  assert.deepEqual(config.Web[`renamed.tailnet.test:${port}`], theirs, 'their equal rule under the new name is untouched');
});

test('4. a readback mismatch after creation leaves the listener in place as cleanup debt and publishes nothing', async t => {
  // The listener on the pinned port differs after our write: another program may have replaced
  // it, so Gozar cannot attribute it and must not remove it.
  const w = await world(t, { createProxy: 'http://127.0.0.1:1' });
  w.edit(foreignRule(10000, 'http://127.0.0.1:2'));
  const reply = await w.ensure();
  assert.equal(reply.error.code, 'uncertain');
  const { config } = await w.provider();
  assert.deepEqual(config.Web[`${dnsName}:8443`], listener('http://127.0.0.1:1'));
  assert.deepEqual(config.Web[`${dnsName}:10000`], listener('http://127.0.0.1:2'));
  assert.equal(w.writes().length, 1);
  const status = (await w.run('status', {})).result.routes[0];
  assert.equal(status.state, 'uncertain');
  assert.equal(status.origin, null);
});

test('5. occupied port is refused and the foreign rule is untouched', async t => {
  const w = await world(t);
  w.edit(foreignRule(8443, 'http://127.0.0.1:9'));
  const before = structuredClone(w.state.config);
  const reply = await w.ensure();
  assert.equal(reply.error.code, 'port_occupied');
  assert.deepEqual(w.state.config, before);
  assert.deepEqual(w.writes(), []);
  assert.deepEqual(await w.records(), []);
  // With another permitted port free, the occupied one is skipped, never replaced.
  w.state.funnelPorts = [8443, 10000];
  const created = await w.ensure();
  assert.equal(created.result.route.origin, `https://${dnsName}:10000`);
  assert.deepEqual(w.state.config.Web[`${dnsName}:8443`], before.Web[`${dnsName}:8443`]);
});

test('5. the fake forwards only with a TCP HTTPS handler, Funnel needs AllowFunnel, and the private adapter never sets AllowFunnel', async t => {
  const proxy = 'http://127.0.0.1:7';
  const full = { TCP: { 8443: { HTTPS: true } }, Web: { [`${dnsName}:8443`]: listener(proxy) }, AllowFunnel: { [`${dnsName}:8443`]: true } };
  assert.equal(forwardTarget(full, dnsName, 8443, { publicVantage: true }), proxy);
  assert.equal(forwardTarget({ ...full, TCP: {} }, dnsName, 8443), null);
  assert.equal(forwardTarget({ ...full, TCP: { 8443: { HTTP: true } } }, dnsName, 8443), null);
  assert.equal(forwardTarget({ ...full, AllowFunnel: undefined }, dnsName, 8443, { publicVantage: true }), null);
  assert.equal(forwardTarget({ ...full, AllowFunnel: undefined }, dnsName, 8443), proxy);
  // The ingress uses the same rule: once the TCP handler is gone it stops forwarding, and the
  // listener no longer matches the receipt.
  const w = await world(t);
  assert.equal((await w.ensure()).result.route.state, 'usable');
  w.edit(state => { delete state.config.TCP; });
  assert.equal((await w.run('status', {})).result.routes[0].state, 'uncertain');
  // Private adapter: no AllowFunnel anywhere in what it writes.
  const p = await world(t);
  const created = await p.ensure({}, { adapterId: 'tailscale-private' });
  assert.equal(created.result.route.state, 'usable');
  assert.ok(p.writes().every(config => config.AllowFunnel === undefined));
});

test('6. restart with an omitted origin uses the recorded pin; a conflicting origin is refused; a different preference never moves the pin', async t => {
  const w = await world(t);
  const created = await w.ensure();
  const again = await w.run('ensure', w.request);
  assert.equal(again.result.route.origin, created.result.route.origin);
  assert.equal((await w.run('ensure', { ...w.request, origin: `https://${dnsName}:10000` })).error.code, 'origin_changed');
  // Preference or catalog order changed: the catalog now offers the other adapter first, and the app
  // passes that token. The pin wins; no write happens, and the unused token is not spent.
  const other = await w.mint({}, { adapterId: 'tailscale-private' });
  const kept = await w.run('ensure', { ...other.query, approval: other.approval });
  assert.equal(kept.result.route.adapterId, 'tailscale-funnel');
  assert.equal(kept.result.route.origin, w.origin);
  assert.equal(w.writes().length, 1);
  assert.equal((await w.record()).adapterId, 'tailscale-funnel');
  const binding = consentBinding(other.query, w.home, other.approval.disclosureRevision);
  assert.equal((await redeemConsentToken({ home: w.home, token: other.approval.candidateToken, binding })).adapterId, 'tailscale-private');
});

test('7. a saved lost record is restored only at the pinned origin and never re-allocated unpinned', async t => {
  const w = await world(t, { funnelPorts: [8443, 10000] });
  await w.ensure({ operationId: 'original-operation', origin: w.origin }, { adapterId: 'tailscale-private' });
  w.edit(state => { state.config = {}; });
  assert.equal((await w.run('status', {})).result.routes[0].state, 'lost');
  const restored = await w.run('ensure', { ...w.request, origin: w.origin, operationId: 'restoring-operation' });
  assert.equal(restored.result.route.state, 'usable');
  assert.equal(restored.result.route.origin, w.origin);
  const restoredRecord = await w.record();
  assert.equal(restoredRecord.generation, 2);
  assert.equal(restoredRecord.operationId, 'restoring-operation');
  assert.equal(restoredRecord.receipt.operationId, 'restoring-operation');
  // Lost again, and another program now holds the pinned port: refused, not moved to 10000.
  w.edit(state => { state.config = {}; foreignRule(8443, 'http://127.0.0.1:9')(state); });
  assert.equal((await w.run('ensure', w.request)).error.code, 'uncertain');
  assert.deepEqual(w.state.config.Web[`${dnsName}:8443`], listener('http://127.0.0.1:9'));
  assert.equal(w.state.config.Web[`${dnsName}:10000`], undefined);
});

test('7. a lost record is restored only with the listener the user approved: a changed plan digest gives adapter_changed and writes nothing', async t => {
  const w = await world(t);
  await w.ensure({ origin: w.origin }, { adapterId: 'tailscale-private' });
  w.edit(state => { state.config = {}; });
  const path = join(w.home, 'routes', (await w.records())[0]);
  await writeFile(path, JSON.stringify({ ...(await w.record()), planDigest: 'sha256:' + '0'.repeat(64) }));
  assert.equal((await w.run('ensure', w.request)).error.code, 'adapter_changed');
  assert.equal(w.writes().length, 1);
  assert.deepEqual(w.state.config, {});
});

test('8. an adapter with no durable recipe gives no plan facts and no token use; a finite usage is refused', async t => {
  const w = await world(t);
  const facts = await w.run('facts', { adapterId: 'localhost-run', target: w.target });
  assert.equal(facts.error.code, 'provider_unsupported');
  // A token granted for such an adapter (forged grant) cannot create anything.
  const forged = await w.ensure({}, { adapterId: 'localhost-run', grant: { skipFacts: true, planDigest: 'sha256:x', observedResource: 'sha256:y' } });
  assert.equal(forged.error.code, 'adapter_not_durable');
  assert.equal((await w.run('ensure', { ...w.request, usage: { kind: 'session', lifetimeMs: 60000 } })).error.code, 'durable_lifetime_unsupported');
  assert.equal((await w.run('ensure', { ...w.request, usage: { kind: 'attached' } })).error.code, 'invalid_input');
  assert.deepEqual(w.writes(), []);
  assert.deepEqual(await w.records(), []);
});

// Consent

test('9. a new route needs an approval; a changed tuple on an existing route is refused', async t => {
  const w = await world(t);
  assert.equal((await w.run('ensure', w.request)).error.code, 'consent_required');
  await w.ensure();
  assert.equal((await w.run('ensure', { ...w.request, target: '127.0.0.1:1' })).error.code, 'consent_changed');
  assert.equal((await w.run('ensure', { ...w.request, owner: 'other-app' })).error.code, 'consent_changed');
  assert.equal(w.writes().length, 1);
});

test('10. a catalog order that offers the other adapter never moves a pin, even when Funnel is available again', async t => {
  const w = await world(t, { funnelPorts: [] });
  // No Funnel port is permitted: the funnel candidate cannot be allocated. The catalog offers the private one.
  const funnelOnly = await w.ensure();
  assert.equal(funnelOnly.error.code, 'port_occupied');
  assert.deepEqual(w.writes(), []);
  const created = await w.ensure({}, { adapterId: 'tailscale-private' });
  assert.equal(created.result.route.adapterId, 'tailscale-private');
  // Funnel is available again and the catalog now ranks it first: the pin stays.
  w.edit(state => { state.config = {}; state.funnelPorts = [8443]; });
  const pinned = await w.ensure();
  assert.equal(pinned.result.route.adapterId, 'tailscale-private');
  assert.ok(w.writes().every(config => config.AllowFunnel === undefined));
});

// Crashes and races

test('11. crash after intent, before the provider write, gives lost', async t => {
  const w = await world(t, { crash: 'before-apply' });
  assert.equal((await w.ensure()).crashed, 'SIGKILL');
  assert.equal((await w.records()).length, 1);
  const status = await w.run('status', {});
  assert.equal(status.result.routes[0].state, 'lost');
  assert.equal(status.result.routes[0].origin, null);
  assert.deepEqual(w.state.config, {});
});

test('12. crash after intent, then a different foreign rule appears: uncertain, not claimed, not removed, kept visible as debt', async t => {
  const w = await world(t, { crash: 'before-apply' });
  assert.equal((await w.ensure()).crashed, 'SIGKILL');
  w.edit(state => { foreignRule(8443, 'http://127.0.0.1:9')(state); state.config.AllowFunnel = { [`${dnsName}:8443`]: true }; });
  const foreign = structuredClone(w.state.config);
  const status = await w.run('status', {});
  assert.equal(status.result.routes[0].state, 'uncertain');
  assert.equal(status.result.routes[0].verification, null);
  const released = await w.run('release', { routeId: 'coordinator' });
  assert.deepEqual(released.result, { schemaVersion: 1, routeId: 'coordinator', removed: false, providerRemoved: false, cleanupDebt: { reason: 'unattributed-rule', port: 8443 } });
  // The debt stays visible until the rule is gone or the user dismisses it.
  const listed = (await w.run('status', {})).result.routes[0];
  assert.equal(listed.state, 'releasing');
  assert.deepEqual(listed.cleanupDebt, { reason: 'unattributed-rule', port: 8443 });
  const dismissed = await w.run('release', { routeId: 'coordinator', mode: 'dismiss', keepIfEnded: false });
  assert.equal(dismissed.result.removed, true);
  assert.deepEqual(await w.records(), []);
  assert.deepEqual(w.state.config, foreign);
  assert.deepEqual(w.writes(), []);
  // Once the rule is gone, a later release drops a debt record on its own.
  const again = await world(t, { crash: 'before-apply' });
  await again.ensure();
  again.edit(foreignRule(8443, 'http://127.0.0.1:9'));
  await again.run('release', { routeId: 'coordinator' });
  again.edit(state => { state.config = {}; });
  assert.equal((await again.run('release', { routeId: 'coordinator' })).result.removed, true);
  assert.deepEqual(await again.records(), []);
});

for (const failure of ['crash', 'readback-error']) {
  for (const action of ['remove', 'stop', 'resume']) {
    test(`interrupted create: ${failure} before receipt is recoverable by ${action}`, async t => {
      const w = await world(t, failure === 'crash' ? { crash: 'after-apply' } : { failReadback: true });
      const first = await w.ensure();
      if (failure === 'crash') assert.equal(first.crashed, 'SIGKILL');
      else assert.ok(first.error, 'readback observe failed after the provider wrote');
      assert.equal((await w.record()).receipt, null);
      assert.equal(w.writes().length, 1);
      const status = (await w.run('status', {})).result.routes[0];
      assert.equal(status.state, 'creating');
      assert.equal(status.cleanupDebt, null);
      assert.equal(status.origin, null);
      if (action === 'resume') {
        const next = await w.run('ensure', w.request);
        assert.equal(next.result.route.state, 'usable');
        assert.equal(next.result.route.origin, w.origin);
        assert.deepEqual((await w.record()).receipt.rule, (await w.record()).intent.rule);
        assert.equal(w.writes().length, 1, 'recovery does not rewrite the rule');
      } else {
        const removed = action === 'stop' ? (await w.gozar('stop', '--route', 'coordinator', '--json')).json
          : (await w.run('release', { routeId: 'coordinator' })).result;
        assert.equal(removed.providerRemoved, true, JSON.stringify(removed));
        assert.equal(forwardTarget(w.state.config, dnsName, 8443), null);
        assert.deepEqual(await w.records(), []);
        const dismissed = await w.run('release', { routeId: 'coordinator', mode: 'dismiss' });
        if (action === 'stop') assert.equal(dismissed.error.code, 'stopped_by_user');
        else assert.equal(dismissed.result.removed, false, 'there is no cleanup debt left to dismiss');
      }
    });
  }
}

test('interrupted create, then somebody changes the public switch: the rule can\'t be proven to be ours, so nothing removes it and the route says so', async t => {
  for (const { adapterId, funnel } of kinds) for (const action of ['remove', 'stop']) {
    const w = await world(t, { crash: 'after-apply' });
    assert.equal((await w.ensure(at8443, { adapterId })).crashed, 'SIGKILL');
    assert.equal((await w.record()).receipt, null);
    w.edit(addPath(!funnel));
    const standing = structuredClone(w.state.config);
    assert.equal((await again(w)).error?.code, 'uncertain');
    const removed = action === 'stop' ? (await w.gozar('stop', '--route', 'coordinator', '--json')).json
      : (await w.run('release', { routeId: 'coordinator' })).result;
    assert.equal(removed.removed, false, JSON.stringify(removed));
    assert.equal(removed.cleanupDebt.reason, 'unattributed-rule');
    assert.deepEqual(w.state.config, standing, `${adapterId} ${action}`);
  }
});

test('13. crash after the receipt, before verification: the next ensure verifies the pinned origin and publishes it', async t => {
  const w = await world(t);
  // The app is not answering during the first ensure: the receipt is written, verification fails.
  const port = w.app.address().port;
  await close(w.app);
  const first = await w.ensure();
  assert.equal(first.result.route.state, 'unverified');
  assert.equal(first.result.route.origin, null);
  assert.ok((await w.record()).receipt);
  const verifier = createServiceVerifier();
  const app = http.createServer((req, res) => { if (!verifier(req, res)) res.end('app'); });
  await listen(app, port); t.after(() => close(app));
  // Status verifies the pinned origin and durably publishes it.
  const status = await w.run('status', {});
  assert.equal(status.result.routes[0].state, 'usable');
  assert.equal(status.result.routes[0].origin, w.origin);
  assert.equal((await w.record()).origin, w.origin);
  assert.equal((await w.run('ensure', w.request)).result.route.state, 'usable');
  assert.equal(w.writes().length, 1);
});

test('a status publication write failure stays unverified and distinguishes retained rule debt', async t => {
  const w = await world(t);
  const port = w.app.address().port;
  await close(w.app);
  assert.equal((await w.ensure()).result.route.origin, null);
  assert.ok((await w.record()).receipt);
  const verifier = createServiceVerifier();
  const app = http.createServer((req, res) => { if (!verifier(req, res)) res.end('app'); });
  await listen(app, port);
  t.after(() => close(app));

  const writes = w.writes().length;
  const { result } = await w.run('status', {}, { GOZAR_TEST_FAIL_PUBLICATION: '1' });
  const [route] = result.routes;
  assert.equal(route.state, 'unverified');
  assert.equal(route.verification.status, 'unverified');
  assert.equal(route.cleanupDebt?.reason, 'publication-write-unconfirmed');
  assert.equal((await w.record()).origin, null);
  assert.equal(w.writes().length, writes);
  assert.equal((await w.run('status')).result.routes[0].state, 'usable');
  assert.equal((await w.record()).origin, w.origin);
  assert.equal(w.writes().length, writes);
});

test('one unanswered look keeps a lasting address up in the same process; a wrong answer, a new process and a pause do not', async t => {
  const w = await world(t);
  await w.ensure();
  let mode = 'ok';
  const verifier = createServiceVerifier();
  w.app.removeAllListeners('request');
  w.app.on('request', (req, res) => {
    if (req.url.startsWith('/test-mode/')) { mode = req.url.slice('/test-mode/'.length); w.state.relayDown = mode === 'down'; res.end(); return; }
    if (mode === 'restart') { res.writeHead(503).end(); return; }
    if (mode === 'wrong' || !verifier(req, res)) res.end('another app');
  });
  const before = await w.record(), writes = w.writes();
  const looks = async (...modes) => {
    const reply = await w.run('statusLooks', { modes, target: w.target });
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result;
  };
  const [prior, restart] = await looks('ok', 'restart');
  assert.equal(restart.state, 'usable');
  assert.equal(restart.verification.validUntil, prior.verification.validUntil);
  const [good, kept, again, keptAgain, wrong, after] = await looks('ok', 'down', 'ok', 'down', 'wrong', 'down');
  assert.equal(good.state, 'usable');
  assert.equal(kept.state, 'usable');
  assert.equal(kept.verification.failure.reason, 'HTTP_503');
  assert.equal(kept.verification.checkedAt, good.verification.checkedAt);
  assert.equal(kept.verification.validUntil, good.verification.validUntil);
  assert.equal(again.state, 'usable');
  assert.equal(again.verification.failure, undefined);
  assert.equal(keptAgain.state, 'usable');
  assert.equal(wrong.state, 'unverified');
  assert.equal(after.state, 'unverified');
  assert.equal((await looks('down'))[0].state, 'unverified');
  assert.deepEqual(await w.record(), before);
  assert.equal(w.writes(), writes);
  await w.run('suspend', { routeId: 'coordinator', expectedGeneration: before.generation });
  assert.equal((await looks('ok'))[0].state, 'suspended');
});

test('14. release with a changed rule keeps cleanup debt and the record, and leaves the foreign rule untouched', async t => {
  const w = await world(t);
  await w.ensure();
  w.edit(foreignRule(8443, 'http://127.0.0.1:9'));
  const changed = structuredClone(w.state.config);
  const released = await w.run('release', { routeId: 'coordinator' });
  assert.deepEqual(released.result, { schemaVersion: 1, routeId: 'coordinator', removed: false, providerRemoved: false, cleanupDebt: { reason: 'rule-changed', port: 8443 } });
  assert.deepEqual(w.state.config, changed);
  assert.equal((await w.records()).length, 1);
  assert.equal((await w.run('status', {})).result.routes[0].state, 'releasing');
});

test('14. an edit between readback and removal makes the conditional removal fail with 412 and the foreign edit survives', async t => {
  const w = await world(t);
  await w.ensure();
  w.state.beforePost = foreignRule(8443, 'http://127.0.0.1:9');
  const released = await w.run('release', { routeId: 'coordinator' });
  assert.equal(released.result.removed, false);
  assert.equal(released.result.cleanupDebt.reason, 'rule-changed');
  assert.deepEqual(w.state.config.Web[`${dnsName}:8443`], listener('http://127.0.0.1:9'));
  assert.equal(w.writes().length, 1);
});

test('15. release racing a late create or verification waits for it, then removes it: the route is not re-published', async t => {
  const w = await world(t);
  w.state.createDelayMs = 700;
  const minted = await w.mint();
  const ensuring = w.run('ensure', { ...minted.query, approval: minted.approval });
  // Release only once the create request is in flight; a fixed pause is too short on a loaded runner.
  for (const deadline = Date.now() + 10_000; !w.state.requests.some(request => request.method === 'POST') && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(w.state.requests.some(request => request.method === 'POST'), 'the create request reached the provider');
  const [created, released] = await Promise.all([ensuring, w.run('release', { routeId: 'coordinator' })]);
  // The release blocked on the reservation lock instead of failing busy, then saw the committed record.
  assert.equal(created.result.route.state, 'usable');
  assert.deepEqual(released.result, { schemaVersion: 1, routeId: 'coordinator', removed: true, providerRemoved: true, cleanupDebt: null });
  assert.deepEqual(w.state.config, {});
  assert.deepEqual((await w.run('status', {})).result.routes, []);
  // Late verification: the app answers slowly; a release that arrives during verification waits too.
  const slow = await world(t);
  const verifier = createServiceVerifier();
  let arrived = 0;
  const app = http.createServer((req, res) => { arrived += 1; setTimeout(() => { if (!verifier(req, res)) res.end('app'); }, 400); });
  await listen(app); t.after(() => close(app));
  const target = `127.0.0.1:${app.address().port}`;
  const lateMint = await slow.mint({ target });
  const late = slow.run('ensure', { ...lateMint.query, approval: lateMint.approval });
  // Release only once verification is under way; a fixed pause is too short on a loaded runner.
  for (const deadline = Date.now() + 10_000; arrived === 0 && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(arrived > 0, 'verification reached the app');
  const [lateCreated, lateReleased] = await Promise.all([late, slow.run('release', { routeId: 'coordinator' })]);
  assert.ok(lateCreated.result);
  assert.equal(lateReleased.result.removed, true);
  assert.deepEqual(slow.state.config, {});
  assert.deepEqual((await slow.run('status', {})).result.routes, []);
});

test('16. concurrent ensure, adopt and session for one listener or port with distinct origins: exactly one wins', async t => {
  const w = await world(t, { funnelPorts: [8443, 10000] });
  // Sequential: a second route ID for the same listener is refused, not given a second port.
  await w.ensure();
  assert.equal((await w.run('ensure', { ...w.request, usage: { kind: 'durable', routeId: 'second' } })).error?.code, 'reserved');
  // A session for the same listener is refused before any detection runs: the session runtime's reservation names the holder.
  await assert.rejects(reserveSession({ home: w.home, port: w.app.address().port, providerResource: 'tailscale-https-port', providerPorts: [8443, 10000] }), { code: 'reserved' });
  const session = sessionRecipeEffects({ directory: join(w.home, 'port-' + w.app.address().port), request: { target: w.target },
    handle: { id: 'route:another-session' }, adapter: { operationalDefinition: { planVersion: 1, ownership: 'owned', recipes: { create: {} } } } });
  await assert.rejects(session.executePlan({ readback: {} }), error =>
    error.code === 'route_conflict' && error.nextAction.instructions.includes(`gozar status --home '${w.home}'`));
  await w.run('release', { routeId: 'coordinator' });
  // Concurrent: three valid contenders for one listener. A previous owner's rule on 10000 is
  // adoptable; the two ensures would create on 8443. Exactly one wins; the others are refused
  // as reserved, and the adoptable rule is never changed by a loser.
  const adoptOrigin = `https://${dnsName}:10000`;
  w.edit(state => { foreignRule(10000, `http://${w.target}`)(state); state.config.AllowFunnel = { [`${dnsName}:10000`]: true }; });
  const adoptable = structuredClone(w.state.config.Web[`${dnsName}:10000`]);
  const first = await w.mint(), second = await w.mint({ usage: { kind: 'durable', routeId: 'second' } });
  const third = await w.mint({ usage: { kind: 'durable', routeId: 'third' }, origin: adoptOrigin }, { intent: 'adopt' });
  const replies = await Promise.all([
    w.run('ensure', { ...first.query, approval: first.approval }),
    w.run('ensure', { ...second.query, approval: second.approval }),
    w.run('adopt', { ...third.query, handover: { from: 'example-app', generation: 1 }, approval: third.approval }),
  ]);
  const winners = replies.filter(reply => reply.result);
  assert.equal(winners.length, 1);
  assert.deepEqual(replies.filter(reply => !reply.result).map(reply => reply.error.code), ['reserved', 'reserved']);
  assert.deepEqual(w.state.config.Web[`${dnsName}:10000`], adoptable);
  assert.equal(Object.keys(w.state.config.Web).length, winners[0].result.route.routeId === 'third' ? 1 : 2);
  // A live session holds its listener: a durable route for that listener is refused.
  await w.run('release', { routeId: winners[0].result.route.routeId });
  w.edit(state => { state.config = {}; });
  const port = w.app.address().port;
  await mkdir(join(w.home, `port-${port}`), { mode: 0o700 });
  const identity = await processIdentity(process.pid);
  await writeFile(join(w.home, `port-${port}`, 'reservation.json'), JSON.stringify({ pid: process.pid, startIdentity: identity, providerResource: 'tailscale-https-port', providerPorts: [8443] }));
  assert.equal((await w.run('ensure', w.request)).error.code, 'reserved');
  assert.deepEqual(w.state.config, {});
});

test('17. removeService on a gozar-owned record is refused, and statusServices lists durable records', async t => {
  const w = await world(t);
  await w.ensure();
  const reply = await w.run('removeService', { origin: w.origin });
  assert.match(reply.error.message, /releaseRoute/);
  assert.ok(reply.error.message.includes(`gozar stop --route coordinator --home '${w.home}'`));
  assert.equal((await w.records()).length, 1);
  const listed = await w.run('statusServices', {});
  const durable = listed.result.routes.filter(route => route.ownership === 'gozar-owned');
  assert.equal(durable.length, 1);
  assert.equal(durable[0].routeId, 'coordinator');
});

// Adoption

test('18. adopt of an exact rule with a handover makes no provider mutation and records adopted; mismatch, missing handover or a change during verification is refused', async t => {
  const w = await world(t);
  w.edit(state => { foreignRule(8443, `http://${w.target}`)(state); state.config.AllowFunnel = { [`${dnsName}:8443`]: true }; });
  const fenced = { handover: { from: 'example-app', generation: 1 } };
  // No fenced old owner: refused before any token is used.
  const unfenced = await w.mint({ origin: w.origin }, { intent: 'adopt' });
  assert.equal((await w.run('adopt', { ...unfenced.query, approval: unfenced.approval })).error.code, 'handover_required');
  for (const handover of [{ from: 'example-app' }, { from: 'example-app', generation: 0 }, { generation: 1 }, { from: '', generation: 1 }])
    assert.equal((await w.run('adopt', { ...unfenced.query, approval: unfenced.approval, handover })).error.code, 'handover_required', JSON.stringify(handover));
  assert.equal((await w.run('adopt', { ...unfenced.query, approval: unfenced.approval, origin: `https://${dnsName}`, ...fenced })).error.code, 'claim_mismatch');
  assert.deepEqual(await w.records(), []);
  // The rule changes while the challenge runs: refused, nothing recorded.
  const verifier = createServiceVerifier();
  const app = http.createServer((req, res) => {
    if (req.url.startsWith('/.well-known/gozar/service') && req.headers.host === `${dnsName}:8443`) w.edit(state => { state.config.Web[`${dnsName}:8443`].Handlers['/'].Proxy = `http://${w.target}/changed`; });
    if (!verifier(req, res)) res.end('app');
  });
  w.app.removeAllListeners('request'); w.app.on('request', (req, res) => app.emit('request', req, res));
  const changing = await w.mint({ origin: w.origin }, { intent: 'adopt' });
  assert.equal((await w.run('adopt', { ...changing.query, approval: changing.approval, ...fenced })).error.code, 'claim_mismatch');
  assert.deepEqual(await w.records(), []);
  // Restore the exact rule and a normal app: adoption succeeds with no provider write.
  w.edit(state => { state.config.Web[`${dnsName}:8443`] = listener(`http://${w.target}`); });
  const plain = createServiceVerifier();
  w.app.removeAllListeners('request'); w.app.on('request', (req, res) => { if (!plain(req, res)) res.end('app'); });
  const adopted = await w.adopt();
  assert.equal(adopted.result.route.state, 'usable');
  assert.equal(adopted.result.route.provenance, 'adopted');
  assert.equal(adopted.result.route.adapterId, 'tailscale-funnel');
  assert.deepEqual((await w.record()).handover, { from: 'example-app', generation: 1 });
  assert.deepEqual(w.writes(), []);
});

test('adopt refuses an approval for the old disclosure before spending its token, and accepts the current revision', async t => {
  const w = await world(t);
  w.edit(state => { foreignRule(8443, `http://${w.target}`)(state); state.config.AllowFunnel = { [`${dnsName}:8443`]: true }; });
  const old = await w.mint({ origin: w.origin }, { intent: 'adopt', disclosureRevision: 'disc-alpha' });
  const handover = { from: 'example-app', generation: 1 };
  const stale = await w.run('adopt', { ...old.query, approval: old.approval, handover });
  assert.equal(stale.error.code, 'claim_mismatch');
  assert.match(stale.error.message, /Ask the user again/);
  assert.deepEqual(w.writes(), [], 'stale disclosure is rejected before any provider mutation');
  const oldBinding = consentBinding({ ...old.query, intent: 'adopt' }, w.home, old.approval.disclosureRevision);
  assert.equal((await redeemConsentToken({ home: w.home, token: old.approval.candidateToken, binding: oldBinding })).adapterId, 'tailscale-funnel',
    'the stale revision check did not spend the token');

  const current = await w.mint({ origin: w.origin }, { intent: 'adopt' });
  assert.match(current.approval.disclosureRevision, /^disc-[a-f0-9]+:adopt-removal-1(?:-facts-[a-f0-9]{12})?$/);
  const adopted = await w.run('adopt', { ...current.query, approval: current.approval, handover });
  assert.equal(adopted.error, undefined, JSON.stringify(adopted.error));
  assert.equal(adopted.result.route.provenance, 'adopted');
});

test('18. adopt with a token granted for a different adapter than the rule\'s gives candidate_stale (claim_mismatch) and changes nothing', async t => {
  const w = await world(t);
  w.edit(state => { foreignRule(8443, `http://${w.target}`)(state); state.config.AllowFunnel = { [`${dnsName}:8443`]: true }; });
  // The rule is the Funnel adapter's. A token whose grant names the private adapter cannot adopt it.
  const wrong = await w.adopt({}, { adapterId: 'tailscale-private' });
  assert.equal(wrong.error.code, 'claim_mismatch');
  assert.deepEqual(await w.records(), []);
  assert.deepEqual(w.writes(), []);
  // The token was spent by the attempt; the right adapter's token adopts.
  assert.equal((await w.adopt()).result.route.state, 'usable');
});

test('18. adopt checks the migrationRef from inspectLegacyRoute when it is given', async t => {
  const w = await world(t);
  w.edit(state => { foreignRule(8443, `http://${w.target}`)(state); state.config.AllowFunnel = { [`${dnsName}:8443`]: true }; });
  const inspected = (await w.run('inspect', { owner: 'example-app', source: { stateFiles: [] }, target: w.target, origin: w.origin })).result;
  assert.equal(inspected.state, 'adoptable');
  const wrong = await w.adopt({ migrationRef: 'mig_' + '0'.repeat(40) });
  assert.equal(wrong.error.code, 'claim_mismatch');
  assert.deepEqual(await w.records(), []);
  // A reference for another target is as wrong: it names a different route.
  const other = (await w.run('inspect', { owner: 'example-app', source: { stateFiles: [] }, target: '127.0.0.1:1' })).result;
  assert.notEqual(other.migrationRef, inspected.migrationRef);
  assert.equal((await w.adopt({ migrationRef: other.migrationRef })).error.code, 'claim_mismatch');
  assert.equal((await w.adopt({ migrationRef: inspected.migrationRef })).result.route.state, 'usable');
});

test('18. adopt refuses ambiguity: two adapters whose rule matches this target at this origin give ambiguous_route, and one match is chosen without caller input', () => {
  const rule = { tcp: { HTTPS: true }, web: { Handlers: { '/': { Proxy: 'http://{target}' } } }, funnel: true };
  const capability = port => ({ candidatePorts: [port], recipe: { listener: rule } });
  const observed = { dnsName, config: { TCP: { 8443: { HTTPS: true } }, Web: { [`${dnsName}:8443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:5' } } } }, AllowFunnel: { [`${dnsName}:8443`]: true } } };
  const input = { origin: `https://${dnsName}:8443`, target: '127.0.0.1:5' };
  const one = selectAdoptable([{ adapterId: 'a', capability: capability(8443) }, { adapterId: 'b', capability: capability(10000) }], observed, input);
  assert.deepEqual([one.adapterId, one.port], ['a', 8443]);
  assert.throws(() => selectAdoptable([{ adapterId: 'a', capability: capability(8443) }, { adapterId: 'b', capability: capability(8443) }], observed, input),
    { code: 'ambiguous_route' });
  assert.throws(() => selectAdoptable([{ adapterId: 'a', capability: capability(10000) }], observed, input), { code: 'claim_mismatch' });
  assert.throws(() => selectAdoptable([{ adapterId: 'a', capability: capability(8443) }], observed, { ...input, target: '127.0.0.1:6' }), { code: 'claim_mismatch' });
});

test('19. adopt while the reservation table holds the listener or port is refused', async t => {
  const w = await world(t);
  await w.ensure();
  const reply = await w.adopt({ usage: { kind: 'durable', routeId: 'other' } });
  assert.equal(reply.error.code, 'reserved');
  // Another listener on the provider port that a record holds is refused too: a rule for another
  // target now sits on the held port, so Gozar finds it for that target and sees the port is held.
  w.edit(state => { state.config.Web[`${dnsName}:8443`].Handlers['/'].Proxy = 'http://127.0.0.1:1'; });
  const port = await w.adopt({ usage: { kind: 'durable', routeId: 'other' }, target: '127.0.0.1:1' });
  assert.equal(port.error.code, 'reserved');
  assert.equal(w.writes().length, 1);
});

test('20. hand-back then re-adopt with a newer generation keeps exactly one owner at every step', async t => {
  const w = await world(t);
  await w.ensure();
  const back = await w.run('release', { routeId: 'coordinator', mode: 'hand-back' });
  assert.equal(back.result.claim.port, 8443);
  // Phase 1 keeps the record, its receipt and its reservation.
  assert.equal((await w.records()).length, 1);
  assert.equal((await w.run('status', {})).result.routes[0].state, 'handing-back');
  assert.ok((await w.record()).receipt);
  // The previous owner takes the rule back (lifts its fence with a newer generation), then Gozar confirms.
  const confirmed = await w.run('confirmHandBack', { routeId: 'coordinator', transfer: back.result.transfer });
  assert.equal(confirmed.result.handedBack, true);
  assert.deepEqual(await w.records(), []);
  assert.equal(w.writes().length, 1);
  // Rollback in the other direction: adopt again with a newer generation.
  const mint = await w.mint({ origin: w.origin }, { intent: 'adopt' });
  const again = await w.run('adopt', { ...mint.query, approval: mint.approval, handover: { from: 'example-app', generation: 2 } });
  assert.equal(again.result.route.state, 'usable');
  assert.ok(again.result.route.generation > 1);
  assert.equal(w.writes().length, 1);
  // A second hand-back gets a new transfer; replaying the first confirmation cannot delete it.
  const second = await w.run('release', { routeId: 'coordinator', mode: 'hand-back' });
  assert.notEqual(second.result.transfer, back.result.transfer);
  assert.equal((await w.run('confirmHandBack', { routeId: 'coordinator', transfer: back.result.transfer })).error.code, 'stale_transfer');
  assert.equal((await w.records()).length, 1);
  assert.equal((await w.run('status', {})).result.routes[0].state, 'handing-back');
});

// Visibility

test('21. gozar status with no arguments lists a durable route next to sessions and service routes; --json has the same fields', async t => {
  const w = await world(t);
  const created = (await w.ensure()).result.route;
  // A recorded session with no running controller, next to the durable route.
  await mkdir(join(w.home, 'port-3000'), { mode: 0o700 });
  await writeFile(join(w.home, 'port-3000', 'session.json'), JSON.stringify({ version: 1, owned: {}, intents: {} }));
  const json = await w.gozar('status', '--json');
  assert.equal(json.code, 0, json.stdout);
  // A session record with no bootstrap was written by an earlier version: history, never a current session.
  assert.deepEqual(json.json.sessions, [{ port: 3000, earlierVersion: true, state: 'not-running', origin: null, cleanup: 'none' }]);
  assert.deepEqual(json.json.serviceRoutes, []);
  const [route] = json.json.durableRoutes;
  assert.deepEqual({ routeId: route.routeId, adapterId: route.adapterId, origin: route.origin, owner: route.owner, createdAt: route.createdAt, state: route.state },
    { routeId: 'coordinator', adapterId: 'tailscale-funnel', origin: w.origin, owner: 'example-app', createdAt: created.createdAt, state: 'usable' });
  const text = await w.gozar('status');
  for (const field of ['coordinator', 'tailscale-funnel', w.origin, 'example-app', created.createdAt, 'usable', 'port 3000', 'gozar stop --route coordinator'])
    assert.ok(text.stdout.includes(field), `${field} missing from:\n${text.stdout}`);
  const one = await w.gozar('status', '--route', 'coordinator', '--json');
  assert.equal(one.json.durableRoutes[0].routeId, 'coordinator');
});

test('21. bare status lists the inventory with exit 0, --port filters the sessions, and an inventory failure is reported inside the inventory', async t => {
  const w = await world(t);
  await w.ensure();
  await mkdir(join(w.home, 'port-3000'), { mode: 0o700 });
  await writeFile(join(w.home, 'port-3000', 'session.json'), JSON.stringify({ version: 1, owned: {}, intents: {} }));
  const json = await w.gozar('status', '--json');
  assert.equal(json.code, 0, json.stdout);
  assert.equal(json.json.durableRoutes[0].routeId, 'coordinator');
  assert.equal(json.json.sessions.length, 1);
  const text = await w.gozar('status');
  assert.equal(text.code, 0, text.stdout);
  assert.ok(text.stdout.indexOf('Durable routes:') > 0, text.stdout);
  const port = await w.gozar('status', '--port', '3001', '--json');
  assert.deepEqual(port.json.sessions, []);
  assert.equal(port.json.durableRoutes[0].routeId, 'coordinator');
  // An inventory failure is reported inside the inventory, with a failing exit.
  const routes = (await readdir(w.home)).find(name => ['routes', 'durable-routes'].includes(name)) ?? 'services';
  await chmod(join(w.home, routes), 0o770);
  t.after(() => chmod(join(w.home, routes), 0o700));
  const broken = await w.gozar('status', '--json');
  assert.equal(broken.code, 1);
  assert.match(broken.json.error, /Unsafe service state path/);
  const brokenText = await w.gozar('status');
  assert.equal(brokenText.code, 1);
  assert.match(brokenText.stdout, /Routes: unavailable/);
});

test('22. gozar stop --route ID removes the provider rule by compare-and-set and deletes the record; a changed rule is left as cleanup debt', async t => {
  const w = await world(t);
  await w.ensure();
  const stopped = await w.gozar('stop', '--route', 'coordinator', '--json');
  assert.equal(stopped.code, 0, stopped.stdout);
  assert.deepEqual(stopped.json, { schemaVersion: 1, routeId: 'coordinator', removed: true, providerRemoved: true, cleanupDebt: null, stopped: true });
  assert.deepEqual(w.state.config, {});
  assert.deepEqual(await w.records(), []);
  assert.deepEqual(w.writes().at(-1), {});

  const changed = await world(t);
  await changed.ensure();
  changed.edit(foreignRule(8443, 'http://127.0.0.1:9'));
  const foreign = structuredClone(changed.state.config);
  const text = await changed.gozar('stop', '--route', 'coordinator');
  assert.equal(text.code, 1);
  assert.match(text.stdout, /not removed.*Cleanup debt: rule-changed on port 8443.*left in place/);
  assert.deepEqual(changed.state.config, foreign);
  assert.equal((await changed.records()).length, 1);
  assert.equal((await changed.gozar('status', '--json')).json.durableRoutes[0].cleanupDebt.reason, 'rule-changed');
});

test('23. after gozar stop --route ID, ensureRoute is refused with stopped_by_user and makes no mutation; reconsent needs a fresh approval', async t => {
  const w = await world(t);
  await w.ensure();
  await w.gozar('stop', '--route', 'coordinator');
  const before = w.writes().length;
  // Neither a plain ensure nor an ensure with a fresh approval but no reconsent clears the stop.
  const refusal = (await w.run('ensure', w.request)).error;
  assert.equal(refusal.code, 'stopped_by_user');
  assert.ok(refusal.message.includes(`gozar allow --route coordinator --home '${w.home}'`));
  const fresh = await w.mint();
  assert.equal((await w.run('ensure', { ...fresh.query, approval: fresh.approval })).error.code, 'stopped_by_user');
  // Reconsent without an approval is consent_required.
  assert.equal((await w.run('ensure', { ...w.request, reconsent: true })).error.code, 'consent_required');
  assert.equal(w.writes().length, before);
  // The refusals did not spend the token: the same one clears the stop together with reconsent.
  const again = await w.run('ensure', { ...fresh.query, approval: fresh.approval, reconsent: true });
  assert.equal(again.result.route.state, 'usable');
  assert.equal(again.result.route.origin, w.origin);
  // The re-consented call clears the stop; the next ordinary ensure reuses the route.
  assert.equal((await w.run('ensure', w.request)).result.route.state, 'usable');
  assert.deepEqual((await w.run('status', {})).result.stoppedRoutes, []);
});

// LocalAPI contract

test('24. a foreign edit between GET and POST gives 412 on create and on remove; Gozar re-reads and never overwrites or deletes it', async t => {
  // Create: the foreign rule takes the only permitted port between Gozar's read and write.
  const w = await world(t);
  const minted = await w.mint();
  w.state.beforePost = foreignRule(8443, 'http://127.0.0.1:9');
  assert.equal((await w.run('ensure', { ...minted.query, approval: minted.approval })).error.code, 'port_occupied');
  assert.deepEqual(w.state.config.Web, { [`${dnsName}:8443`]: listener('http://127.0.0.1:9') });
  assert.deepEqual(w.writes(), []);
  assert.deepEqual(await w.records(), []);
  // With another port permitted, the approval was for 8443: a foreign edit that takes it makes the
  // approval stale. Gozar does not quietly publish at 10000; the foreign rule survives.
  const moved = await world(t, { funnelPorts: [8443, 10000] });
  const approved = await moved.mint();
  moved.state.beforePost = foreignRule(8443, 'http://127.0.0.1:9');
  assert.equal((await moved.run('ensure', { ...approved.query, approval: approved.approval })).error.code, 'claim_mismatch');
  assert.deepEqual(moved.state.config.Web, { [`${dnsName}:8443`]: listener('http://127.0.0.1:9') });
  assert.deepEqual(moved.writes(), []);
  assert.deepEqual(await moved.records(), []);
  // A foreign edit on an unrelated port between read and write is a 412 too, but the approval is
  // still true: Gozar re-reads, re-decides, writes conditionally on the new read, and the edit survives.
  const unrelated = await world(t);
  const kept = await unrelated.mint();
  unrelated.state.beforePost = foreignRule(443, 'http://127.0.0.1:8');
  const made = await unrelated.run('ensure', { ...kept.query, approval: kept.approval });
  assert.equal(made.result.route.origin, unrelated.origin);
  assert.deepEqual(unrelated.state.config.Web[`${dnsName}:443`], listener('http://127.0.0.1:8'));
  assert.deepEqual(unrelated.state.config.Web[`${dnsName}:8443`], listener(`http://${unrelated.target}`));
  assert.equal(unrelated.writes().length, 1);
  // Remove: a foreign edit on another listener; the retry is conditional on the new read, so it survives.
  moved.state.config = {}; moved.state.etag++;
  const again = await moved.ensure();
  assert.equal(again.result.route.origin, `https://${dnsName}:8443`);
  moved.state.beforePost = foreignRule(443, 'http://127.0.0.1:8');
  const released = await moved.run('release', { routeId: 'coordinator' });
  assert.equal(released.result.providerRemoved, true);
  assert.deepEqual(moved.state.config, { TCP: { 443: { HTTPS: true } }, Web: { [`${dnsName}:443`]: listener('http://127.0.0.1:8') } });
  // A program that keeps changing the config: bounded attempts, then a typed conflict, no write.
  const busy = await world(t);
  busy.state.beforePost = state => { state.config.Services = { [`svc:${state.etag}`]: {} }; };
  busy.state.beforePostAlways = true;
  const conflicted = (await busy.ensure()).error;
  assert.equal(conflicted.code, 'provider_conflict');
  assert.equal(conflicted.provider, 'tailscale');
  assert.equal(conflicted.nextAction, 'retry later');
  assert.deepEqual(busy.writes(), []);
  assert.deepEqual(await busy.cliCalls(), []);
});

test('25. a missing socket, a denied request, a 404, a reply without Etag, or an unexpected body each give the named typed error, and no CLI runs', async t => {
  const w = await world(t);
  const cases = [
    [{ GOZAR_TAILSCALED_SOCKET: join(w.home, 'missing.sock') }, null, 'provider_unavailable', process.platform === 'darwin' ? 'open the Tailscale app, or start tailscaled' : 'start tailscaled'],
    [{}, 'denied', 'provider_denied', 'sudo tailscale set --operator=$USER'],
    [{}, 'missing-endpoint', 'provider_unsupported', 'upgrade tailscaled'],
    [{}, 'no-etag', 'provider_unsupported', 'upgrade tailscaled'],
    [{}, 'bad-shape', 'provider_unsupported', 'upgrade tailscaled'],
  ];
  for (const [env, failure, code, nextAction] of cases) {
    // The catalog issued the token while the provider was healthy.
    w.state.failure = null;
    const minted = await w.mint();
    w.state.failure = failure;
    const reply = await w.run('ensure', { ...minted.query, approval: minted.approval }, env);
    assert.equal(reply.error.code, code, failure ?? 'missing socket');
    assert.equal(reply.error.provider, 'tailscale');
    assert.equal(reply.error.nextAction, nextAction);
    assert.match(reply.error.message, /start tailscaled|tailscale set --operator|upgrade tailscaled/);
  }
  w.state.failure = null;
  assert.deepEqual(w.writes(), []);
  assert.deepEqual(await w.cliCalls(), []);
  // Removal fails closed the same way: the record stays and nothing is written.
  await w.ensure();
  // The app reads why the provider could not be read.
  const { generation } = await w.record(), handle = { kind: 'durable', id: 'coordinator', generation };
  for (const [env, failure, reason] of [[{ GOZAR_TAILSCALED_SOCKET: join(w.home, 'missing.sock') }, null, 'PROVIDER_UNAVAILABLE'], [{}, 'denied', 'PROVIDER_DENIED']]) {
    w.state.failure = failure;
    const { result } = await w.run('apiStatus', { handle }, env);
    assert.equal(result.state, 'unknown');
    assert.equal(result.published, null);
    assert.equal(result.verification.failure.reason, reason);
  }
  // Tailscale answers, but is starting, stopped or signed out: a removal then removes nothing.
  w.state.failure = null;
  for (const backendState of ['Starting', 'Stopped', 'NeedsLogin']) {
    w.state.backendState = backendState;
    const { result } = await w.run('apiStatus', { handle });
    assert.deepEqual([result.state, result.verification.failure.reason], ['unknown', 'PROVIDER_NOT_RUNNING']);
  }
  w.state.backendState = 'Running';
  w.state.backendState = 'Stopped';
  assert.equal((await w.run('apiClose', { handle, mode: 'remove' })).error.code, 'setup_required');
  w.state.backendState = 'Running';
  w.state.failure = 'no-etag';
  assert.equal((await w.run('release', { routeId: 'coordinator' })).error.code, 'provider_unsupported');
  assert.equal((await w.records()).length, 1);
  assert.equal(w.writes().length, 1);
  assert.deepEqual(await w.cliCalls(), []);
});

// Sticky stop

test('27. a user stop survives app release in every mode and a restart; it clears only with reconsent plus a fresh approval, or gozar allow; a crash mid-stop still blocks', async t => {
  const w = await world(t);
  await w.ensure();
  await w.gozar('stop', '--route', 'coordinator');
  for (const mode of ['remove', 'hand-back', 'dismiss']) await w.run('release', { routeId: 'coordinator', mode });
  assert.equal((await w.run('ensure', w.request)).error.code, 'stopped_by_user');
  w.edit(state => { foreignRule(8443, `http://${w.target}`)(state); state.config.AllowFunnel = { [`${dnsName}:8443`]: true }; });
  const writesBefore = w.writes().length;
  // Adopt: an approval without reconsent is stopped_by_user, reconsent without an approval is
  // consent_required, and neither spends the token. Both together adopt and clear the stop.
  const mint = await w.mint({ origin: w.origin }, { intent: 'adopt' });
  const handover = { from: 'example-app', generation: 1 };
  const refusal = (await w.run('adopt', { ...mint.query, approval: mint.approval, handover })).error;
  assert.equal(refusal.code, 'stopped_by_user');
  assert.ok(refusal.message.includes(`gozar allow --route coordinator --home '${w.home}'`));
  assert.equal((await w.run('adopt', { ...mint.query, reconsent: true, handover })).error.code, 'consent_required');
  assert.equal((await w.records()).length, 0);
  const listed = await w.gozar('status', '--json');
  assert.equal(listed.json.stoppedRoutes[0].routeId, 'coordinator');
  const adopted = await w.run('adopt', { ...mint.query, approval: mint.approval, reconsent: true, handover });
  assert.equal(adopted.result.route.provenance, 'adopted');
  assert.deepEqual((await w.gozar('status', '--json')).json.stoppedRoutes, []);
  assert.equal(w.writes().length, writesBefore);
  // Stop again: a second user stop, now with no provider rule left to remove first.
  await w.gozar('stop', '--route', 'coordinator');
  assert.equal((await w.run('ensure', w.request)).error.code, 'stopped_by_user');
  // Allow asks for durable consent; --yes approves it.
  const refusedAllow = await w.gozar('allow', '--route', 'coordinator');
  assert.notEqual(refusedAllow.code, 0);
  const allowed = await w.gozar('allow', '--route', 'coordinator', '--yes');
  assert.equal(allowed.code, 0, allowed.stdout);
  assert.match(allowed.stdout, /whether or not .* is running/);
  assert.equal((await w.ensure()).result.route.state, 'usable');
  // Crash during gozar stop after the tombstone write and before the provider write.
  w.state.crash = 'before-apply';
  assert.equal((await w.gozar('stop', '--route', 'coordinator')).signal, 'SIGKILL');
  assert.equal((await w.run('ensure', w.request)).error.code, 'stopped_by_user');
  // The record is still there beside the tombstone. Reconsent alone must not clear the stop on the
  // strength of that record: a fresh approval is still required.
  assert.equal((await w.records()).length, 1);
  const afterCrash = w.writes().length;
  assert.equal((await w.run('ensure', { ...w.request, reconsent: true })).error.code, 'consent_required');
  assert.equal(w.writes().length, afterCrash);
  assert.equal((await w.gozar('status', '--json')).json.stoppedRoutes[0].routeId, 'coordinator');
});

// Hand-back

test('28. a crash around hand-back keeps the route listed as handing-back with its receipt and reservation; a retry returns the same claim and transfer', async t => {
  const w = await world(t);
  await w.ensure();
  const first = await w.run('release', { routeId: 'coordinator', mode: 'hand-back' });
  // A lost reply or a crash before confirmation: the retry returns the same values.
  const retry = await w.run('release', { routeId: 'coordinator', mode: 'hand-back' });
  assert.deepEqual(retry.result, first.result);
  const status = await w.run('status', {});
  assert.equal(status.result.routes[0].state, 'handing-back');
  assert.deepEqual(status.result.routes[0].handBack, { transfer: first.result.transfer, claim: first.result.claim });
  assert.ok((await w.record()).receipt);
  // The reservation holds: another route for that listener is refused.
  assert.equal((await w.run('ensure', { ...w.request, usage: { kind: 'durable', routeId: 'other' } })).error.code, 'reserved');
  // Cancel returns it to its previous state.
  const cancelled = await w.run('cancelHandBack', { routeId: 'coordinator', transfer: first.result.transfer });
  assert.equal(cancelled.result.route.state, 'usable');
  assert.equal((await w.run('ensure', w.request)).result.route.state, 'usable');
  assert.equal(w.writes().length, 1);
});

test('29. during hand-back ensure and adopt return handing_back; gozar stop still removes by compare-and-set and writes the tombstone; a stale transfer is refused', async t => {
  const w = await world(t);
  await w.ensure();
  const back = await w.run('release', { routeId: 'coordinator', mode: 'hand-back' });
  assert.equal((await w.run('ensure', w.request)).error.code, 'handing_back');
  assert.equal((await w.run('adopt', { ...w.request, origin: w.origin, handover: { from: 'example-app', generation: 3 } })).error.code, 'handing_back');
  assert.equal((await w.run('release', { routeId: 'coordinator' })).error.code, 'handing_back');
  assert.equal((await w.run('confirmHandBack', { routeId: 'coordinator', transfer: '00000000-0000-4000-8000-000000000000' })).error.code, 'stale_transfer');
  assert.equal(w.writes().length, 1);
  const stopped = await w.gozar('stop', '--route', 'coordinator', '--json');
  assert.equal(stopped.json.providerRemoved, true);
  assert.deepEqual(w.state.config, {});
  assert.deepEqual(await w.records(), []);
  assert.equal((await w.run('ensure', w.request)).error.code, 'stopped_by_user');
});

// Owner-run exposure

test('30. an unexpected service reply warns that traffic still goes to this port, without guessing who answered', async t => {
  const w = await world(t);
  await w.ensure();
  const port = w.app.address().port;
  await close(w.app);
  const none = (await w.gozar('status', '--json')).json.durableRoutes[0];
  assert.equal(none.targetCheck, 'nothing listening');
  assert.match(none.caution, /restarting.*check again/i);
  assert.equal(none.exposure, 'owner-run');
  assert.equal(none.forwards, `forwards to ${w.target} whether or not example-app is running`);
  const squatter = http.createServer((req, res) => res.end('squatter'));
  await listen(squatter, port); t.after(() => close(squatter));
  // The provider rule still forwards: the design does not prevent this.
  assert.equal(forwardTarget(w.state.config, dnsName, 8443, { publicVantage: true }), `http://${w.target}`);
  const json = (await w.gozar('status', '--json')).json.durableRoutes[0];
  assert.equal(json.targetCheck, "the app's answer could not be checked");
  assert.equal(json.nextAction, `gozar stop --route coordinator --home '${w.home}'`);
  assert.ok((await w.gozar('status', '--home', w.home)).stdout.includes(json.nextAction));
  assert.match(json.warning, /may reach another program.*restart.*check again/i);
  const text = (await w.gozar('status')).stdout;
  for (const field of ['owner-run', `forwards to ${w.target} whether or not example-app is running`, "the app's answer could not be checked", 'gozar stop --route coordinator'])
    assert.ok(text.includes(field), `${field} missing from:\n${text}`);
});

test('30b. an app that is only slow is not called another program, and nobody is told to stop its route', async t => {
  const w = await world(t);
  await w.ensure();
  const [answer] = w.app.listeners('request');
  w.app.removeAllListeners('request');
  w.app.on('request', (request, response) => setTimeout(() => answer(request, response), 3300));
  const json = (await w.gozar('status', '--json')).json.durableRoutes[0];
  assert.equal(json.targetCheck, 'no answer in time');
  assert.match(json.caution, /restarting.*check again.*may reach another program/i);
  assert.equal(json.warning, undefined);
  assert.equal(json.nextAction, undefined);
  assert.equal(json.state, 'usable');
});

for (const reply of [302, 404, 503, 'reset']) {
  test(`30c. an app restarting with ${reply} is not mistaken for another program`, async t => {
    const w = await world(t);
    await w.ensure();
    const [answer] = w.app.listeners('request');
    w.app.removeAllListeners('request');
    w.app.on('request', (req, res) => {
      if (reply === 'reset') req.socket.destroy();
      else res.writeHead(reply).end();
    });
    const status = async () => (await w.gozar('status', '--json')).json.durableRoutes[0];
    const during = await status();
    assert.equal(during.targetCheck, "the app's answer could not be checked");
    assert.match(during.caution, /restarting.*may reach another program/);
    assert.ok((await w.gozar('status')).stdout.includes(during.caution));
    assert.equal(during.warning, undefined);
    assert.equal(during.nextAction, undefined);
    w.app.removeAllListeners('request');
    w.app.on('request', answer);
    const recovered = await status();
    assert.equal(recovered.targetCheck, 'app answering');
    assert.equal(recovered.caution, undefined);
    assert.equal(w.writes().length, 1);
  });
}

test('30d. a refusal between the port check and the service check means nothing is listening', async t => {
  const w = await world(t);
  await w.ensure();
  const port = w.app.address().port;
  await close(w.app);
  // The TCP probe succeeds just before the app leaves. The HTTP check uses the real, now closed port.
  const probe = net.createServer(socket => socket.end());
  await listen(probe);
  t.after(() => new Promise(resolve => probe.close(resolve)));
  const connect = net.createConnection;
  const attempt = t.mock.method(net, 'createConnection', options => {
    assert.equal(options.port, port);
    return connect({ ...options, port: probe.address().port });
  }, { times: 1 });
  const { routes } = await statusRoutes({ home: w.home }, { adapters: [] });
  assert.equal(attempt.mock.callCount(), 1);
  assert.equal(routes[0].targetCheck, 'nothing listening');
  assert.equal(routes[0].warning, undefined);
});

test('31. the node DNS name changes while no Gozar call runs: status shows address_changed and never reports the new origin', async t => {
  const w = await world(t);
  await w.ensure();
  w.state.dnsName = 'renamed.tailnet.test';
  const json = await w.gozar('status', '--json');
  const route = json.json.durableRoutes[0];
  assert.equal(route.state, 'address_changed');
  assert.equal(route.origin, w.origin);
  assert.ok(!json.stdout.includes('renamed'));
  assert.ok(!(await w.gozar('status')).stdout.includes('renamed'));
});

// Requirement tokens: misuse, drift and plan facts

const posts = w => w.state.requests.filter(request => request.method === 'POST').length;
const spent = async (w, minted) => (await w.run('ensure', { ...minted.query, approval: minted.approval })).error?.code;

test('R1. token replay and any changed request field give no provider write and no record, and spend the token', async t => {
  const w = await world(t);
  // Replay: the token created one route; after release, the same token creates nothing.
  const first = await w.mint();
  assert.equal((await w.run('ensure', { ...first.query, approval: first.approval })).result.route.state, 'usable');
  await w.run('release', { routeId: 'coordinator' });
  const before = posts(w);
  assert.equal(await spent(w, first), 'consent_unknown');
  assert.equal(posts(w), before);
  assert.deepEqual(await w.records(), []);
  // Each field the token binds, changed after the user approved.
  const changes = {
    owner: { owner: 'other-app' }, target: { target: '127.0.0.1:1' }, usage: { usage: { kind: 'durable', routeId: 'other' } },
    requirements: { requirements: { ...requirements, address: 'any' } }, route: { route: 'other-policy' }, origin: { origin: `https://${dnsName}:10000` },
    disclosureRevision: { approval: { disclosureRevision: 'disclosure-2' } },
  };
  for (const [field, change] of Object.entries(changes)) {
    const minted = await w.mint({ route: 'hosting' });
    const request = { ...minted.query, approval: minted.approval, ...change, ...(change.approval ? { approval: { ...minted.approval, ...change.approval } } : {}) };
    if (field !== 'route') request.route = 'hosting';
    assert.equal((await w.run('ensure', request)).error.code, 'consent_mismatch', field);
    assert.equal(posts(w), before, field);
    assert.deepEqual(await w.records(), [], field);
    assert.equal(await spent(w, minted), 'consent_unknown', `${field}: the token is spent`);
  }
  // A token minted for adoption cannot create, and one minted to create cannot adopt.
  const adoption = await w.mint({}, { intent: 'adopt' });
  assert.equal(await spent(w, adoption), 'consent_mismatch');
  const creation = await w.mint({ origin: w.origin });
  assert.equal((await w.run('adopt', { ...creation.query, approval: creation.approval, handover: { from: 'example-app', generation: 1 } })).error.code, 'claim_mismatch');
  assert.equal(posts(w), before);
  // A token from another home does not exist in this one.
  const other = await world(t);
  const elsewhere = await other.mint();
  assert.equal((await w.run('ensure', { ...elsewhere.query, approval: elsewhere.approval, home: w.home })).error.code, 'consent_unknown');
  assert.equal(posts(w), before);
});

test('R1. an expired token creates nothing', async t => {
  const w = await world(t);
  const minted = await w.mint({}, { ttlMs: 50 });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(await spent(w, minted), 'consent_expired');
  assert.equal(posts(w), 0);
  assert.deepEqual(await w.records(), []);
});

test('R1. two processes racing one token for one route: one provider write, one record, one route', async t => {
  const w = await world(t);
  const minted = await w.mint();
  const request = { ...minted.query, approval: minted.approval };
  const replies = await Promise.all([w.run('ensure', request), w.run('ensure', request), w.run('ensure', request)]);
  assert.equal(replies.filter(reply => reply.result?.route.state === 'usable').length, replies.filter(reply => reply.result).length);
  assert.ok(replies.some(reply => reply.result), JSON.stringify(replies));
  for (const reply of replies.filter(item => item.error)) assert.ok(['consent_unknown', 'busy'].includes(reply.error.code), reply.error.code);
  assert.equal(w.writes().length, 1);
  assert.equal(posts(w), 1);
  assert.equal((await w.records()).length, 1);
  // Two different routes cannot share a token. If the wrong route presents it first it burns the
  // token by design (a mismatch spends it), so there are never more than one winner and one write.
  const solo = await world(t);
  const one = await solo.mint();
  const racing = await Promise.all([solo.run('ensure', { ...one.query, approval: one.approval }),
    solo.run('ensure', { ...one.query, usage: { kind: 'durable', routeId: 'other' }, approval: one.approval })]);
  const winners = racing.filter(reply => reply.result);
  assert.ok(winners.length <= 1, JSON.stringify(racing));
  assert.ok(winners.every(reply => reply.result.route.routeId === 'coordinator'));
  assert.ok(racing.every(reply => reply.result || ['consent_mismatch', 'consent_unknown', 'reserved'].includes(reply.error.code)), JSON.stringify(racing));
  assert.equal(solo.writes().length, winners.length);
});

test('R2. drift between issue and redeem makes the approval stale: candidate_stale, token spent, no provider write', async t => {
  const drifts = {
    'the node was renamed': w => { w.state.dnsName = 'renamed.tailnet.test'; },
    'the candidate listener was taken': w => w.edit(foreignRule(8443, 'http://127.0.0.1:9')),
    'the candidate listener changed shape': w => w.edit(state => { state.config.TCP = { 8443: { HTTP: true } }; }),
  };
  for (const [name, drift] of Object.entries(drifts)) {
    const w = await world(t);
    const minted = await w.mint();
    drift(w);
    const config = structuredClone(w.state.config);
    assert.equal(await spent(w, minted), 'claim_mismatch', name);
    assert.equal(posts(w), 0, name);
    assert.deepEqual(w.state.config, config, name);
    assert.deepEqual(await w.records(), [], name);
    assert.equal(await spent(w, minted), 'consent_unknown', `${name}: spent`);
  }
  // Each half of the grant is checked alone.
  for (const forged of [{ planDigest: 'sha256:' + '1'.repeat(64) }, { observedResource: 'sha256:' + '2'.repeat(64) }]) {
    const w = await world(t);
    const minted = await w.mint({}, { grant: forged });
    assert.equal(await spent(w, minted), 'claim_mismatch', Object.keys(forged)[0]);
    assert.equal(posts(w), 0);
    assert.deepEqual(await w.records(), []);
  }
  // A token issued when no port was free is stale once one frees up.
  const full = await world(t);
  full.edit(foreignRule(8443, 'http://127.0.0.1:9'));
  const early = await full.mint();
  full.edit(state => { state.config = {}; });
  assert.equal(await spent(full, early), 'claim_mismatch');
  assert.equal(posts(full), 0);
});

test('R3. an unrelated foreign edit does not make the approval stale; the edit survives', async t => {
  const w = await world(t, { funnelPorts: [8443, 10000] });
  const facts = (await w.run('facts', { adapterId: 'tailscale-funnel', target: w.target })).result;
  const minted = await w.mint();
  // Another program edits other ports, other keys and a foreground session on another port.
  w.edit(foreignRule(443, 'http://127.0.0.1:8'));
  w.edit(foreignRule(10000, 'http://127.0.0.1:9'));
  w.edit(state => { state.config.Services = { 'svc:example': {} }; state.config.Foreground = { other: { TCP: { 4000: { HTTPS: true } } } }; });
  assert.deepEqual((await w.run('facts', { adapterId: 'tailscale-funnel', target: w.target })).result, facts);
  const created = await w.run('ensure', { ...minted.query, approval: minted.approval });
  assert.equal(created.result.route.state, 'usable', JSON.stringify(created));
  assert.equal(created.result.route.origin, w.origin);
  assert.deepEqual(w.state.config.Web[`${dnsName}:443`], listener('http://127.0.0.1:8'));
  assert.deepEqual(w.state.config.Web[`${dnsName}:10000`], listener('http://127.0.0.1:9'));
  assert.deepEqual(w.state.config.Services, { 'svc:example': {} });
  assert.equal(w.writes().length, 1);
});

test('R4. plan facts are read-only, stable, and cover the recipe, the target, the origin and the candidate listener', async t => {
  const w = await world(t, { funnelPorts: [8443, 10000] });
  const facts = args => w.run('facts', { adapterId: 'tailscale-funnel', target: w.target, ...args });
  const base = (await facts({})).result;
  assert.match(base.planDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(base.observedResource, /^sha256:[0-9a-f]{64}$/);
  assert.equal(base.origin, w.origin);
  assert.deepEqual((await facts({})).result, base);
  // Read only: GET requests, never a POST, and nothing on disk.
  assert.equal(posts(w), 0);
  assert.deepEqual(await readdir(w.home), []);
  assert.deepEqual(await w.cliCalls(), []);
  // The plan digest follows the adapter, the target and the origin.
  assert.notEqual((await facts({ adapterId: 'tailscale-private' })).result.planDigest, base.planDigest);
  assert.notEqual((await facts({ target: '127.0.0.1:1' })).result.planDigest, base.planDigest);
  const pinned = (await facts({ origin: `https://${dnsName}:10000` })).result;
  assert.equal(pinned.origin, `https://${dnsName}:10000`);
  assert.notEqual(pinned.planDigest, base.planDigest);
  assert.equal((await facts({ origin: 'https://elsewhere.example.test' })).result.origin, null);
  // The observed resource follows the node name and the candidate listener, and nothing else.
  w.edit(foreignRule(10000, 'http://127.0.0.1:9'));
  assert.deepEqual((await facts({})).result, base);
  w.edit(foreignRule(8443, 'http://127.0.0.1:9'));
  const taken = (await facts({})).result;
  assert.equal(taken.origin, null);
  assert.notEqual(taken.observedResource, base.observedResource);
  w.edit(state => { state.config = {}; state.dnsName = 'renamed.tailnet.test'; });
  assert.notEqual((await facts({})).result.observedResource, base.observedResource);
  // No durable recipe: unsupported, with an existing mapped code. A bad target is invalid_input.
  assert.equal((await facts({ adapterId: 'localhost-run' })).error.code, 'provider_unsupported');
  assert.equal((await facts({ adapterId: 'no-such-adapter' })).error.code, 'provider_unsupported');
  assert.equal((await facts({ target: 'example.test:80' })).error.code, 'invalid_input');
});

test('R5. a crash after intent and before the write, with a token, asks again after a different foreign rule appears, never a claim', async t => {
  const w = await world(t, { crash: 'before-apply' });
  assert.equal((await w.ensure()).crashed, 'SIGKILL');
  const foreign = foreignRule(8443, 'http://127.0.0.1:9');
  w.edit(state => { foreign(state); state.config.AllowFunnel = { [`${dnsName}:8443`]: true }; });
  const config = structuredClone(w.state.config);
  // A fresh ensure needs no token (the record is the pin) and must not claim the different foreign rule.
  const again = await w.run('ensure', w.request);
  assert.equal(again.error.code, 'stopped_by_user');
  assert.equal(again.error.reason, 'ended-outside');
  assert.deepEqual(w.state.config, config);
  assert.equal(w.writes().length, 0);
  assert.equal((await w.run('status', {})).result.routes[0].state, 'suspended');
});

test('a session that may use either of two provider ports is not refused while one of them is free, and the holder is named', async t => {
  const w = await world(t, { funnelPorts: [8443, 10000] });
  await w.ensure();
  const provider = { providerResource: 'tailscale-https-port' };
  assert.deepEqual(await portHolders({ home: w.home, ...provider, ports: [8443, 10000] }), [{ port: 8443, routeId: 'coordinator' }]);
  // The route holds 8443: a session that can fall back to 10000 is not refused, one that can only use 8443 is.
  assert.deepEqual(await reserveSession({ home: w.home, port: 18711, ...provider, providerPorts: [8443, 10000] }), { reserved: true });
  await assert.rejects(reserveSession({ home: w.home, port: 18712, ...provider, providerPorts: [8443] }), { code: 'reserved' });
});

// Other apps' rules on the same node: Funnel rules on 443 and 9443 and a tailnet-only rule on 8443.
const otherApps = w => {
  w.edit(foreignRule(443, 'http://127.0.0.1:9001'));
  w.edit(foreignRule(9443, 'http://127.0.0.1:9002'));
  w.edit(foreignRule(8443, 'http://127.0.0.1:9003'));
  w.edit(({ config }) => { (config.AllowFunnel ??= {})[`${dnsName}:443`] = true; config.AllowFunnel[`${dnsName}:9443`] = true; });
};

test('31. other apps\' Funnel rules on 443 and 9443 and a tailnet-only rule on 8443 survive create and release byte-identical', async t => {
  const w = await world(t);
  w.state.funnelPorts = [443, 8443, 10000];
  otherApps(w);
  const before = structuredClone(w.state.config);
  const created = await w.ensure();
  assert.equal(created.result.route.origin, `https://${dnsName}:10000`, JSON.stringify(created));
  const others = config => [443, 8443, 9443].map(port => [config.TCP?.[port], config.Web?.[`${dnsName}:${port}`], config.AllowFunnel?.[`${dnsName}:${port}`]]);
  assert.deepEqual(others(w.state.config), others(before), 'creating the route changed no other rule or Funnel bit');
  const released = await w.run('release', { routeId: 'coordinator' });
  assert.equal(released.result.providerRemoved, true, JSON.stringify(released));
  assert.deepEqual(w.state.config, before);
  assert.deepEqual(await w.cliCalls(), []);
});

// What `tailscale serve|funnel --set-path=/other` leaves on the route's port: one more handler, and the port's one public switch
// as that command wants it (serve switches it off, funnel on).
const hostPort8443 = `${dnsName}:8443`;
const addPath = funnel => ({ config }) => {
  (config.TCP ??= {})[8443] = { HTTPS: true };
  ((config.Web ??= {})[hostPort8443] ??= { Handlers: {} }).Handlers['/other'] = { Proxy: 'http://127.0.0.1:9004' };
  if (funnel) (config.AllowFunnel ??= {})[hostPort8443] = true;
  else if (config.AllowFunnel) { delete config.AllowFunnel[hostPort8443]; if (!Object.keys(config.AllowFunnel).length) delete config.AllowFunnel; }
};
const onlyPath = funnel => ({ TCP: { 8443: { HTTPS: true } }, Web: { [hostPort8443]: { Handlers: { '/other': { Proxy: 'http://127.0.0.1:9004' } } } },
  ...(funnel ? { AllowFunnel: { [hostPort8443]: true } } : {}) });
const kinds = [{ adapterId: 'tailscale-funnel', funnel: true }, { adapterId: 'tailscale-private', funnel: false }];
const at8443 = { origin: `https://${dnsName}:8443` };

test('31. removing a route takes only its own "/": another app\'s path on the same port and the public switch stay, also when somebody changed the switch', async t => {
  for (const { adapterId } of kinds) for (const funnel of [true, false]) {
    const w = await world(t);
    const created = await w.ensure(at8443, { adapterId });
    assert.equal(created.result?.route.state, 'usable', JSON.stringify(created));
    w.edit(addPath(funnel));
    const released = await w.run('release', { routeId: 'coordinator' });
    assert.deepEqual(released.result, { schemaVersion: 1, routeId: 'coordinator', removed: true, providerRemoved: true, cleanupDebt: null }, `${adapterId} ${funnel}`);
    assert.deepEqual(w.state.config, onlyPath(funnel), `${adapterId}, switch ${funnel}`);
  }
});

test('31. another app\'s path beside "/" costs the route nothing: it stays usable, and pause and resume bring back the same address', async t => {
  for (const { adapterId, funnel } of kinds) {
    const w = await world(t);
    const created = await w.ensure(at8443, { adapterId });
    w.edit(addPath(funnel));
    const beside = structuredClone(w.state.config), writes = w.writes().length;
    const status = await w.run('status', {});
    assert.equal(status.result.routes[0].state, 'usable', JSON.stringify(status));
    assert.equal((await w.run('ensure', { ...w.request, ...at8443 })).result?.route.state, 'usable');
    assert.equal(w.writes().length, writes, 'a path beside the route needs no write');
    assert.equal((await suspend(w)).result?.route.state, 'suspended');
    assert.deepEqual(w.state.config, onlyPath(funnel));
    const resumed = await w.run('ensure', { ...w.request, ...at8443 });
    assert.equal(resumed.result?.route.origin, created.result.route.origin, JSON.stringify(resumed));
    assert.deepEqual(w.state.config, beside);
  }
});

test('31. a route never comes back beside another path when the public switch would have to change, and comes back once that path is gone', async t => {
  for (const { adapterId, funnel } of kinds) {
    const w = await world(t);
    await w.ensure(at8443, { adapterId });
    assert.equal((await suspend(w)).result?.route.state, 'suspended');
    w.edit(addPath(!funnel));
    const writes = w.writes().length;
    for (let round = 0; round < 2; round++) {
      const refused = await w.run('ensure', { ...w.request, ...at8443 });
      assert.equal(refused.error?.code, 'port_occupied', JSON.stringify(refused));
      assert.deepEqual(w.state.config, onlyPath(!funnel), `${adapterId}: nothing of the other app changes, and "/" is not opened`);
    }
    assert.equal(w.writes().length, writes);
    w.edit(state => { state.config = {}; });
    assert.equal((await w.run('ensure', { ...w.request, ...at8443 })).result?.route.state, 'usable', 'the approval is kept');
    assert.equal(w.state.config.AllowFunnel?.[hostPort8443] ?? false, funnel);
  }
});

test('31. a switch changed under a standing route is never changed back: the route is not usable, and the next start takes only the own "/" away', async t => {
  for (const { adapterId, funnel } of kinds) {
    const w = await world(t);
    await w.ensure(at8443, { adapterId });
    w.edit(addPath(!funnel));
    assert.equal((await w.run('status', {})).result.routes[0].state, 'uncertain');
    assert.equal((await w.run('ensure', { ...w.request, ...at8443 })).error?.code, 'stopped_by_user');
    assert.deepEqual(w.state.config, onlyPath(!funnel));
  }
});

test('31. a switch that somebody changes in the middle of a pause closes the address: resume does not open it again', async t => {
  for (const { adapterId, funnel } of kinds) {
    const w = await world(t);
    await w.ensure(at8443, { adapterId });
    // As `tailscale serve --bg` or `funnel --bg` on the route's own "/": the same rule, only the switch differs.
    w.state.beforePost = ({ config }) => { if (funnel) delete config.AllowFunnel; else config.AllowFunnel = { [hostPort8443]: true }; };
    const paused = await suspend(w);
    assert.equal(paused.result?.route.state, 'suspended', JSON.stringify(paused));
    assert.equal(await reasonOf(w), 'ended-outside');
    assert.deepEqual(w.state.config, {}, 'the own "/" is gone, whatever its switch said');
    assert.equal((await w.run('ensure', { ...w.request, ...at8443 })).error?.code, 'stopped_by_user');
    assert.deepEqual(w.state.config, {});
    // Ending the route still works, and leaves nothing of it.
    assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.removed, true);
    assert.deepEqual(w.state.config, {});
  }
});

test('31. a first address is never put on a port that has another path', async t => {
  const w = await world(t);
  w.edit(addPath(true));
  const created = await w.ensure();
  assert.notEqual(created.result?.route.origin, `https://${dnsName}:8443`, JSON.stringify(created));
  assert.deepEqual(w.state.config.Web[hostPort8443], onlyPath(true).Web[hostPort8443]);
});

test('31. the listener arithmetic refuses to change a public switch that somebody else\'s path needs, and keeps a port that another name uses', () => {
  const rule = (funnel, proxy = 'http://127.0.0.1:5') => ({ tcp: { HTTPS: true }, web: listener(proxy), funnel });
  for (const funnel of [true, false]) {
    const config = onlyPath(funnel);
    assert.throws(() => serveListener.withListener(config, dnsName, 8443, rule(funnel ? null : true)), /public switch/);
    const both = serveListener.withListener(config, dnsName, 8443, rule(funnel ? true : null));
    assert.deepEqual(Object.keys(both.Web[hostPort8443].Handlers).sort(), ['/', '/other']);
    assert.deepEqual(serveListener.without(both, dnsName, 8443), config);
  }
  // After a rename the old name's rule can share its port with a rule under the new name: TCP is one entry for both.
  const renamed = { TCP: { 8443: { HTTPS: true } }, Web: { [hostPort8443]: listener('http://127.0.0.1:5'), 'new.tailnet.test:8443': listener('http://127.0.0.1:6') } };
  assert.deepEqual(serveListener.without(renamed, dnsName, 8443), { TCP: { 8443: { HTTPS: true } }, Web: { 'new.tailnet.test:8443': listener('http://127.0.0.1:6') } });
});

// --- An address that somebody else ends ---
// The commands in the comments are what a person types; the edits are what they leave in the serve config.
const reasonOf = async w => (await w.run('status', {})).result.stoppedRoutes[0]?.reason;
const again = w => w.run('ensure', { ...w.request, ...at8443 });
const press = async (w, adapterId, extra = {}) => { const m = await w.mint({ ...at8443, ...extra }, { adapterId }); return w.run('ensure', { ...m.query, reconsent: true, approval: m.approval }); };
const endings = [
  { name: 'public, closed with `tailscale funnel --https=8443 off`', adapterId: 'tailscale-funnel', edit: state => { state.config = {}; }, left: {} },
  { name: 'public, made private with `tailscale serve --bg`', adapterId: 'tailscale-funnel', edit: ({ config }) => { delete config.AllowFunnel; }, left: {} },
  { name: 'public, a private path added', adapterId: 'tailscale-funnel', edit: addPath(false), left: onlyPath(false) },
  { name: 'public, closed beside a public path', adapterId: 'tailscale-funnel', edit: state => { state.config = structuredClone(onlyPath(true)); }, left: onlyPath(true) },
  { name: 'public, taken by another program', adapterId: 'tailscale-funnel', edit: foreignRule(8443, 'http://127.0.0.1:9'),
    left: { TCP: { 8443: { HTTPS: true } }, Web: { [hostPort8443]: listener('http://127.0.0.1:9') }, AllowFunnel: { [hostPort8443]: true } } },
  { name: 'private, made public with `tailscale funnel --bg`', adapterId: 'tailscale-private', edit: ({ config }) => { config.AllowFunnel = { [hostPort8443]: true }; }, left: {} },
  { name: 'private, a public path added', adapterId: 'tailscale-private', edit: addPath(true), left: onlyPath(true) },
];
for (const { name, adapterId, edit, left } of endings) for (const first of ['ensure', 'suspend']) {
  test(`ended outside: ${name}: found by ${first}, it opens again only with a new approval`, async t => {
    const w = await world(t);
    const created = await w.ensure(at8443, { adapterId });
    const opened = structuredClone(w.state.config);
    w.edit(edit);
    const found = first === 'ensure' ? await again(w) : await suspend(w);
    if (first === 'ensure') assert.equal(found.error?.code, 'stopped_by_user', JSON.stringify(found));
    else assert.equal(found.result?.route.state, 'suspended', JSON.stringify(found));
    assert.deepEqual(w.state.config, left, 'only the own "/" is gone');
    assert.equal(await reasonOf(w), 'ended-outside');
    assert.equal((await w.record()).state, 'suspended');
    // It stays closed, also when the port is free, and a pause inside an update is not refused.
    w.edit(state => { state.config = {}; });
    assert.equal((await again(w)).error?.code, 'stopped_by_user');
    assert.equal((await suspend(w)).result?.route.state, 'suspended');
    assert.equal((await again(w)).error?.code, 'stopped_by_user');
    assert.deepEqual(w.state.config, {});
    const pressed = await press(w, adapterId);
    assert.equal(pressed.result?.route.state, 'usable', JSON.stringify(pressed));
    assert.equal(pressed.result.route.origin, created.result.route.origin);
    assert.equal(pressed.result.route.generation, 2);
    assert.deepEqual(w.state.config, opened);
    assert.equal(await reasonOf(w), undefined);
    assert.equal((await again(w)).result?.route.state, 'usable', 'and from now on it opens as before');
  });
}

test('outside stop reason is visible from fresh routeStatus and listRoutes, not an ordinary pause', async t => {
  const w = await world(t);
  await w.ensure(at8443, { adapterId: 'tailscale-funnel' });
  // Each time the address opens again, the route gets a new generation; an older handle is refused.
  const statusNow = async () => {
    const reply = await w.run('apiStatus', { handle: { kind: 'durable', id: 'coordinator', generation: (await w.record()).generation } });
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result;
  };
  const listedNow = async () => {
    const reply = await w.run('apiList', {});
    assert.equal(reply.result?.routes.length, 1, JSON.stringify(reply));
    return reply.result.routes[0];
  };
  await suspend(w);
  assert.equal((await statusNow()).reason, undefined);
  assert.equal((await listedNow()).reason, undefined);
  await again(w);
  w.edit(state => { state.config = {}; });
  await suspend(w);
  const before = await w.record(), writes = w.writes().length;
  const status = await statusNow();
  assert.equal(status.reason, 'ended-outside');
  assert.equal(status.published, null);
  assertShape('RouteView', status);
  assert.equal((await listedNow()).reason, 'ended-outside');
  assert.deepEqual(await w.record(), before);
  assert.equal(w.writes().length, writes);
  const approved = await press(w, 'tailscale-funnel');
  assert.equal(approved.result?.route.state, 'usable');
  assert.equal((await statusNow()).reason, undefined);
  assert.equal((await listedNow()).reason, undefined);
});

test('ended outside: a kill after the note, before or after the removal, never opens the address and never leaves the own "/"', async t => {
  for (const crash of ['before-apply', 'after-apply']) for (const next of ['ensure', 'suspend']) for (const { adapterId, funnel } of kinds) {
    const w = await world(t);
    await w.ensure(at8443, { adapterId });
    w.edit(addPath(!funnel));
    w.state.crash = crash;
    assert.equal((await again(w)).crashed, 'SIGKILL');
    assert.equal(await reasonOf(w), 'ended-outside', 'the note is written first');
    const reply = next === 'ensure' ? await again(w) : await suspend(w);
    if (next === 'ensure') assert.equal(reply.error?.code, 'stopped_by_user', JSON.stringify(reply));
    else assert.equal(reply.result?.route.state, 'suspended', JSON.stringify(reply));
    assert.deepEqual(w.state.config, onlyPath(!funnel), `${crash} ${next} ${adapterId}`);
    assert.equal((await w.record()).state, 'suspended');
  }
});

test('ended outside: a kill between the note and the saved pause, with another program at the address, leaves that program alone', async t => {
  for (const next of ['ensure', 'suspend']) for (const { adapterId } of kinds.filter(kind => kind.funnel)) {
    const w = await world(t);
    await w.ensure(at8443, { adapterId });
    const [name] = await w.records();
    const path = join(w.home, 'routes', name);
    const open = await readFile(path);
    w.edit(foreignRule(8443, 'http://127.0.0.1:9'));
    const foreign = structuredClone(w.state.config);
    assert.equal((await again(w)).error?.code, 'stopped_by_user');
    await writeFile(path, open, { mode: 0o600 });
    assert.equal(await reasonOf(w), 'ended-outside', 'the note stands, the record still says open');
    const writes = w.writes().length;
    const reply = next === 'ensure' ? await again(w) : await suspend(w);
    if (next === 'ensure') assert.equal(reply.error?.code, 'stopped_by_user', JSON.stringify(reply));
    else assert.equal(reply.result?.route.state, 'suspended', JSON.stringify(reply));
    assert.equal((await w.record()).state, 'suspended');
    assert.equal((await press(w, adapterId)).error?.code, 'port_occupied');
    assert.deepEqual(w.state.config, foreign);
    assert.equal(w.writes().length, writes);
    // The press opened nothing, so it is not kept for later either.
    w.edit(state => { state.config = {}; });
    assert.equal((await again(w)).error?.code, 'stopped_by_user');
    assert.deepEqual(w.state.config, {});
  }
});

test('ended outside: a new approval counts only for the same address, and a kill before it is open asks again', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  w.edit(state => { state.config = {}; });
  assert.equal((await again(w)).error?.code, 'stopped_by_user');
  const other = await w.mint({ origin: `https://${dnsName}:10000` });
  assert.equal((await w.run('ensure', { ...other.query, origin: undefined, reconsent: true, approval: other.approval })).error !== undefined, true);
  const wrong = await w.mint(at8443, { adapterId: 'tailscale-private' });
  assert.equal((await w.run('ensure', { ...wrong.query, reconsent: true, approval: wrong.approval })).error?.code, 'claim_mismatch');
  assert.equal((await w.run('ensure', { ...w.request, ...at8443, reconsent: true })).error?.code, 'consent_required');
  assert.deepEqual(w.state.config, {});
  w.state.crash = 'before-apply';
  assert.equal((await press(w, 'tailscale-funnel')).crashed, 'SIGKILL');
  assert.deepEqual(w.state.config, {});
  assert.equal((await again(w)).error?.code, 'stopped_by_user', 'a press that was cut off opens nothing later');
  assert.deepEqual(w.state.config, {});
  assert.equal((await press(w, 'tailscale-funnel')).result?.route.state, 'usable');
});

test('ended outside: a stop by the user is stronger, and removing the route ends the weaker one', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  w.edit(state => { state.config = {}; });
  assert.equal((await again(w)).error?.code, 'stopped_by_user');
  await w.gozar('stop', '--route', 'coordinator');
  assert.equal((await w.run('status', {})).result.stoppedRoutes.length, 1);
  assert.equal(await reasonOf(w), undefined);
  const r = await world(t);
  await r.ensure(at8443);
  r.edit(state => { state.config = {}; });
  assert.equal((await again(r)).error?.code, 'stopped_by_user');
  assert.equal((await r.run('release', { routeId: 'coordinator' })).result?.removed, true);
  assert.equal((await again(r)).error?.code, 'consent_required');
});

test('ended outside: `gozar allow`, which the refusal names, opens the same address again', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  const opened = structuredClone(w.state.config);
  w.edit(state => { state.config = {}; });
  const refused = await again(w);
  assert.equal(refused.error?.code, 'stopped_by_user');
  assert.ok(refused.error.message.includes(`gozar allow --route coordinator --home '${w.home}'`));
  await w.gozar('allow', '--route', 'coordinator', '--yes');
  assert.equal((await again(w)).result?.route.state, 'usable');
  assert.deepEqual(w.state.config, opened);
});

test('ended outside: Tailscale away, or a computer with another name, is nobody ending the address', async t => {
  for (const change of [state => { state.failure = 'denied'; }, state => { state.dnsName = 'other.tailnet.test'; }]) {
    const w = await world(t);
    await w.ensure(at8443);
    w.edit(change);
    assert.ok((await again(w)).error);
    w.state.failure = null;
    assert.equal(await reasonOf(w), undefined);
  }
  const p = await world(t);
  await p.ensure(at8443, { adapterId: 'tailscale-private' });
  p.edit(state => { state.config = {}; });
  assert.equal((await again(p)).result?.route.state, 'usable', 'a private address comes back by itself');
});

// --- Who closed the address: one rule for every entrance ---
// While the record says that a public address may stand and a look doesn't find it, somebody may have closed it. In doubt, ask.
const recordPath = async w => join(w.home, 'routes', (await w.records())[0]);
const asks = async (w, label) => {
  const refused = await again(w);
  assert.equal(refused.error?.code, 'stopped_by_user', `${label}: ${JSON.stringify(refused)}`);
  assert.equal(await reasonOf(w), 'ended-outside', label);
  assert.equal(forwardTarget(w.state.config, dnsName, 8443), null, `${label}: nothing is open`);
  const pressed = await press(w, 'tailscale-funnel');
  assert.equal(pressed.result?.route.state, 'usable', `${label}: ${JSON.stringify(pressed)}`);
  assert.equal(pressed.result.route.origin, at8443.origin, label);
  assert.equal(await reasonOf(w), undefined, label);
};

test('who closed it: a public address that somebody closed after a kill, at any step, opens only with a new approval', async t => {
  const steps = {
    'a create killed after its write': async w => { w.state.crash = 'after-apply'; await w.ensure(at8443); assert.equal((await w.record()).receipt, null); },
    'a create killed after its receipt': async w => { await w.ensure(at8443); const path = await recordPath(w); const record = await w.record();
      await writeFile(path, JSON.stringify({ ...record, state: 'creating', origin: null, verification: null }), { mode: 0o600 }); },
    'a restore killed after its write': async w => { await w.ensure(at8443); await suspend(w); w.state.crash = 'after-apply'; await again(w); },
    'a pause killed before its removal': async w => { await w.ensure(at8443); w.state.crash = 'before-apply'; await suspend(w); assert.equal((await w.record()).state, 'suspending'); },
    'a pause whose removal nobody could confirm': async w => { await w.ensure(at8443); w.state.beforePost = state => { state.failure = 'denied'; };
      assert.equal((await suspend(w)).error?.code, 'uncertain'); w.state.failure = null; },
  };
  for (const [label, step] of Object.entries(steps)) {
    const w = await world(t);
    await step(w);
    clearProvider(w);
    await asks(w, label);
  }
});

test('who closed it: an address closed between our look and our own write counts as closed by somebody', async t => {
  const paused = await world(t);
  await paused.ensure(at8443);
  paused.state.beforePost = state => { state.config = {}; };
  assert.equal((await suspend(paused)).result?.route.state, 'suspended');
  await asks(paused, 'closed in the middle of a pause');
  const opened = await world(t);
  opened.state.afterPost = state => { state.config = {}; };
  assert.ok((await opened.ensure(at8443)).error);
  await asks(opened, 'closed right after it opened');
});

// Every place between two looks or writes of one start, not only the known ones: the address is closed after the first look, after the
// second, and so on, until the start needs no more looks.
const starts = {
  'an ordinary start': async () => {},
  'a create that was killed after its write': null,
  'a pause that was killed before its removal': async w => { w.state.crash = 'before-apply'; await suspend(w); assert.equal((await w.record()).state, 'suspending'); },
  'a pause that nobody could confirm': async w => { w.state.beforePost = state => { state.failure = 'denied'; }; await suspend(w); w.state.failure = null; },
};
for (const [label, prepare] of Object.entries(starts)) test(`who closed it: a public address closed in the middle of a start, between any two looks, opens only with a new approval: ${label}`, async t => {
  let closings = 0;
  for (let look = 1; ; look++) {
    assert.ok(look < 12, 'the start ends');
    const w = await world(t), at = `closed after look ${look}`;
    if (prepare) { await w.ensure(at8443); await prepare(w); } else { w.state.crash = 'after-apply'; await w.ensure(at8443); }
    assert.ok(forwardTarget(w.state.config, dnsName, 8443), `${at}: the address stands`);
    let closed = false;
    w.state.afterGet = { left: look, run: state => { closed = forwardTarget(state.config, dnsName, 8443) !== null; state.config = {}; } };
    const reply = await again(w), reached = w.state.afterGet === null;
    w.state.afterGet = null;
    // The start needed fewer looks, or our own pause had just taken the rule down: nobody closed anything, and the address is open.
    if (!closed) assert.equal(reply.result?.route.state, 'usable', `${at}: ${JSON.stringify(reply)}`);
    if (!reached) break;
    if (!closed) continue;
    closings++;
    assert.equal(forwardTarget(w.state.config, dnsName, 8443), null, `${at}: it is not opened again: ${JSON.stringify(reply)}`);
    await asks(w, at);
  }
  assert.ok(closings >= 2, 'the start looks at least twice');
});

test('who closed it: a private address that goes away in the middle of a start comes back by itself', async t => {
  const w = await world(t);
  await w.ensure(at8443, { adapterId: 'tailscale-private' });
  w.state.afterGet = { left: 1, run: state => { state.config = {}; } };
  assert.equal((await again(w)).result?.route.state, 'usable');
  assert.ok(forwardTarget(w.state.config, dnsName, 8443));
});

test('who closed it: a start that Tailscale refused, or could not be asked, is nobody closing the address', async t => {
  const refusals = {
    'an error answer': w => { w.state.refusePost = { status: 500, body: '{"error":"updating config: Unable to turn on Funnel while shields-up is enabled"}' }; },
    'no permission': w => { w.state.refusePost = { status: 403, body: 'serve config denied' }; },
    'an old Tailscale': w => { w.state.refusePost = { status: 404 }; },
    'Tailscale gone after a conflict': w => { w.state.beforePost = state => { state.failure = 'denied'; }; },
  };
  for (const [label, refuse] of Object.entries(refusals)) for (const first of [true, false]) {
    const w = await world(t);
    if (!first) { await w.ensure(at8443); await suspend(w); }
    refuse(w);
    const failed = first ? await w.ensure(at8443) : await again(w);
    assert.ok(failed.error && failed.error.code !== 'stopped_by_user', `${label}: ${JSON.stringify(failed)}`);
    assert.equal((await w.record()).state, first ? 'lost' : 'suspended', `${label}, first: ${first}`);
    w.state.failure = null;
    assert.equal(await reasonOf(w), undefined);
    const next = await again(w);
    assert.equal(next.result?.route.state, 'usable', `${label}, first: ${first}: ${JSON.stringify(next)}`);
  }
});

test('who closed it: a write whose outcome is unknown stays noted, and the next start asks', async t => {
  // Tailscale keeps the new rules in memory before it writes them to disk: after this error they can still appear.
  const unsaved = { status: 500, body: '{"error":"updating config: writing ServeConfig to StateStore: no space left on device"}' };
  for (const fail of [w => { w.state.refusePost = unsaved; }, w => { w.state.beforePost = state => { state.crash = 'before-apply'; state.client = null; }; }]) {
    const w = await world(t);
    await w.ensure(at8443); await suspend(w);
    fail(w);
    assert.ok((await again(w)).error);
    assert.notEqual((await w.record()).state, 'lost');
    await asks(w, 'an unknown outcome');
  }
});

test('who closed it: a write that was applied although Tailscale answered with an error is still ours, and is removed', async t => {
  const w = await world(t);
  await w.ensure(at8443); await suspend(w);
  w.state.refusePost = { status: 500, applied: true };
  assert.ok((await again(w)).error);
  assert.ok(forwardTarget(w.state.config, dnsName, 8443), 'the address stands');
  assert.notEqual((await w.record()).state, 'lost');
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.providerRemoved, true);
  assert.deepEqual(w.state.config, {});
});

test('who closed it: a watch shows that the address is gone and writes nothing', async t => {
  const w = await world(t);
  const { route } = (await w.ensure(at8443)).result;
  clearProvider(w);
  const folder = join(w.home, 'routes');
  const files = async () => Object.fromEntries(await Promise.all((await readdir(folder)).sort().map(async name => [name, await readFile(join(folder, name), 'utf8').catch(error => error.code)])));
  const before = await files(), writes = w.writes().length;
  const events = (await w.run('apiWatch', { handle: { kind: 'durable', id: route.routeId, generation: route.generation } })).result;
  assert.equal(events[0].route.state, 'lost', JSON.stringify(events));
  assert.equal(events[0].route.published, null);
  assert.deepEqual(await files(), before);
  assert.equal(w.writes().length, writes);
  await asks(w, 'after a watch');
});

test('a route whose computer was renamed in the middle of a start is removed with its rule under the old name', async t => {
  const w = await world(t);
  await w.ensure(at8443); await suspend(w);
  w.state.afterPost = state => { state.dnsName = 'other.tailnet.test'; };
  assert.equal((await again(w)).error?.code, 'address_changed');
  assert.ok(forwardTarget(w.state.config, dnsName, 8443), 'the rule stands under the old name');
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.providerRemoved, true);
  assert.deepEqual(w.state.config, {});
});

test('who closed it: our own pause, seen gone, never asks, also when the reply to the removal was lost', async t => {
  for (const lost of [false, true]) {
    const w = await world(t);
    await w.ensure(at8443);
    if (lost) w.state.dropReply = true;
    assert.equal((await suspend(w)).result?.route.state, 'suspended', `reply lost: ${lost}`);
    assert.equal((await again(w)).result?.route.state, 'usable');
  }
});

test('who closed it: a press that was killed after its write is closed by the next start, which asks again', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  clearProvider(w);
  assert.equal((await again(w)).error?.code, 'stopped_by_user');
  w.state.crash = 'after-apply';
  assert.equal((await press(w, 'tailscale-funnel')).crashed, 'SIGKILL');
  assert.ok(forwardTarget(w.state.config, dnsName, 8443), 'the address stands');
  await asks(w, 'a press killed after its write');
});

test('who closed it: `gozar stop` killed halfway is finished by the next start, and a new approval opens the address', async t => {
  for (const created of [true, false]) {
    const w = await world(t);
    if (created) await w.ensure(at8443); else { w.state.crash = 'after-apply'; await w.ensure(at8443); }
    w.state.crash = 'before-apply';
    assert.equal((await w.gozar('stop', '--route', 'coordinator')).signal, 'SIGKILL');
    assert.ok(forwardTarget(w.state.config, dnsName, 8443), 'the address still stands');
    assert.equal((await again(w)).error?.code, 'stopped_by_user');
    assert.deepEqual(w.state.config, {}, 'refused as stopped means closed');
    const [note] = (await w.run('status', {})).result.stoppedRoutes;
    assert.equal(note.reason, undefined, 'it stays a stop by the user');
    assert.equal((await press(w, 'tailscale-funnel')).result?.route.state, 'usable');
  }
});

test('who closed it: our exact rule put back by hand is not called closed, is not removed, and a new approval takes it over', async t => {
  for (const kind of ['made here', 'allowed', 'adopted']) {
    const w = await world(t);
    if (kind === 'adopted') {
      w.edit(state => { foreignRule(8443, `http://${w.target}`)(state); state.config.AllowFunnel = { [hostPort8443]: true }; });
      assert.equal((await w.adopt()).result?.route.provenance, 'adopted');
    } else await w.ensure(at8443);
    const rule = structuredClone(w.state.config);
    clearProvider(w);
    assert.equal((await again(w)).error?.code, 'stopped_by_user');
    w.edit(state => { state.config = structuredClone(rule); });
    const seen = (await w.run('status', {})).result.routes[0];
    assert.equal(seen.state, 'uncertain', JSON.stringify(seen));
    assert.equal(seen.cleanupDebt.reason, 'unattributed-rule');
    assert.equal((await w.record()).state, 'suspended', 'a status changes nothing');
    if (kind === 'allowed') {
      await w.gozar('allow', '--route', 'coordinator', '--yes');
      assert.equal((await again(w)).error?.code, 'port_occupied', 'without a new approval it stays theirs');
    }
    const writes = w.writes().length;
    const pressed = await press(w, 'tailscale-funnel');
    assert.equal(pressed.result?.route.state, 'usable', JSON.stringify(pressed));
    assert.equal(w.writes().length, writes, 'it is taken over, not written again');
    assert.equal(await reasonOf(w), undefined);
    assert.equal((await suspend(w)).result?.route.state, 'suspended');
    assert.deepEqual(w.state.config, {}, 'from now on it is ours');
    assert.equal((await again(w)).result?.route.state, 'usable');
  }
  const w = await world(t);
  await w.ensure(at8443);
  const rule = structuredClone(w.state.config);
  assert.equal((await suspend(w)).result?.route.state, 'suspended');
  w.edit(state => { state.config = structuredClone(rule); });
  const release = (await w.run('release', { routeId: 'coordinator' })).result;
  assert.equal(release.removed, false);
  assert.equal(release.cleanupDebt.reason, 'rule-still-present');
  assert.deepEqual(w.state.config, rule, 'a release leaves a rule that is not ours');
});

test('who closed it: an app with an approval of its own is told before anything is forgotten', async t => {
  const keep = { routeId: 'coordinator', keepIfEnded: true };
  for (const raced of [false, true]) {
    const w = await world(t);
    await w.ensure(at8443);
    if (raced) w.state.beforePost = state => { state.config = {}; }; else clearProvider(w);
    for (let round = 0; round < 2; round++) {
      const told = await w.run('release', keep);
      assert.equal(told.error?.code, 'stopped_by_user', JSON.stringify(told));
      assert.equal(told.error.reason, 'ended-outside');
      assert.equal((await w.record()).state, 'suspended', 'the route is still known');
    }
    assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.removed, true);
    assert.equal(await reasonOf(w), undefined);
  }
  const open = await world(t);
  await open.ensure(at8443);
  assert.equal((await open.run('release', keep)).result?.providerRemoved, true, 'an address that nobody closed is simply removed');
  const own = await world(t);
  await own.ensure(at8443, { adapterId: 'tailscale-private' });
  clearProvider(own);
  assert.equal((await own.run('release', keep)).result?.removed, true, 'a private address asks nobody');
});

// --- Another account is signed in ---
// Tailscale keeps the rules of each account apart, and serves those of the account that is signed in. So a look while another one is
// signed in says nothing about this address: it is not closed, and it is public again when its own account is back.
const away = (dnsName = 'node.other.test') => state => switchAccount(state, 'c3d4', dnsName), home = state => switchAccount(state, 'a1b2');
const isOpen = w => forwardTarget(w.state.config, dnsName, 8443, { publicVantage: true }) === `http://${w.target}`;
for (const [how, there] of Object.entries({ 'another computer name': 'node.other.test', 'the same computer name': dnsName })) {
  test(`another account: a release keeps the address listed until its rule is gone in its own account: ${how}`, async t => {
    for (const keepIfEnded of [false, true]) {
      const w = await world(t);
      await w.ensure(at8443);
      w.edit(away(there));
      const writes = w.writes().length, held = await w.run('release', { routeId: 'coordinator', keepIfEnded });
      assert.equal(held.result?.removed, false, JSON.stringify(held));
      assert.equal(held.result.cleanupDebt.reason, 'other-account');
      assert.equal(w.writes().length, writes, 'nothing is written into the other account');
      assert.equal((await w.run('status', {})).result.routes[0]?.state, 'releasing');
      assert.equal(await reasonOf(w), undefined, 'nobody closed it');
      w.edit(home);
      assert.equal(isOpen(w), true, 'Tailscale serves the rule again');
      const released = await w.run('release', { routeId: 'coordinator', keepIfEnded });
      assert.equal(released.result?.providerRemoved, true, JSON.stringify(released));
      assert.deepEqual(w.state.config, {});
      assert.deepEqual(await w.records(), []);
    }
  });
  test(`another account: a start and a pause write nothing and call nothing closed, and the address goes on when its account is back: ${how}`, async t => {
    for (const adapterId of ['tailscale-funnel', 'tailscale-private']) {
      const w = await world(t);
      await w.ensure(at8443, { adapterId });
      const before = await w.record();
      w.edit(away(there));
      const writes = w.writes().length;
      for (const operation of ['ensure', 'suspend']) {
        const refused = await w.run(operation, operation === 'ensure' ? w.request : { routeId: 'coordinator' });
        assert.equal(refused.error?.code, 'provider_unavailable', JSON.stringify(refused));
        assert.equal(refused.error.reason, 'other-account');
        assert.match(refused.error.message, /another account/);
      }
      const listed = (await w.run('status', {})).result.routes[0];
      assert.equal(listed.state, 'unknown');
      assert.equal(listed.error.code, 'provider_other_account');
      assert.equal(w.writes().length, writes);
      assert.deepEqual(await w.record(), before);
      assert.equal(await reasonOf(w), undefined);
      w.edit(home);
      assert.equal((await again(w)).result?.route.state, 'usable');
      assert.equal(w.writes().length, writes, 'the rule stood there all the time');
    }
  });
}

test('another account: an address that Gozar paused is not opened in the other account', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  assert.equal((await w.run('suspend', { routeId: 'coordinator' })).result?.route.state, 'suspended');
  w.edit(away(dnsName));
  const writes = w.writes().length;
  assert.equal((await again(w)).error?.reason, 'other-account');
  assert.equal(w.writes().length, writes);
  assert.equal((await w.run('status', {})).result.routes[0].state, 'suspended', 'it is closed in every account');
  w.edit(home);
  assert.equal((await again(w)).result?.route.state, 'usable');
  w.edit(away());
  w.edit(home);
  assert.equal((await w.run('suspend', { routeId: 'coordinator' })).result?.route.state, 'suspended');
  w.edit(away());
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.cleanupDebt.reason, 'other-account');
  w.edit(home);
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.removed, true);
});

test('another account: a stop by the user is finished by the next start in the right account', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  w.edit(away());
  const told = await w.gozar('stop', '--route', 'coordinator');
  assert.equal(told.code, 1);
  assert.match(told.stdout, /signed in to another account/);
  assert.doesNotMatch(told.stdout, /rule changed/, 'nobody changed anything');
  assert.equal((await w.records()).length, 1);
  assert.equal((await again(w)).error?.code, 'stopped_by_user');
  w.edit(home);
  assert.equal(isOpen(w), true);
  assert.equal((await again(w)).error?.code, 'stopped_by_user');
  assert.equal(isOpen(w), false, 'stopped means closed');
});

test('another account: an address closed in its own account is still found closed there', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  w.edit(state => { state.config = {}; });
  w.edit(away());
  assert.equal((await again(w)).error?.reason, 'other-account');
  w.edit(home);
  await asks(w, 'closed before the switch');
});

test('another account: an account that Tailscale no longer has cannot bring its rules back', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  w.edit(away());
  w.edit(state => { state.accounts = ['c3d4']; });
  assert.equal((await w.run('release', { routeId: 'coordinator', keepIfEnded: true })).error?.reason, 'ended-outside');
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.removed, true);
  assert.deepEqual(await w.records(), []);
});

test('another account: a switch between the look and the write opens nothing there and forgets nothing here', async t => {
  // Both lists are empty, so they have one ETag in Tailscale, and the write goes through in the wrong account.
  const w = await world(t);
  w.state.beforePost = state => { switchAccount(state, 'c3d4', 'node.other.test'); state.etag--; };
  const refused = await w.ensure(at8443);
  assert.equal(refused.error?.reason, 'other-account', JSON.stringify(refused));
  assert.equal(forwardTarget(w.state.config, w.state.dnsName, 8443), null, 'the rule carries the name of the first account, so it serves nobody');
  assert.equal((await w.records()).length, 1);
  w.edit(home);
  assert.equal((await again(w)).error?.reason, 'ended-outside', 'nobody can tell, so it asks');
  const r = await world(t);
  await r.ensure(at8443);
  r.state.beforePost = away();
  assert.equal((await r.run('release', { routeId: 'coordinator' })).result?.cleanupDebt?.reason, 'other-account');
  r.edit(home);
  assert.equal((await r.run('release', { routeId: 'coordinator' })).result?.providerRemoved, true);
});

test('another account: a switch right after a removal by Gozar leaves nothing to ask', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  w.state.afterPost = away();
  assert.equal((await w.run('suspend', { routeId: 'coordinator' })).result?.route.state, 'suspended');
  w.edit(home);
  assert.equal((await again(w)).result?.route.state, 'usable');
});

test('another account: a record from before takes the account over at its first good look; without accounts nothing changes', async t => {
  const w = await world(t, { account: null });
  await w.ensure(at8443);
  assert.equal('account' in (await w.record()).receipt, false);
  assert.equal((await again(w)).result?.route.state, 'usable');
  w.edit(state => { state.account = 'a1b2'; });
  assert.equal((await again(w)).result?.route.state, 'usable');
  const { intent, receipt } = await w.record();
  assert.deepEqual([intent.account, receipt.account], ['a1b2', 'a1b2']);
  w.edit(away());
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.removed, false);
  // Tailscale answers this question only to its operator. Without an answer a rule that stands still counts, and one that is missing proves nothing.
  const d = await world(t);
  await d.ensure(at8443);
  d.edit(state => { state.profilesDenied = true; });
  assert.equal((await d.run('status', {})).result.routes[0].state, 'usable');
  const kept = d.state.config;
  d.edit(state => { state.config = {}; });
  assert.equal((await d.run('release', { routeId: 'coordinator' })).result?.removed, false);
  d.edit(state => { state.config = kept; });
  assert.equal((await d.run('release', { routeId: 'coordinator' })).result?.providerRemoved, true);
});

// The record of an earlier version: it names no account.
const forgetAccount = async w => {
  const file = join(w.home, 'routes', (await w.records())[0]), record = JSON.parse(await readFile(file, 'utf8'));
  for (const pin of ['intent', 'receipt']) if (record[pin]) delete record[pin].account;
  await writeFile(file, JSON.stringify(record));
};
test('another account: a status notes the account of a record from before, and nothing else', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  const before = await w.record();
  await forgetAccount(w);
  assert.equal((await w.run('status', {})).result.routes[0].state, 'usable');
  assert.deepEqual(await w.record(), before);
  // A look that can't tell notes nothing: another name, another rule, or no answer about the account.
  for (const change of [state => { state.dnsName = secondName; }, state => { state.config = {}; }, state => { state.profilesDenied = true; }]) {
    const o = await world(t);
    await o.ensure(at8443);
    await forgetAccount(o);
    o.edit(change);
    await o.run('status', {});
    assert.equal((await o.record()).receipt.account, undefined);
  }
});

test('another account: a record from before that is first looked at in the other account is neither closed nor forgotten', async t => {
  // What Tailscale saved about a network proves nothing: the name can be missing, or be the one from before the network was renamed.
  // A list of accounts that can't be read proves nothing either.
  for (const change of [() => {}, state => { state.savedNetwork = ''; }, state => { state.savedNetwork = 'before.test'; }, state => { state.profilesDenied = true; }]) {
    const w = await world(t);
    await w.ensure(at8443);
    await forgetAccount(w);
    const saved = await w.mint(at8443);
    w.edit(away());
    w.edit(change);
    const listed = (await w.run('status', {})).result.routes[0];
    assert.deepEqual([listed.state, listed.error?.code], ['unknown', 'provider_other_account'], JSON.stringify(listed));
    const before = await w.record(), writes = w.writes().length;
    for (const [operation, request] of [['ensure', w.request], ['ensure', { ...saved.query, approval: saved.approval, reconsent: true }], ['suspend', { routeId: 'coordinator' }]])
      assert.equal((await w.run(operation, request)).error?.reason, 'other-account', operation);
    assert.deepEqual(await w.record(), before);
    assert.equal((await w.run('release', { routeId: 'coordinator', keepIfEnded: true })).result?.cleanupDebt?.reason, 'other-account');
    assert.equal(w.writes().length, writes);
    assert.equal(await reasonOf(w), undefined);
    w.edit(home);
    w.edit(state => { state.savedNetwork = undefined; state.profilesDenied = false; });
    assert.equal(isOpen(w), true);
    assert.equal((await w.run('release', { routeId: 'coordinator', keepIfEnded: true })).result?.providerRemoved, true);
    assert.equal(isOpen(w), false);
  }
});

test('another account: a record from before still tells a new computer name from another account', async t => {
  const second = state => { state.accounts = ['a1b2', 'c3d4']; state.shelf = { c3d4: { dnsName: 'node.other.test', config: {} } }; };
  for (const others of [state => { state.accounts = ['a1b2']; }, second, state => { state.account = null; }]) {
    const w = await world(t);
    await w.ensure(at8443);
    await forgetAccount(w);
    w.edit(state => { others(state); state.dnsName = 'renamed.tailnet.test'; state.config = {}; });
    if (others === second) {
      // The other account may have the rule. Signing in there shows that it doesn't, but only its removal from Tailscale settles it.
      assert.equal((await w.run('status', {})).result.routes[0].error?.code, 'provider_other_account');
      for (const id of ['c3d4', 'a1b2']) {
        w.edit(state => switchAccount(state, id));
        assert.equal((await w.run('release', { routeId: 'coordinator', keepIfEnded: true })).result?.cleanupDebt?.reason, 'other-account');
      }
      w.edit(state => { state.accounts = ['a1b2']; });
    }
    assert.equal((await w.run('status', {})).result.routes[0].state, others === second ? 'releasing' : 'address_changed');
    assert.equal((await w.run('release', { routeId: 'coordinator', keepIfEnded: true })).error?.reason, 'ended-outside');
  }
});

test('another account: dismissing there says so, and does not say that somebody changed the address', async t => {
  const dismiss = { routeId: 'coordinator', mode: 'dismiss' };
  const w = await world(t);
  await w.ensure(at8443);
  w.edit(away());
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.removed, false);
  const before = await w.record(), told = await w.run('release', dismiss);
  assert.deepEqual([told.error?.code, told.error?.reason], ['provider_unavailable', 'other-account'], JSON.stringify(told));
  assert.equal(await reasonOf(w), undefined);
  assert.deepEqual(await w.record(), before);
  w.edit(home);
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.providerRemoved, true);
});

test('who closed it: dismissing the leftover of a public address asks before anything is forgotten', async t => {
  const dismiss = { routeId: 'coordinator', mode: 'dismiss' };
  const leftover = async adapterId => {
    const w = await world(t, { crash: 'after-apply' });
    assert.equal((await w.ensure(at8443, { adapterId })).crashed, 'SIGKILL');
    w.edit(addPath(adapterId === 'tailscale-private'));
    assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.cleanupDebt?.reason, 'unattributed-rule');
    return w;
  };
  const w = await leftover('tailscale-funnel');
  const standing = structuredClone(w.state.config), saved = await w.mint(at8443);
  for (let round = 0; round < 2; round++) {
    const told = await w.run('release', dismiss);
    assert.equal(told.error?.code, 'stopped_by_user', JSON.stringify(told));
    assert.equal(told.error.reason, 'ended-outside');
    assert.equal((await w.record()).state, 'releasing', 'the route is still known');
  }
  // The approval that the app saved before does not open it, also not after the leftover is gone by hand.
  clearProvider(w);
  const start = await w.run('ensure', { ...saved.query, approval: saved.approval });
  assert.equal(start.error?.reason, 'ended-outside', JSON.stringify(start));
  assert.deepEqual(w.state.config, {});
  w.edit(state => { state.config = structuredClone(standing); });
  assert.equal((await w.run('release', { ...dismiss, keepIfEnded: false })).result?.removed, true);
  assert.deepEqual(await w.records(), []);
  assert.equal(await reasonOf(w), undefined);
  assert.deepEqual(w.state.config, standing, 'the rule stays');
  // A stop by the user is stronger than either answer.
  const stoppedOne = await leftover('tailscale-funnel');
  await stoppedOne.gozar('stop', '--route', 'coordinator');
  for (const keepIfEnded of [true, false]) assert.equal((await stoppedOne.run('release', { ...dismiss, keepIfEnded })).error?.code, 'stopped_by_user');
  assert.equal((await stoppedOne.records()).length, 1);
  const own = await leftover('tailscale-private');
  assert.equal((await own.run('release', dismiss)).result?.removed, true, 'a private address asks nobody');
  // A provider that this version of the app does not load can't say whether its address was public. So the call asks here too.
  const unknown = await leftover('tailscale-funnel');
  const [file] = await unknown.records();
  await writeFile(join(unknown.home, 'routes', file), JSON.stringify({ ...await unknown.record(), adapterId: 'not-loaded' }));
  const asked = await unknown.run('release', dismiss);
  assert.equal(asked.error?.reason, 'ended-outside', JSON.stringify(asked));
  assert.equal((await unknown.records()).length, 1);
  assert.equal((await unknown.run('release', { ...dismiss, keepIfEnded: false })).result?.removed, true);
});

// The rule stays under the computer's old name, so there is where the look has to be.
const rename = to => state => { state.dnsName = to; };
const closings = { cleared: state => { state.config = {}; }, 'made private': ({ config }) => { delete config.AllowFunnel; }, 'taken by another program': foreignRule(8443, 'http://127.0.0.1:9') };
for (const [how, closing] of Object.entries(closings)) test(`who closed it: an app with an approval of its own is told that the address was closed, also when the computer has another name: ${how}`, async t => {
  const orders = {
    'renamed, then closed': async w => { w.edit(rename(secondName)); w.edit(closing); },
    'closed, then renamed': async w => { w.edit(closing); w.edit(rename(secondName)); },
    'renamed, seen by a start, then closed': async w => { w.edit(rename(secondName)); assert.equal((await again(w)).error?.code, 'address_changed'); w.edit(closing); },
    'renamed, seen by a start, renamed back, then closed': async w => { w.edit(rename(secondName)); await again(w); w.edit(rename(dnsName)); w.edit(closing); },
    'closed, renamed, seen by a start': async w => { w.edit(closing); w.edit(rename(secondName)); assert.equal((await again(w)).error?.code, 'address_changed'); },
  };
  await Promise.all(Object.entries(orders).map(async ([label, order]) => {
    const w = await world(t);
    await w.ensure(at8443);
    await order(w);
    for (let round = 0; round < 2; round++) {
      const told = await w.run('release', { routeId: 'coordinator', keepIfEnded: true });
      assert.equal(told.error?.reason, 'ended-outside', `${label}: ${JSON.stringify(told)}`);
    }
    assert.equal(forwardTarget(w.state.config, dnsName, 8443) === `http://${w.target}`, false, `${label}: nothing of ours is left`);
    assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.removed, true, label);
  }));
});

test('who closed it: a computer with another name is not a question: a standing address is removed, and one that Gozar paused stays paused', async t => {
  const standing = await world(t);
  await standing.ensure(at8443);
  standing.edit(rename(secondName));
  assert.equal((await again(standing)).error?.code, 'address_changed');
  assert.equal((await standing.run('release', { routeId: 'coordinator', keepIfEnded: true })).result?.providerRemoved, true);
  assert.deepEqual(standing.state.config, {});
  for (const back of [true, false]) {
    const w = await world(t);
    await w.ensure(at8443); await suspend(w);
    w.edit(rename(secondName));
    assert.equal((await again(w)).error?.code, 'address_changed');
    assert.equal((await w.run('status', {})).result.routes[0].state, 'address_changed');
    assert.equal((await w.record()).state, 'suspended', 'the record still says that Gozar took the rule down');
    if (back) { w.edit(rename(dnsName)); assert.equal((await again(w)).result?.route.state, 'usable', 'the old name is back, and so is the address'); }
    else assert.equal((await w.run('release', { routeId: 'coordinator', keepIfEnded: true })).result?.removed, true, 'nobody closed it');
  }
});

// A walk by a fixed seed: starts, pauses, presses, closings, renames and account switches in any order, with kills, lost replies,
// refusals, closings, renames and switches in the middle of a call. The ledger knows what the person did and what stands, and nothing of Gozar. Two kinds of app: one that
// calls ensureRoute on every start, and one that keeps an approval of its own and makes a new route on every start, as `forward` does.
// GOZAR_WALK_SEED and GOZAR_WALK_WORLDS walk elsewhere and longer.
for (const kind of ['direct', 'own approval']) test(`who closed it: a walk through starts, closings, kills and renames never opens an address against the person, and asks nobody without a reason: ${kind}`, async t => {
  const seed = Number(process.env.GOZAR_WALK_SEED ?? 1), worlds = Number(process.env.GOZAR_WALK_WORLDS ?? 2), lanes = 6, steps = 20;
  const stats = { starts: 0, closings: 0, inside: 0, renames: 0, switches: 0, asked: 0 };
  let failed = null;
  const lane = async id => {
    let n = seed * 1000 + id;
    const random = () => (n = (n * 1103515245 + 12345) % 2147483648) / 2147483648, pick = list => list[Math.floor(random() * list.length)];
    for (let round = 0; round < worlds && !failed; round++) {
      const w = await world(t), s = w.state, log = [], route = { routeId: 'coordinator' };
      // Each account has its own two names, so a rule that landed in the wrong account serves nobody there.
      const names = { a1b2: [dnsName, secondName], c3d4: ['node.other.test', 'second.other.test'] };
      const open = () => names[s.account].some(name => forwardTarget(s.config, name, 8443, { publicVantage: true }) === `http://${w.target}`);
      // doubt: one question more is allowed after a kill, after an unknown outcome, and after an approval that ensureRoute didn't take
      // (it was given before Gozar had seen that the address was closed, or the opening failed)
      let closed = false, doubt = false, yes = false;
      const close = state => {
        if (!open()) return;
        const how = pick(['cleared', 'made private', 'taken']);
        if (how === 'taken') { state.config = {}; (closings['taken by another program'])(state); } else closings[how](state);
        closed = true; stats.closings++; log.push(`  [closed: ${how}]`);
      };
      const turn = state => { state.dnsName = names[state.account].find(name => name !== state.dnsName); stats.renames++; log.push(`  [renamed: ${state.dnsName}]`); };
      const swap = state => {
        const left = JSON.stringify(state.config);
        switchAccount(state, state.account === 'a1b2' ? 'c3d4' : 'a1b2', state.shelf ? undefined : names.c3d4[0]);
        // Tailscale's ETag is a hash of the rules: the same rules have the same one in both accounts.
        if (JSON.stringify(state.config) === left) state.etag--;
        stats.switches++; log.push(`  [account: ${state.account}]`); };
      const known = () => w.record().catch(() => null);
      // forward's way: whatever it held is released first, and it opens only while its own approval holds.
      const reopen = async pressed => {
        if (await known()) {
          const told = await w.run('release', { ...route, keepIfEnded: true });
          if (told.error?.reason === 'ended-outside') {
            if (random() < 0.2) return { told: true, crashed: 'before the approval ended' };
            yes = false;
            const left = await w.run('release', route);
            if (left.result?.removed !== true) return left;
            if (!pressed) return { told: true };
          } else if (told.result?.removed !== true) return told;
        }
        if (pressed) { yes = true; closed = false; }
        return yes ? w.ensure().catch(error => ({ error: { code: error.code } })) : { asks: true };
      };
      const press = async () => {
        if (kind !== 'direct') return reopen(true);
        let record = await known();
        if (record && (['address_changed', 'releasing'].includes(record.state) || record.intent.dnsName !== s.dnsName)) { await w.run('release', route); record = await known(); }
        const m = await w.mint(record ? { origin: record.origin ?? record.intent.origin } : {}).catch(error => ({ error }));
        if (m.error) return { error: { code: m.error.code, message: m.error.message } };
        closed = false;
        return w.run('ensure', { ...m.query, approval: m.approval, reconsent: true });
      };
      await press();
      for (let step = 0; step < steps && !failed; step++) {
        const doing = pick(['start', 'start', 'start', 'pause', 'close', 'rename', 'switch', 'press', 'tidy']);
        const fault = ['close', 'rename', 'switch', 'tidy'].includes(doing) ? 'none'
          : pick(['none', 'none', 'kill before', 'kill after', 'close at a write', 'close after a write', 'close after a look', 'close after a look', 'rename at a write', 'rename after a write', 'rename after a look', 'switch at a write', 'switch after a write', 'switch after a look', 'refuse', 'lost reply', 'gone']);
        if (fault === 'kill before') s.crash = 'before-apply';
        if (fault === 'kill after') s.crash = 'after-apply';
        const act = fault.startsWith('close') ? close : fault.startsWith('switch') ? swap : turn;
        if (fault.endsWith('at a write')) s.beforePost = act;
        if (fault.endsWith('after a write')) s.afterPost = act;
        if (fault.endsWith('after a look')) s.afterGet = { left: 1 + Math.floor(random() * 5), run: act };
        if (fault === 'refuse') s.refusePost = pick([{ status: 403, body: 'no' }, { status: 500, body: '{"error":"updating config: netMap is nil"}' }]);
        if (fault === 'lost reply') s.dropReply = true;
        if (fault === 'gone') s.beforePost = state => { state.failure = 'denied'; };
        const before = closed, swaps = stats.switches;
        let reply = {};
        if (doing === 'close') w.edit(close);
        else if (doing === 'rename') w.edit(turn);
        else if (doing === 'switch') w.edit(swap);
        else if (doing === 'tidy') w.edit(state => { if (!open()) state.config = {}; });
        else if (doing === 'press') reply = await press();
        else if (doing === 'pause') reply = await suspend(w);
        else reply = kind === 'direct' ? await w.run('ensure', w.request) : await reopen(false);
        if ((fault.startsWith('kill') && s.crash === null) || (fault === 'refuse' && s.refusePost === null) || (fault === 'lost reply' && !s.dropReply) || (fault === 'gone' && s.failure)) doubt = true;
        // Switched at a write: nobody can tell in which account it landed.
        if (/^switch (at|after) a write$/.test(fault) && stats.switches > swaps) doubt = true;
        Object.assign(s, { crash: null, beforePost: null, afterPost: null, afterGet: null, refusePost: null, dropReply: false, failure: null });
        const asked = reply.told === true || reply.error?.reason === 'ended-outside';
        log.push(`${doing}, ${fault} -> ${reply.result?.route?.state ?? JSON.stringify(reply.error?.code ?? reply)}, record ${(await known())?.state}, open ${open()}, closed ${closed}`);
        const story = `seed ${seed}, lane ${id}, world ${round}\n${log.join('\n')}`;
        if (closed && !before && doing !== 'close') stats.inside++;
        if (doing === 'start') {
          stats.starts++;
          if (asked) stats.asked++;
          assert.ok(!asked || closed || doubt, `asked without a reason: ${story}`);
        }
        assert.ok(!(closed && open()), `opened against the person: ${story}`);
        if (reply.result?.route?.state === 'usable') doubt = false;
        else if (doing === 'press' && kind === 'direct') doubt = true;
      }
    }
  };
  // Every lane ends before the test does, also when one of them fails.
  await Promise.all(Array.from({ length: lanes }, (_, index) => lane(index + 1).catch(error => { failed ??= error; })));
  if (failed) throw failed;
  t.diagnostic(JSON.stringify(stats));
  for (const [what, count] of Object.entries(stats)) assert.ok(count >= 1, `the walk gets to ${what}: ${JSON.stringify(stats)}`);
});

test('who closed it: adoption says who closed the address before it', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  w.edit(state => { state.config = {}; });
  assert.equal((await again(w)).error?.reason, 'ended-outside');
  assert.equal((await w.adopt()).error?.reason, 'ended-outside');
  await w.run('stop', { routeId: 'coordinator' });
  const stopped = await w.adopt();
  assert.equal(stopped.error?.code, 'stopped_by_user');
  assert.equal(stopped.error.reason, undefined);
});

test('who closed it: the note of a route that is gone stops nothing', async t => {
  const w = await world(t);
  await w.ensure(at8443);
  clearProvider(w);
  assert.equal((await again(w)).error?.code, 'stopped_by_user');
  await rm(await recordPath(w));
  assert.equal((await again(w)).error?.code, 'consent_required');
  assert.equal((await w.ensure(at8443)).result?.route.state, 'usable');
  assert.equal(await reasonOf(w), undefined);
});

// An adopt-only slot: the private Serve adapter can take over an app's existing rule on its legacy port 9443 with no
// teardown, so an upgrade keeps that address. Gozar never writes a rule there.
test('32. an exact private rule on the adopt-only port 9443 is adopted with no write; Gozar never creates or restores a rule there, and release removes it', async t => {
  const w = await world(t, { funnelPorts: [] });
  const legacy = `https://${dnsName}:9443`;
  const private_ = { adapterId: 'tailscale-private' };
  // Never created: with 443, 8443 and 10000 held by other programs, a new route is refused and 9443 stays empty.
  w.edit(state => { for (const port of [443, 8443, 10000]) foreignRule(port, 'http://127.0.0.1:9')(state); });
  assert.equal((await w.ensure({}, private_)).error.code, 'port_occupied');
  // A create pinned to the legacy origin is refused as an address Gozar cannot create.
  assert.equal((await w.ensure({ origin: legacy }, private_)).error.code, 'address_changed');
  assert.equal(w.state.config.Web[`${dnsName}:9443`], undefined);
  assert.deepEqual(w.writes(), []);
  // The app's own tailnet-only rule on 9443 is adopted exactly, with no provider write.
  w.edit(state => { state.config = {}; foreignRule(9443, `http://${w.target}`)(state); });
  const adopted = await w.adopt({ origin: legacy }, private_);
  assert.equal(adopted.error, undefined, JSON.stringify(adopted));
  assert.equal(adopted.result.route.state, 'usable');
  assert.equal(adopted.result.route.origin, legacy);
  assert.equal(adopted.result.route.adapterId, 'tailscale-private');
  assert.deepEqual(w.writes(), []);
  assert.equal((await w.run('ensure', w.request)).result.route.origin, legacy, 'a restart resumes at the legacy origin');
  // Lost: the rule is gone. Gozar does not write a new one on 9443.
  w.edit(state => { state.config = {}; });
  assert.equal((await w.run('ensure', w.request)).error.code, 'address_changed');
  assert.deepEqual(w.state.config, {});
  assert.deepEqual(w.writes(), []);
  // Back again (the app restored it): release removes exactly that rule.
  w.edit(state => { foreignRule(9443, `http://${w.target}`)(state); });
  const released = await w.run('release', { routeId: 'coordinator' });
  assert.equal(released.result?.providerRemoved, true, JSON.stringify(released));
  assert.equal(w.state.config.Web?.[`${dnsName}:9443`], undefined);
});

test('33. an adopted rule on the adopt-only port 9443 that another program changes is never rewritten or removed', async t => {
  const w = await world(t, { funnelPorts: [] });
  const legacy = `https://${dnsName}:9443`;
  w.edit(foreignRule(9443, `http://${w.target}`));
  const adopted = await w.adopt({ origin: legacy }, { adapterId: 'tailscale-private' });
  assert.equal(adopted.result?.route.origin, legacy, JSON.stringify(adopted));
  // Another program points the rule at its own listener.
  w.edit(({ config }) => { config.Web[`${dnsName}:9443`] = listener('http://127.0.0.1:9005'); });
  const changed = structuredClone(w.state.config);
  const resumed = await w.run('ensure', w.request);
  assert.equal(resumed.error?.code, 'uncertain', JSON.stringify(resumed));
  assert.deepEqual(w.state.config, changed, 'the changed rule is not rewritten');
  const released = await w.run('release', { routeId: 'coordinator' });
  assert.equal(released.result?.removed, false, JSON.stringify(released));
  assert.equal(released.result.cleanupDebt.reason, 'rule-changed');
  assert.deepEqual(w.state.config, changed, 'nor removed');
  assert.deepEqual(w.writes(), []);
});

const suspend = w => w.run('suspend', { routeId: 'coordinator' });
const clearProvider = w => w.edit(state => { state.config = {}; });

test('34. S1 suspend deletes only its exact receipt with CAS; foreign edits and changed identity survive', async t => {
  for (const scenario of ['exact', 'changed', 'identity', 'race', 'identity-race']) {
    const w = await world(t);
    await w.ensure();
    if (scenario === 'changed') w.edit(foreignRule(8443, 'http://127.0.0.1:9'));
    if (scenario === 'identity') w.edit(state => { state.dnsName = 'other.tailnet.test'; });
    if (scenario === 'race') w.state.beforePost = foreignRule(8443, 'http://127.0.0.1:9');
    if (scenario === 'identity-race') w.state.beforePost = state => { state.dnsName = 'other.tailnet.test'; };
    const before = structuredClone(w.state.config), writes = w.writes().length;
    const reply = await suspend(w);
    if (scenario === 'exact') {
      assert.equal(reply.result?.route.state, 'suspended', JSON.stringify(reply));
      assert.equal(w.state.config.Web?.[`${dnsName}:8443`], undefined);
      assert.equal(w.writes().length, writes + 1);
    } else if (scenario === 'changed' || scenario === 'race') {
      // Another program has the address: nothing of ours is left to close, and it opens again only with a new approval.
      assert.equal(reply.result?.route.state, 'suspended', JSON.stringify(reply));
      assert.equal(await reasonOf(w), 'ended-outside');
      if (scenario === 'changed') assert.deepEqual(w.state.config, before);
      assert.deepEqual(w.state.config.Web[`${dnsName}:8443`], listener('http://127.0.0.1:9'));
      assert.equal(w.writes().length, writes);
    } else {
      assert.equal(reply.error?.code, 'address_changed', JSON.stringify(reply));
      if (scenario === 'identity-race') assert.deepEqual((await w.record()).cleanupDebt, { reason: 'address_changed', port: 8443 });
      assert.equal(w.writes().length, writes);
      assert.deepEqual(w.state.config, before);
    }
    assert.deepEqual(await w.cliCalls(), []);
  }
});

test('a refused pause withdraws publication without allowing resume to remove the rule', async t => {
  const w = await world(t);
  await w.ensure(at8443, { adapterId: 'tailscale-private' });
  const original = structuredClone(w.state.config);
  w.state.beforePost = foreignRule(8443, 'http://127.0.0.1:9');
  const writes = w.writes().length;
  const refused = await suspend(w);
  assert.equal(refused.error?.code, 'uncertain');
  assert.match(refused.error?.message ?? '', /no longer shown as available/i);
  assert.equal((await w.record()).state, 'suspending');
  assert.equal((await w.record()).cleanupDebt?.reason, 'rule-changed');
  assert.equal(w.writes().length, writes, 'the raced pause never wrote');

  // While another rule stands there, resume changes nothing.
  const foreign = structuredClone(w.state.config);
  assert.equal((await w.run('ensure', { ...w.request, ...at8443 })).error?.code, 'uncertain');
  assert.deepEqual(w.state.config, foreign);
  // The original rule can become observable again before a later resume. Then the route goes on, without a write.
  w.edit(state => { state.config = structuredClone(original); });
  const resume = await w.run('ensure', { ...w.request, ...at8443 });
  assert.equal(resume.result?.route.state, 'usable', JSON.stringify(resume));
  assert.equal(resume.result.route.cleanupDebt, null);
  assert.deepEqual(w.state.config, original);
  assert.equal(w.writes().length, writes, 'resume may not perform the refused pause');
});

test('a failed look after a pause is repeated once: the removal is then known to be ours', async t => {
  const w = await world(t);
  await w.ensure();
  w.state.failReadback = 1;
  assert.equal((await suspend(w)).result?.route.state, 'suspended');
  assert.equal(await reasonOf(w), undefined);
  assert.equal((await w.run('ensure', w.request)).result?.route.state, 'usable');
});

test('a pause that nobody could look at afterwards keeps uncertainty; resume brings a private address back and asks for a public one', async t => {
  for (const { adapterId, funnel } of kinds) {
    const w = await world(t);
    const created = await w.ensure(at8443, { adapterId });
    w.state.failReadback = 2;
    const writes = w.writes().length;
    const failed = await suspend(w);
    assert.equal(failed.error?.code, 'uncertain');
    assert.match(failed.error?.message ?? '', /couldn't verify the provider outcome/i);
    assert.equal((await w.record()).state, 'suspending');
    assert.equal((await w.record()).cleanupDebt?.reason, 'pause-outcome-unconfirmed');
    assert.equal(w.writes().length, writes + 1, 'the provider applied the removal');
    const resume = await w.run('ensure', { ...w.request, ...at8443 });
    if (funnel) {
      assert.equal(resume.error?.reason, 'ended-outside', JSON.stringify(resume));
      assert.equal(w.writes().length, writes + 1);
    } else {
      assert.equal(resume.result?.route.state, 'usable', JSON.stringify(resume));
      assert.equal(resume.result.route.origin, created.result.route.origin);
      assert.equal(w.writes().length, writes + 2);
    }
  }
});

test('a pause whose removal never reached the provider: resume goes on with the standing rule and writes nothing', async t => {
  const w = await world(t);
  await w.ensure();
  const original = structuredClone(w.state.config);
  w.state.failReadback = 2;
  assert.equal((await suspend(w)).error?.code, 'uncertain');
  w.edit(state => { state.config = structuredClone(original); });
  const writes = w.writes().length;
  const resume = await w.run('ensure', w.request);
  assert.equal(resume.result?.route.state, 'usable', JSON.stringify(resume));
  assert.equal(w.writes().length, writes);
});

test('uncertain is not final for a private route: it goes on when its own rule stands again, and is restored when the other rule is gone', async t => {
  for (const found of ['ensure', 'race in a pause']) for (const next of ['ensure', 'suspend']) for (const later of ['own rule again', 'port free']) {
    const w = await world(t);
    await w.ensure(at8443, { adapterId: 'tailscale-private' });
    const original = structuredClone(w.state.config);
    if (found === 'ensure') w.edit(foreignRule(8443, 'http://127.0.0.1:9')); else w.state.beforePost = foreignRule(8443, 'http://127.0.0.1:9');
    assert.equal((found === 'ensure' ? await again(w) : await suspend(w)).error?.code, 'uncertain');
    const foreign = structuredClone(w.state.config);
    assert.equal((await again(w)).error?.code, 'uncertain');
    assert.equal((await suspend(w)).error?.code, 'uncertain');
    assert.deepEqual(w.state.config, foreign);
    w.edit(state => { state.config = later === 'port free' ? {} : structuredClone(original); });
    const reply = next === 'ensure' ? await again(w) : await suspend(w);
    assert.equal(reply.result?.route.state, next === 'ensure' ? 'usable' : 'suspended', `${found} ${next} ${later} ${JSON.stringify(reply)}`);
    assert.deepEqual(w.state.config, next === 'ensure' ? original : {});
    assert.equal((await w.record()).cleanupDebt, null);
  }
});

test('35. S2 a suspended route keeps its pin, intent, consent and slot reservation', async t => {
  const w = await world(t, { funnelPorts: [8443, 10000] });
  await w.ensure();
  const before = await w.record();
  assert.equal((await suspend(w)).result?.route.state, 'suspended');
  const after = await w.record();
  assert.deepEqual(after, { ...before, state: 'suspended', receipt: null });
  const other = await w.ensure({ target: '127.0.0.1:9', usage: { kind: 'durable', routeId: 'other-app' } });
  assert.equal(other.result?.route.allocatedOrigin, `https://${dnsName}:10000`, JSON.stringify(other));
  assert.equal(w.state.config.Web?.[`${dnsName}:8443`], undefined);
  const holders = await portHolders({ home: w.home, providerResource: after.providerResource, ports: [8443] });
  assert.equal(holders[0]?.routeId, 'coordinator');
});

test('36. S3 resume without approval verifies only the pin and refuses foreign rules, identity and digest drift', async t => {
  for (const scenario of ['resume', 'foreign', 'identity', 'digest']) {
    const w = await world(t, { funnelPorts: [8443, 10000] });
    await w.ensure();
    await suspend(w);
    if (scenario === 'foreign') w.edit(foreignRule(8443, 'http://127.0.0.1:9'));
    if (scenario === 'identity') w.edit(state => { state.dnsName = 'other.tailnet.test'; });
    if (scenario === 'digest') {
      const record = await w.record();
      await writeFile(join(w.home, 'routes', (await w.records())[0]), JSON.stringify({ ...record, planDigest: 'sha256:changed' }));
    }
    const writes = w.writes().length, config = structuredClone(w.state.config);
    const reply = await w.run('ensure', w.request);
    if (scenario === 'resume') {
      assert.equal(reply.result?.route.state, 'usable', JSON.stringify(reply));
      assert.equal(reply.result.route.origin, w.origin);
      assert.equal(reply.result.route.verification.status, 'verified');
      assert.equal(w.writes().length, writes + 1);
      assert.equal(w.state.config.Web?.[`${dnsName}:10000`], undefined);
      await suspend(w);
      const file = join(w.home, 'query.json');
      await writeFile(file, JSON.stringify(w.request));
      const resumed = await w.gozar('ensure', '--query-file', file, '--json');
      assert.equal(resumed.code, 3, resumed.stdout);
      assert.equal(resumed.json.error.code,'consent_required','the public factory cannot resume an old record without a scoped 0.4 approval');
      assert.equal(w.writes().length,writes+2,'the public refusal causes no further provider write after the private resume and suspend');
    } else {
      assert.equal(reply.error?.code, { foreign: 'port_occupied', identity: 'address_changed', digest: 'adapter_changed' }[scenario], JSON.stringify(reply));
      assert.equal(w.writes().length, writes);
      assert.deepEqual(w.state.config, config);
    }
  }
});

test('37. S4 suspend refuses an adopt-only port before any write with address_changed', async t => {
  const w = await world(t, { funnelPorts: [] });
  w.edit(foreignRule(9443, `http://${w.target}`));
  assert.equal((await w.adopt({ origin: `https://${dnsName}:9443` }, { adapterId: 'tailscale-private' })).result?.route.state, 'usable');
  const before = await w.record(), config = structuredClone(w.state.config);
  const reply = await suspend(w);
  assert.equal(reply.error?.code, 'address_changed', JSON.stringify(reply));
  assert.match(reply.error.message, /adopt-only.*cannot restore/);
  assert.deepEqual(w.writes(), []);
  assert.deepEqual(w.state.config, config);
  assert.deepEqual(await w.record(), before);
});

test('38. S5 suspend is idempotent and RouteView and CLI publish nothing', async t => {
  const w = await world(t);
  await w.ensure();
  const handle = { kind: 'durable', id: 'coordinator', generation: 1 };
  const file = join(w.home, 'handle.json');
  await writeFile(file, JSON.stringify(handle));
  const first = await w.gozar('suspend', '--handle-file', file, '--json');
  assert.equal(first.code, 0, first.stdout);
  assertShape('RouteView', first.json);
  assert.equal(first.json.state, 'suspended');
  assert.equal(first.json.published, null);
  assert.equal(first.json.origin, w.origin);
  const writes = w.writes().length, record = await w.record();
  assert.deepEqual((await suspend(w)).result.route, (await suspend(w)).result.route);
  const again = await w.gozar('suspend', '--route', 'coordinator', '--json');
  assert.equal(again.code, 0, again.stdout);
  assert.deepEqual(again.json, first.json);
  assert.equal((await w.run('status')).result.routes[0].state, 'suspended');
  const status = await w.run('apiStatus', { handle });
  assert.equal(status.result?.state, 'suspended', JSON.stringify(status));
  assert.equal(status.result.published, null);
  assert.equal((await w.run('apiSuspend', { handle: { ...handle, generation: 0 } })).error?.code, 'route_conflict');
  assert.equal((await w.run('apiSuspend', { handle: { ...handle, kind: 'session' } })).error?.code, 'unsupported');
  assert.deepEqual(await w.record(), record);
  assert.equal(w.writes().length, writes);
  const missing = await w.gozar('suspend', '--route', 'missing', '--json');
  assert.equal(missing.code, 3);
  assert.equal(missing.json.error.code, 'route_not_found');
  const invalid = await w.gozar('suspend', '--json');
  assert.equal(invalid.code, 1);
  await writeFile(file, JSON.stringify({ ...handle, kind: 'session' }));
  const unsupported = await w.gozar('suspend', '--handle-file', file, '--json');
  assert.equal(unsupported.code, 2);
  assert.equal(unsupported.json.error.code, 'unsupported');
});

test('39. S6 user stop drops a suspended record without provider writes and blocks resume', async t => {
  const w = await world(t);
  await w.ensure();
  await suspend(w);
  w.edit(foreignRule(8443, 'http://127.0.0.1:9'));
  const config = structuredClone(w.state.config), writes = w.writes().length;
  const reply = await w.run('stop', { routeId: 'coordinator' });
  assert.equal(reply.result?.stopped, true);
  assert.equal(reply.result.removed, true);
  assert.equal(reply.result.providerRemoved, false);
  assert.deepEqual(await w.records(), []);
  assert.equal((await w.run('ensure', w.request)).error?.code, 'stopped_by_user');
  assert.deepEqual(w.state.config, config);
  assert.equal(w.writes().length, writes);
});

test('40. S7 release drops a suspended record, preserves foreign rules and refuses hand-back', async t => {
  const w = await world(t);
  await w.ensure();
  await suspend(w);
  w.edit(foreignRule(8443, 'http://127.0.0.1:9'));
  const config = structuredClone(w.state.config), writes = w.writes().length;
  assert.equal((await w.run('release', { routeId: 'coordinator', mode: 'hand-back' })).error?.code, 'not_owned');
  const reply = await w.run('release', { routeId: 'coordinator' });
  assert.equal(reply.result?.removed, true, JSON.stringify(reply));
  assert.equal(reply.result.providerRemoved, false);
  assert.deepEqual(await w.records(), []);
  assert.deepEqual(w.state.config, config);
  assert.equal(w.writes().length, writes);
});

test('41. S8 crashes before and after delete retain the receipt until confirmed; a retry finishes, and ensure recovers or asks', async t => {
  for (const { adapterId, funnel } of kinds) for (const crash of ['before-apply', 'after-apply']) for (const next of ['suspend', 'ensure']) {
    const w = await world(t);
    const created = await w.ensure(at8443, { adapterId });
    const receipt = (await w.record()).receipt;
    w.state.crash = crash;
    assert.equal((await suspend(w)).crashed, 'SIGKILL');
    const interrupted = await w.record();
    assert.equal(interrupted.state, 'suspending');
    assert.deepEqual(interrupted.receipt, receipt);
    const reply = next === 'suspend' ? await suspend(w) : await w.run('ensure', { ...w.request, ...at8443 });
    // Gone, and nothing says that it was us: nobody can tell this kill from a person who closed the address.
    if (funnel && crash === 'after-apply' && next === 'ensure') {
      assert.equal(reply.error?.reason, 'ended-outside', JSON.stringify(reply));
      assert.deepEqual(w.state.config, {});
      continue;
    }
    assert.equal(reply.result?.route.state, next === 'suspend' ? 'suspended' : 'usable', JSON.stringify(reply));
    assert.equal(reply.result.route.origin, created.result.route.origin);
    assert.equal((await w.record()).receipt === null, next === 'suspend');
    assert.equal(Boolean(w.state.config.Web?.[`${dnsName}:8443`]), next === 'ensure');
  }
});

test('completed user stop confirms only its exact generation, while a stop alone proves nothing', async t => {
  const w = await world(t);
  const created = await w.ensure();
  assert.equal(created.result.route.state, 'usable');
  await w.gozar('stop', '--route', 'coordinator', '--json');
  const providerState = () => JSON.stringify({ requests: w.state.requests, writes: w.state.writes, config: w.state.config });
  const before = providerState();
  const handle = { kind: 'durable', id: 'coordinator', generation: 1 };
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.equal((await w.run('apiSuspend', { handle })).error?.code, 'stopped_by_user');
    const closed = await w.run('apiClose', { handle, mode: 'remove' });
    assert.equal(closed.result?.cleanup.state, 'confirmed', JSON.stringify(closed));
    assert.equal((await w.run('apiClose', { handle: { ...handle, generation: 2 }, mode: 'remove' })).error?.code, 'route_not_found');
    assert.deepEqual((await w.run('release', { routeId: 'coordinator', mode: 'remove' })).result,
      { schemaVersion: 1, routeId: 'coordinator', removed: false, providerRemoved: false, cleanupDebt: null });
    assert.equal((await w.run('ensure', w.request)).error?.code, 'stopped_by_user');
    for (const mode of ['hand-back', 'dismiss'])
      assert.equal((await w.run('release', { routeId: 'coordinator', mode })).error?.code, 'stopped_by_user');
    for (const mode of ['hand-back', 'dismiss', 'suspend'])
      assert.equal((await w.run('apiClose', { handle, mode })).error?.code, 'invalid_input');
  }
  assert.equal(providerState(), before);
  const missing = { ...handle, id: 'never-created' };
  assert.equal((await w.run('apiSuspend', { handle: missing })).error?.code, 'route_not_found');
  await w.gozar('stop', '--route', missing.id);
  assert.equal((await w.run('apiClose', { handle: missing, mode: 'remove' })).error?.code, 'route_not_found');
  const fresh = await w.mint();
  assert.equal((await w.run('ensure', { ...fresh.query, approval: fresh.approval, reconsent: true })).result?.route.state, 'usable');
  await w.run('release', { routeId: 'coordinator' });
  assert.equal((await w.run('apiSuspend', { handle })).error?.code, 'route_not_found');
  assert.equal((await w.run('apiClose', { handle, mode: 'remove' })).error?.code, 'route_not_found');
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result?.removed, false);
});

test('interrupted user stop removal uses compare-and-set and preserves foreign rule debt', async t => {
  for (const operation of ['apiClose', 'release']) for (const foreign of [false, true]) {
    const w = await world(t);
    await w.ensure();
    w.state.crash = 'before-apply';
    assert.equal((await w.gozar('stop', '--route', 'coordinator')).signal, 'SIGKILL');
    assert.equal((await w.records()).length, 1);
    const reads = w.state.requests.length, writes = w.writes().length;
    const handle = { kind: 'durable', id: 'coordinator', generation: 1 };
    for (const mode of ['hand-back', 'dismiss'])
      assert.equal((await w.run('release', { routeId: 'coordinator', mode })).error?.code, 'stopped_by_user');
    assert.equal((await w.run('apiSuspend', { handle })).error?.code, 'stopped_by_user');
    assert.equal(w.state.requests.length, reads);
    assert.equal(w.writes().length, writes);
    if (foreign) w.edit(foreignRule(8443, 'http://127.0.0.1:9'));
    const config = structuredClone(w.state.config);
    const reply = await w.run(operation, { handle, routeId: 'coordinator', mode: 'remove' });
    assert.equal(reply.error, undefined, JSON.stringify(reply));
    if (operation === 'apiClose') {
      assert.equal(reply.result.state, foreign ? 'uncertain' : 'released');
      const {nextAction,...cleanup}=reply.result.cleanup;
      assert.deepEqual(cleanup, foreign ? { state: 'unconfirmed', message: 'rule-changed' } : { state: 'confirmed' });
      if(foreign)assert.equal(nextAction.kind,'instructions');else assert.equal(nextAction,null);
      assertShape('RouteView', reply.result);
    } else {
      assert.deepEqual(reply.result, { schemaVersion: 1, routeId: 'coordinator', removed: !foreign,
        providerRemoved: !foreign, cleanupDebt: foreign ? { reason: 'rule-changed', port: 8443 } : null });
    }
    assert.equal(w.writes().length, writes + (foreign ? 0 : 1));
    if (foreign) assert.deepEqual(w.state.config, config);
    else assert.equal(forwardTarget(w.state.config, dnsName, 8443), null);
    assert.equal((await w.records()).length, foreign ? 1 : 0);
    assert.equal((await w.run('ensure', w.request)).error?.code, 'stopped_by_user');
  }
});

test('adoption transfers removal ownership: release deletes the existing rule', async t => {
  const w = await world(t);
  w.edit(state => { foreignRule(8443, `http://${w.target}`)(state); state.config.AllowFunnel = { [`${dnsName}:8443`]: true }; });
  assert.equal((await w.adopt()).result.route.provenance, 'adopted');
  assert.equal(w.writes().length, 0);
  assert.equal((await w.run('release', { routeId: 'coordinator' })).result.providerRemoved, true);
  assert.equal(forwardTarget(w.state.config, dnsName, 8443), null);
});

test('a close interrupted after provider removal recovers from the releasing record, then from its receipt', async t => {
  const w = await world(t);
  const { route } = (await w.ensure()).result;
  const handle = { kind: 'durable', id: route.routeId, generation: route.generation };
  const remove = () => w.run('apiClose', { handle, mode: 'remove' });
  w.state.crash = 'after-apply';
  assert.equal((await remove()).crashed, 'SIGKILL');
  assert.equal((await w.record()).state, 'releasing');
  assert.equal((await remove()).result.cleanup.state, 'confirmed');
  assert.equal((await remove()).result?.cleanup.state, 'confirmed');
  assert.equal(w.writes().length, 2);
});
