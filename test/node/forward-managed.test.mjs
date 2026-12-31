// The managed route behind `forward.start` (packages/gozar-node/forward.mjs): its snapshot, its persisted steps and
// their resumption across a restart, approval reasons, owner passthrough and adoption. Real-SDK cases use the shipped
// testing fakes through the configured route API; stand-in cases script the SDK's answers to reach states the fakes
// cannot (a setup that reports complete while it still offers a step, an expiring proof, a locked secret store).
import { OTHER_ACCOUNT_REMOVAL } from '../../packages/gozar-node/error-normalizer.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServiceVerifier } from '@tnunamak/gozar/service';
import { constants as fsConstants } from 'node:fs';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fakeRegistry, fakeReadContext, createRouteApi as createTestingRouteApi } from '../../packages/gozar-node/testing.mjs';
import { createRouteApi } from '../../packages/gozar-node/route-api.mjs';
import { stopController } from '../../packages/gozar-node/controller-start.mjs';
import { openForwardState } from '../../packages/gozar-node/forward-state.mjs';
import { acquireProcessLock } from '../../packages/gozar-node/process-lock.mjs';
import { processIdentity } from '../../packages/gozar-node/process-identity.mjs';
import { createForward, exposureOf, ManagedRun, mayTreatAsLocal, readExposure, sendRefusal } from '../../packages/gozar-node/forward.mjs';
import { createGozar } from '../../packages/gozar-node/api.mjs';
import { consentReview } from '../../packages/gozar-node/consent-facts.mjs';
import { verification } from '../../packages/gozar-node/service-state.mjs';
import { steppedRegistry, candidate, setupAction, routeView } from './forward-managed-fixture.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, ms = 8000, step = 20) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) return null; await sleep(step); }
}

async function scratch(t) {
  await mkdir(join(homedir(), '.tmp'), { recursive: true });
  const home = await mkdtemp(join(homedir(), '.tmp', 'gozar-managed-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return home;
}

async function loopbackApp(t, verify) {
  const app = http.createServer((req, res) => { if (!verify?.(req, res)) res.end('fixture-app'); });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { app.closeAllConnections?.(); app.close(resolve); }));
  return app.address().port;
}

async function killAndWait(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
  }
}

/** A real configured route API over a stepped-setup durable fake, under one scratch home. */
async function steppedWorld(t, { id = 'fw-stepped', acts } = {}) {
  const home = await scratch(t);
  const registry = await steppedRegistry({ id, dir: join(home, 'registry'), acts });
  const port = await loopbackApp(t);
  const previous = process.env.GOZAR_HOME;
  process.env.GOZAR_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.GOZAR_HOME; else process.env.GOZAR_HOME = previous; });
  const api = () => createTestingRouteApi({ manifest: registry.manifest, root: registry.root, readContext: fakeReadContext({ home }) });
  return { home, port, id, registry, api };
}

/** A child process that runs the 0.5 forward until it parks on the second setup step, then waits to be killed. */
function parkedChild(t, w, { start = false } = {}) {
  const source = `
import { createRouteApi, fakeReadContext } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'packages/gozar-node/testing.mjs')).href)};
import { createForward } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'packages/gozar-node/forward.mjs')).href)};
const api = createRouteApi({ manifest: ${JSON.stringify(w.registry.manifest)}, root: ${JSON.stringify(w.registry.root)}, readContext: fakeReadContext({ home: ${JSON.stringify(w.home)} }) });
const forward = createForward(api, { home: ${JSON.stringify(w.home)} });
let route = await forward({ app: 'faravan', port: ${w.port} });
if (route.needsAction?.step !== 'stepped-entry') throw new Error('first step ' + JSON.stringify(route.needsAction));
route = await route.resume({ approve: true });
process.stdout.write('PARKED ' + route.needsAction?.step + '\\n');
await new Promise(() => {});
`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source],
    { cwd: repoRoot, env: { ...process.env, GOZAR_HOME: w.home }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => killAndWait(child));
  let out = '', err = '';
  child.stdout.on('data', b => { out += String(b); });
  child.stderr.on('data', b => { err += String(b); });
  return { child, parked: () => waitFor(() => out.includes('PARKED') ? out.trim() : null, 30000, 50), err: () => err };
}

// --- The premise: a setup operation survives its manager and continues from a fresh process ----------------

test('a setup operation started by one manager is read back and continued by a fresh API after that manager dies', async t => {
  const w = await steppedWorld(t);
  const child = parkedChild(t, w);
  assert.equal(await child.parked(), 'PARKED stepped-confirm', `the child parked on the second step: ${child.err()}`);
  await killAndWait(child.child);
  assert.deepEqual(await w.registry.executed(), ['stepped-entry'], 'exactly the first step ran');
  const record = await openForwardState({ home: w.home, app: 'faravan' }).read();
  assert.ok(record.run.setup?.operationId, 'the dead manager left its setup reference');
  const api = w.api();
  const ref = { home: w.home, owner: 'forward:faravan', providerId: w.id, operationId: record.run.setup.operationId };
  const view = await api.readSetupOperation(ref);
  assert.equal(view.state, 'authorization-required');
  assert.equal(view.nextAction.id, 'stepped-confirm', 'the next step is offered again from the persisted operation');
  const done = await api.runSetupAction({ ...ref, expectedConfigurationRevision: view.scope.configurationRevision,
    actionId: view.nextAction.id, expectedSetupRevision: view.revision,
    approval: { kind: 'setup', consentFactsDigest: view.nextAction.consent.consentFactsDigest,
      digest: view.nextAction.digest, disclosureRevision: view.nextAction.disclosure.revision } });
  assert.equal(done.state, 'complete');
  assert.deepEqual(await w.registry.executed(), ['stepped-entry', 'stepped-confirm'], 'each step ran once');
});

// --- The scripted stand-in -----------------------------------------------------------------------------------

const FAST = { attempts: 2, baseMs: 5, capMs: 20 };
const iso = ms => new Date(ms).toISOString();

/**
 * One app scope over a scripted route API. The clock is the test's: `w.clock.at` moves wall time for the
 * manager (snapshot validity, token expiry), never real timers. The watch never yields, so only the manager's
 * own fresh checks observe the route.
 */
async function scripted(t, { url = 'https://one.fixture.example', validMs = 3_600_000, reconnect = FAST, kind = 'session', options = {} } = {}) {
  const home = await scratch(t);
  const port = await loopbackApp(t);
  const clock = { at: Date.now() };
  const w = { url, validMs, vantage: 'public', registryId: 'reg-test', disclosureRevision: 'disc-1', serial: 0,
    routes: new Map(), calls: [], offer: null, setup: null, secretStore: 'open', statusScript: null, clock };
  const call = (name, request) => { w.calls.push([name, structuredClone(request)]); };
  const viewOf = (handle, route) => routeView({ handle, url: route.url, target: route.target, consentFactsDigest: route.digest,
    operationId: route.operationId, validUntil: iso(clock.at + w.validMs), vantage: w.vantage, expiresAt: w.expiresAt });
  w.api = {
    async catalogRoutes(query) {
      call('catalogRoutes', query);
      // A test may list its own rows (several providers): each row is built for the query's target.
      if (w.rows) return { candidates: w.rows(query).filter(row => !query.providerId || row.providerId === query.providerId) };
      if (query.usage.kind !== kind) return { candidates: [] };
      const row = candidate({ kind, registryId: w.registryId, disclosureRevision: w.disclosureRevision, token: `tok-${++w.serial}`,
        target: query.target, expiresAt: iso(clock.at + 3_600_000), action: w.offer });
      return { candidates: [row] };
    },
    async expose(request) {
      call('expose', request);
      const handle = { kind, id: `r-${++w.serial}`, generation: 1 };
      const route = { url: w.urlFor?.(request) ?? w.url, target: request.target, digest: request.approval.consentFactsDigest,
        operationId: request.operationId, providerId: request.providerId };
      w.routes.set(handle.id, route);
      return viewOf(handle, route);
    },
    async ensureRoute(request) { return w.api.expose(request); },
    async routeStatus(request) {
      call('routeStatus', request);
      if (w.statusScript) { const scripted = await w.statusScript(request); if (scripted) return scripted; }
      const route = w.routes.get(request.handle.id);
      if (!route) throw Object.assign(new Error('gone'), { code: 'route_not_found' });
      return viewOf(request.handle, route);
    },
    async closeRoute(request) { call('closeRoute', request); w.routes.delete(request.handle.id); return { cleanup: { state: 'confirmed' }, handle: request.handle }; },
    async listRoutes() { return { routes: [] }; },
    async *watchRoutes(request) { await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true })); },
    async runSetupAction(request) { call('runSetupAction', request); return w.setup.run(request); },
    async readSetupOperation(request) { call('readSetupOperation', request); return w.setup.read(request); },
    async cancelSetupOperation(request) { call('cancelSetupOperation', request); return { state: 'cancelled', revision: 0, nextAction: null }; },
    async storeSecret(request) {
      call('storeSecret', { ...request, bytes: '<bytes>' });
      if (w.secretStore !== 'open') throw Object.assign(new Error('The secret store is locked'), { code: 'secret_backend_locked' });
      return { handle: `sec_${'5'.repeat(32)}` };
    },
  };
  const engine = () => createForward(w.api, { home, now: () => clock.at, reconnect, ...options });
  return { home, port, w, clock, engine, start: request => engine().start({ app: 'faravan', port, ...request }),
    state: () => openForwardState({ home, app: 'faravan' }).read(), count: name => w.calls.filter(([n]) => n === name).length };
}

/** Every snapshot a route emits, checked as it arrives: 'on' exactly when a current, valid public address exists. */
function invariant(route, clock, seen = []) {
  route.on('snapshot', snapshot => {
    seen.push(snapshot);
    if (snapshot.status === 'on') {
      assert.ok(snapshot.address, `on without an address: ${JSON.stringify(snapshot)}`);
      assert.ok(snapshot.address.verifiedAt, 'on without verifiedAt');
      assert.ok(Date.parse(snapshot.address.validUntil) > clock.at, 'on past validUntil');
      assert.equal(new URL(snapshot.address.url).protocol, 'https:');
      assert.ok(['public', 'this-device'].includes(snapshot.address.check.vantage));
    } else assert.equal(snapshot.address, null, `an address while ${snapshot.status}`);
  });
  return seen;
}
const until = (route, check, ms) => waitFor(() => { const snapshot = route.snapshot(); return check(snapshot) ? snapshot : null; }, ms);
/** Commit new content over the stored record (an orchestration cut: what a killed process leaves on disk). */
async function rewrite(home, change) {
  const { schemaVersion, kind, app, revision, ...content } = await openForwardState({ home, app: 'faravan' }).read();
  await openForwardState({ home, app: 'faravan' }).commit(change(content), { expectedRevision: revision });
}
const answerOf = (step, extra = { approve: true }) => ({ stepId: step.id, stepRevision: step.revision, generation: step.generation, ...extra });

async function rejects(promise, code) {
  try { await promise; } catch (error) { assert.equal(error.code, code, `${error.code}: ${error.message}`); return error; }
  assert.fail(`expected ${code}`);
}

test('the snapshot is on only while a verified public HTTPS address is inside its proof validity', async t => {
  const s = await scripted(t);
  const route = s.start();
  assert.equal(route.snapshot().status, 'starting', 'the route is returned at once');
  const seen = invariant(route, s.clock);
  const asked = await until(route, x => x.status === 'needs-you');
  assert.equal(asked.step.kind, 'approve');
  assert.equal(asked.step.reason, 'first-time');
  assert.equal(asked.exposure, 'none', 'nothing is applied before approval');
  await route.answer(answerOf(asked.step));
  const on = await until(route, x => x.status === 'on');
  assert.equal(on.address.url, 'https://one.fixture.example');
  assert.equal(on.address.reach, 'internet');
  assert.equal(on.exposure, 'published');
  assert.equal(on.way.id, 'fixture-run:session');
  assert.match(on.operationId, /^[0-9a-f-]{36}$/, 'the operation id of this start, for a host acknowledgment to match');
  assert.equal(on.operationId, (await s.state()).run.operationId);
  // Time alone ends the proof: past validUntil the route is not on, and no address is offered.
  s.clock.at += 3_600_001;
  const lapsed = route.snapshot();
  assert.equal(lapsed.status, 'down');
  assert.equal(lapsed.address, null);
  assert.ok(lapsed.revision > on.revision);
  await route.stop();
  const off = route.snapshot();
  assert.equal(off.intent, 'off');
  assert.equal(off.status, 'off');
  assert.equal(off.exposure, 'none');
  assert.equal(off.cleanup.state, 'confirmed');
  assert.ok(seen.length >= 4);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i].revision > seen[i - 1].revision, 'revisions only increase');
});

for (const [label, url, vantage] of [
  ['a loopback address', 'https://127.0.0.1:8443', 'public'],
  ['a localhost name', 'https://app.localhost', 'public'],
  ['a local network address', 'https://192.168.1.20', 'public'],
  // The URL parser writes these as [::ffff:7f00:1] and [::ffff:a00:1]: still this computer and a local network.
  ['an IPv4-mapped loopback address', 'https://[::ffff:127.0.0.1]:8443', 'public'],
  ['an IPv4-mapped private address', 'https://[::ffff:10.0.0.1]', 'public'],
  ['an IPv4-compatible loopback address', 'https://[::127.0.0.1]', 'public'],
  ['a NAT64 address of a private host', 'https://[64:ff9b::192.168.1.20]', 'public'],
  ['the IPv6 loopback address', 'https://[::1]', 'public'],
  ['an IPv6 unique local address', 'https://[fd12:3456::1]', 'public'],
  ['an IPv6 link-local address', 'https://[fe80::1]', 'public'],
  ['a check that never ran', 'https://one.fixture.example', 'none'],
]) test(`the snapshot never says on for ${label}`, async t => {
  const s = await scripted(t, { url });
  s.w.vantage = vantage;
  const route = s.start();
  invariant(route, s.clock);
  const asked = await until(route, x => x.status === 'needs-you');
  await route.answer(answerOf(asked.step));
  await waitFor(() => s.count('expose') >= 1);
  // An address that cannot give public reach is removed as soon as it is published: the start ends off.
  const after = await until(route, x => x.status === 'off');
  assert.equal(after.error?.code, 'provider_unavailable', JSON.stringify(after));
  assert.equal(after.address, null);
  assert.equal(s.w.routes.size, 0, 'removed');
  await route.stop();
});

// Written as the URL parser writes them, as a provider's origin is recorded: [::ffff:808:808] is 8.8.8.8.
for (const url of ['https://[::ffff:808:808]', 'https://[2606:4700::1111]']) test(`a public IPv6 address, ${url}, turns on as an internet address`, async t => {
  const s = await scripted(t, { url });
  const route = s.start();
  invariant(route, s.clock);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  const on = await until(route, x => x.status === 'on' || x.status === 'off', 5000);
  assert.equal(on?.status, 'on', JSON.stringify(route.snapshot()));
  assert.deepEqual([on.address.url, on.address.reach], [url, 'internet']);
  await route.stop();
});

test('a session address says when the route ends, and the approval step says who it reaches in the closed set', async t => {
  const s = await scripted(t);
  s.w.expiresAt = iso(s.clock.at + 4 * 3_600_000);
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  const asked = await until(route, x => x.status === 'needs-you');
  assert.equal(asked.step.reach, 'internet');
  assert.ok(['internet', 'tailnet', 'lan', 'this-device', 'unknown'].includes(asked.step.reach));
  await route.answer(answerOf(asked.step));
  const on = await until(route, x => x.status === 'on');
  assert.equal(on.address.expiresAt, s.w.expiresAt, 'the time the session route ends');
});

test('an address is not offered past the time its route ends, even while its proof is still valid', async t => {
  const s = await scripted(t, { validMs: 7_200_000 });
  s.w.expiresAt = iso(s.clock.at + 400);
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  const on = await until(route, x => x.status === 'on');
  assert.equal(on.address.expiresAt, s.w.expiresAt);
  const ended = [];
  route.on('snapshot', x => { if (x.status !== 'on') ended.push(x); });
  // Time passes the route's end without anyone reading the snapshot: the route says so by itself.
  s.clock.at += 500;
  assert.ok(await waitFor(() => ended.length > 0, 3000), 'a snapshot without the address is sent when the route ends');
  assert.equal(ended[0].address, null);
  assert.equal(route.snapshot().address, null);
});

test('an address whose route does not say when it ends has expiresAt null', async t => {
  const s = await scripted(t);
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  const on = await until(route, x => x.status === 'on');
  assert.equal(on.address.expiresAt, null);
});

test('an answer acts only on the step offered now: another id, revision or generation is refused with the current step', async t => {
  const s = await scripted(t);
  const route = s.start();
  const asked = await until(route, x => x.status === 'needs-you');
  const current = asked.step;
  for (const stale of [{ stepId: 'step_000000000000000000000000' }, { stepRevision: 'rev_000000000000000000000000' }, { generation: current.generation + 1 }]) {
    const error = await rejects(route.answer({ ...answerOf(current), ...stale }), 'step_changed');
    assert.deepEqual(error.step, current, 'the refusal carries the current step');
  }
  await rejects(route.answer({ ...answerOf(current), value: 'x' }), 'invalid_input');
  assert.equal(s.count('expose'), 0, 'nothing acted on a stale or malformed answer');
  assert.equal(route.snapshot().step.id, current.id);
  await route.answer(answerOf(current));
  await until(route, x => x.status === 'on');
  await rejects(route.answer(answerOf(current)), 'step_changed');
  assert.equal(s.count('expose'), 1);
  await route.stop();
});

test('answer accepts the displayed step without letting the answer override its identity', async t => {
  const s = await scripted(t);
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  const { step } = await until(route, snapshot => snapshot.status === 'needs-you');
  assert.ok(step);
  for (const stale of [{ id: 'step_old' }, { revision: 'rev_old' }, { generation: step.generation + 1 }]) {
    const error = await rejects(route.answer({ ...step, ...stale }, { approve: true }), 'step_changed');
    assert.deepEqual(error.step, step);
  }
  await rejects(route.answer({ ...step, generation: step.generation + 1 }, { approve: true, generation: step.generation }), 'invalid_input');
  await rejects(route.answer(step, { approve: true, value: 'mixed answer' }), 'invalid_input');
  assert.equal(s.count('expose'), 0, 'only the current explicit answer can act');
  await route.answer(step, { approve: true });
  assert.ok(await until(route, snapshot => snapshot.status === 'on'));
  await rejects(route.answer(step, { approve: true }), 'step_changed');
  assert.equal(s.count('expose'), 1);
});

test('a setup that reports complete never leaves the person on a step it would not run', async t => {
  const s = await scripted(t);
  const entry = setupAction({ id: 'entry', step: { purpose: 'authorize' } });
  const extra = setupAction({ id: 'optional-extra', step: { purpose: 'configure' } });
  s.w.offer = entry;
  s.w.setup = {
    run(request) {
      if (request.expectedSetupRevision === 0) return { state: 'authorization-required', revision: 1, nextAction: entry, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
      s.w.offer = null;  // ready from now on
      return { state: 'complete', revision: 2, nextAction: extra, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
    },
    read() { return { state: 'complete', revision: 2, nextAction: extra }; },
  };
  const route = s.start();
  invariant(route, s.clock);
  const first = await until(route, x => x.status === 'needs-you');
  assert.equal(first.step.words.title, 'Run the fixture step');
  assert.equal(first.step.reason, null, 'a setup step is not an approval being asked again');
  await route.answer(answerOf(first.step));
  const next = await until(route, x => x.step && x.step.id !== first.step.id);
  assert.equal(next.step.kind, 'approve', 'the completed setup hands over to route approval, not to its leftover action');
  assert.equal((await s.state()).run.setup, null);
  await route.answer(answerOf(next.step));
  await until(route, x => x.status === 'on');
  await route.stop();
});

test('a locked secret store blocks the step and stores nothing; the same step is offered again', async t => {
  const s = await scripted(t);
  const entry = setupAction({ id: 'entry', step: { purpose: 'authorize' } });
  const token = setupAction({ id: 'token', kind: 'provide-secret', secretLabel: 'Fixture token', step: { purpose: 'authorize' } });
  s.w.offer = entry;
  let revision = 0;
  s.w.setup = {
    run(request) {
      if (request.expectedSetupRevision === 0) return { state: 'authorization-required', revision: ++revision, nextAction: entry, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
      if (request.actionId === 'entry') return { state: 'authorization-required', revision: ++revision, nextAction: token, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
      s.w.offer = null;
      return { state: 'complete', revision: ++revision, nextAction: null };
    },
    read() { return { state: 'authorization-required', revision, nextAction: token }; },
  };
  s.w.secretStore = 'locked';
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  const ask = await until(route, x => x.step?.kind === 'secret');
  assert.equal(ask.step.words.field, 'Fixture token');
  const secret = 'sk-live-FIXTURE-secret-value';
  await route.answer(answerOf(ask.step, { secret }));
  const blocked = await until(route, x => x.step?.blocked === 'secret-store-unavailable');
  assert.equal(blocked.step.id, ask.step.id, 'the same step');
  assert.notEqual(blocked.step.revision, ask.step.revision, 'a new revision: its content changed');
  assert.equal(s.w.calls.filter(([n, r]) => n === 'runSetupAction' && r.actionId === 'token').length, 0, 'nothing ran without a stored secret');
  const files = await readdir(join(s.home, 'forward'));
  for (const name of files.filter(n => n.endsWith('.json'))) assert.ok(!(await readFile(join(s.home, 'forward', name), 'utf8')).includes(secret), 'no secret in the record');
  assert.ok(!JSON.stringify(blocked).includes(secret), 'no secret in the snapshot');
  s.w.secretStore = 'open';
  await route.answer(answerOf(blocked.step, { secret }));
  const consent = await until(route, x => x.step?.kind === 'approve');
  const ran = s.w.calls.find(([n, r]) => n === 'runSetupAction' && r.actionId === 'token')[1];
  assert.equal(ran.secretHandle, `sec_${'5'.repeat(32)}`, 'only the stored reference reaches setup');
  assert.ok(!JSON.stringify(consent).includes(secret));
  await route.stop();
});

test('an SDK-refused setup answer shows a new authorization offer without replaying the old answer', async t => {
  const s = await scripted(t);
  const entry = setupAction({ id: 'entry', step: { purpose: 'authorize' } });
  const value = setupAction({ id: 'label', kind: 'provide-value', label: 'Fixture label',
    valueLabel: 'Label', valueFormat: 'text', step: { purpose: 'configure' } });
  const reauthorization = setupAction({ id: 'fixture-access', kind: 'provide-secret', secretLabel: 'Fixture access',
    step: { purpose: 'authorize' } });
  let phase = 'entry', admittedLabel = 0;
  const view = (request, state, revision, nextAction) => ({ operationId: request.operationId, state, revision, nextAction,
    scope: { scopeId: 'scope-1', providerId: request.providerId, configurationRevision: 'cfg-1' } });
  s.w.offer = entry;
  s.w.setup = {
    run(request) {
      if (request.expectedSetupRevision === 0) return view(request, 'authorization-required', 1, entry);
      if (request.actionId === 'entry') { phase = 'first-label'; return view(request, 'pending', 2, value); }
      if (request.actionId === 'label' && phase === 'first-label') {
        phase = 'expired';
        throw Object.assign(new Error('Fixture setup offer changed'), { code: 'consent_mismatch' });
      }
      if (request.actionId === 'fixture-access' && phase === 'expired') {
        assert.equal(request.expectedSetupRevision, 3);
        assert.equal(request.value, undefined, 'the previous value is not carried into this answer');
        phase = 'fresh-label';
        return view(request, 'pending', 4, value);
      }
      assert.equal(phase, 'fresh-label', 'the value is never retried ahead of fresh authorization');
      assert.equal(request.value, 'second answer');
      admittedLabel++;
      s.w.offer = null;
      return view(request, 'complete', 5, null);
    },
    read(request) { assert.equal(phase, 'expired'); return view(request, 'expired', 3, reauthorization); },
  };
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.step?.kind === 'approve')).step));
  await route.answer(answerOf((await until(route, x => x.step?.kind === 'value')).step, { value: 'first answer' }));
  const again = await until(route, x => x.step?.kind === 'secret' || x.error);
  assert.equal(again.step?.kind, 'secret', JSON.stringify(again.error));
  assert.equal(admittedLabel, 0);
  assert.equal(s.count('readSetupOperation'), 1);
  await route.answer(answerOf(again.step, { secret: 'inert-fixture-answer' }));
  await route.answer(answerOf((await until(route, x => x.step?.kind === 'value')).step, { value: 'second answer' }));
  const consent = await until(route, x => x.step?.kind === 'approve' || x.error);
  assert.equal(consent.step?.kind, 'approve', JSON.stringify(consent.error));
  assert.equal(admittedLabel, 1);
});

test('a restart offers the same setup step again when its effect provably never ran', async t => {
  const s = await scripted(t);
  const entry = setupAction({ id: 'entry', step: { purpose: 'authorize' } });
  const confirm = setupAction({ id: 'confirm', step: { purpose: 'configure' } });
  s.w.offer = entry;
  let revision = 0, confirmed = 0;
  s.w.setup = {
    run(request) {
      if (request.expectedSetupRevision === 0) return { state: 'authorization-required', revision: ++revision, nextAction: entry, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
      if (request.actionId === 'entry') return { state: 'authorization-required', revision: ++revision, nextAction: confirm, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
      confirmed++; s.w.offer = null;
      return { state: 'complete', revision: ++revision, nextAction: null };
    },
    read() { return { state: 'authorization-required', revision, nextAction: confirm, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } }; },
  };
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  const offered = await until(first, x => x.step?.words.title === 'Run the fixture step' && x.step.id !== null && s.count('runSetupAction') === 2);
  await first.release({ deadlineMs: 1000 });
  // ORCHESTRATION CUT (labeled): the journal names the confirm effect at the operation's current revision,
  // as a process killed between writing the journal and the SDK call leaves it.
  await rewrite(s.home, content => ({ ...content, journal: { ...content.journal,
    effect: { actionId: 'confirm', actionDigest: confirm.digest, setupRevision: revision } } }));
  const second = s.start();
  const again = await until(second, x => x.status === 'needs-you');
  assert.equal(again.step.id, offered.step.id, 'the same step id after the restart');
  assert.equal(confirmed, 0, 'the effect was not repeated at restart');
  await second.answer(answerOf(again.step));
  await until(second, x => x.step?.kind === 'approve');
  assert.equal(confirmed, 1, 'it ran once, after the person approved it again');
  await second.stop();
});

test('a restart that cannot tell whether a setup effect ran shows a wait step and never retries it', async t => {
  const s = await scripted(t);
  const entry = setupAction({ id: 'entry', step: { purpose: 'authorize' } });
  const confirm = setupAction({ id: 'confirm', step: { purpose: 'configure' } });
  s.w.offer = entry;
  let revision = 0, confirmed = 0, observed = 'pending';
  s.w.setup = {
    run(request) {
      if (request.expectedSetupRevision === 0) return { state: 'authorization-required', revision: ++revision, nextAction: entry, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
      if (request.actionId === 'entry') return { state: 'authorization-required', revision: ++revision, nextAction: confirm, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
      confirmed++;
      return { state: 'complete', revision: ++revision, nextAction: null };
    },
    read() {
      if (observed === 'pending') return { state: 'authorization-required', revision, nextAction: confirm, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
      if (observed === 'unknown') return { state: 'reconciling', revision: revision + 1, nextAction: confirm, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } };
      return { state: 'complete', revision: revision + 2, nextAction: null };
    },
  };
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.step && s.count('runSetupAction') === 2);
  await first.release({ deadlineMs: 1000 });
  await rewrite(s.home, content => ({ ...content, journal: { ...content.journal,
    effect: { actionId: 'confirm', actionDigest: confirm.digest, setupRevision: revision } } }));
  observed = 'unknown';  // the SDK admitted the effect (its revision moved) and cannot yet read back its outcome
  const second = s.start();
  const waiting = await until(second, x => x.step?.kind === 'wait');
  assert.equal(waiting.step.outcome, 'unknown');
  assert.notEqual(waiting.status, 'needs-you');
  await rejects(second.answer(answerOf(waiting.step)), 'invalid_input');
  const reads = s.count('readSetupOperation');
  assert.ok(await waitFor(() => s.count('readSetupOperation') > reads), 'the unknown effect was read again');
  assert.equal(confirmed, 0, 'no retry while the outcome is unknown');
  observed = 'complete'; s.w.offer = null;
  const consent = await until(second, x => x.step?.kind === 'approve', 8000);
  assert.ok(consent, 'the resolved setup continues to route approval');
  assert.equal(confirmed, 0, 'the effect was never run a second time');
  await second.stop();
});

test('approval reasons: first time, changed, library updated, ended by the provider, and unknown', async t => {
  const s = await scripted(t, { validMs: 600 });
  const publish = async () => {
    const route = s.start();
    const asked = await until(route, x => x.status === 'needs-you' || x.status === 'on');
    const reason = asked.step?.reason ?? null;
    if (asked.step) await route.answer(answerOf(asked.step));
    await until(route, x => x.status === 'on');
    return { route, reason };
  };
  let { route, reason } = await publish();
  assert.equal(reason, 'first-time');
  await route.stop();
  // Unchanged: approval does not end from time alone; a day later it is reused with a fresh token.
  s.clock.at += 86_400_000;
  ({ route, reason } = await publish());
  assert.equal(reason, null, 'no step: the saved approval matched a fresh catalog read');
  await route.stop();
  s.w.disclosureRevision = 'disc-2';
  ({ route, reason } = await publish());
  assert.equal(reason, 'changed');
  await route.stop();
  s.w.registryId = 'reg-next';
  ({ route, reason } = await publish());
  assert.equal(reason, 'library-updated');
  // The provider withdraws the consent of the live route: the next approval is asked as ended.
  s.w.statusScript = request => ({ ...routeView({ handle: request.handle, target: `127.0.0.1:${s.port}`, validUntil: iso(s.clock.at + 600) }),
    consentChange: { oldDigest: `consent-v1:${'0'.repeat(64)}`, newDigest: `consent-v1:${'1'.repeat(64)}` } });
  const ended = await until(route, x => x.status === 'needs-you', 8000);
  assert.equal(ended.step.reason, 'approval-ended');
  s.w.statusScript = null;
  await route.stop();
  // An approval saved by 0.5 (no content fingerprint) cannot tell why it no longer matches.
  await rewrite(s.home, content => { const { registryId, content: digest, protection, endedAt, ...older } = content.approval; return { ...content, approval: older }; });
  s.w.disclosureRevision = 'disc-3';
  ({ route, reason } = await publish());
  assert.equal(reason, 'unknown');
  await route.stop();
});

test('a protection statement is part of the approval: changing it asks again', async t => {
  const s = await scripted(t);
  const first = s.start({ protection: 'sign-in-required' });
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  assert.equal((await until(first, x => x.status === 'on')).protection, 'sign-in-required');
  await first.stop();
  const second = s.start({ protection: 'open' });
  const asked = await until(second, x => x.status === 'needs-you');
  assert.equal(asked.step.reason, 'changed');
  await second.stop();
});

test('a restart reattaches the route under the protection the app stated, without asking again', async t => {
  const s = await scripted(t);
  const first = s.start({ protection: 'sign-in-required' });
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  await first.release();
  const second = s.start({ protection: 'sign-in-required' });
  t.after(() => second.stop().catch(() => {}));
  const back = await until(second, x => x.status === 'on' || x.status === 'needs-you');
  assert.equal(back.status, 'on', JSON.stringify(back.step));
  assert.equal(s.count('expose'), 1, 'the retained route was reattached, not rebuilt');
  await second.stop();
});

test('the manager keeps the proof current, and re-establishes a route that stays unproven', async t => {
  const s = await scripted(t, { validMs: 600 });
  s.clock.at = Date.now();
  const tick = setInterval(() => { s.clock.at = Date.now(); }, 20);
  t.after(() => clearInterval(tick));
  const route = s.start();
  invariant(route, s.clock);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const firstUntil = Date.parse(route.snapshot().address.validUntil);
  assert.ok(await until(route, x => x.status === 'on' && s.count('routeStatus') >= 3 &&
    Date.parse(x.address.validUntil) > firstUntil + 2 * s.w.validMs), 'fresh checks kept the proof current across renewals');
  assert.equal(s.count('expose'), 1);
  // The route stops proving: after FAST.attempts unproven checks it is rebuilt through a fresh operation.
  const firstId = [...s.w.routes.keys()][0];
  s.w.statusScript = request => request.handle.id === firstId ? routeView({ handle: request.handle, state: 'unverified', target: `127.0.0.1:${s.port}` }) : null;
  const rebuilt = await until(route, x => x.status === 'on' && s.count('expose') === 2, 8000);
  assert.ok(rebuilt, 'a fresh route is on again');
  assert.ok(s.w.calls.some(([n, r]) => n === 'closeRoute' && r.handle.id === firstId), 'the unproven route was removed first');
  await route.stop();
});

test('local admission: only a request through no route, while nothing is exposed', () => {
  const rows = [];
  for (const ingress of ['route', 'not-a-route', 'unknown', { through: 'not-a-route' }, { through: 'route' }, undefined])
    for (const exposure of ['none', 'applying', 'published', 'unknown', undefined])
      rows.push([ingress, exposure, mayTreatAsLocal({ ingress, exposure })]);
  assert.deepEqual(rows.filter(([, , local]) => local).map(([ingress, exposure]) => [ingress, exposure]),
    [['not-a-route', 'none'], [{ through: 'not-a-route' }, 'none']]);
});

test('exposure from the persisted record alone', () => {
  const run = over => ({ id: 'x', generation: 1, operationId: null, handle: null, provider: null, phase: 'starting', setup: null, ...over });
  const record = (over, cleanup = { certainty: 'settled', debt: null }) => ({ run: run(over), cleanup });
  const handle = { kind: 'session', id: 'h', generation: 1 };
  const OP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.equal(exposureOf(null, false), 'none');
  assert.equal(exposureOf(record({}), true), 'none');
  assert.equal(exposureOf(record({ operationId: OP }), true), 'applying', 'the write-ahead record of an allocation');
  assert.equal(exposureOf(record({ operationId: OP }), false), 'unknown', 'its manager is gone');
  assert.equal(exposureOf(record({ operationId: OP, handle, phase: 'active' }), true), 'published');
  assert.equal(exposureOf(record({ operationId: OP, handle, phase: 'active' }), false), 'unknown', 'after a crash, until reconciled');
  assert.equal(exposureOf(record({ handle, phase: 'stopped' }), false), 'none', 'confirmed removal');
  assert.equal(exposureOf(record({ handle, phase: 'stopped' }, { certainty: 'unconfirmed', debt: {} }), false), 'unknown', 'cleanup debt');
});

test('a record written by 0.5.11 loads, and its saved approval is reused', async t => {
  const s = await scripted(t);
  const first = await s.engine()({ app: 'faravan', port: s.port });
  const published = await first.resume({ approve: true });
  await published.close();
  const file = join(s.home, 'forward', (await readdir(join(s.home, 'forward'))).find(name => name.endsWith('.json')));
  const current = JSON.parse(await readFile(file, 'utf8'));
  const { registryId, content, protection, ...approval } = current.approval;
  // Exactly the 0.5.11 shape: schemaVersion 1, nine fields, a four-field approval.
  const older = { schemaVersion: 1, kind: current.kind, app: current.app, revision: current.revision, run: current.run, approval,
    origin: current.origin, downSince: current.downSince, cleanup: current.cleanup };
  await writeFile(file, JSON.stringify(older));
  const loaded = await s.state();
  assert.equal(loaded.schemaVersion, 2);
  assert.equal(loaded.step, null);
  const route = s.start();
  const on = await until(route, x => x.status === 'on' || x.status === 'needs-you');
  assert.equal(on.status, 'on', 'the 0.5 approval still matches and is reused without a step');
  await route.stop();
  assert.equal(JSON.parse(await readFile(file, 'utf8')).schemaVersion, 2);
});

// --- The real configured SDK ---------------------------------------------------------------------------------

test('after a restart the managed route offers the same setup step, runs each step once and turns on', async t => {
  const w = await steppedWorld(t);
  const child = parkedChild(t, w);
  assert.equal(await child.parked(), 'PARKED stepped-confirm', child.err());
  const before = await openForwardState({ home: w.home, app: 'faravan' }).read();
  assert.equal(before.step.purpose, 'setup', 'the offered step was persisted before it was shown');
  assert.deepEqual([before.run.phase, before.approval], ['awaiting', null], 'setup still precedes the first route approval');
  await killAndWait(child.child);
  const route = createForward(w.api(), { home: w.home }).start({ app: 'faravan', port: w.port });
  const seen = invariant(route, { get at() { return Date.now(); } });
  const again = await until(route, x => x.status === 'needs-you', 15000);
  assert.equal(again.step.id, before.step.id, 'the same step id across the restart');
  assert.equal(again.step.revision, before.step.revision, 'unchanged content, unchanged revision');
  assert.equal(again.step.words.title, 'Confirm the fixture setup');
  assert.deepEqual(await w.registry.executed(), ['stepped-entry'], 'the restart repeated nothing');
  await route.answer(answerOf(again.step));
  const consent = await until(route, x => x.step?.kind === 'approve', 15000);
  assert.equal(consent.step.reason, 'first-time');
  await route.answer(answerOf(consent.step));
  const on = await until(route, x => x.status === 'on', 15000);
  assert.equal(on.address.url, `https://a.${w.id}.invalid`);
  assert.deepEqual(await w.registry.executed(), ['stepped-entry', 'stepped-confirm']);
  await route.stop();
  assert.ok(seen.some(x => x.status === 'on'));
});

// What a setup step acts on, as a provider declares it: a command, the programs it needs, a connection, a listener, the
// permissions and requests it uses, the thing it acts on and what it changes on this computer.
const ACTS = Object.freeze({
  command: ['sudo', 'tailscale', 'set', '--operator=<local-user>', "it's two words"],
  requires: ['ssh', 'ssh-keygen'],
  connect: { host: 'ssh.fixture.invalid', port: 22, transport: 'tcp', hostKeyTrust: 'accept-new', identity: 'installation-key' },
  listen: { protocol: 'http', transport: 'tcp', address: '192.168.1.20', port: 8443 },
  uses: { permissions: ['DNS: Edit (one zone)'], requests: [{ method: 'GET', url: 'https://api.fixture.invalid/tunnels' }] },
  subject: { hostname: 'app.fixture.invalid' },
  effects: { writes: ['Service files'], networkOrigins: ['https://login.fixture.invalid'], requiresPrivilege: true, restartRequired: false },
  href: 'https://fixture.invalid/setup',
});
// Words for a person, the fields that only name the action, and the approval it carries: never something it acts on.
const NOT_ACTED_ON = new Set(['id', 'kind', 'digest', 'disclosure', 'consent', 'review', 'label', 'help', 'instructions', 'person', 'obtainUrl', 'valueLabel', 'secretLabel', 'valuePlaceholder', 'step.permission.label']);
const leavesOf = (value, path = '') => Array.isArray(value) ? value.flatMap(item => leavesOf(item, path))
  : value !== null && typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => NOT_ACTED_ON.has(path ? `${path}.${key}` : key) ? [] : leavesOf(item, path ? `${path}.${key}` : key))
  : [{ path, value }];

test('a setup step shows every value it acts on before it is approved, and runs exactly those values', async t => {
  const w = await steppedWorld(t, { id: 'fw-acts', acts: ACTS });
  const route = createForward(w.api(), { home: w.home }).start({ app: 'faravan', port: w.port });
  t.after(() => route.stop().catch(() => {}));
  const shown = [];
  for (const id of ['stepped-entry', 'stepped-confirm']) {
    const asked = await until(route, x => x.status === 'needs-you' && x.step.facts.some(fact => fact.id === 'action.step.permission.id' && fact.value === id), 15000);
    assert.ok(asked, `the step ${id} is offered: ${JSON.stringify(route.snapshot().step)}`);
    shown.push(asked.step);
    await route.answer(answerOf(asked.step));
  }
  const consent = await until(route, x => x.step?.kind === 'approve' && !x.step.facts.some(fact => fact.source === 'action'), 15000);
  await route.answer(answerOf(consent.step));
  assert.ok(await until(route, x => x.status === 'on', 15000), JSON.stringify(route.snapshot()));
  const ran = await w.registry.actions();
  assert.deepEqual(ran.map(action => action.id), ['stepped-entry', 'stepped-confirm']);
  for (const [index, action] of ran.entries()) {
    const step = shown[index], leaves = leavesOf(action);
    for (const field of Object.keys(ACTS)) assert.ok(leaves.some(leaf => leaf.path === field || leaf.path.startsWith(`${field}.`)), `the run acted on ${field}`);
    for (const { path, value } of leaves) {
      const visible = path === 'href' ? step.link === value
        : path === 'command' ? step.facts.some(fact => fact.id === 'action.command' && fact.value === "sudo tailscale set '--operator=<local-user>' 'it'\\''s two words'")
        : step.facts.some(fact => fact.source === 'action' && fact.value === value && fact.id.replace(/\.\d+(?=\.|$)/g, '') === `action.${path}`);
      assert.ok(visible, `${action.id}: ${path} = ${JSON.stringify(value)} is shown before approval: ${JSON.stringify(step.facts)}`);
    }
  }
});

test('owner passes through: configuration saved through the engine API under that owner is used', async t => {
  const home = await scratch(t);
  const id = 'fw-owner';
  const registry = await fakeRegistry({ id, kinds: ['durable'], reach: 'internet', dir: join(home, 'registry'),
    setupActions: [{ id: 'token', kind: 'provide-value', label: 'Fixture account name', valueLabel: 'Account', valueFormat: 'text',
      digest: 'token-1', disclosure: { revision: 'token-1', text: 'Fixture', links: [] } }] });
  const port = await loopbackApp(t);
  const previous = process.env.GOZAR_HOME;
  process.env.GOZAR_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.GOZAR_HOME; else process.env.GOZAR_HOME = previous; });
  const api = createTestingRouteApi({ manifest: registry.manifest, root: registry.root, readContext: fakeReadContext({ home }) });
  const owner = 'consumer-owner';
  const query = { schemaVersion: 1, owner, home, target: `127.0.0.1:${port}`, usage: { kind: 'durable', routeId: 'forward-faravan' },
    requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'allow', protocols: [] } };
  const offered = (await api.catalogRoutes(query)).candidates.find(row => row.providerId === id);
  const action = offered.setup.actions.find(row => row.id === 'token');
  assert.ok(action, 'the engine offers the setup input under this owner');
  await api.runSetupAction({ home, owner, providerId: id, actionId: 'token', value: 'fixture-account',
    expectedConfigurationRevision: offered.configuration.revision,
    approval: { kind: 'setup', consentFactsDigest: action.consent.consentFactsDigest, digest: action.digest, disclosureRevision: action.disclosure.revision } });
  const forward = createForward(api, { home });
  const withOwner = forward.start({ app: 'faravan', port, owner });
  const asked = await until(withOwner, x => x.status === 'needs-you', 15000);
  assert.equal(asked.step.kind, 'approve', 'the saved configuration is visible: no setup step, only route approval');
  await withOwner.answer(answerOf(asked.step));
  assert.equal((await until(withOwner, x => x.status === 'on', 15000)).status, 'on');
  assert.equal((await openForwardState({ home, app: 'faravan' }).read()).owner, owner);
  await withOwner.stop();
  const other = forward.start({ app: 'other-app', port, policy: { accounts: 'allow-setup' } });
  const otherStep = await until(other, x => x.status === 'needs-you' || x.status === 'off', 15000);
  assert.equal(otherStep.step?.kind, 'value', 'the default owner forward:<app> does not see that configuration');
  await other.stop();
});

/** A way that first saves a label, then takes a secret: forward against the real engine, with every secret store recorded. */
async function labelThenSecretWorld(t, id) {
  const home = await scratch(t);
  const disclosure = { revision: 'fixture', text: 'Fixture', links: [] };
  const registry = await fakeRegistry({ id, kinds: ['durable'], reach: 'internet', dir: join(home, 'registry'), setupActions: [
    { id: 'label', kind: 'provide-value', label: 'Fixture account name', valueLabel: 'Account', valueFormat: 'text', digest: 'label-1', disclosure },
    { id: 'token', kind: 'provide-secret', label: 'Fixture token', secretLabel: 'Token', digest: 'token-1', disclosure }] });
  t.after(registry.cleanup);
  const port = await loopbackApp(t);
  const engine = createTestingRouteApi({ manifest: registry.manifest, root: registry.root, readContext: fakeReadContext({ home }) });
  const stores = [];
  const api = Object.assign(Object.create(null), engine, {
    storeSecret: request => engine.storeSecret(request).then(result => { stores.push('stored'); return result; },
      error => { stores.push(error.code); throw error; }) });
  return { home, port, engine, api, stores, forward: createForward(api, { home }) };
}

test('a secret step after a step that saved a value is taken', async t => {
  const w = await labelThenSecretWorld(t, 'fw-label-secret');
  const route = w.forward.start({ app: 'faravan', port: w.port, policy: { accounts: 'allow-setup' } });
  t.after(() => route.stop().catch(() => {}));
  const label = await until(route, x => x.status === 'needs-you', 15000);
  assert.equal(label.step.kind, 'value', JSON.stringify(label.step));
  await route.answer(answerOf(label.step, { value: 'fixture-account' }));
  const secret = await until(route, x => x.step?.kind === 'secret' || x.status === 'off', 15000);
  assert.equal(secret.step?.kind, 'secret', JSON.stringify(secret.error));
  await route.answer(answerOf(secret.step, { secret: 'private-fixture-value' }));
  const next = await until(route, x => x.step?.kind === 'approve' || x.status === 'off', 15000);
  assert.deepEqual(w.stores, ['stored']);
  assert.equal(next.step?.kind, 'approve', `the way is set up and its route is asked for: ${JSON.stringify(next.error)}`);
});

test('a secret step is refused when the configuration changed after it was shown, and nothing is stored', async t => {
  const w = await labelThenSecretWorld(t, 'fw-label-secret-stale');
  const route = w.forward.start({ app: 'faravan', port: w.port, policy: { accounts: 'allow-setup' } });
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you', 15000)).step, { value: 'fixture-account' }));
  const secret = await until(route, x => x.step?.kind === 'secret' || x.status === 'off', 15000);
  assert.equal(secret.step?.kind, 'secret', JSON.stringify(secret.error));
  // Another program changes the saved label while the person reads the secret step.
  const q = { schemaVersion: 1, owner: 'forward:faravan', home: w.home, target: `127.0.0.1:${w.port}`, usage: { kind: 'durable', routeId: 'forward-faravan' },
    requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'allow', protocols: [] } };
  const row = (await w.engine.catalogRoutes(q)).candidates.find(c => c.providerId === 'fw-label-secret-stale');
  const action = row.configuration.actions.find(a => a.id === 'label');
  await w.engine.runSetupAction({ home: w.home, owner: q.owner, providerId: row.providerId, actionId: 'label', value: 'changed-account',
    expectedConfigurationRevision: row.configuration.revision,
    approval: { kind: 'setup', consentFactsDigest: action.consent.consentFactsDigest, digest: action.digest, disclosureRevision: action.disclosure.revision } });
  await route.answer(answerOf(secret.step, { secret: 'private-fixture-value' })).catch(() => {});
  await waitFor(() => w.stores.length > 0, 5000);
  assert.deepEqual(w.stores, ['configuration_stale'], 'the secret answered against the earlier configuration is not stored');
  assert.equal((await until(route, x => x.error !== null, 5000)).error.code, 'configuration_stale', 'the person is told the setup changed');
});

/** A durable route created through the engine API directly, as an app that predates forward holds it. */
async function engineRoute(api, { home, owner, port, routeId }) {
  const query = { schemaVersion: 1, owner, home, target: `127.0.0.1:${port}`, usage: { kind: 'durable', routeId },
    requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'none', protocols: [] } };
  const row = (await api.catalogRoutes(query)).candidates[0];
  return api.ensureRoute({ ...query, providerId: row.providerId, operationId: randomUUID(),
    approval: { kind: 'route', consentFactsDigest: row.consentFactsDigest, candidateToken: row.candidateToken, disclosureRevision: row.disclosure.revision } });
}

async function durableWorld(t, id) {
  const home = await scratch(t);
  const registry = await fakeRegistry({ id, kinds: ['durable'], reach: 'internet', dir: join(home, 'registry') });
  // A replacement checks the local service itself, even when the provider proof is simulated.
  const port = await loopbackApp(t, createServiceVerifier());
  const previous = process.env.GOZAR_HOME;
  process.env.GOZAR_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.GOZAR_HOME; else process.env.GOZAR_HOME = previous; });
  const api = createTestingRouteApi({ manifest: registry.manifest, root: registry.root, readContext: fakeReadContext({ home }) });
  const store = async () => JSON.parse(await readFile(join(home, 'registry', 'providers', id, 'store.json'), 'utf8'));
  return { home, port, registry, api, store, id };
}

test('a route approval and a way carry typed disclosures: exactly the values the approval digest covers', async t => {
  const w = await durableWorld(t, 'fw-disclosures');
  const engine = createForward(w.api, { home: w.home });
  const [way] = await engine.plan({ app: 'faravan', port: w.port });
  const route = engine.start({ app: 'faravan', port: w.port });
  t.after(() => route.stop().catch(() => {}));
  const asked = await until(route, x => x.status === 'needs-you', 15000);
  assert.equal(asked.step.kind, 'approve');
  // The SDK's own consent snapshot for the same candidate: what the approval digest is computed over.
  const query = { schemaVersion: 1, owner: 'forward:faravan', home: w.home, target: `127.0.0.1:${w.port}`, usage: { kind: 'durable', routeId: 'forward-faravan' },
    requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'none', protocols: [] } };
  const consent = (await w.api.catalogRoutes(query)).candidates[0].consent;
  const d = consent.disclosures;
  const expected = { reach: d.reach, transport: d.transport, tlsEndsAt: d.traffic.tlsTermination,
    readers: { provider: d.traffic.providerCanReadPayload, others: d.traffic.readers, metadata: d.traffic.metadataVisibleTo },
    cost: d.cost, address: { canChange: d.address.stability !== 'stable', stability: d.address.stability, scope: d.address.scope,
      conditions: d.address.conditions, ports: d.address.ports } };
  assert.deepEqual(asked.step.disclosures, expected, 'the approval step');
  assert.deepEqual(way.disclosures, expected, 'the way plan() lists');
  // The digest covers each of them: the same snapshot gives the same digest, and changing any one value changes it.
  const digestOf = disclosures => consentReview({ scope: consent.scope, typedDisclosures: disclosures, facts: consent.facts }).consentFactsDigest;
  assert.equal(digestOf(d), consent.consentFactsDigest);
  for (const change of [x => { x.reach = 'tailnet'; }, x => { x.transport = 'http'; }, x => { x.traffic.tlsTermination = 'endpoint'; },
    x => { x.traffic.providerCanReadPayload = !x.traffic.providerCanReadPayload; }, x => { x.traffic.readers = ['someone else']; },
    x => { x.traffic.metadataVisibleTo = ['someone else']; }, x => { x.cost = { kind: 'unknown', summary: 'Not known.' }; },
    x => { x.address.stability = x.address.stability === 'stable' ? 'ephemeral' : 'stable'; }, x => { x.address.scope = 'elsewhere'; }]) {
    const changed = structuredClone(d);
    change(changed);
    assert.notEqual(digestOf(changed), consent.consentFactsDigest, `${change} changes the digest`);
  }
});

test('adopt: a route the app already holds is taken into the managed record when it qualifies', async t => {
  const w = await durableWorld(t, 'fw-adopt');
  const owner = 'consumer-owner';
  const existing = await engineRoute(w.api, { home: w.home, owner, port: w.port, routeId: 'owner-route' });
  assert.equal(existing.verification.status, 'verified');
  const route = createForward(w.api, { home: w.home }).start({ app: 'faravan', port: w.port, owner, adopt: existing.handle });
  const on = await until(route, x => x.status === 'on' || x.status === 'needs-you' || x.status === 'off', 15000);
  assert.equal(on.status, 'on', `adopted without a step: ${JSON.stringify(on.error ?? on.step)}`);
  assert.equal(on.address.url, existing.published, 'the same address the app already published');
  const record = await openForwardState({ home: w.home, app: 'faravan' }).read();
  assert.deepEqual(record.run.handle, existing.handle);
  assert.equal(record.approval.factsDigest, existing.consentFactsDigest);
  assert.equal(Object.keys((await w.store()).entries).length, 1, 'no second route');
  await route.stop();
  assert.deepEqual((await w.store()).entries, {}, 'stop removes the adopted route');
});

test('adopt: a route that does not qualify is removed with confirmed cleanup and approval is asked once as library-updated', async t => {
  const w = await durableWorld(t, 'fw-adopt-stale');
  const owner = 'consumer-owner';
  const otherPort = await loopbackApp(t);
  const existing = await engineRoute(w.api, { home: w.home, owner, port: otherPort, routeId: 'owner-route' });
  const route = createForward(w.api, { home: w.home }).start({ app: 'faravan', port: w.port, owner, adopt: existing.handle });
  const asked = await until(route, x => x.status === 'needs-you' || x.status === 'off', 15000);
  assert.equal(asked.step?.reason, 'library-updated', JSON.stringify(asked.error));
  assert.deepEqual((await w.store()).entries, {}, 'the non-qualifying route was removed before anything new');
  await route.answer(answerOf(asked.step));
  const on = await until(route, x => x.status === 'on', 15000);
  assert.equal(on.address.url.startsWith('https://'), true);
  await route.stop();
});

test('exposure is read without a live manager: published while held, unknown after a crash, none after stop', async t => {
  const w = await durableWorld(t, 'fw-exposure');
  const exposure = () => readExposure(w.api, { home: w.home, app: 'faravan' });
  assert.equal(await exposure(), 'none');
  const source = `
import { createRouteApi, fakeReadContext } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'packages/gozar-node/testing.mjs')).href)};
import { createForward } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'packages/gozar-node/forward.mjs')).href)};
const api = createRouteApi({ manifest: ${JSON.stringify(w.registry.manifest)}, root: ${JSON.stringify(w.registry.root)}, readContext: fakeReadContext({ home: ${JSON.stringify(w.home)} }) });
const route = await createForward(api, { home: ${JSON.stringify(w.home)} })({ app: 'faravan', port: ${w.port}, onAction: () => ({ approve: true }) });
process.stdout.write('READY ' + route.url + '\\n');
await new Promise(() => {});
`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source], { cwd: repoRoot, env: { ...process.env, GOZAR_HOME: w.home }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => killAndWait(child));
  let out = '';
  child.stdout.on('data', b => { out += String(b); });
  assert.ok(await waitFor(() => out.includes('READY'), 30000, 50));
  assert.equal(await exposure(), 'published', 'a live manager holds a route');
  await killAndWait(child);
  assert.equal(await exposure(), 'unknown', 'its manager is gone: unknown until reconciled');
  const route = createForward(w.api, { home: w.home }).start({ app: 'faravan', port: w.port });
  await until(route, x => x.status === 'on', 15000);
  assert.equal(await exposure(), 'published');
  await route.stop();
  assert.equal(await exposure(), 'none');
});

test('settle with intent off turns off a route the app left on, without starting it; the next start is a fresh run', async t => {
  const w = await durableWorld(t, 'fw-settle-off');
  const owner = 'consumer-owner';
  const first = createForward(w.api, { home: w.home }).start({ app: 'faravan', port: w.port, owner });
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you', 15000)).step));
  assert.ok(await until(first, x => x.status === 'on', 15000), JSON.stringify(first.snapshot()));
  await first.release({ deadlineMs: 1000 });
  assert.equal(Object.keys((await w.store()).entries).length, 1, 'the route stays on after the app exits');
  // The package's own entry points, over this home: no forward.start before turning the route off.
  const gozar = createGozar({ forwardHome: w.home, manifest: w.registry.manifest, root: w.registry.root });
  await rejects(gozar.settle({ app: 'faravan', owner, intent: 'on' }), 'invalid_input');
  const kept = await gozar.settle({ app: 'faravan', owner });
  assert.equal(kept.intent, 'on', 'without intent, settle keeps a route the app still wants');
  assert.equal(Object.keys((await w.store()).entries).length, 1);
  const off = await gozar.settle({ app: 'faravan', owner, intent: 'off' });
  assert.deepEqual([off.status, off.intent, off.cleanup.state, off.exposure, off.error], ['off', 'off', 'confirmed', 'none', null]);
  assert.deepEqual((await w.store()).entries, {}, 'the published route is removed');
  assert.equal(await gozar.exposure({ app: 'faravan', owner }), 'none');
  const record = await openForwardState({ home: w.home, app: 'faravan' }).read();
  assert.deepEqual([record.run.phase, record.cleanup.certainty, record.step], ['stopped', 'settled', null], 'the off intent is saved');
  const again = await gozar.settle({ app: 'faravan', owner });
  assert.deepEqual([again.status, again.intent], ['off', 'off'], 'a later settle reads it as off');
  // Only an explicit start turns it on again, as a fresh run under the unchanged saved approval.
  const next = createForward(w.api, { home: w.home }).start({ app: 'faravan', port: w.port, owner });
  t.after(() => next.stop().catch(() => {}));
  assert.ok(await until(next, x => x.status === 'on', 15000), JSON.stringify(next.snapshot()));
  assert.equal((await openForwardState({ home: w.home, app: 'faravan' }).read()).run.generation, 2);
});

/** A real detached session controller with fixture transport effects; optionally a host's acknowledgment. */
async function sessionWorld(t, { acknowledge = false, lineage, facts = [], port: given } = {}) {
  // Registered first, so it runs first: a route still running would write into the scratch home being removed.
  const routes = [], stuck = new Set(); // origins whose transport cannot be confirmed closed
  t.after(async () => {
    stuck.clear(); // an early assertion must still let the fixture controller retire its broker
    for (const route of routes) await route.stop().catch(() => {});
  });
  const home = await scratch(t);
  const port = given ?? await loopbackApp(t);
  // Another registry of the same provider: other provider files (so another registry id) and, with other facts, another approval.
  const registryWith = async ({ facts = [] } = {}) => {
    const made = await fakeRegistry({ id: 'fw-live-session', kinds: ['attached', 'session'], reach: 'internet', transport: 'https', protocols: [], facts });
    t.after(() => made.cleanup());
    return made;
  };
  const registry = await registryWith({ facts });
  const previous = process.env.GOZAR_HOME;
  process.env.GOZAR_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.GOZAR_HOME; else process.env.GOZAR_HOME = previous; });
  const transports = new Map(); let serial = 0;
  const dropped = new Set();   // origins the relay dropped: the process stays up, the address answers 502
  let refusedCloses = 0;
  const handlers = new Map(Object.entries({
    '["recipe","probe"]': async () => ({ ok: true }),
    '["process-runtime","open"]': async ({ origin, target }) => { const handle = `owned-${++serial}`; transports.set(handle, { url: origin, target }); return { handle, origin }; },
    '["process-runtime","read"]': async ({ handle }) => transports.has(handle) ? { present: true } : { present: false },
    '["process-runtime","close"]': async ({ handle }) => {
      if (stuck.has(transports.get(handle)?.url)) { refusedCloses++; return { closed: false }; }
      transports.delete(handle); return { closed: true };
    },
    '["network","fetch"]': async request => {
      const parsed = new URL(request.url), resource = [...transports.values()].find(r => r.url === parsed.origin);
      if (!resource) throw new Error('no fixture resource for ' + request.url);
      if (dropped.has(parsed.origin)) return { status: 502, headers: { 'content-type': 'text/plain' }, chunks: [{ data: Buffer.from('no tunnel').toString('base64'), delayMs: 0 }] };
      const response = await fetch('http://' + resource.target + parsed.pathname + parsed.search, { method: request.method, headers: request.headers });
      const chunks = []; let last = Date.now();
      for await (const chunk of response.body) { const at = Date.now(); chunks.push({ data: Buffer.from(chunk).toString('base64'), delayMs: at - last }); last = at; }
      return { status: response.status, headers: Object.fromEntries(response.headers), chunks };
    },
  }));
  const dispatchEffect = async request => {
    const handler = handlers.get(JSON.stringify([request?.kind, request?.operation]));
    if (!handler) throw Object.assign(new Error('No fixture effect'), { code: 'unsupported' });
    return structuredClone(await handler(structuredClone(request.input)));
  };
  const acks = [];
  const acknowledgeOrigin = async request => {
    acks.push(structuredClone(request));
    return { acknowledged: true, origin: request.origin, handle: { id: request.handle.id, generation: request.handle.generation }, attemptId: request.attemptId };
  };
  const apiFor = (made, { lineage } = {}) => createRouteApi({ manifest: made.manifest, root: made.root, dispatchEffect, readContext: fakeReadContext({ home }),
    expose: { startTimeoutMs: 30_000 }, ...(acknowledge ? { acknowledgeOrigin } : {}), ...(lineage ? { registryLineage: lineage } : {}) });
  const api = apiFor(registry, { lineage });
  t.after(async () => {
    const control = JSON.parse(await readFile(join(home, `port-${port}`, 'control.json'), 'utf8').catch(() => 'null'));
    if (control) await stopController(control);
  });
  return { home, port, api, acks, dropped, stuck, refusedCloses: () => refusedCloses, transports, routes, registryWith, apiFor };
}

for (const acknowledge of [false, true]) test(`a published route stays on past its proof validity${acknowledge ? ' under a host acknowledgment' : ''}`, async t => {
  const w = await sessionWorld(t, { acknowledge });
  const owner = 'consumer-owner';
  const route = createForward(w.api, { home: w.home }).start({ app: 'faravan', port: w.port, owner, policy: { lifetime: 'session' } });
  w.routes.push(route);
  const seen = invariant(route, { get at() { return Date.now(); } });
  const asked = await until(route, x => x.status === 'needs-you' || x.status === 'off', 30000);
  assert.equal(asked.status, 'needs-you', JSON.stringify(asked.error));
  await route.answer(answerOf(asked.step));
  const on = await until(route, x => x.status === 'on', 30000);
  assert.ok(on, 'published');
  const firstUntil = Date.parse(on.address.validUntil);
  // The controller's proof lasts 15 s; stay past two validity windows.
  const later = await until(route, x => x.status === 'on' && Date.parse(x.address.verifiedAt) > firstUntil + 15_000, 60000);
  assert.ok(later, 'a proof completed beyond both windows');
  assert.equal(later.status, 'on', `still on after its first proof lapsed: ${JSON.stringify(later.down)}`);
  assert.ok(Date.parse(later.address.validUntil) > firstUntil, 'a fresher proof');
  assert.equal(later.address.url, on.address.url);
  const down = seen.find(x => x.status === 'down');
  assert.equal(down, undefined, `never down for a healthy route: ${JSON.stringify(down && { down: down.down, address: down.address, error: down.error, revision: down.revision })}`);
  if (acknowledge) {
    // A session controller asks the host once per allocated origin; its re-proofs run under that acknowledgment.
    assert.ok(w.acks.length >= 1, 'the host acknowledged the allocated origin');
    assert.ok(w.acks.every(ack => ack.owner === owner), 'under the app\'s own owner id, no extra owner to admit');
    assert.ok(w.acks.some(ack => ack.operationId === on.operationId), 'the start\'s operation id matches the snapshot');
  }
  await route.stop();
});

// A host interface change is a separate reason to take a route down. Keep the
// network fixed while these fixtures drop only the provider's relay.
const steadyNetwork = () => ({ eth0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] });

test('an address the relay drops while the provider stays up is down at the first failed check, then replaced under the same approval', async t => {
  const w = await sessionWorld(t);
  const route = createForward(w.api, { home: w.home, networkInterfaces: steadyNetwork }).start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
  w.routes.push(route);
  const seen = invariant(route, { get at() { return Date.now(); } });
  const changes = [];
  route.on('change', event => changes.push(event));
  const asked = await until(route, x => x.status === 'needs-you' || x.status === 'off', 30000);
  assert.equal(asked.status, 'needs-you', JSON.stringify(asked.error));
  await route.answer(answerOf(asked.step));
  const on = await until(route, x => x.status === 'on', 30000);
  const first = on.address.url;
  const live = () => [...w.transports.values()].filter(r => r.url === first).length;
  assert.equal(live(), 1);
  // The relay drops the address; the provider's process is still present.
  const droppedAt = Date.now();
  w.dropped.add(new URL(first).origin);
  const down = await until(route, x => x.status === 'down' && x.down.cause !== 'unknown', 30000);
  const downAt = Date.now();
  assert.equal(down.down.cause, 'provider', JSON.stringify(down.down));
  assert.equal(down.down.retrying, true);
  assert.equal(down.address, null);
  const back = await until(route, x => x.status === 'on' && x.address.url !== first, 60000);
  const backAt = Date.now();
  assert.ok(back, 'a new address is proved');
  assert.equal(live(), 0, 'the dropped route was removed');
  assert.deepEqual(changes.map(c => [c.oldOrigin, c.newOrigin]), [[first, back.address.url]]);
  assert.ok(!seen.some(x => x.status === 'needs-you' && x.revision > on.revision), 'the unchanged approval is reused');
  const after = seen.slice(seen.findIndex(x => x.revision === down.revision));
  assert.ok(!after.some(x => x.status === 'on' && x.address.url === first), 'never on again at the dropped address');
  t.diagnostic(`detected ${downAt - droppedAt} ms after the drop; down for ${backAt - downAt} ms until the new address was proved`);
  const off = await route.stop();
  assert.equal(off.cleanup.state, 'confirmed');
  assert.equal(w.transports.size, 0);
});

test('an app that stops listening behind its address is shown as down, and nothing is removed: the same address is back when it listens again', async t => {
  let app;
  const listen = port => new Promise(resolve => { app = http.createServer((req, res) => res.end('fixture-app')); app.listen(port, '127.0.0.1', resolve); });
  const leave = () => new Promise(resolve => { app.closeAllConnections(); app.close(resolve); });
  await listen(0);
  t.after(() => app.listening && leave());
  const w = await sessionWorld(t, { port: app.address().port });
  let checked = 0;
  const api = { ...w.api, routeStatus: async request => { const view = await w.api.routeStatus(request); if (view.verification?.status === 'verified') checked++; return view; } };
  const route = createForward(api, { home: w.home, pollMs: 200 }).start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
  w.routes.push(route);
  invariant(route, { get at() { return Date.now(); } });
  const events = [];
  for (const type of ['down', 'back', 'change']) route.on(type, () => events.push(type));
  const asked = await until(route, x => x.status === 'needs-you' || x.status === 'off', 30000);
  await route.answer(answerOf(asked.step));
  const on = await until(route, x => x.status === 'on', 30000);
  assert.ok(on, 'published');
  await leave();
  checked = 0;
  const down = await until(route, x => x.status === 'down', 3000);
  assert.ok(down, `still ${route.snapshot().status} while every visitor gets an error`);
  assert.deepEqual([down.down.cause, down.down.retrying, down.exposure, down.error], ['app-not-listening', true, 'published', null]);
  // The address itself stays proven through the gate, past the first proof's validity.
  assert.ok(await waitFor(() => checked >= 2, 30000), 'the address is still checked');
  const later = route.snapshot();
  assert.deepEqual([later.status, later.down.since, later.address], ['down', down.down.since, null], 'a check of the address does not turn it on');
  assert.equal(w.transports.size, 1, 'nothing is removed or opened');
  await listen(w.port);
  const back = await until(route, x => x.status === 'on', 5000);
  assert.equal(back?.address.url, on.address.url, 'the same address');
  assert.deepEqual(events, ['down', 'back']);
});

test('gozar status lists an attached address that another program opened, and no longer after it is closed', async t => {
  const w = await sessionWorld(t);
  const route = createForward(w.api, { home: w.home }).start({ app: 'faravan', port: w.port, way: 'fw-live-session:attached' });
  w.routes.push(route);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you' || x.status === 'off', 30000)).step));
  const { address } = await until(route, x => x.status === 'on', 30000);
  const { handle } = (await openForwardState({ home: w.home, app: 'faravan' }).read()).run;
  const cli = fileURLToPath(new URL('../../bin/gozar.mjs', import.meta.url));
  const status = (...flags) => new Promise(resolve => {
    const child = spawn(process.execPath, [cli, 'status', ...flags], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, GOZAR_HOME: w.home } });
    let out = ''; child.stdout.on('data', chunk => { out += chunk; }); child.once('close', () => resolve(out));
  });
  const [text, json] = await Promise.all([status(), status('--json')]);
  assert.deepEqual(JSON.parse(json).attachedRoutes.map(item => [item.handle, item.provider, item.origin, item.state, item.cleanup, item.error]),
    [[handle, 'fw-live-session', address.url, 'usable', 'none', undefined]]);
  assert.match(text, /Attached addresses/);
  assert.ok(text.includes(address.url) && text.includes(handle.id) && text.includes('gozar close --handle-file'), text);
  await route.stop();
  assert.deepEqual(JSON.parse(await status('--json')).attachedRoutes, []);
});

// --- Ways: what the app needs, the plan, a chosen way --------------------------------------------------------

/** Catalog rows for several providers; each test lists them by kind, built for the query's target. */
function rowsOf(s, list) {
  let serial = 0;
  return query => list.filter(row => (row.kind ?? 'session') === query.usage.kind)
    .map(row => candidate({ ...row, target: query.target, token: `tok-${row.providerId}-${++serial}`, expiresAt: iso(s.clock.at + 3_600_000),
      requirements: { reach: query.requirements.reach, transport: query.requirements.transport } }));
}
const ownAction = () => setupAction({ id: 'origin', kind: 'provide-value', label: 'Provide the HTTPS address you run',
  valueFormat: 'https-origin', valueLabel: 'HTTPS address' });
const WAYS = () => [
  { providerId: 'quick-trial', rank: 1, stability: 'ephemeral' },
  { providerId: 'steady-name', rank: 2, stability: 'stable' },
  { providerId: 'needs-setup', rank: 1, stability: 'stable', action: setupAction({ id: 'sign-in', step: { purpose: 'authorize' } }) },
  { providerId: 'home-network', rank: 1, reach: 'lan', transport: 'http', vantage: 'lan', stability: 'stable' },
];

test('needs are checked when the route starts: plain HTTP only on a local network, known fields only', async t => {
  const s = await scripted(t);
  for (const needs of [{ reach: 'internet', transport: 'http' }, { reach: 'tailnet', transport: 'http' }, { reach: 'moon' }, { speed: 'fast' }, { addressMayChange: 'no' }])
    assert.throws(() => s.start({ needs }), { code: 'invalid_input' }, JSON.stringify(needs));
  assert.throws(() => s.start({ way: 'not a way' }), { code: 'invalid_input' });
  await assert.rejects(s.engine()({ app: 'faravan', port: s.port, needs: { reach: 'lan' } }), { code: 'invalid_input' }, 'the 0.5 call takes no needs');
});

test('plan lists the ways recommended first, changes nothing, and gives absent ways their reasons', async t => {
  const s = await scripted(t);
  s.w.rows = rowsOf(s, WAYS());
  const ways = await s.engine().plan({ app: 'faravan', port: s.port });
  assert.deepEqual(ways.map(way => way.id), ['quick-trial:session', 'steady-name:session', 'needs-setup:session']);
  assert.deepEqual(ways.map(way => [way.steps, way.asks]), [[1, ['approve']], [1, ['approve']], [2, ['approve']]]);
  assert.deepEqual(ways.map(way => way.addressMayChange), [true, false, false]);
  assert.ok(ways.every(way => way.reach === 'internet' && way.words.name && way.facts.length));
  assert.equal(s.count('expose') + s.count('runSetupAction') + s.count('storeSecret'), 0, 'read-only');
  assert.equal(await s.state(), null, 'nothing written');
  const absent = await s.engine().plan.diagnostics({ app: 'faravan', port: s.port });
  assert.deepEqual(absent.map(row => [row.way, row.missing]), [['home-network:session', ['public-internet-https']]]);
  const stable = await s.engine().plan({ app: 'faravan', port: s.port, needs: { addressMayChange: false } });
  assert.deepEqual(stable.map(way => way.id), ['steady-name:session', 'needs-setup:session']);
  const absentStable = await s.engine().plan.diagnostics({ app: 'faravan', port: s.port, needs: { addressMayChange: false } });
  assert.deepEqual(absentStable.find(row => row.way === 'quick-trial:session').missing, ['stable address']);
  const lan = await s.engine().plan({ app: 'faravan', port: s.port, needs: { reach: 'lan', transport: 'http' } });
  assert.deepEqual(lan.map(way => [way.id, way.reach]), [['home-network:session', 'lan']]);
  await assert.rejects(s.engine().plan({ app: 'faravan', port: s.port, way: 'quick-trial:session' }), { code: 'invalid_input' });
});

// The words a way's definition gives a person (the shape of definition.json's adapter.person).
const PERSON = {
  title: 'Temporary address', sentenceName: 'the temporary address',
  address: 'You get a public web address for a quick test.', cost: 'It is free and needs no account.',
  needs: 'The ssh command must already be on this computer.', readers: 'The relay carries everything that passes through and can read it.',
  confirm: { title: 'Turn on a temporary address?',
    body: '{app} will get a public web address. It is free and needs no account. The relay carries everything that passes through and can read it.' },
};

test('plan and the route name a way in the words its definition gives a person, and in its label when it gives none', async t => {
  const s = await scripted(t);
  s.w.rows = rowsOf(s, [{ providerId: 'quick-trial', rank: 1, stability: 'ephemeral', person: PERSON }, { providerId: 'steady-name', rank: 2, stability: 'stable' }]);
  const ways = await s.engine().plan({ app: 'faravan', port: s.port, appName: 'DataConnect' });
  const support = id => ['Fixture ' + id + ' (' + id + ':session)', 'Needs: Fixture prerequisites.', 'Cost: Fixture cost.', 'Address stability: ' +
    (id === 'quick-trial' ? 'ephemeral' : 'stable'), 'Address scope: fixture', 'The provider can read the traffic: yes',
    'Others who can read the traffic: fixture edge', 'Who sees the connection details: none listed', 'Disclosure: Fixture disclosure disc-1.'].join('\n');
  assert.deepEqual(ways.map(way => way.words), [
    { name: 'Temporary address', address: PERSON.address, cost: PERSON.cost, needs: PERSON.needs, readers: PERSON.readers,
      confirm: { title: PERSON.confirm.title, body: PERSON.confirm.body.replace('{app}', 'DataConnect') }, support: support('quick-trial') },
    { name: 'Fixture steady-name', address: null, cost: null, needs: null, readers: null, confirm: null, support: support('steady-name') },
  ]);
  const unnamed = await s.engine().plan({ app: 'faravan', port: s.port });
  assert.match(unnamed[0].words.confirm.body, /^This app will get a public web address\./, 'the default app name');
  const route = s.start({ way: 'quick-trial:session' });
  invariant(route, s.clock);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  const on = await until(route, x => x.status === 'on' || x.status === 'off', 5000);
  assert.equal(on?.status, 'on', JSON.stringify(route.snapshot()));
  assert.deepEqual(on.way.words, { name: 'Temporary address' });
  await route.stop();
});

test('appName is the app as a person knows it: 1..64 printable characters, shown as typed', async t => {
  const s = await scripted(t);
  s.w.rows = rowsOf(s, [{ providerId: 'quick-trial', rank: 1, stability: 'ephemeral', person: PERSON }]);
  for (const appName of ['', ' ', '   ', 'x'.repeat(65), 'two\nlines', 'tab\there', 'bell\u0007', 'right\u202Eleft', 'mark\u200F', '\u200D', '\u200C \u200D', 7, null, {}]) {
    assert.throws(() => s.start({ appName }), { code: 'invalid_input', message: /appName/ }, JSON.stringify(appName));
    await assert.rejects(s.engine().plan({ app: 'faravan', port: s.port, appName }), { code: 'invalid_input', message: /appName/ }, JSON.stringify(appName));
  }
  for (const appName of ['x', 'x'.repeat(64), 'Data$&Connect', "It's $1 $' $\` $$", 'Données ✓', '\u{1F469}\u200D\u{1F4BB} Studio'])
    assert.equal((await s.engine().plan({ app: 'faravan', port: s.port, appName }))[0].words.confirm.body.split(' will get')[0], appName, appName);
});

test('the approval step shows the way\'s confirmation, with the app named and the technical text kept for support', async t => {
  const s = await scripted(t);
  s.w.rows = rowsOf(s, [{ providerId: 'quick-trial', rank: 1, stability: 'ephemeral', person: PERSON }]);
  const route = s.start({ appName: 'Data$&Connect' });
  invariant(route, s.clock);
  const asked = (await until(route, x => x.status === 'needs-you')).step;
  const technical = ['Publish faravan at a public HTTPS address through Fixture quick-trial',
    'The route reaches public internet clients over HTTPS and lasts for this managed session.', 'Fixture disclosure disc-1.',
    'Sends to: 127.0.0.1:' + s.port].join('\n');
  assert.deepEqual(asked.words, { title: PERSON.confirm.title, body: PERSON.confirm.body.replace('{app}', () => 'Data$&Connect'), help: null, support: technical });
  assert.equal(asked.words.body.startsWith('Data$&Connect will get'), true);
  await route.stop();

  // A way whose definition gives no person words keeps the technical title, body and help; support is the same text.
  s.w.rows = rowsOf(s, [{ providerId: 'steady-name', rank: 1, stability: 'stable' }]);
  const plain = s.start({ appName: 'Data$&Connect' });
  const step = (await until(plain, x => x.status === 'needs-you')).step;
  assert.deepEqual(step.words, { title: 'Publish faravan at a public HTTPS address through Fixture steady-name',
    body: 'Fixture disclosure disc-1.',
    help: 'The route reaches public internet clients over HTTPS and lasts for this managed session.',
    support: ['Publish faravan at a public HTTPS address through Fixture steady-name',
      'The route reaches public internet clients over HTTPS and lasts for this managed session.', 'Fixture disclosure disc-1.',
      'Sends to: 127.0.0.1:' + s.port].join('\n') });
  await plain.stop();
});

test('a saved approval survives a change of words only, and does not survive a change of what it covers', async t => {
  const s = await scripted(t);
  const reworded = { ...PERSON, title: 'A quick address', address: 'Reworded.', cost: 'Reworded cost.', readers: 'Reworded readers.',
    confirm: { title: 'Reworded?', body: '{app} reworded.' } };
  const publish = async (row, request) => {
    s.w.rows = rowsOf(s, [row]);
    const route = s.start(request);
    const seen = await until(route, x => x.status === 'needs-you' || x.status === 'on');
    const asked = seen.step ?? null;
    if (asked) await route.answer(answerOf(asked));
    await until(route, x => x.status === 'on');
    await route.stop();
    return asked;
  };
  const row = { providerId: 'quick-trial', rank: 1, stability: 'ephemeral', person: PERSON };
  assert.equal((await publish(row))?.reason, 'first-time', 'seeded: the first turn-on asks');
  const [before] = await s.engine().plan({ app: 'faravan', port: s.port });
  assert.equal(before.steps, 0, 'plan counts the saved approval');
  // Only the words change: the way's title, its four sentences, its confirmation, the app's name and the label.
  s.w.rows = rowsOf(s, [{ ...row, person: reworded, label: 'Fixture renamed' }]);
  const [after] = await s.engine().plan({ app: 'faravan', port: s.port, appName: 'Another App' });
  assert.deepEqual([after.words.name, after.steps], ['A quick address', 0], 'plan still counts it approved');
  const asked = await publish({ ...row, person: reworded, label: 'Fixture renamed' }, { appName: 'Another App' });
  assert.equal(asked, null, 'no new approval prompt');
  assert.equal((await publish({ ...row, person: null })), null, 'nor when the way gives no words at all');
  // A consent fact changes (the address may no longer change, a disclosed fact): the person is asked again.
  const changed = await publish({ ...row, person: reworded, stability: 'stable' });
  assert.equal(changed?.reason, 'changed');
  assert.deepEqual([changed.words.title, changed.words.body], ['Reworded?', 'This app reworded.']);
});

test('plan lists each provider once, its recommended way, and own-address is durable by default and a session under a session policy', async t => {
  const s = await scripted(t);
  const own = kind => ({ providerId: 'own-address', kind, ownership: 'external-owned', needsAccount: null, vantage: 'this-device', stability: 'stable', person: PERSON });
  s.w.rows = rowsOf(s, [own('session'), own('durable'), { providerId: 'quick-trial', rank: 1, stability: 'ephemeral', person: PERSON }]);
  const ids = async request => (await s.engine().plan({ app: 'faravan', port: s.port, ...request })).map(way => way.id);
  // The first row is the way a start takes. It takes the person's own address only when that is chosen, so that is the last row.
  assert.deepEqual(await ids({}), ['quick-trial:session', 'own-address:durable']);
  assert.deepEqual(await ids({ policy: { lifetime: 'session' } }), ['quick-trial:session', 'own-address:session']);
  assert.deepEqual(await ids({ policy: { lifetime: 'lasting' } }), ['own-address:durable']);
  const started = s.start();
  await started.answer(answerOf((await until(started, x => x.status === 'needs-you')).step));
  assert.equal((await until(started, x => x.status === 'on')).way.id, 'quick-trial:session');
  await started.stop();
  // A durable way that needs setup does not outrank a session way that is ready: the kept way is the recommended one.
  s.w.rows = rowsOf(s, [{ providerId: 'both', kind: 'durable', rank: 1, stability: 'stable', action: setupAction({ id: 'sign-in', step: { purpose: 'authorize' } }) },
    { providerId: 'both', kind: 'session', rank: 1, stability: 'stable' }]);
  const [kept, ...rest] = await s.engine().plan({ app: 'faravan', port: s.port });
  assert.deepEqual([kept.id, kept.steps, rest.length], ['both:session', 1, 0]);
  // The ready durable way is the kept one when both are usable.
  s.w.rows = rowsOf(s, [{ providerId: 'both', kind: 'session', rank: 1, stability: 'stable' }, { providerId: 'both', kind: 'durable', rank: 2, stability: 'stable' }]);
  assert.deepEqual(await ids({}), ['both:durable']);
  // The absent ways are not deduped away: diagnostics still says why each is out.
  assert.ok(Array.isArray(await s.engine().plan.diagnostics({ app: 'faravan', port: s.port })));
});

test('an app that needs an address that does not change never gets one that may change', async t => {
  const s = await scripted(t);
  s.w.rows = rowsOf(s, WAYS());
  const route = s.start({ needs: { addressMayChange: false } });
  invariant(route, s.clock);
  const asked = await until(route, x => x.status === 'needs-you');
  assert.match(asked.step.words.title, /Fixture steady-name/);
  await route.answer(answerOf(asked.step));
  const on = await until(route, x => x.status === 'on');
  assert.equal(on.way.id, 'steady-name:session');
  assert.equal(on.address.canChange, false);
  assert.equal(s.w.calls.find(([name]) => name === 'catalogRoutes')[1].requirements.address, 'stable');
  await route.stop();
});

test('a chosen way is the one used, even when another ranks first', async t => {
  const s = await scripted(t);
  s.w.rows = rowsOf(s, WAYS());
  const route = s.start({ way: 'steady-name:session' });
  const asked = await until(route, x => x.status === 'needs-you');
  assert.match(asked.step.words.title, /Fixture steady-name/);
  await route.answer(answerOf(asked.step));
  assert.equal((await until(route, x => x.status === 'on')).way.id, 'steady-name:session');
  assert.ok(s.w.calls.filter(([name]) => name === 'catalogRoutes').every(([, query]) => query.providerId === 'steady-name'));
  await route.stop();
  const gone = s.start({ way: 'absent-provider:session' });
  const off = await until(gone, x => x.status === 'off');
  assert.equal(off.error.code, 'requirements_unsatisfied');
});

test('on a local network: plain HTTP to a private address turns on; this computer\'s own address never does', async t => {
  for (const [url, expected] of [['http://192.168.1.20:8080', 'on'], ['http://127.0.0.1:8080', 'off'],
    ['http://[::ffff:7f00:1]:8080', 'off']]) {
    const s = await scripted(t, { url });
    s.w.vantage = 'lan';
    s.w.rows = rowsOf(s, WAYS());
    const route = s.start({ needs: { reach: 'lan', transport: 'http' } });
    invariant(route, s.clock);
    const asked = await until(route, x => x.status === 'needs-you');
    assert.equal(asked.step.reach, 'lan');
    assert.match(asked.step.words.body ?? '', /Fixture disclosure/);
    assert.match(asked.step.words.help, /plain HTTP/);
    await route.answer(answerOf(asked.step));
    const settled = await until(route, x => x.status === 'on' || x.status === 'off', 5000);
    assert.equal(settled?.status, expected, `${url}: ${JSON.stringify(route.snapshot())}`);
    if (expected === 'on') {
      assert.deepEqual([settled.address.reach, settled.address.check.vantage], ['lan', 'lan']);
      assert.equal((await s.state()).origin.url, url, 'the record keeps the local network origin');
    } else {
      assert.equal(settled.error.code, 'provider_unavailable');
      assert.equal(settled.exposure, 'none', 'the address that could not serve was removed');
      assert.equal(s.w.routes.size, 0);
    }
    await route.stop();
  }
});

test('an address the owner runs: chosen as a way, its HTTPS origin checked by Gozar, its reach and check shown before approval', async t => {
  const s = await scripted(t, { url: 'https://app.owner.example' });
  s.w.vantage = 'this-device';
  let origin = null;
  const own = () => origin
    ? { providerId: 'own-address', ownership: 'external-owned', needsAccount: null, vantage: 'this-device', stability: 'stable' }
    : { providerId: 'own-address', ownership: 'external-owned', needsAccount: null, vantage: 'this-device', stability: 'stable', action: ownAction() };
  s.w.rows = query => rowsOf(s, [...WAYS(), own()])(query);
  s.w.setup = {
    run(request) { origin = request.value; return { state: 'complete', revision: 1, nextAction: null, scope: { scopeId: 'scope-1', configurationRevision: 'cfg-1' } }; },
    read() { return { state: 'complete', revision: 1, nextAction: null }; },
  };
  const listed = await s.engine().plan({ app: 'faravan', port: s.port });
  assert.deepEqual(listed.find(way => way.id === 'own-address:session')?.asks, ['value', 'approve'], 'listed as a way it can be');
  const unchosen = s.start({});
  const first = await until(unchosen, x => x.status === 'needs-you');
  assert.doesNotMatch(first.step.words.title, /own-address/, 'never picked unless chosen');
  await unchosen.stop();

  const route = s.start({ way: 'own-address:session' });
  invariant(route, s.clock);
  const ask = await until(route, x => x.status === 'needs-you');
  assert.ok(ask, JSON.stringify(route.snapshot()));
  assert.deepEqual([ask.step.kind, ask.step.format], ['value', 'https-origin']);
  for (const bad of ['http://app.owner.example', 'https://app.owner.example/path', 'not an address'])
    await assert.rejects(route.answer(answerOf(ask.step, { value: bad })), { code: 'invalid_input', message: /https-origin/ }, bad);
  assert.equal(s.count('runSetupAction'), 0, 'nothing acted on a malformed address');
  await route.answer({ stepId: ask.step.id, stepRevision: ask.step.revision, generation: ask.step.generation, value: 'https://app.owner.example/' });
  assert.ok(await waitFor(() => origin !== null, 5000), 'the setup ran');
  assert.equal(origin, 'https://app.owner.example', 'the checked origin is what Gozar used');
  const approve = await until(route, x => x.status === 'needs-you' && x.step.kind === 'approve');
  assert.deepEqual([approve.step.reach, approve.step.check.vantage], ['internet', 'this-device']);
  await route.answer(answerOf(approve.step));
  const on = await until(route, x => x.status === 'on');
  assert.deepEqual([on.way.id, on.address.url, on.address.check.vantage], ['own-address:session', 'https://app.owner.example', 'this-device']);
  await route.stop();
});

test('an address the relay drops whose removal cannot be confirmed blocks a new route until removal is confirmed, then the route comes back', async t => {
  const w = await sessionWorld(t);
  const route = createForward(w.api, { home: w.home, networkInterfaces: steadyNetwork }).start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
  w.routes.push(route);
  const seen = invariant(route, { get at() { return Date.now(); } });
  const asked = await until(route, x => x.status === 'needs-you', 30000);
  await route.answer(answerOf(asked.step));
  const on = await until(route, x => x.status === 'on', 30000);
  const first = new URL(on.address.url).origin;
  const firstHandle = (await openForwardState({ home: w.home, app: 'faravan' }).read()).run.handle;
  // The relay drops the address and the provider's helper cannot be confirmed closed.
  const droppedAt = Date.now();
  w.dropped.add(first);
  w.stuck.add(first);
  const down = await until(route, x => x.status === 'down' && x.down.cause !== 'unknown', 30000);
  assert.equal(down.down.cause, 'provider');
  const removing = await until(route, x => x.status === 'down' && x.cleanup.state === 'unconfirmed' && x.cleanup.next?.retrying, 30000);
  assert.ok(removing, 'the outage does not wait silently');
  assert.equal(removing.cleanup.next.retrying, true, JSON.stringify(removing.cleanup));
  assert.match(removing.cleanup.next.words, /earlier address/);
  assert.notEqual(removing.exposure, 'none', 'the earlier route may still exist');
  assert.equal(removing.down.retrying, true);
  // A route that may still be live blocks a new one: nothing opens while its removal is unconfirmed.
  const refused = w.refusedCloses();
  assert.ok(await waitFor(() => w.refusedCloses() > refused, 30000), 'the earlier removal was retried');
  assert.deepEqual((await openForwardState({ home: w.home, app: 'faravan' }).read()).run.handle, firstHandle, 'still the one route');
  assert.ok(!seen.some(x => x.status === 'on' && x.revision > down.revision), 'no second route while the first may be live');
  const settledAt = Date.now();
  w.stuck.clear();
  const back = await until(route, x => x.status === 'on' && x.address.url !== on.address.url, 60000);
  const backAt = Date.now();
  assert.ok(back, `back on a new address: ${JSON.stringify(route.snapshot())}`);
  assert.equal(back.cleanup.state, 'none');
  assert.equal(back.exposure, 'published');
  assert.ok(!seen.some(x => x.status === 'on' && x.address.url === on.address.url && x.revision > down.revision));
  t.diagnostic(`down ${Date.parse(down.down.since) - droppedAt} ms after the drop; on again ${backAt - settledAt} ms after the earlier route could be removed`);
  await route.stop();
});

/** The first close leaves the helper process of the removed session alive for `ms`, as on a slow computer. Its place is taken by a process of this test. */
function slowToEnd(t, w, ms) {
  const control = join(w.home, `port-${w.port}`, 'control.json');
  let once = false;
  return { ...w.api, closeRoute: async request => {
    const saved = JSON.parse(await readFile(control, 'utf8')), closed = await w.api.closeRoute(request);
    if (once || closed.cleanup?.state !== 'confirmed') return closed;
    once = true;
    assert.ok(await waitFor(async () => await processIdentity(saved.pid) !== saved.startIdentity, 10_000), 'the real one has ended');
    const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], { stdio: 'ignore' });
    t.after(() => { child.kill('SIGKILL'); });
    await writeFile(control, JSON.stringify({ ...saved, pid: child.pid, startIdentity: await processIdentity(child.pid) }), { mode: 0o600 });
    return closed;
  } };
}

// Longer than one open waits for it, and shorter.
for (const ms of [14_000, 2_000]) test(`a lost address is replaced although the helper process of the earlier one needs ${ms / 1000} s more to end`, async t => {
  const w = await sessionWorld(t);
  const route = createForward(slowToEnd(t, w, ms), { home: w.home }).start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
  w.routes.push(route);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you', 30000)).step));
  const on = await until(route, x => x.status === 'on', 30000);
  w.dropped.add(new URL(on.address.url).origin);
  assert.ok(await until(route, x => x.status === 'down', 30000), 'down');
  const next = await until(route, x => x.status === 'off' || x.status === 'on' && x.address.url !== on.address.url, 60000);
  assert.deepEqual([next?.status, next?.error ?? null], ['on', null], JSON.stringify(route.snapshot()));
});

test('an address turned off and on again at once opens, although the helper process of the earlier one is still ending', async t => {
  const w = await sessionWorld(t);
  const gozar = createForward(slowToEnd(t, w, 2_000), { home: w.home });
  const first = gozar.start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
  w.routes.push(first);
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you', 30000)).step));
  await until(first, x => x.status === 'on', 30000);
  await first.stop();
  const again = gozar.start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
  w.routes.push(again);
  const next = await until(again, x => ['on', 'off', 'needs-you'].includes(x.status), 30000);
  assert.deepEqual([next?.status, next?.error ?? null], ['on', null], JSON.stringify(again.snapshot()));
});

test('a real removal that is confirmed but could not be saved is confirmed again, and then the route comes back', async t => {
  const w = await sessionWorld(t);
  const { fault, openState } = faultyState();
  const route = createForward(w.api, { home: w.home, openState }).start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
  w.routes.push(route);
  const asked = await until(route, x => x.status === 'needs-you', 30000);
  await route.answer(answerOf(asked.step));
  const on = await until(route, x => x.status === 'on', 30000);
  const { handle } = (await openForwardState({ home: w.home, app: 'faravan' }).read()).run;
  fault.when = next => next.run.id && !next.run.handle && fault.hits < 2;
  w.dropped.add(new URL(on.address.url).origin);
  const back = await until(route, x => x.status === 'on' && x.address.url !== on.address.url, 60000);
  assert.ok(back, `back on a new address: ${JSON.stringify(route.snapshot())}`);
  assert.equal(fault.hits, 2);
  assert.notDeepEqual((await openForwardState({ home: w.home, app: 'faravan' }).read()).run.handle, handle);
  await route.stop();
});

// --- Staying up ----------------------------------------------------------------------------------------------

test('a lost route the app still wants is retried until it is back: down stays retrying from the same moment', async t => {
  const s = await scripted(t);
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  invariant(route, s.clock);
  const halted = [];
  route.on('halted', event => halted.push(event));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  // The route is gone, and the provider refuses every new route for longer than the 0.5 retry budget.
  let refusals = 0;
  const expose = s.w.api.expose;
  s.w.api.expose = async request => { if (refusals < 8) { refusals++; throw Object.assign(new Error('provider down'), { code: 'provider_unavailable' }); } return expose(request); };
  const firstId = [...s.w.routes.keys()][0];
  s.w.routes.delete(firstId);
  const down = await until(route, x => x.status === 'down');
  const since = down.down.since;
  await waitFor(() => refusals >= FAST.attempts + 2, 10000);
  const still = route.snapshot();
  assert.equal(still.status, 'down');
  assert.deepEqual([still.down.since, still.down.retrying], [since, true]);
  assert.equal(halted.length, 0, 'it never gives up while the app wants the route');
  const back = await until(route, x => x.status === 'on', 15000);
  assert.ok(back, 'back once the provider answers');
  assert.equal(refusals, 8);
});

/** A state store whose commits fail like a full disk while `fault.when` says so. */
function faultyState() {
  const fault = { when: () => false, hits: 0 };
  const openState = scope => { const real = openForwardState(scope); return { ...real,
    commit: async (next, options) => {
      if (fault.when(next)) { fault.hits++; throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); }
      return real.commit(next, options);
    } }; };
  return { fault, openState };
}

for (const [label, breakIt] of [
  ['the library fails in the removal', (s, state) => {
    const close = s.w.api.closeRoute;
    s.w.api.closeRoute = async request => { if (!state.broken) return close(request); state.hits++; throw Object.assign(new Error('fixture fault'), { code: 'internal_error' }); };
  }],
  ['the state cannot be saved', (s, state) => { state.fault.when = () => { if (state.broken) state.hits++; return state.broken; }; }],
]) test(`a fault while a lost address is removed does not end the retrying: ${label}`, async t => {
  const { fault, openState } = faultyState();
  const s = await scripted(t, { options: { openState } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  invariant(route, s.clock);
  const halted = [];
  route.on('halted', event => halted.push(event));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const state = { broken: true, hits: 0, fault };
  breakIt(s, state);
  const [lost] = s.w.routes.keys();
  s.w.statusScript = async request => { if (request.handle.id === lost) throw Object.assign(new Error('gone'), { code: 'route_not_found' }); return null; };
  await until(route, x => x.status === 'down');
  await waitFor(() => state.hits >= FAST.attempts + 2 || halted.length, 5000);
  const during = route.snapshot();
  assert.deepEqual([halted.map(x => x.code), during.status, during.intent, during.down?.retrying], [[], 'down', 'on', true], 'it goes on trying');
  assert.equal(s.count('expose'), 1, 'nothing opens before the lost route is settled');
  state.broken = false;
  assert.ok(await until(route, x => x.status === 'on', 5000), `on again once the fault is over: ${JSON.stringify(route.snapshot())}`);
  assert.deepEqual([s.count('expose'), s.w.routes.size, s.w.routes.has(lost)], [2, 1, false], 'the lost route is gone and one new one is open');
});

test('a lost address that somebody ended is not opened again without asking, also when that could not be saved at first', async t => {
  const { fault, openState } = faultyState();
  const s = await scripted(t, { options: { openState } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const [lost] = s.w.routes.keys();
  // The library says once who ended it, with the removal; a repeated removal has only the confirmed cleanup to report.
  let told = false;
  s.w.api.closeRoute = async request => { s.w.calls.push(['closeRoute', request]); s.w.routes.delete(request.handle.id);
    const reason = told ? {} : { reason: 'ended-outside' }; told = true; return { cleanup: { state: 'confirmed' }, handle: request.handle, ...reason }; };
  fault.when = next => told && !!next.approval?.endedAt && fault.hits < 3;
  s.w.routes.delete(lost);
  const asked = await until(route, x => x.status === 'needs-you' || x.status === 'on' && s.count('expose') > 1, 15000);
  assert.deepEqual([asked?.status, s.count('expose')], ['needs-you', 1], JSON.stringify(route.snapshot()));
  assert.equal(fault.hits, 3);
});

// One write that fails around the opening of a route: the one that keeps its handle, and the one after it that keeps its origin.
const ONE_LOST_WRITE = [
  ['its handle', next => next.run.phase === 'active' && !!next.run.handle && !next.origin?.url.includes('two')],
  ['its origin', next => !!next.origin?.url.includes('two')],
];
/** The library's own journal names what each operation opened. */
const journalled = s => { s.w.api.listRoutes = async () => ({ routes: [...s.w.routes].map(([id, route]) =>
  ({ handle: { kind: 'session', id, generation: 1 }, operationId: route.operationId, cleanup: { state: 'none' } })) }); };

for (const [label, lostWrite] of ONE_LOST_WRITE) test(`one failed write of ${label} just after a new address opened does not block the later tries, and leaves no second route`, async t => {
  const { fault, openState } = faultyState();
  const s = await scripted(t, { options: { openState } });
  journalled(s);
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  s.w.url = 'https://two.fixture.example';
  fault.when = next => s.count('expose') === 2 && fault.hits < 1 && lostWrite(next);
  s.w.routes.clear();
  const back = await until(route, x => x.status === 'on' && x.address.url.includes('two'), 15000);
  assert.equal(fault.hits, 1, 'the write failed');
  assert.ok(back, `on again after one failed write: ${JSON.stringify(route.snapshot())}`);
  assert.equal(s.w.routes.size, 1, 'the route whose write failed is removed');
  assert.equal(s.count('expose'), 3);
});

for (const [label, lostWrite] of ONE_LOST_WRITE) test(`a first start that ends because ${label} could not be saved leaves no route open`, async t => {
  const { fault, openState } = faultyState();
  const s = await scripted(t, { url: 'https://two.fixture.example', options: { openState } });
  journalled(s);
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  fault.when = next => s.count('expose') === 1 && fault.hits < 1 && lostWrite(next);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  const off = await until(route, x => !!x.error);
  assert.equal(fault.hits, 1, 'the write failed');
  assert.deepEqual([off?.status, off?.exposure, s.w.routes.size], ['off', 'none', 0], JSON.stringify(route.snapshot()));
  // The approval stays: the next start opens the address without asking.
  await route.release({ deadlineMs: 1000 });
  const again = s.start();
  t.after(() => again.stop().catch(() => {}));
  assert.equal((await until(again, x => ['on', 'needs-you', 'off'].includes(x.status)))?.status, 'on');
});

test('a first start whose route could not be saved, nor its removal, says that the route may still be open', async t => {
  const { fault, openState } = faultyState();
  const s = await scripted(t, { options: { openState } });
  journalled(s);
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  fault.when = next => s.count('expose') === 1 && (fault.hits > 0 || (next.run.phase === 'active' && !!next.run.handle));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  const shown = await until(route, x => !!x.error);
  assert.equal(s.w.routes.size, 1, 'it is still open');
  assert.deepEqual([shown?.status, shown?.exposure, shown?.cleanup.state], ['cleanup-unconfirmed', 'unknown', 'unconfirmed'], JSON.stringify(shown));
  // Once it can be saved again, turning it off removes the route.
  fault.when = () => false;
  await route.release({ deadlineMs: 1000 }).catch(() => {});
  assert.equal((await s.engine().settle({ app: 'faravan', intent: 'off' })).status, 'off');
  assert.equal(s.w.routes.size, 0);
});

test('a route that is still held on its older proof while the network is missing keeps its address', async t => {
  const s = await scripted(t, { validMs: 2000, options: { pollMs: 20 } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const [id] = s.w.routes.keys(), held = await s.w.api.routeStatus({ handle: { kind: 'session', id, generation: 1 } });
  // The first check says that the address did not answer; the next ones that the network is missing. The older proof has ended.
  let first = true;
  s.w.statusScript = () => first ? (first = false, { ...held, state: 'unverified', published: null, verification: { status: 'unverified',
    failure: { step: 'connect', request: 'identity', reason: 'TIMEOUT', elapsedMs: 0, limit: null } } }) : ({ ...held, verification: { ...held.verification, validUntil: new Date(0).toISOString(),
    failure: { step: 'name-server', request: null, reason: 'EAI_AGAIN', elapsedMs: 0, limit: null } } });
  const checks = s.count('routeStatus'), down = await until(route, x => x.status === 'down', 15000);
  assert.ok(down, 'down');
  await waitFor(() => s.count('routeStatus') >= checks + 8 || s.count('closeRoute'), 15000);
  assert.deepEqual([route.snapshot().status, s.count('closeRoute'), s.count('expose')], ['down', 0, 1]);
});

test('after the computer sleeps the earlier proof is dropped and the route is proven again at once', async t => {
  const mono = { at: 0, reads: 0 };
  const s = await scripted(t, { validMs: 60_000, options: { monotonicNow: () => { mono.reads++; return mono.at; }, pollMs: 20 } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  invariant(route, s.clock);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const reads = mono.reads;
  assert.ok(await waitFor(() => mono.reads > reads), 'the monitor sampled both clocks');
  const checks = s.count('routeStatus');
  const causes = [];
  route.on('snapshot', x => { if (x.status === 'down') causes.push(x.down.cause); });
  // Wall time jumps an hour; monotonic time does not move (the process was suspended).
  s.clock.at += 3_600_000;
  const again = await waitFor(() => s.count('routeStatus') > checks && route.snapshot().status === 'on', 3000);
  assert.ok(again, 'proven again and on');
  assert.deepEqual([...new Set(causes)], ['sleep'], 'down only while unproven, as a sleep');
  assert.ok(Date.parse(route.snapshot().address.validUntil) > s.clock.at);
});

test('a long gap between monitor ticks with both clocks moved together (a sleep on macOS) also proves the route again', async t => {
  const mono = { at: 0, reads: 0 };
  const s = await scripted(t, { validMs: 7_200_000, options: { monotonicNow: () => { mono.reads++; return mono.at; }, pollMs: 20 } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  invariant(route, s.clock);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const reads = mono.reads;
  assert.ok(await waitFor(() => mono.reads > reads), 'the monitor sampled both clocks');
  const checks = s.count('routeStatus');
  const causes = [];
  route.on('snapshot', x => { if (x.status === 'down') causes.push(x.down.cause); });
  // macOS keeps the monotonic clock counting through sleep: wall and monotonic time both move an hour.
  s.clock.at += 3_600_000;
  mono.at += 3_600_000;
  const again = await waitFor(() => s.count('routeStatus') > checks && route.snapshot().status === 'on', 3000);
  assert.ok(again, 'proven again and on');
  assert.deepEqual([...new Set(causes)], ['sleep'], 'down only while unproven, as a sleep');
});

test('a change of network interfaces proves the route again at once; a failed check then says network', async t => {
  let interfaces = { eth0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] };
  let samples = 0;
  const s = await scripted(t, { validMs: 3_600_000, options: { networkInterfaces: () => { samples++; return interfaces; }, pollMs: 20 } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  invariant(route, s.clock);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const before = samples;
  assert.ok(await waitFor(() => samples > before), 'the monitor sampled the original network');
  let checks = s.count('routeStatus');
  interfaces = { wlan0: [{ address: '198.51.100.7', family: 'IPv4', internal: false }] };
  assert.ok(await until(route, x => s.count('routeStatus') > checks && x.status === 'on', 2000), 'checked at once, not at half the proof validity');
  assert.equal(route.snapshot().status, 'on');
  const firstId = [...s.w.routes.keys()][0];
  s.w.statusScript = request => request.handle.id === firstId ? routeView({ handle: request.handle, state: 'unverified', target: `127.0.0.1:${s.port}` }) : null;
  checks = s.count('routeStatus');
  interfaces = { eth0: [{ address: '192.0.2.11', family: 'IPv4', internal: false }] };
  const down = await until(route, x => x.status === 'down', 3000);
  assert.equal(down.down.cause, 'network');
});

test('a managed route through the gate is started with a fresh mark and an owner lease; a durable or owner-run way with neither', async t => {
  const api = await import('../../packages/gozar-node/api.mjs');
  const cases = [
    ['session', {}, true],
    ['durable', { kind: 'durable' }, false],
    ['owner-run', { rows: [{ providerId: 'own-address', ownership: 'external-owned', rank: 1 }] }, false],
  ];
  for (const [label, { kind, rows }, gated] of cases) {
    const s = await scripted(t, kind ? { kind } : {});
    if (rows) s.w.rows = rowsOf(s, rows);
    const route = s.start(rows ? { way: 'own-address:session' } : {});
    t.after(() => route.stop().catch(() => {}));
    const asked = await until(route, x => x.status === 'needs-you' || x.status === 'off');
    assert.equal(asked.status, 'needs-you', `${label}: ${JSON.stringify(asked.error)}`);
    await route.answer(answerOf(asked.step));
    await until(route, x => x.status === 'on');
    const [, request] = s.w.calls.find(([name]) => name === 'expose');
    if (!gated) {
      assert.equal(request.ingress, undefined, `${label}: no mark`);
      assert.equal(request.ownerLease, undefined, `${label}: no owner lease`);
      continue;
    }
    assert.match(request.ingress?.mark ?? '', /^[A-Za-z0-9_-]{43}$/, `${label}: a fresh mark`);
    assert.equal(request.ownerLease, true);
    // The route is recorded with its mark: a request carrying it came through this route. The rest of this stand-in home was
    // never read from records, so an unmarked request is not called local.
    const handle = [...s.w.routes.keys()].at(-1);
    assert.deepEqual(api.ingress({ headers: { 'gozar-route': request.ingress.mark } }), { through: 'route', routeKey: JSON.stringify(['session', handle]) });
    assert.deepEqual(api.ingress({ headers: {} }), { through: 'unknown' });
    assert.equal(api.mayTreatAsLocal({ ingress: api.ingress({ headers: {} }), exposure: 'none' }), false);
  }
});

test('ingress answers unknown while Gozar does not know every route of the app', async () => {
  // A fresh process has read no home's saved routes yet, so no request is 'not-a-route' and none may be treated as local.
  const source = `const api = await import(${JSON.stringify(new URL('../../packages/gozar-node/api.mjs', import.meta.url).href)});
const answer = api.ingress({ headers: {} });
process.stdout.write(JSON.stringify({ answer, local: api.mayTreatAsLocal({ ingress: answer, exposure: 'none' }) }));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0);
  assert.deepEqual(JSON.parse(out), { answer: { through: 'unknown' }, local: false });
});

// --- Model rules: a stop is final, every provider call is re-checked, nothing is left owed ---------------------

test('setupResult: a setup step that completes after the person stopped is not taken, and the route stays off', async t => {
  const s = await scripted(t);
  const scope = { scopeId: 'scope-1', configurationRevision: 'cfg-1' };
  const entry = setupAction({ id: 'entry', step: { purpose: 'authorize' } });
  s.w.offer = entry;
  let land = null;
  s.w.setup = {
    async run(request) {
      if (request.expectedSetupRevision === 0) return { state: 'authorization-required', revision: 1, nextAction: entry, scope };
      // The step is in flight at the provider when the person stops; it completes afterwards.
      await new Promise(resolve => { land = resolve; });
      s.w.offer = null;
      return { state: 'complete', revision: 2, nextAction: null, scope };
    },
    read() { return { state: 'complete', revision: 2, nextAction: null, scope }; },
  };
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  assert.ok(await waitFor(() => land), 'the setup step is in flight');
  const stopping = route.stop();
  assert.ok(await waitFor(async () => (await s.state()).run.phase === 'stopping'), 'the stop is persisted before anything is waited on');
  const before = s.count('catalogRoutes');
  land();
  await stopping;
  const record = await s.state();
  assert.deepEqual([record.run.phase, record.run.setup, record.cleanup.certainty], ['stopped', null, 'settled']);
  assert.equal(route.snapshot().status, 'off');
  assert.equal(route.snapshot().intent, 'off');
  assert.equal(s.count('catalogRoutes'), before, 'the late completion did not carry the run on');
  assert.equal(s.count('expose'), 0, 'and opened nothing');
});

test('writeTombstone: a route request still on the wire when the person stops is recorded under the stop and removed; exposure is none only after', async t => {
  const s = await scripted(t);
  let land = null;
  const expose = s.w.api.expose;
  s.w.api.expose = async request => { await new Promise(resolve => { land = resolve; }); return expose(request); };
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  assert.ok(await waitFor(() => land), 'the route request is on the wire');
  const stopping = route.stop();
  assert.ok(await waitFor(async () => (await s.state()).run.phase === 'stopping'));
  assert.equal(exposureOf(await s.state(), true), 'applying', 'a request on the wire is not none');
  assert.equal(exposureOf(await s.state(), false), 'unknown');
  land();
  await stopping;
  const record = await s.state();
  assert.deepEqual([record.run.phase, record.cleanup.certainty], ['stopped', 'settled']);
  assert.equal(s.w.routes.size, 0, 'the route that landed after the stop was removed');
  assert.equal(s.count('closeRoute'), 1);
  assert.equal(exposureOf(record, false), 'none');
  assert.equal(route.snapshot().status, 'off');
});

test('sendRefusal: the check right before a provider call refuses a stopping run, a moved-on operation, and an ended or changed approval', () => {
  const run = { id: 'run-1', generation: 2 };
  const record = (change = {}) => ({ run: { id: 'run-1', generation: 2, operationId: 'op-1', handle: null, provider: 'p', phase: 'starting',
    setup: { operationId: 'setup-1', provider: 'p' }, ...change.run }, approval: { fingerprint: 'sha256:a', ...change.approval } });
  const route = { run, operationId: 'op-1', fingerprint: 'sha256:a' };
  assert.equal(sendRefusal(record(), route), null);
  assert.equal(sendRefusal(record(), { run, setupId: 'setup-1' }), null);
  assert.equal(sendRefusal(null, route), 'stopped_by_user');
  assert.equal(sendRefusal(record({ run: { phase: 'stopping' } }), route), 'stopped_by_user');
  assert.equal(sendRefusal(record({ run: { phase: 'stopped' } }), route), 'stopped_by_user');
  assert.equal(sendRefusal(record({ run: { generation: 3 } }), route), 'stopped_by_user', 'another run');
  assert.equal(sendRefusal(record({ run: { operationId: 'op-2' } }), route), 'candidate_stale');
  assert.equal(sendRefusal(record({ run: { handle: { kind: 'session', id: 'r', generation: 1 } } }), route), 'candidate_stale', 'already landed');
  assert.equal(sendRefusal(record({ run: { setup: null } }), { run, setupId: 'setup-1' }), 'candidate_stale');
  assert.equal(sendRefusal(record({ approval: { endedAt: '2026-01-01T00:00:00.000Z' } }), route), 'consent_required', 'the provider ended it');
  assert.equal(sendRefusal(record({ approval: { fingerprint: 'sha256:b' } }), route), 'consent_required', 'another approval');
  assert.equal(sendRefusal({ ...record(), approval: null }, route), 'consent_required');
});

test('settle finishes a stop cut short by a crash, with the route turned off, and gives the snapshot', async t => {
  const s = await scripted(t);
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  await rejects(s.engine().settle({ app: 'faravan' }), 'busy');
  await route.release({ deadlineMs: 1000 });
  // ORCHESTRATION CUT (labeled): the app died after persisting the stop and before removing the route.
  await rewrite(s.home, content => ({ ...content, run: { ...content.run, phase: 'stopping' } }));
  assert.equal(exposureOf(await s.state(), false), 'unknown');
  // The removal cannot be confirmed yet: the snapshot says so, and the debt stays recorded.
  const close = s.w.api.closeRoute;
  s.w.api.closeRoute = async request => { s.w.calls.push(['closeRoute', request]); return { cleanup: { state: 'unconfirmed' } }; };
  const owed = await s.engine().settle({ app: 'faravan' });
  assert.deepEqual([owed.status, owed.intent, owed.cleanup.state, owed.exposure], ['cleanup-unconfirmed', 'off', 'unconfirmed', 'unknown']);
  assert.equal(owed.error?.code, 'cleanup_debt');
  s.w.api.closeRoute = close;
  const done = await s.engine().settle({ app: 'faravan' });
  assert.deepEqual([done.status, done.intent, done.cleanup.state, done.exposure], ['off', 'off', 'confirmed', 'none']);
  assert.equal(s.w.routes.size, 0);
  assert.equal(s.count('expose'), 1, 'settle starts nothing');
  assert.equal((await s.state()).run.phase, 'stopped');
  // Nothing owed: settle is a no-op that still answers.
  assert.equal((await s.engine().settle({ app: 'faravan' })).status, 'off');
  await rejects(s.engine().settle({ app: 'faravan', port: 1 }), 'invalid_input');
});

test('settle answers within its deadline when a provider never answers, and leaves the removal for the next settle', async t => {
  const s = await scripted(t);
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  await route.release({ deadlineMs: 1000 });
  await rejects(s.engine().settle({ app: 'faravan', deadlineMs: 0 }), 'invalid_input');
  const close = s.w.api.closeRoute;
  s.w.api.closeRoute = request => { s.w.calls.push(['closeRoute', request]); return new Promise(() => {}); };  // never answers
  const began = Date.now();
  const owed = await s.engine().settle({ app: 'faravan', intent: 'off', deadlineMs: 300 });
  assert.ok(Date.now() - began < 5000, 'settle does not wait on the provider');
  assert.equal(s.count('closeRoute'), 1, 'the removal was asked once');
  assert.deepEqual([owed.status, owed.intent, owed.cleanup.state, owed.exposure, owed.error?.code],
    ['cleanup-unconfirmed', 'off', 'unconfirmed', 'unknown', 'cleanup_debt']);
  assert.equal(owed.cleanup.next?.retrying, false);
  assert.match(owed.cleanup.next.words, /Settle again/);
  const record = await s.state();
  assert.deepEqual([record.run.phase, record.cleanup.certainty, !!record.run.handle], ['stopped', 'unconfirmed', true], 'the debt keeps the exact route');
  // The app is free at once: the next settle is not refused as busy, and with the provider answering it confirms the removal.
  s.w.api.closeRoute = close;
  const done = await s.engine().settle({ app: 'faravan' });
  assert.deepEqual([done.status, done.intent, done.cleanup.state, done.exposure, done.cleanup.next], ['off', 'off', 'confirmed', 'none', null]);
  assert.equal(s.w.routes.size, 0);
});

for (const answers of [false, true]) test(`settle with intent off saves the stop even when its deadline ends before it reads the record (provider ${answers ? 'answers' : 'never answers'})`, async t => {
  // settle's first read of the record is held until settle has answered: its 1 ms deadline ends first.
  let hold = null;
  const openState = scope => { const real = openForwardState(scope); return { ...real,
    read: async () => { if (hold && hold.skip-- === 0) { const { gate } = hold; hold = null; await gate; } return real.read(); } }; };
  const s = await scripted(t, { options: { openState } });
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const handle = (await s.state()).run.handle;
  await route.release({ deadlineMs: 1000 });
  const close = s.w.api.closeRoute;
  if (!answers) s.w.api.closeRoute = request => { s.w.calls.push(['closeRoute', request]); return new Promise(() => {}); };
  let open;
  hold = { skip: 0, gate: new Promise(resolve => { open = resolve; }) };
  const owed = await s.engine().settle({ app: 'faravan', intent: 'off', deadlineMs: 1 });
  open();
  assert.equal(owed.intent, 'off', JSON.stringify(owed));
  assert.deepEqual([owed.status, owed.cleanup.state, owed.error?.code, owed.cleanup.next?.retrying], ['cleanup-unconfirmed', 'unconfirmed', 'cleanup_debt', false]);
  const record = await s.state();
  assert.deepEqual([record.run.phase, record.cleanup.certainty], ['stopped', 'unconfirmed'], 'the stop is saved as owed cleanup');
  assert.deepEqual(record.run.handle, handle, 'with the exact route to remove');
  // The removal the expired settle may have left running finishes on its own; the next settle confirms it, and nothing reattaches.
  s.w.api.closeRoute = close;
  const done = await s.engine().settle({ app: 'faravan' });
  assert.deepEqual([done.status, done.intent, done.cleanup.state], ['off', 'off', 'confirmed']);
  assert.equal(s.w.routes.size, 0);
  assert.equal(s.count('expose'), 1, 'settle starts nothing');
});

test('settle with intent off still reports owed cleanup when its deadline ends and the stop cannot be saved', async t => {
  const s = await scripted(t);
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  await route.release({ deadlineMs: 1000 });
  // The record turns unreadable once the stop is saved and the removal asked: the expiry can neither read nor save it.
  const dir = join(s.home, 'forward');
  const [file] = (await readdir(dir)).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
  s.w.api.closeRoute = async request => { s.w.calls.push(['closeRoute', request]); await writeFile(join(dir, file), 'not a record'); return new Promise(() => {}); };
  const owed = await s.engine().settle({ app: 'faravan', intent: 'off', deadlineMs: 300 });
  assert.equal(s.count('closeRoute'), 1);
  assert.equal(owed.intent, 'off');
  assert.deepEqual([owed.status, owed.cleanup.state, owed.error?.code, owed.cleanup.next?.retrying], ['cleanup-unconfirmed', 'unconfirmed', 'cleanup_debt', false]);
});

/** A forward state whose reads and writes stop answering while `stall.read` / `stall.commit` is set. */
function stallingState() {
  const stall = { read: false, commit: false };
  const never = () => new Promise(() => {});
  const openState = scope => { const real = openForwardState(scope); return { ...real,
    read: () => stall.read ? never() : real.read(),
    commit: (...args) => stall.commit ? never() : real.commit(...args) }; };
  return { stall, openState };
}

/** settle's answer, or 'no answer' when it has none within `ms`. */
const answerWithin = (promise, ms) => Promise.race([promise.then(x => x, error => error), sleep(ms).then(() => 'no answer')]);

/** The next settle once the earlier one let the app go: it may still be giving its lease back. */
async function settleWhenFree(engine, request) {
  for (let i = 0; ; i++) {
    try { return await engine.settle(request); }
    catch (error) { if (error.code !== 'busy' || i >= 50) throw error; await sleep(20); }
  }
}

test('settle with intent off answers within its deadline and a fixed margin when the saved state never answers, and never says the route is off', async t => {
  const { stall, openState } = stallingState();
  const s = await scripted(t, { options: { openState } });
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  await route.release({ deadlineMs: 1000 });
  stall.read = stall.commit = true;  // from here every read and write of the saved state hangs, the first one included
  const began = Date.now();
  const owed = await answerWithin(s.engine().settle({ app: 'faravan', intent: 'off', deadlineMs: 200 }), 5000);
  assert.notEqual(owed, 'no answer', 'settle answers even though the saved state never does');
  assert.ok(Date.now() - began < 200 + 1000 + 500, `settle answered in ${Date.now() - began} ms`);
  assert.deepEqual([owed.status, owed.intent, owed.cleanup.state, owed.exposure, owed.error?.code],
    ['cleanup-unconfirmed', 'off', 'unconfirmed', 'unknown', 'cleanup_debt'], JSON.stringify(owed));
  assert.match(owed.error.message, /stop could not be saved/);
  assert.equal(s.count('closeRoute'), 0, 'nothing was removed without the stop saved first');
  assert.equal((await s.state()).run.phase, 'active', 'nothing was saved');
  // The app is free again, and once the saved state answers the next settle turns the route off.
  stall.read = stall.commit = false;
  const done = await settleWhenFree(s.engine(), { app: 'faravan', intent: 'off' });
  assert.deepEqual([done.status, done.cleanup.state, done.exposure], ['off', 'confirmed', 'none']);
  assert.equal(s.w.routes.size, 0);
});

test('settle with intent off answers within a fixed margin when the saved state stops answering after the removal was asked', async t => {
  const { stall, openState } = stallingState();
  const s = await scripted(t, { options: { openState } });
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  await route.release({ deadlineMs: 1000 });
  const close = s.w.api.closeRoute;
  s.w.api.closeRoute = request => { s.w.calls.push(['closeRoute', request]); stall.read = stall.commit = true; return new Promise(() => {}); };
  const began = Date.now();
  const owed = await answerWithin(s.engine().settle({ app: 'faravan', intent: 'off', deadlineMs: 200 }), 5000);
  assert.notEqual(owed, 'no answer', 'the expiry does not wait on a read or write that never answers');
  assert.ok(Date.now() - began < 200 + 1000 + 500, `settle answered in ${Date.now() - began} ms`);
  assert.equal(s.count('closeRoute'), 1);
  assert.deepEqual([owed.status, owed.intent, owed.cleanup.state, owed.exposure, owed.error?.code],
    ['cleanup-unconfirmed', 'off', 'unconfirmed', 'unknown', 'cleanup_debt'], JSON.stringify(owed));
  stall.read = stall.commit = false;
  s.w.api.closeRoute = close;
  const done = await settleWhenFree(s.engine(), { app: 'faravan' });
  assert.deepEqual([done.status, done.intent, done.cleanup.state], ['off', 'off', 'confirmed']);
  assert.equal(s.w.routes.size, 0);
});

test('settle with intent off that cannot read the saved state says the stop was not saved', async t => {
  const s = await scripted(t);
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  await route.release({ deadlineMs: 1000 });
  const dir = join(s.home, 'forward');
  const [file] = (await readdir(dir)).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
  await writeFile(join(dir, file), 'not a record');
  const error = await s.engine().settle({ app: 'faravan', intent: 'off', deadlineMs: 2000 }).then(() => null, e => e);
  assert.ok(error, 'settle does not answer as if the route were settled');
  assert.match(error.message, /stop was not saved/);
  assert.equal(s.count('closeRoute'), 0);
  // The app is free again: the refusal holds no lease.
  const again = await s.engine().settle({ app: 'faravan', intent: 'off' }).then(() => null, e => e);
  assert.notEqual(again?.code, 'busy');
});

test('settle acts for the owner the route was started with: omitted, it is read from the record; another owner is refused', async t => {
  const s = await scripted(t);
  const route = s.start({ owner: 'consumer-owner' });
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  await route.release({ deadlineMs: 1000 });
  await rejects(s.engine().settle({ app: 'faravan', owner: 'another-owner', intent: 'off' }), 'route_conflict');
  // Also when the deadline ends before the owner is read: the refusal comes from the expiry, and holds no lease.
  await rejects(s.engine().settle({ app: 'faravan', owner: 'another-owner', intent: 'off', deadlineMs: 1 }), 'route_conflict');
  assert.equal((await s.state()).run.phase, 'active', 'a refused settle changes nothing');
  const off = await s.engine().settle({ app: 'faravan', intent: 'off' });
  assert.deepEqual([off.status, off.cleanup.state], ['off', 'confirmed']);
  assert.equal((await s.state()).owner, 'consumer-owner', 'the record keeps its owner');
  assert.equal(s.w.routes.size, 0);
});

test('startup finishes a stop cut short before it starts: the earlier route is removed, never reattached', async t => {
  const s = await scripted(t);
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  const firstId = [...s.w.routes.keys()][0];
  await first.release({ deadlineMs: 1000 });
  // ORCHESTRATION CUT (labeled): the app died while stopping.
  await rewrite(s.home, content => ({ ...content, run: { ...content.run, phase: 'stopping' } }));
  const second = s.start();
  t.after(() => second.stop().catch(() => {}));
  const on = await until(second, x => x.status === 'on');
  assert.ok(on, JSON.stringify(second.snapshot()));
  assert.ok(!s.w.routes.has(firstId), 'the earlier route was removed');
  assert.equal(s.w.routes.size, 1);
  assert.equal(s.count('expose'), 2, 'a fresh route');
  assert.equal((await s.state()).run.generation, 2, 'under a fresh run');
});

test('fromOtherBoot: a session route recorded in another boot that the library no longer knows is gone, and the next start replaces it without waiting for it', async t => {
  let boot = 'boot-a';
  const s = await scripted(t, { options: { bootId: async () => boot } });
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  assert.equal((await s.state()).bootId, 'boot-a', 'a session route is recorded with its boot');
  const firstId = [...s.w.routes.keys()][0];
  await first.release({ deadlineMs: 1000 });
  // The computer restarted: the route's controller ended with it, and the library holds no record of the route.
  boot = 'boot-b';
  const close = s.w.api.closeRoute;
  s.w.api.closeRoute = async request => { s.w.calls.push(['closeRoute', request]); throw Object.assign(new Error('gone'), { code: 'route_not_found' }); };
  const mark = s.w.calls.length;
  const second = s.start();
  const on = await until(second, x => x.status === 'on');
  s.w.api.closeRoute = close;
  t.after(() => second.stop().catch(() => {}));
  assert.ok(on, JSON.stringify(second.snapshot()));
  const later = s.w.calls.slice(mark);
  assert.ok(!later.some(([name, request]) => name === 'routeStatus' && request.handle.id === firstId), 'the gone route is not waited on');
  assert.equal(s.count('expose'), 2, 'a new route, under the saved approval');
  const record = await s.state();
  assert.notEqual(record.run.handle.id, firstId);
  assert.equal(record.bootId, 'boot-b');
  assert.equal(record.cleanup.certainty, 'settled');
});

test('after the computer restarts with the provider out of reach, an approved session route is retried like a lost one, also by the start after that', async t => {
  let boot = 'boot-a';
  const s = await scripted(t, { options: { bootId: async () => boot } });
  const expose = s.w.api.expose;
  let refusing = true, refusals = 0;
  s.w.api.expose = async request => { if (refusing) { refusals++; throw Object.assign(new Error('no network yet'), { code: 'provider_unavailable' }); } return expose(request); };
  // A start that never had an address still ends with its error.
  const never = s.start();
  await never.answer(answerOf((await until(never, x => x.status === 'needs-you')).step));
  assert.equal((await until(never, x => x.status === 'off'))?.error?.code, 'provider_unavailable');
  assert.equal(refusals, 1);
  await never.release({ deadlineMs: 1000 });
  refusing = false;
  const first = s.start();
  await until(first, x => x.status === 'on');
  await first.release({ deadlineMs: 1000 });

  boot = 'boot-b';
  refusing = true;
  refusals = 0;
  const second = s.start();
  t.after(() => second.stop().catch(() => {}));
  invariant(second, s.clock);
  await waitFor(() => refusals >= FAST.attempts + 2 || second.snapshot().status === 'off', 5000);
  const waiting = second.snapshot();
  assert.deepEqual([waiting.status, waiting.intent, waiting.down?.retrying, waiting.error?.code ?? null], ['down', 'on', true, null], 'an address that was on is waited for');
  assert.equal(s.w.routes.size, 0, 'the route of the earlier boot is removed');
  await second.release({ deadlineMs: 1000 });

  // The computer restarts once more during the outage: the record holds no route now, and the address is still owed.
  boot = 'boot-c';
  refusals = 0;
  const third = s.start();
  t.after(() => third.stop().catch(() => {}));
  const seen = invariant(third, s.clock);
  await waitFor(() => refusals >= FAST.attempts + 2 || third.snapshot().status === 'off', 5000);
  assert.deepEqual([third.snapshot().status, third.snapshot().down?.retrying], ['down', true]);
  refusing = false;
  assert.ok(await until(third, x => x.status === 'on', 5000), 'on once the provider answers');
  assert.ok(!seen.some(x => x.status === 'needs-you'), 'under the saved approval');
  assert.equal(s.w.routes.size, 1);
});

/** An approved address that was on, then a restart of the computer: `before` changes the world in between. */
async function restarted(t, before, { options = {}, start = {} } = {}) {
  let boot = 'boot-a';
  const s = await scripted(t, { options: { ...options, bootId: async () => boot } });
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  await first.release({ deadlineMs: 1000 });
  boot = 'boot-b';
  await before(s);
  const route = s.start(start);
  t.after(() => route.stop().catch(() => {}));
  return { s, route };
}
const refusesToOpen = code => s => { s.w.api.expose = async request => { s.w.calls.push(['expose', request]); throw Object.assign(new Error('fixture refusal'), { code }); }; };

for (const [label, code, before, start] of [
  ['no way gives what the app needs now', 'requirements_unsatisfied', () => {}, { needs: { reach: 'tailnet' } }],
  ['another program holds the address', 'route_conflict', refusesToOpen('route_conflict')],
  ['the service refuses until somebody does a step', 'setup_required', refusesToOpen('setup_required')],
  ['the saved approval is refused', 'consent_mismatch', refusesToOpen('consent_mismatch')],
  ['the address is being handed back', 'handing_back', refusesToOpen('handing_back')],
  ['the service gave another address', 'address_changed', refusesToOpen('address_changed')],
  ['a fault that Gozar does not know', 'internal_error', refusesToOpen('EACCES')],
]) test(`after a restart, a fault that only a person can end is told, not waited for: ${label}`, async t => {
  const { route } = await restarted(t, before, { start });
  const told = await until(route, x => !!x.error, 4000);
  assert.deepEqual([told?.status, told?.intent, told?.error?.code], ['off', 'on', code], JSON.stringify(route.snapshot()));
});

for (const code of ['route_conflict', 'setup_required', 'EACCES']) test(`while a lost address is replaced, no fault ends the retrying, and the address is back by itself: ${code}`, async t => {
  const s = await scripted(t);
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const expose = s.w.api.expose;
  refusesToOpen(code)(s);
  s.w.routes.clear();
  await waitFor(() => s.count('expose') >= FAST.attempts + 2 || route.snapshot().error, 12000);
  assert.deepEqual([route.snapshot().status, route.snapshot().down?.retrying, route.snapshot().error], ['down', true, null]);
  s.w.api.expose = expose;
  assert.equal((await until(route, x => ['on', 'needs-you', 'off'].includes(x.status), 5000))?.status, 'on', JSON.stringify(route.snapshot()));
});

const fails = code => async () => { throw Object.assign(new Error('fixture fault'), { code }); };
for (const [label, before] of [
  ['what a failed opening left cannot be told', s => { refusesToOpen('provider_unavailable')(s); s.w.api.listRoutes = fails('ambiguous_route'); }],
  ['a setup step of the earlier run cannot be read', async s => {
    await rewrite(s.home, content => ({ ...content, run: { ...content.run, setup: { operationId: randomUUID(), provider: content.run.provider } } }));
    s.w.api.readSetupOperation = fails('ambiguous_route'); }],
  ['the removal gets no answer at first, and is then refused', s => { let asked = 0;
    s.w.api.closeRoute = async () => fails(++asked < 3 ? 'provider_unavailable' : 'cleanup_debt')(); }],
]) test(`after a restart, cleanup that only a person can end is told, not waited for: ${label}`, async t => {
  const { s, route } = await restarted(t, before);
  const told = await until(route, x => !!x.error, 4000);
  assert.deepEqual([told?.status, told?.error?.code], ['cleanup-unconfirmed', 'cleanup_debt'], JSON.stringify(route.snapshot()));
  assert.ok(s.count('expose') <= 2 && s.w.routes.size <= 1, 'nothing opens beside it');
});

test('a start that finds the saved state busy says so, and leaves the lasting address that stands alone', async t => {
  let busy = false, hits = 0;
  const openState = scope => { const real = openForwardState(scope); return { ...real, commit: async (next, options) => {
    if (busy) { hits++; throw Object.assign(new Error('fixture lock'), { code: 'busy' }); }
    return real.commit(next, options);
  } }; };
  const s = await scripted(t, { kind: 'durable', options: { openState } });
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  const handle = (await s.state()).run.handle;
  await first.release({ deadlineMs: 1000 });
  busy = true;
  s.w.url = 'https://two.fixture.example';
  const second = s.start();
  t.after(() => second.stop().catch(() => {}));
  await waitFor(() => hits > 0, 4000);
  busy = false;
  const told = await until(second, x => x.error || x.status === 'on', 5000);
  assert.deepEqual([told?.error?.code, s.count('closeRoute'), s.count('expose')], ['busy', 0, 1], JSON.stringify(second.snapshot()));
  assert.deepEqual((await s.state()).run.handle, handle);
});

test('an address that turns out to be ended by somebody only when it is opened again is asked for, not tried without end', async t => {
  const { s, route } = await restarted(t, async s => {
    await rewrite(s.home, content => ({ ...content, downSince: iso(Date.now()), run: { ...content.run, phase: 'starting', handle: null, operationId: null } }));
    s.w.api.expose = async request => { s.w.calls.push(['expose', request]); throw Object.assign(new Error('ended'), { code: 'stopped_by_user', reason: 'ended-outside' }); };
  });
  const asked = await until(route, x => ['needs-you', 'on', 'off'].includes(x.status), 4000);
  assert.deepEqual([asked?.status, s.count('expose')], ['needs-you', 2], JSON.stringify(route.snapshot()));
});

test('while the network is missing the looks get rarer, and the address is back with the network', async t => {
  const s = await scripted(t, { validMs: 600, reconnect: { attempts: 3, baseMs: 100, capMs: 60000 } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  let offline = true;
  const looks = [];
  s.w.statusScript = async () => {
    if (!offline) return null;
    looks.push(performance.now());
    throw Object.assign(new Error('offline'), { code: 'provider_unavailable', reason: 'network' });
  };
  await until(route, x => x.status === 'down');
  assert.ok(await waitFor(() => looks.at(-1) - looks[0] >= 3000), 'the manager kept checking through the backoff');
  const retries = looks.slice(1).filter(at => at - looks[0] < 3000);
  assert.ok(retries.length <= 6, `${retries.length} looks in 3 s`);
  offline = false;
  assert.ok(await until(route, x => x.status === 'on', 8000), JSON.stringify(route.snapshot()));
  assert.deepEqual([s.count('expose'), s.count('closeRoute')], [1, 0]);
});

/** A managed address of `s` that somebody approved and that is on. */
async function turnedOn(t, s) {
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  return route;
}

test('while a lost address is replaced, a list of open addresses that cannot be read does not end the retrying', async t => {
  const s = await scripted(t);
  const route = await turnedOn(t, s);
  const { expose, listRoutes } = s.w.api;
  let unread = 0;
  refusesToOpen('provider_unavailable')(s);
  s.w.api.listRoutes = async () => { unread++; return fails('ambiguous_route')(); };
  s.w.routes.clear();
  await waitFor(() => unread >= 3, 12000);
  assert.deepEqual([route.snapshot().status, route.snapshot().down?.retrying, route.snapshot().error], ['down', true, null]);
  Object.assign(s.w.api, { expose, listRoutes });
  assert.equal((await until(route, x => x.status === 'on', 5000))?.status, 'on', JSON.stringify(route.snapshot()));
});

for (const passing of [1, 2, 3]) test(`after a restart, a setup step that cannot be read is told also when that shows only later: after ${passing}`, async t => {
  const { route } = await restarted(t, async s => {
    await rewrite(s.home, content => ({ ...content, run: { ...content.run, setup: { operationId: randomUUID(), provider: content.run.provider } } }));
    let asked = 0;
    s.w.api.readSetupOperation = async () => fails(++asked <= passing ? 'provider_unavailable' : 'ambiguous_route')();
  });
  const told = await until(route, x => !!x.error || x.status === 'off', 4000);
  assert.deepEqual([told?.status, told?.error?.code], ['cleanup-unconfirmed', 'cleanup_debt'], JSON.stringify(route.snapshot()));
});

test('a lasting address that somebody ended opens again after one answer', async t => {
  const w = await durableWorld(t, 'fw-ended');
  const openings = [];
  const api = { ...w.api, ensureRoute: async request => {
    try { const view = await w.api.ensureRoute(request); openings.push('open'); return view; }
    catch (error) { openings.push(error.reason ?? error.code); throw error; }
  } };
  const start = () => createForward(api, { home: w.home, reconnect: FAST }).start({ app: 'faravan', port: w.port });
  const first = start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you', 15000)).step));
  const before = await until(first, x => x.status === 'on', 15000);
  await first.release({ deadlineMs: 5000 });
  // The app ended while it opened the address again, and somebody took the address away: only the opening can find that.
  const path = join(w.home, 'registry', 'providers', w.id, 'store.json');
  await writeFile(path, JSON.stringify({ ...await w.store(), entries: {} }));
  await rewrite(w.home, content => ({ ...content, downSince: iso(Date.now()), run: { ...content.run, phase: 'starting', handle: null, operationId: null } }));
  const second = start();
  t.after(() => second.stop().catch(() => {}));
  const asked = new Set();
  second.on('snapshot', x => { if (x.step) asked.add(x.step.id); });
  const step = (await until(second, x => x.status === 'needs-you', 15000))?.step;
  assert.equal(step?.reason, 'approval-ended', JSON.stringify(second.snapshot()));
  assert.deepEqual((await w.store()).entries, {}, 'nothing opens before the answer');
  await second.answer(answerOf(step));
  const after = await until(second, x => x.status === 'on' || x.status === 'off' || x.step && x.step.id !== step.id, 15000);
  assert.equal(after?.status, 'on', JSON.stringify(second.snapshot()));
  assert.equal(after.address.url, before.address.url);
  assert.equal(asked.size, 1, 'asked once');
  assert.deepEqual(openings, ['open', 'ended-outside', 'open'], 'the first try finds who ended it, and the one after the answer opens it');
});

for (const [label, code, breakIt] of [
  ['opening the new one needs a step', 'setup_required', refusesToOpen('setup_required')],
  ['another program holds the new one', 'route_conflict', refusesToOpen('route_conflict')],
  ['a helper process does not end', 'busy', refusesToOpen('busy')],
  ['the earlier one is not removed', 'cleanup_debt', s => { s.w.api.closeRoute = fails('cleanup_debt'); }],
]) test(`an address that is down says what the person can do, while Gozar keeps trying: ${label}`, async t => {
  const s = await scripted(t);
  const route = await turnedOn(t, s);
  const { expose, closeRoute } = s.w.api;
  breakIt(s);
  s.w.routes.clear();
  const down = await until(route, x => /fixture (refusal|fault)/.test(x.down?.words), 12000);
  assert.ok(down, `${code}: ${JSON.stringify(route.snapshot())}`);
  assert.match(down.down.words, /Gozar keeps trying/);
  assert.deepEqual([down.down.retrying, down.error], [true, null]);
  // A later fault that passes by itself takes the words away, and so does the address that is back.
  Object.assign(s.w.api, { closeRoute });
  refusesToOpen('provider_unavailable')(s);
  assert.ok(await until(route, x => x.down?.words === 'Not reachable right now. Gozar keeps trying.', 5000), JSON.stringify(route.snapshot()));
  s.w.api.expose = expose;
  assert.equal((await until(route, x => x.status === 'on', 5000))?.status, 'on', JSON.stringify(route.snapshot()));
  s.clock.at += 3_600_001;
  assert.equal(route.snapshot().down?.words, 'Not reachable right now. Gozar keeps trying.');
});

test('after a restart, a service that cannot be read yet is waited for, although no way is usable meanwhile', async t => {
  let unread = true;
  const { s, route } = await restarted(t, s => {
    const listed = s.w.api.catalogRoutes;
    s.w.api.catalogRoutes = async query => { const { candidates } = await listed(query);
      return { candidates: unread ? candidates.map(row => ({ ...row, eligible: false, candidateToken: null, setup: { state: 'unknown', actions: [] } })) : candidates }; };
  });
  await waitFor(() => s.count('catalogRoutes') > 12 || route.snapshot().error, 5000);
  assert.deepEqual([route.snapshot().status, route.snapshot().down?.retrying, route.snapshot().error], ['down', true, null]);
  unread = false;
  assert.ok(await until(route, x => x.status === 'on', 5000), JSON.stringify(route.snapshot()));
});

for (const [label, answer] of [
  ['the service is out of reach', () => { throw Object.assign(new Error('no network yet'), { code: 'provider_unavailable' }); }],
  ['the removal did not go through', request => ({ handle: request.handle, cleanup: { state: 'unconfirmed' } })],
]) test(`after a restart without network, an old address whose removal cannot be confirmed yet is waited for: ${label}`, async t => {
  let offline = true, asked = 0;
  const { s, route } = await restarted(t, s => {
    const close = s.w.api.closeRoute;
    s.w.api.closeRoute = async request => { if (!offline) return close(request); asked++; return answer(request); };
  });
  const handle = (await s.state()).run.handle;
  const waiting = await until(route, x => x.error || (asked >= FAST.attempts + 2 && x.status === 'down' && x.cleanup.state === 'unconfirmed'), 5000);
  assert.ok(waiting, 'the retry and its cleanup state were both visible');
  assert.deepEqual([waiting.status, waiting.intent, waiting.down?.retrying, waiting.error, waiting.cleanup.state], ['down', 'on', true, null, 'unconfirmed'], JSON.stringify(waiting));
  assert.equal(s.count('expose'), 1, 'nothing opens beside it');
  assert.deepEqual((await s.state()).run.handle, handle, 'the exact address is kept for the removal');
  offline = false;
  assert.ok(await until(route, x => x.status === 'on', 5000), JSON.stringify(route.snapshot()));
  assert.deepEqual([s.count('expose'), s.w.routes.size], [2, 1]);
});

test('after a restart, an address that somebody ended is not opened without asking, also when that could not be saved before', async t => {
  const { fault, openState } = faultyState();
  const s = await scripted(t, { options: { openState } });
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  const [lost] = s.w.routes.keys();
  // As the library does: its record of the removed address goes on saying who ended it.
  s.w.api.closeRoute = async request => { s.w.calls.push(['closeRoute', request]); s.w.routes.delete(request.handle.id);
    return { cleanup: { state: 'confirmed' }, handle: request.handle, ...(request.handle.id === lost ? { reason: 'ended-outside' } : {}) }; };
  fault.when = next => !!next.approval?.endedAt;
  s.w.routes.delete(lost);
  await waitFor(() => fault.hits >= 2, 15000);
  await first.release({ deadlineMs: 1000 });
  fault.when = () => false;
  const second = s.start();
  t.after(() => second.stop().catch(() => {}));
  const asked = await until(second, x => ['needs-you', 'on', 'off'].includes(x.status), 5000);
  assert.deepEqual([asked?.status, s.count('expose')], ['needs-you', 1], JSON.stringify(second.snapshot()));
});

for (const [label, lostWrite] of ONE_LOST_WRITE) test(`await forward(): one failed write of ${label} after a lost address was replaced leaves no second route`, async t => {
  const { fault, openState } = faultyState();
  const s = await scripted(t, { validMs: 4000, options: { openState }, reconnect: { ...FAST, attempts: 4 } });
  journalled(s);
  const resource = await s.engine()({ app: 'faravan', port: s.port, onAction: async () => ({ approve: true }) });
  t.after(() => resource.close().catch(() => {}));
  s.w.url = 'https://two.fixture.example';
  fault.when = next => s.count('expose') === 2 && fault.hits < 1 && lostWrite(next);
  s.w.routes.clear();
  assert.ok(await waitFor(async () => s.count('expose') >= 3 && (await s.state()).run.phase === 'active' &&
    resource.url === s.w.url, 15000), 'the replacement was recorded and published');
  assert.equal(fault.hits, 1, 'the write failed');
  assert.equal(s.w.routes.size, 1, 'the route whose write failed is removed');
});

const referenceOwed = request => { throw Object.assign(new Error('Resource removal is confirmed but configuration reference release is unconfirmed'),
  { code: 'cleanup_debt', route: { handle: request.handle, state: 'uncertain', cleanup: { state: 'unconfirmed', nextAction: { id: 'retry-reference-release' } } } }); };
for (const [label, answer] of [
  ['the route is removed but its configuration release is unconfirmed', referenceOwed],
  ['its removal is unconfirmed', request => ({ handle: request.handle, cleanup: { state: 'unconfirmed' } })],
]) test(`after a restart, cleanup the library reports owed stays owed when ${label}: no second route, and settle keeps the exact route`, async t => {
  let boot = 'boot-a';
  const s = await scripted(t, { options: { bootId: async () => boot } });
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  const handle = (await s.state()).run.handle;
  await first.release({ deadlineMs: 1000 });
  boot = 'boot-b';
  const close = s.w.api.closeRoute;
  s.w.api.closeRoute = async request => { s.w.calls.push(['closeRoute', request]); return answer(request); };
  const second = s.start();
  t.after(() => second.stop().catch(() => {}));
  // The owed cleanup is saved (and shown) a moment before the run reports its error: wait for both.
  // An answer that the removal is only not confirmed yet can change by itself, so it is asked again.
  if (answer !== referenceOwed) {
    assert.ok(await waitFor(() => s.count('closeRoute') >= 3, 5000), 'the removal is asked again');
    const waiting = second.snapshot();
    assert.deepEqual([waiting.status, waiting.error ?? null, waiting.down?.retrying], ['down', null, true], JSON.stringify(waiting));
    assert.deepEqual((await s.state()).run.handle, handle, 'the exact route is kept for the retry');
    await assert.rejects(second.stop(), { code: 'cleanup_debt' });
  } else {
    const blocked = await until(second, x => !['starting', 'down', 'cleanup-unconfirmed'].includes(x.status) || (x.status === 'cleanup-unconfirmed' && x.error), 5000);
    assert.deepEqual([blocked?.status, blocked?.error?.code], ['cleanup-unconfirmed', 'cleanup_debt'], JSON.stringify(blocked));
  }
  assert.equal(s.count('expose'), 1, 'no route is opened beside the owed one');
  let record = await s.state();
  assert.deepEqual([record.run.phase, record.cleanup.certainty], ['stopped', 'unconfirmed']);
  assert.deepEqual(record.run.handle, handle, 'the exact route is kept for the retry');
  await second.stop().catch(() => {});
  // Turning it off from another process keeps the same debt while the library still reports it.
  const off = await s.engine().settle({ app: 'faravan', intent: 'off' });
  assert.deepEqual([off.status, off.cleanup.state, off.error?.code], ['cleanup-unconfirmed', 'unconfirmed', 'cleanup_debt']);
  record = await s.state();
  assert.deepEqual([record.cleanup.certainty, record.run.handle], ['unconfirmed', handle]);
  // Once the library confirms the cleanup, the debt is settled.
  s.w.api.closeRoute = close;
  const done = await s.engine().settle({ app: 'faravan' });
  assert.deepEqual([done.status, done.cleanup.state], ['off', 'confirmed']);
  assert.equal(s.w.routes.size, 0);
});

test('offline: with no usable network the route is down for the network, nothing is removed or opened, and it is proven again when the network is back', async t => {
  const wired = { eth0: [{ address: '192.0.2.10', family: 'IPv4', internal: false }] };
  let interfaces = wired;
  let samples = 0;
  const s = await scripted(t, { validMs: 2000, options: { networkInterfaces: () => { samples++; return interfaces; }, pollMs: 20 } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  invariant(route, s.clock);
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const exposes = s.count('expose'), closes = s.count('closeRoute');
  interfaces = { lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] };
  const down = await until(route, x => x.status === 'down', 3000);
  assert.equal(down.down.cause, 'network');
  const before = samples;
  assert.ok(await waitFor(() => samples >= before + 5), 'the manager kept checking the offline interfaces');
  assert.equal(route.snapshot().status, 'down');
  assert.deepEqual([s.count('expose'), s.count('closeRoute')], [exposes, closes], 'nothing torn down or opened while offline');
  interfaces = wired;
  const back = await until(route, x => x.status === 'on', 3000);
  assert.ok(back, 'proven again once the network is back');
  // Every check failing on the network counts the same way: down for the network, never replaced.
  const checks = s.count('routeStatus');
  s.w.statusScript = () => { throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }); };
  const failing = await until(route, x => x.status === 'down', 3000);
  assert.equal(failing.down.cause, 'network');
  assert.ok(await waitFor(() => s.count('routeStatus') > checks + 4, 5000), 'checked again and again');
  assert.deepEqual([s.count('expose'), s.count('closeRoute')], [exposes, closes]);
  s.w.statusScript = null;
  assert.ok(await until(route, x => x.status === 'on', 3000), 'on again once the checks pass');
});

/** A lasting route over the real route API and the real challenge check, whose requests meet a network that a test can take away. */
async function challengedWorld(t, { id }) {
  const home = await scratch(t);
  const registry = await fakeRegistry({ id, kinds: ['durable'], reach: 'internet', dir: join(home, 'registry') });
  t.after(registry.cleanup);
  // The real manager checks the local app separately from the simulated network.
  const port = await loopbackApp(t, createServiceVerifier());
  const w = { home, port, missing: null, throws: null, checks: 0, removed: 0 };
  const engine = createTestingRouteApi({ manifest: registry.manifest, root: registry.root, readContext: fakeReadContext({ home }), verify: async request => {
    w.checks++;
    if (w.throws) throw w.throws();
    if (w.missing) return verification({ ...request, verifyCmd: null }, { fetch: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: w.missing } }); } });
    return { method: 'challenge', status: 'verified', error: null, scope: 'controller-origin', checkedAt: new Date().toISOString() };
  } });
  let interfaces = 0;
  w.api = { ...engine, closeRoute: request => { w.removed++; return engine.closeRoute(request); } };
  // An interface that is up without a way out (a VPN, a container bridge), whose address can change: the route is checked at once.
  w.moved = () => { interfaces++; };
  w.forward = createForward(w.api, { home, reconnect: FAST, pollMs: 20,
    networkInterfaces: () => ({ bridge0: [{ address: `172.17.0.${interfaces + 1}`, family: 'IPv4', internal: false }] }) });
  return w;
}

for (const [label, take] of [
  ['the check says that the name server is out of reach', w => { w.missing = 'EAI_AGAIN'; }],
  ['the check says that there is no way to the network', w => { w.missing = 'ENETUNREACH'; }],
  ['the check says that nothing leads to the host', w => { w.missing = 'EHOSTUNREACH'; }],
  ['the check says that this computer has no address now', w => { w.missing = 'EADDRNOTAVAIL'; }],
  ['the check itself fails on the network', w => { w.throws = () => Object.assign(new Error('connect ENETUNREACH 192.0.2.1:443'), { code: 'ENETUNREACH' }); }],
]) test(`a missing network is not a lost address, through the real route API: ${label}`, async t => {
  const w = await challengedWorld(t, { id: 'fw-no-way-out' });
  const route = w.forward.start({ app: 'faravan', port: w.port });
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you', 15000)).step));
  const on = await until(route, x => x.status === 'on', 15000);
  assert.ok(on);
  take(w);
  w.moved();
  const down = await until(route, x => x.status === 'down', 25000);
  assert.equal(down?.down.cause, 'network');
  const checks = w.checks;
  assert.ok(await waitFor(() => w.checks >= checks + 6 || w.removed, 15000), 'checked again and again');
  assert.equal(w.removed, 0, 'the address is not removed');
  assert.deepEqual([route.snapshot().status, route.snapshot().down.retrying], ['down', true]);
  w.missing = w.throws = null;
  const back = await until(route, x => x.status === 'on', 15000);
  assert.equal(back?.address.url, on.address.url, 'the same address, proven again');
  assert.equal(w.removed, 0);
});

test('a negative name lookup withdraws the address but does not give up the standing rule', async t => {
  const w = await challengedWorld(t, { id: 'fw-refused' });
  const route = w.forward.start({ app: 'faravan', port: w.port });
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you', 15000)).step));
  const on = await until(route, x => x.status === 'on', 15000);
  w.missing = 'ENOTFOUND';  // The resolver answered. No interface change or missing network.
  const down = await until(route, x => x.status === 'down', 25000);
  assert.equal(down?.down.cause, 'provider');
  assert.equal(down.address, null);
  const checks = w.checks;
  assert.ok(await waitFor(() => w.checks >= checks + 6 || w.removed, 15000));
  assert.equal(w.removed, 0, 'a failed proof cannot authorize a fresh allocation');
  w.missing = null;
  const back = await until(route, x => x.status === 'on', 15000);
  assert.equal(back?.address.url, on.address.url);
  assert.equal(w.removed, 0);
});

// --- A route left on across an upgrade of the library in the same boot -------------------------------------------

const regionFact = value => ({ id: 'fixture.region', label: 'Region', value, known: true, affectsConsent: true, group: 'provider', source: 'definition', asOf: null });
const LINEAGE = Object.freeze({ id: 'fixture-lineage', replaces: [] });

/** A session route turned on under registry A, then left on by an app that exits with release(): its controller keeps running. */
async function leftOn(t, w) {
  const first = createForward(w.api, { home: w.home }).start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
  const asked = await until(first, x => x.status === 'needs-you' || x.status === 'off', 60000);
  assert.equal(asked?.status, 'needs-you', JSON.stringify(asked?.error));
  await first.answer(answerOf(asked.step));
  assert.ok(await until(first, x => x.status === 'on', 60000), JSON.stringify(first.snapshot()));
  const record = await openForwardState({ home: w.home, app: 'faravan' }).read();
  await first.release({ deadlineMs: 5000 });
  return { handle: record.run.handle, origin: record.origin.url };
}

const heldUses = async home => Object.values(JSON.parse(await readFile(join(home, 'embedding-state.json'), 'utf8')).configs).flatMap(config => config.uses);

test('after an upgrade in the same boot, a route the earlier release left on is removed under the next registry of its lineage, and its approval is asked again', async t => {
  const w = await sessionWorld(t, { lineage: LINEAGE, facts: [regionFact('a')] });
  const old = await leftOn(t, w);
  assert.equal((await heldUses(w.home)).length, 1, 'the route holds its configuration use');
  // The next release: other provider files (another registry id) whose consent facts changed, under the same lineage.
  const next = w.apiFor(await w.registryWith({ facts: [regionFact('b')] }), { lineage: LINEAGE });
  const second = createForward(next, { home: w.home }).start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
  w.routes.push(second);
  const asked = await until(second, x => ['needs-you', 'off'].includes(x.status) || (x.status === 'cleanup-unconfirmed' && x.error), 60000);
  assert.equal(asked?.status, 'needs-you', `the earlier route was removed, not kept as debt: ${JSON.stringify(asked?.error)}`);
  assert.equal(asked.step.reason, 'changed', 'the changed facts are asked once');
  assert.equal(asked.cleanup.state, 'none');
  const removed = await next.routeStatus({ home: w.home, handle: old.handle });
  assert.deepEqual([removed.state, removed.cleanup.state], ['released', 'confirmed'], 'removal of the earlier route is confirmed');
  assert.ok(![...w.transports.values()].some(resource => resource.url === old.origin), 'the earlier address is gone');
  assert.deepEqual(await heldUses(w.home), [], 'its configuration use was released, not left held');
  const record = await openForwardState({ home: w.home, app: 'faravan' }).read();
  assert.equal(record.cleanup.certainty, 'settled');
  assert.equal(record.run.generation, 2, 'a fresh run');
  await second.answer(answerOf(asked.step));
  assert.ok(await until(second, x => x.status === 'on', 60000), JSON.stringify(second.snapshot()));
});

for (const [label, foreign] of [['no lineage', undefined], ['another lineage', { id: 'other-lineage', replaces: [] }]])
  test(`a registry with ${label} cannot remove a route of another lineage: the route is kept as unconfirmed cleanup`, async t => {
    const w = await sessionWorld(t, { lineage: LINEAGE, facts: [regionFact('a')] });
    const old = await leftOn(t, w);
    const other = w.apiFor(await w.registryWith({ facts: [regionFact('b')] }), { lineage: foreign });
    const second = createForward(other, { home: w.home }).start({ app: 'faravan', port: w.port, policy: { lifetime: 'session' } });
    // The owed cleanup is saved (and shown) a moment before the run reports its error: wait for both.
    const ended = await until(second, x => ['needs-you', 'off', 'on'].includes(x.status) || (x.status === 'cleanup-unconfirmed' && x.error), 60000);
    assert.deepEqual([ended?.status, ended?.error?.code], ['cleanup-unconfirmed', 'cleanup_debt'], JSON.stringify(ended));
    assert.ok([...w.transports.values()].some(resource => resource.url === old.origin), 'the route was not removed');
    assert.equal((await heldUses(w.home)).length, 1, 'its configuration use stays held');
    // Its own lineage still removes it.
    const settled = await createForward(w.api, { home: w.home }).settle({ app: 'faravan', intent: 'off' });
    assert.deepEqual([settled.status, settled.cleanup.state, settled.exposure], ['off', 'confirmed', 'none'], JSON.stringify(settled.error));
    assert.deepEqual(await heldUses(w.home), []);
  });

// Inert fixtures for the manager's handoff and settle boundaries. No HTTP listener or route provider runs.
function inertManagedRun({ record = null, failRead = 0, failCommit = false, release = async () => {}, api = {} } = {}) {
  let reads = 0, commits = 0;
  const state = {
    async read() {
      if (++reads === failRead) throw Object.assign(new Error('fixture read failed'), { code: 'EIO' });
      return structuredClone(record);
    },
    async commit(content, { expectedRevision }) {
      if (++commits === 1 && failCommit) throw Object.assign(new Error('fixture commit failed'), { code: 'EIO' });
      assert.equal(expectedRevision, record?.revision ?? 0);
      record = { ...structuredClone(content), revision: expectedRevision + 1 };
      return structuredClone(record);
    },
  };
  const run = new ManagedRun({ api, home: '/not-opened', app: 'inert', owner: 'forward:inert', state, release,
    now: () => 1000, bootId: async () => 'fixture-boot', managed: true });
  run.takeSettleLease = async () => {};
  return { run, record: () => structuredClone(record) };
}

const inertHandle = { kind: 'session', id: 'fixture-handle', generation: 1 };
const inertRecord = (handle = null) => ({
  owner: null, revision: 1, run: { id: 'fixture-run', generation: 1, provider: null, operationId: null,
    handle, phase: handle ? 'active' : 'starting', setup: null },
  approval: null, origin: null, downSince: null, cleanup: { certainty: 'settled', debt: null },
  step: null, journal: null, bootId: 'fixture-boot',
});

test('inert handoff retains the manager lease until allocation records the handle', async () => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers(), unlocked = Promise.withResolvers();
  let held = true;
  const f = inertManagedRun({ record: inertRecord(), release: async () => { held = false; unlocked.resolve(); } });
  f.run.performAllocation = async () => {
    entered.resolve();
    await finish.promise;
    await f.run.recordHandle(inertHandle, 'fixture', 'active');
    return { handle: inertHandle };
  };
  const allocation = f.run.allocate('session', { providerId: 'fixture' }, {}).catch(error => error);
  await entered.promise;
  try {
    const released = await answerWithin(f.run.release({ deadlineMs: 1 }), 1500);
    assert.notEqual(released, 'no answer');
    assert.equal(held, true, 'a successor must not acquire the lease while the original allocation is still unrecorded');
    assert.equal(f.record().run.handle, null);
  } finally {
    finish.resolve();
    await allocation;
    await unlocked.promise;
  }
  assert.deepEqual(f.record().run.handle, inertHandle);
});

test('inert allocation never clears a retained handle to reserve a new operation', async () => {
  const f = inertManagedRun({ record: inertRecord(inertHandle) });
  const effects = [];
  f.run.performAllocation = async () => { effects.push('opened'); return null; };
  await rejects(f.run.allocate('session', { providerId: 'fixture' }, {}), 'busy');
  assert.deepEqual(effects, []);
  assert.deepEqual(f.record().run.handle, inertHandle);
});

for (const fault of ['second state read', 'stop commit']) test(`inert settle reports owed cleanup after a failed ${fault}`, async () => {
  const f = inertManagedRun({ record: inertRecord(inertHandle), failRead: fault === 'second state read' ? 2 : 0,
    failCommit: fault === 'stop commit' });
  const result = await f.run.settleNow({ off: true, deadlineMs: 100 });
  assert.deepEqual([result.status, result.exposure, result.cleanup.state, result.error?.code],
    ['cleanup-unconfirmed', 'unknown', 'unconfirmed', 'cleanup_debt']);
  assert.equal(f.record().run.phase, 'active', 'a failed write is not a saved off intent');
  assert.match(result.cleanup.next.words, /settle again/i);
  assert.doesNotMatch(result.cleanup.next.words + result.error.message, /start the route/i);
  let closed = null;
  const retry = inertManagedRun({ record: f.record(), api: { async closeRoute({ handle }) {
    closed = handle; return { cleanup: { state: 'confirmed' } };
  } } });
  const settled = await retry.run.settleNow({ off: true, deadlineMs: 100 });
  assert.equal(settled.cleanup.state, 'confirmed');
  assert.deepEqual(closed, inertHandle);
  assert.equal(retry.record().run.phase, 'stopped', 'an explicit fresh settle saved the stop');
});

for (const fault of ['removal', 'setup release']) test(`inert settle with intent off reports owed cleanup when the ${fault} throws after the stop is saved`, async () => {
  const thrown = () => { throw Object.assign(new Error('provider exploded'), { code: 'internal' }); };
  const record = inertRecord(inertHandle);
  if (fault === 'setup release') record.run.setup = { operationId: 'fixture-setup' };
  const f = inertManagedRun({ record, api: { closeRoute: thrown, cancelSetupOperation: thrown, getSetupOperation: thrown } });
  if (fault === 'setup release') f.run.settleSetup = thrown;
  const result = await f.run.settleNow({ off: true, deadlineMs: 1000 });
  assert.deepEqual([result.status, result.cleanup.state, result.error?.code],
    ['cleanup-unconfirmed', 'unconfirmed', 'cleanup_debt']);
  assert.notEqual(result.exposure, 'none');
  assert.deepEqual(f.record().run.handle, inertHandle, 'the handle is kept so a later settle retries the removal');
});

test('inert unsaved stop tells the app to settle again, never to start', () => {
  const f = inertManagedRun();
  f.run.settleExpired = true;
  f.run.owedUnsaved();
  const answer = f.run.snapshot();
  assert.match(answer.error.message, /settle again/i);
  assert.match(answer.cleanup.next.words, /settle again/i);
  assert.doesNotMatch(answer.error.message + answer.cleanup.next.words, /start the route/i);
});

test('inert successful settle gives an answer when a lock release does not resolve', async () => {
  const gate = Promise.withResolvers(), begun = Promise.withResolvers();
  const f = inertManagedRun({ release: () => { begun.resolve(); return gate.promise; } });
  const work = f.run.settleNow({ off: true, deadlineMs: 1 });
  await begun.promise;
  try {
    const answer = await answerWithin(work, 1500);
    assert.notEqual(answer, 'no answer', 'the release cannot hold the answer beyond the fixed settle margin');
    assert.equal(answer.status, 'off');
  } finally { gate.resolve(); await work; }
});

function inertLockFiles(stall) {
  const byPath = new Map();
  if (stall === 'stale-claim') byPath.set('/inert.owner', {
    text: JSON.stringify({ pid: process.pid + 1, identity: 'ended-fixture-process', token: 'stale-fixture' }),
  });
  const pending = Promise.withResolvers();
  const error = code => Object.assign(new Error(code), { code });
  const files = {
    async open(name, flags) {
      if (flags & fsConstants.O_CREAT) {
        if (byPath.has(name)) throw error('EEXIST');
        byPath.set(name, { text: '' });
      }
      const row = byPath.get(name);
      if (!row) throw error('ENOENT');
      return {
        async stat() { return { isFile: () => true, mode: 0o600, uid: process.getuid() }; },
        async writeFile(text) { row.text = text; },
        async read(buffer) { return { bytesRead: buffer.write(row.text) }; },
        async close() {},
      };
    },
    async link(from, to) {
      if (byPath.has(to)) throw error('EEXIST');
      if (!byPath.has(from)) throw error('ENOENT');
      byPath.set(to, byPath.get(from));
    },
    async readdir() { if (stall === 'sweep') await pending.promise; return []; },
    async unlink(name) {
      if ((stall === 'remove-candidate' && name.includes('.cand-')) ||
          (stall === 'stale-claim' && name.includes('.break-'))) await pending.promise;
      if (!byPath.delete(name)) throw error('ENOENT');
    },
  };
  return { files, pending, byPath };
}

for (const stall of ['remove-candidate', 'sweep', 'stale-claim']) test(`inert process lock resolves after publication with stalled ${stall}`, async () => {
  const { files, pending, byPath } = inertLockFiles(stall);
  const options = { identity: async pid => pid === process.pid ? 'fixture-process' : null, files };
  const work = acquireProcessLock('/inert', options);
  let release;
  try {
    release = await answerWithin(work, 200);
    assert.equal(typeof release, 'function', stall);
    assert.equal(byPath.has('/inert.owner'), true);
    await release();
    assert.equal(byPath.has('/inert.owner'), false, 'owner was released while housekeeping was pending');
  } finally {
    pending.resolve();
    if (typeof release !== 'function') await (await work)();
  }
});

test('inert same-boot unknown route does not disguise unresolved cleanup as confirmed', async () => {
  const record = inertRecord(inertHandle);
  record.run.phase = 'stopped';
  record.cleanup = { certainty: 'unconfirmed', debt: { runId: record.run.id, generation: record.run.generation, since: 'fixture' } };
  const f = inertManagedRun({ record, api: { async closeRoute() { throw Object.assign(new Error('gone'), { code: 'route_not_found' }); } } });
  const outcome = await f.run.settleNow({ off: true, deadlineMs: 100 });
  assert.equal(outcome.cleanup.state, 'unconfirmed');
  assert.deepEqual(f.record().run.handle, inertHandle);
});

test('a manager started while a released manager is still recording its address waits its turn, and one address results', async t => {
  const s = await scripted(t);
  let open; const gate = new Promise(resolve => { open = resolve; });
  const expose = s.w.api.expose;
  let first = true;
  s.w.api.expose = async request => { if (first) { first = false; await gate; } return expose(request); };
  const a = s.start();
  await a.answer(answerOf((await until(a, x => x.status === 'needs-you')).step));
  assert.ok(await waitFor(() => !first), 'the first allocation is in flight');
  await a.release({ deadlineMs: 10 });  // the address request is still on the wire
  const b = s.start();
  const busy = await until(b, x => x.error || x.status === 'on', 800);
  assert.equal(busy?.error?.code, 'busy');
  open();
  await waitFor(async () => (await s.state()).run.handle || null);
  await b.stop();
  // The released manager hands its lease over once the address is recorded; a start before that is refused busy.
  let c, seen;
  for (let attempt = 0; attempt < 50; attempt++) {
    c = s.start();
    seen = await until(c, x => x.status === 'needs-you' || x.status === 'on' || x.error?.code === 'busy', 6000);
    if (seen?.error?.code !== 'busy') break;
    await c.stop();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (seen?.status === 'needs-you') { await c.answer(answerOf(seen.step)); seen = await until(c, x => x.status === 'on', 6000); }
  assert.equal(seen?.status, 'on');
  assert.equal(s.count('expose'), 1);
  assert.equal(s.w.routes.size, 1);
  await c.stop();
  assert.equal(s.w.routes.size, 0);
});

// What the library answers for a lasting route while its provider does not answer (durable-routes.test.mjs, 25).
const unread = (s, reason) => request => {
  const view = routeView({ handle: request.handle, state: 'unknown', target: `127.0.0.1:${s.port}` });
  return { ...view, verification: { ...view.verification, failure: { step: 'check', request: null, reason, elapsedMs: 0, limit: null } } };
};
const offline = () => { throw Object.assign(new Error('fixture provider offline'), { code: 'provider_unavailable' }); };

// The exact approved rule stands, but the check through the address failed this way.
const silent = (s, reason, change = {}) => async request => {
  const view = routeView({ handle: request.handle, state: 'unverified', target: `127.0.0.1:${s.port}`,
    consentFactsDigest: (await s.state()).approval.factsDigest });
  return { ...view, verification: { ...view.verification, failure: { step: 'check', request: 'identity', reason, elapsedMs: 0, limit: null } }, ...change };
};
const waits = { 'listed as unknown': s => unread(s, 'PROVIDER_UNAVAILABLE'), 'an error of the call': () => offline,
  'started, not connected yet': s => unread(s, 'PROVIDER_NOT_RUNNING'), 'another account': s => unread(s, 'PROVIDER_OTHER_ACCOUNT'), 'a relay that answers 502': s => silent(s, 'HTTP_502'),
  'a relay that does not answer': s => silent(s, 'TIMEOUT') };
for (const how of Object.keys(waits))
test(`an approved durable startup waits on an unavailable provider and reattaches the same route: ${how}`, async t => {
  const s = await scripted(t, { kind: 'durable', reconnect: { attempts: 2, baseMs: 25, capMs: 50 } });
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  const before=await s.state();
  await first.release();
  s.w.statusScript=waits[how](s);
  const second=s.start();
  t.after(()=>second.stop().catch(()=>{}));
  const waiting=await until(second,x=>x.status==='down'||x.status==='cleanup-unconfirmed'||x.status==='off');
  assert.equal(waiting.status,'down');
  assert.equal(waiting.down.retrying,true);
  // Only a person can start the provider or sign in: the wait says so.
  assert.equal(/check that you are signed in/.test(waiting.down.words),how==='started, not connected yet');
  assert.equal(/Switch back to the account/.test(waiting.down.words),how==='another account');
  assert.equal(waiting.address,null);
  assert.deepEqual((await s.state()).run.handle,before.run.handle);
  assert.equal(s.count('closeRoute'),0);
  s.w.statusScript=null;
  assert.equal((await until(second,x=>x.status==='on'||x.status==='needs-you')).status,'on');
  assert.equal(s.count('expose'),1);
  await second.stop();
});

test('stop during the retained durable startup wait ends the retries', async t => {
  const s=await scripted(t,{kind:'durable',reconnect:{attempts:2,baseMs:25,capMs:50}});
  const first=s.start();
  await first.answer(answerOf((await until(first,x=>x.status==='needs-you')).step));
  await until(first,x=>x.status==='on');
  await first.release();
  s.w.statusScript=unread(s,'PROVIDER_UNAVAILABLE');
  const second=s.start();
  t.after(()=>second.stop().catch(()=>{}));
  await until(second,x=>x.status==='down');
  const stopped=await second.stop();
  assert.equal(stopped.status,'off');
  const calls=s.count('routeStatus');
  // A new manager can take the lease only once the old run has finished.
  const settled=await s.engine().settle({app:'faravan'});
  assert.equal(settled.status,'off');
  assert.equal(s.count('routeStatus'),calls);
  assert.equal(s.count('expose'),1);
});

test('changed consent after provider recovery is still presented to the person', async t => {
  const s=await scripted(t,{kind:'durable',reconnect:{attempts:2,baseMs:25,capMs:50}});
  const first=s.start();
  await first.answer(answerOf((await until(first,x=>x.status==='needs-you')).step));
  await until(first,x=>x.status==='on');
  await first.release();
  s.w.statusScript=unread(s,'PROVIDER_UNAVAILABLE');
  const second=s.start();
  t.after(()=>second.stop().catch(()=>{}));
  await until(second,x=>x.status==='down');
  s.w.disclosureRevision='disc-2';
  s.w.statusScript=null;
  const step=await until(second,x=>x.status==='needs-you'||x.status==='on'||x.status==='off');
  assert.equal(step.status,'needs-you');
  assert.equal(s.count('expose'),1);
  await second.stop();
});

test('a provider that refuses this app is not waited for: the start goes on as before', async t => {
  const s = await scripted(t, { kind: 'durable', reconnect: { attempts: 2, baseMs: 25, capMs: 50 } });
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  await first.release();
  s.w.statusScript = unread(s, 'PROVIDER_DENIED');
  const second = s.start();
  t.after(() => second.stop().catch(() => {}));
  const next = await until(second, x => x.status !== 'starting');
  assert.notEqual(next.down?.retrying, true);
});

for (const [name, answer] of Object.entries({
  'something else answers': s => silent(s, 'WRONG_IDENTITY'),
  'the rule is gone': s => silent(s, 'HTTP_502', { state: 'lost' }),
  'the rule was changed': s => silent(s, 'HTTP_502', { state: 'uncertain', cleanup: { state: 'unconfirmed' } }),
  'the computer was renamed': s => silent(s, 'HTTP_502', { state: 'address_changed' }),
  'the consent changed': s => silent(s, 'HTTP_502', { consentChange: { oldDigest: 'a', newDigest: 'b' } }),
  'it leads to another target': s => silent(s, 'HTTP_502', { hostConfiguration: { target: { known: true, value: '127.0.0.1:1' } } }),
})) test(`a start does not wait for its approved address when ${name}: it is removed first`, async t => {
  const s = await scripted(t, { kind: 'durable', reconnect: { attempts: 2, baseMs: 25, capMs: 50 } });
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  await until(first, x => x.status === 'on');
  await first.release();
  s.w.statusScript = answer(s);
  const second = s.start();
  t.after(() => second.stop().catch(() => {}));
  await until(second, () => s.count('closeRoute') > 0);
  assert.equal(s.w.calls.find(([call]) => call === 'closeRoute')[1].keepIfEnded, true);
});

test('a lasting address waits for the stopped provider without starting a removal', async t => {
  const s = await scripted(t, { kind: 'durable', reconnect: { attempts: 2, baseMs: 25, capMs: 50 } });
  const route = await turnedOn(t, s);
  const handle = (await s.state()).run.handle;
  s.w.statusScript = unread(s, 'PROVIDER_NOT_RUNNING');
  s.clock.at += 3_600_000;
  const down = await until(route, x => x.status === 'down');
  assert.equal(down.down.retrying, true);
  const looks = s.count('routeStatus');
  assert.ok(await waitFor(() => s.count('routeStatus') >= looks + 4 || s.count('closeRoute')));
  assert.equal(s.count('closeRoute'), 0);
  s.w.statusScript = null;
  assert.equal((await until(route, x => x.status === 'on')).status, 'on');
  assert.deepEqual((await s.state()).run.handle, handle);
  assert.equal(s.count('expose'), 1);
});

test('a lasting address lost before its provider stopped is not called removed until removal is confirmed', async t => {
  const s = await scripted(t, { kind: 'durable', reconnect: { attempts: 2, baseMs: 25, capMs: 50 } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const { closeRoute } = s.w.api;
  let refused = 0;
  s.w.api.closeRoute = async () => { refused++; throw Object.assign(new Error('fixture provider not running'), { code: 'setup_required' }); };
  // Loss is known. A stopped provider still cannot confirm the requested removal.
  s.w.statusScript = silent(s, 'HTTP_502', { state: 'lost' });
  s.clock.at += 3_600_000;
  const owed = await until(route, x => refused > 1 && x.cleanup.state === 'unconfirmed');
  assert.equal(owed.down.retrying, true, JSON.stringify(owed));
  assert.equal(owed.cleanup.next.retrying, true);
  s.w.api.closeRoute = closeRoute;
  s.w.statusScript = null;
  assert.equal((await until(route, x => x.status === 'on')).status, 'on');
});

test('another account: a running lasting address is down with a reason, is not replaced, and comes back by itself', async t => {
  const s = await scripted(t, { kind: 'durable', reconnect: { attempts: 2, baseMs: 25, capMs: 50 } });
  const route = s.start();
  t.after(() => route.stop().catch(() => {}));
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  const { address } = await until(route, x => x.status === 'on');
  s.w.statusScript = unread(s, 'PROVIDER_OTHER_ACCOUNT');
  s.clock.at += 3_600_000;
  const down = await until(route, x => x.status === 'down' && /Switch back to the account/.test(x.down.words));
  assert.equal(down.down?.retrying, true, JSON.stringify(down));
  const looks = s.count('routeStatus');
  await waitFor(() => s.count('routeStatus') >= looks + 5);
  assert.equal(route.snapshot().status, 'down', 'however often it looks');
  assert.equal(s.count('closeRoute'), 0);
  s.w.statusScript = null;
  assert.deepEqual((await until(route, x => x.status === 'on')).address?.url, address.url);
  assert.equal(s.count('closeRoute'), 0);
  assert.equal(s.count('expose'), 1);
});

test('another account: a stop there stays owed and tells the person how it ends', async t => {
  const s = await scripted(t, { kind: 'durable', reconnect: { attempts: 2, baseMs: 25, capMs: 50 } });
  const route = s.start();
  await route.answer(answerOf((await until(route, x => x.status === 'needs-you')).step));
  await until(route, x => x.status === 'on');
  const { closeRoute } = s.w.api;
  s.w.api.closeRoute = async request => ({ handle: request.handle, cleanup: { state: 'unconfirmed', message: OTHER_ACCOUNT_REMOVAL } });
  await route.stop().catch(() => {});
  const owed = route.snapshot();
  assert.equal(owed.status, 'cleanup-unconfirmed');
  assert.match(owed.cleanup.next?.words ?? '', /signed in to another account/);
  assert.match(owed.cleanup.next.words, /sign in to the account that you want to keep and remove every other account .* only when this message is gone.* have ended/, 'a way out for whoever uses both accounts');
  s.w.api.closeRoute = closeRoute;
  await route.stop();
  assert.deepEqual([route.snapshot().status, route.snapshot().cleanup.next], ['off', null]);
});

test('inert managed observation: an in-doubt check never resurrects an expired address; only a good check is back', async () => {
  const f = inertManagedRun({ record: inertRecord(inertHandle) });
  const run = f.run;
  const url = 'https://one.fixture.example';
  const offered = candidate();
  run.pub = { kind: 'session', provider: run.providerFacts(offered), words: {}, reach: 'internet' };
  run.currentUrl = url;
  run.lastOrigin = url;
  run.setProof({ url, verifiedAt: new Date(100).toISOString(), validUntil: new Date(900).toISOString(), vantage: 'public', streaming: true });
  assert.equal(run.snapshot().status, 'down');
  const backs = [];
  run.on('back', event => backs.push(event));
  const bad = routeView({ handle: inertHandle, url, validUntil: new Date(5000).toISOString() });
  bad.verification.failure = { step: 'request', request: 'identity', reason: 'TIMEOUT', elapsedMs: 300, limit: null };
  await run.observeView(bad, 'snapshot');
  assert.equal(run.snapshot().status, 'down');
  assert.equal(run.snapshot().address, null);
  const since = run.downSince;
  assert.ok(since, 'the outage is recorded');
  assert.equal(f.record().downSince, since);
  assert.deepEqual(backs, []);
  await run.observeView(bad, 'snapshot');
  assert.equal(run.downSince, since);
  assert.deepEqual(backs, []);
  await run.observeView(routeView({ handle: inertHandle, url, validUntil: new Date(5000).toISOString() }), 'snapshot');
  await Promise.resolve();
  assert.equal(run.snapshot().status, 'on');
  assert.equal(backs.length, 1);
  assert.equal(backs[0].downSince, since);
  clearTimeout(run.expiryTimer);
});

test('inert managed observation: taking a route back in doubt keeps a known outage, and keeps an address up without one', async () => {
  for (const downSince of [new Date(50).toISOString(), null]) {
    const f = inertManagedRun({ record: { ...inertRecord(inertHandle), downSince } });
    const run = f.run, url = 'https://one.fixture.example';
    run.startWatch = () => {};
    run.canonicalHome = async () => null;
    run.record = f.record();
    const view = routeView({ handle: inertHandle, url, validUntil: new Date(5000).toISOString() });
    view.verification.failure = { step: 'request', request: 'identity', reason: 'TIMEOUT', elapsedMs: 300, limit: null };
    await run.adoptPublication({ view, kind: 'session', candidate: candidate() });
    assert.equal(run.snapshot().status, downSince ? 'down' : 'on');
    assert.equal(run.downSince, downSince);
    assert.equal(f.record().downSince, downSince);
    clearTimeout(run.expiryTimer);
  }
});

test('inert managed observation: one unanswered check keeps a currently good address up', async () => {
  const f = inertManagedRun({ record: inertRecord(inertHandle) });
  const run = f.run, url = 'https://one.fixture.example';
  run.pub = { kind: 'session', provider: run.providerFacts(candidate()), words: {}, reach: 'internet' };
  run.currentUrl = url;
  run.lastOrigin = url;
  run.setProof({ url, verifiedAt: new Date(100).toISOString(), validUntil: new Date(2000).toISOString(), vantage: 'public', streaming: true });
  assert.equal(run.snapshot().status, 'on');
  const bad = routeView({ handle: inertHandle, url, validUntil: new Date(5000).toISOString() });
  bad.verification.failure = { step: 'request', request: 'identity', reason: 'TIMEOUT', elapsedMs: 300, limit: null };
  await run.observeView(bad, 'snapshot');
  assert.equal(run.snapshot().status, 'on');
  assert.equal(run.downSince, null);
  assert.equal(run.snapshot().address.validUntil, new Date(5000).toISOString());
  clearTimeout(run.expiryTimer);
});

// The manager's own loops run here: a route that is taken back in doubt has no proof, and the watch reports nothing new when only the
// doubt ends. So the manager has to look again by itself.
for (const [kind, known] of [['session', 'an outage from before the restart'], ['durable', 'an outage from before the restart'],
  ['durable', 'an outage of this start']])
test(`a ${kind} route taken back in doubt comes back with the same address after a good check: ${known}`, async t => {
  const s = await scripted(t, { kind, reconnect: { attempts: 2, baseMs: 25, capMs: 50 } });
  const first = s.start();
  await first.answer(answerOf((await until(first, x => x.status === 'needs-you')).step));
  const url = (await until(first, x => x.status === 'on')).address.url;
  await first.release();
  let looks = 0, doubts = 0;
  const early = known === 'an outage of this start';
  if (early) {
    // The first look is good, but the list of ways does not answer yet.
    const { catalogRoutes } = s.w.api;
    let missed = false;
    s.w.api.catalogRoutes = async query => { if (!missed) { missed = true; return offline(); } return catalogRoutes(query); };
  } else await rewrite(s.home, content => ({ ...content, downSince: iso(s.clock.at - 60_000) }));
  // More looks in doubt than a route may stay unproven: its own controller still decides, so it is not replaced.
  s.w.statusScript = async request => {
    if (early && ++looks === 1 || doubts === 4) return null;
    doubts++;
    const route = s.w.routes.get(request.handle.id);
    const view = routeView({ handle: request.handle, url: route.url, target: route.target, consentFactsDigest: route.digest,
      operationId: route.operationId, validUntil: iso(s.clock.at + 15_000) });
    view.verification.failure = { step: 'request', request: 'identity', reason: 'TIMEOUT', elapsedMs: 300, limit: null };
    return view;
  };
  const second = s.start();
  t.after(() => second.stop().catch(() => {}));
  const backs = [];
  second.on('snapshot', snapshot => { if (snapshot.status === 'on') backs.push(doubts); });
  assert.equal((await until(second, x => x.status === 'down'))?.status, 'down');
  const on = await until(second, x => x.status === 'on', 5000);
  assert.equal(on?.address?.url, url, JSON.stringify(second.snapshot()));
  assert.equal(doubts, 4);
  assert.deepEqual([...new Set(backs)], [4], 'on only after the good check');
  assert.equal(s.count('expose'), 1);
  assert.equal(s.count('closeRoute'), 0);
});

for (const [method, code] of [['catalogRoutes', 'busy'], ['catalogRoutes', 'verification_failed'], ['routeStatus', 'busy']])
test(`a passing ${code} from ${method} at restart keeps the exact lasting address`, async t => {
  const s = await scripted(t, { kind: 'durable' });
  const first = s.start();
  const approval = await until(first, x => x.status === 'needs-you' || x.error);
  assert.ok(approval?.step, JSON.stringify(first.snapshot()));
  await first.answer(answerOf(approval.step));
  await until(first, x => x.status === 'on');
  const handle = (await s.state()).run.handle;
  await first.release();
  const read = s.w.api[method];
  s.w.api[method] = async request => { s.w.api[method] = read; return fails(code)(); };
  const second = s.start();
  t.after(() => second.stop().catch(() => {}));
  assert.ok(await until(second, x => x.status === 'on' || x.error || s.count('closeRoute')));
  assert.equal(s.count('closeRoute'), 0);
  assert.equal(second.snapshot().status, 'on');
  assert.deepEqual((await s.state()).run.handle, handle);
  assert.equal(s.count('expose'), 1);
});

for (const phase of ['active', 'starting', 'stopped']) test(`a crash during replacement keeps the outage across restart from ${phase}`, async () => {
  const record = inertRecord(phase === 'active' ? inertHandle : null);
  record.run.phase = phase;
  record.approval = { provider: 'fixture' };
  record.downSince = phase === 'active' ? null : iso(50);
  const f = inertManagedRun({ record, api: { closeRoute: async () => ({ cleanup: { state: 'confirmed' } }) } });
  f.run.qualifiedRecovery = async () => null;
  f.run.establish = async () => {}; // stop at the last write before opening
  await f.run.startup();
  const saved = f.record();
  assert.equal(saved.run.phase, 'starting');
  assert.equal(saved.downSince, record.downSince ?? iso(1000));
  const next = inertManagedRun({ record: saved });
  next.run.establish = async () => {};
  await next.run.startup();
  assert.equal(next.run.resumes, true);
});

for (const reason of ['HTTP_503', 'DNS_STATUS_2', 'CERT_HAS_EXPIRED', 'BAD_ANSWER', 'DNS_NO_ADDRESS', 'DNS_PRIVATE_ADDRESS'])
test(`only definite name server answers count against the address: ${reason}`, async () => {
  const f = inertManagedRun({ record: inertRecord(inertHandle) });
  const view = routeView({ handle: inertHandle, state: 'unverified' });
  view.verification.failure = { step: 'name-server', reason };
  const verdict = await f.run.observeView(view, 'snapshot');
  assert.equal(verdict, ['DNS_NO_ADDRESS', 'DNS_PRIVATE_ADDRESS'].includes(reason) ? 'ok' : 'no-network');
});

test('a running address reports the refusal that blocks setup cleanup', async () => {
  const record = inertRecord();
  record.run.setup = { provider: 'fixture', operationId: 'left-over' };
  const f = inertManagedRun({ record, api: { readSetupOperation: fails('ambiguous_route') } });
  f.run.rebuilding = true;
  await rejects(f.run.releaseSetup({ retry: true }), 'ambiguous_route');
  assert.deepEqual(f.record().run.setup, record.run.setup);
  f.run.resumes = true;
  await rejects(f.run.releaseSetup({ retry: true }), 'cleanup_debt');
});

test('a busy removal names the helper from the third try', async () => {
  const f = inertManagedRun({ record: inertRecord(inertHandle), api: { closeRoute: fails('busy') } });
  const words = [];
  f.run.backoff = () => 0;
  f.run.nap = async () => {
    words.push(f.run.waitWords);
    if (words.length === 3) f.run.api.closeRoute = async () => ({ cleanup: { state: 'confirmed' } });
  };
  await f.run.settleLost();
  assert.deepEqual(words.slice(0, 2), [null, null]);
  assert.match(words[2] ?? '', /fixture fault/);
});

for (const code of ['route_releasing', 'configuration_in_use', 'secret_in_use'])
test(`a restart waits for a previous holder to finish: ${code}`, async t => {
  const { s, route } = await restarted(t, s => {
    const open = s.w.api.expose;
    let held = 2;
    s.w.api.expose = request => held-- > 0 ? fails(code)() : open(request);
  });
  const result = await until(route, x => x.status === 'on' || x.error);
  assert.equal(result?.status, 'on', JSON.stringify(result?.error));
  assert.equal(s.w.routes.size, 1);
});

for (const stage of ['stop', 'confirmation']) test(`an unsaved ${stage} shows the stop is still owed and a retry can finish`, async () => {
  const record = inertRecord(inertHandle);
  const f = inertManagedRun({ record, failCommit: true, release: async () => {},
    api: { closeRoute: async () => ({ cleanup: { state: 'confirmed' } }) } });
  if (stage === 'confirmation') record.run.phase = 'stopping';
  f.run.runIdentity = record.run;
  await assert.rejects(f.run.stop(), { code: 'EIO' });
  const { status, cleanup, error, exposure } = f.run.snapshot();
  assert.deepEqual([status, cleanup.state, error?.code, exposure], ['cleanup-unconfirmed', 'unconfirmed', 'cleanup_debt', 'unknown']);
  assert.deepEqual(f.record().run.handle, inertHandle);
  f.run.releaseManager = async () => {};
  const done = await f.run.stop();
  assert.deepEqual([done.status, done.cleanup.state, done.error], ['off', 'confirmed', null]);
});

test('an outage is announced once even if its first save fails and the next look retries it', async () => {
  const f = inertManagedRun({ record: inertRecord(inertHandle), failCommit: true });
  const events = [];
  for (const name of ['down', 'back']) f.run.on(name, event => events.push([name, event.downSince]));
  await f.run.markDown().catch(error => assert.equal(error.code, 'EIO'));
  await f.run.markDown();
  assert.equal(f.record().downSince, iso(1000));
  await f.run.observeVerified('https://back.fixture.example');
  await Promise.resolve();
  assert.deepEqual(events, [['down', iso(1000)], ['back', iso(1000)]]);
});

test('a failed start shows the next action in its snapshot', async () => {
  const action = { id: 'fix', kind: 'instructions', instructions: 'Try the fixture again.' };
  const { run } = inertManagedRun();
  run.startup = async () => { throw Object.assign(new Error('fixture'), { code: 'setup_required', nextAction: action }); };
  await rejects(run.begin(), 'setup_required');
  assert.deepEqual(run.snapshot().error.nextAction, action);
});

for (const when of ['reconcile', 'settleLost']) test(`an unreadable allocation journal shows cleanup owed during ${when}`, async () => {
  const record = inertRecord();
  record.run.operationId = 'opening';
  const f = inertManagedRun({ record, api: { listRoutes: fails('ambiguous_route') } });
  f.run.resumes = true;
  await rejects(f.run[when](record), 'cleanup_debt');
  assert.equal(f.run.snapshot().status, 'cleanup-unconfirmed');
  assert.equal(f.record().run.operationId, 'opening');
});
