// No process the library starts outlives its controller. A real owner process opens a session with `ownerLease: true`;
// a real detached controller runs a stub provider whose create starts a helper process, and that helper starts one of its
// own. The provider's removal deliberately leaves both running, so only the controller's exit path can end them.
// Liveness is PID plus start identity (process-identity.mjs; a zombie or a reused PID reads as gone). Linux and macOS.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { finishCleanupController, HELPER_EXIT_BOUND_MS } from '../../packages/gozar-node/attached-route.mjs';
import { createEmbeddingServices } from '../../packages/gozar-node/embedding-services.mjs';
import { processIdentity } from '../../packages/gozar-node/process-identity.mjs';
import { registryIdentity } from '../../packages/gozar-node/registry-identity.mjs';
import { scratch } from './route-schema-check.mjs';

const LIFETIME_MS = 6_000, LEASE_MS = 1_500, HEARTBEAT_MS = 200, PORT = 18792;
const root = fileURLToPath(new URL('../../', import.meta.url));
const url = path => JSON.stringify(pathToFileURL(join(root, path)).href);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = async ({ pid, identity }) => identity !== null && await processIdentity(pid) === identity;
async function within(ms, check) {
  const start = Date.now();
  for (;;) { if (await check()) return Date.now() - start; if (Date.now() - start > ms) return null; await sleep(25); }
}
const listing = () => new Promise(resolve => execFile('/bin/ps', ['-A', '-o', 'pid=,args='], { maxBuffer: 8 << 20 }, (error, stdout) => resolve(error ? '' : String(stdout))));

const HELPER = "const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});process.stdout.write(String(c.pid));setInterval(()=>{},1000)";

// mode 'ok' starts the route. Mode 'failed-start' uses a provider whose helper exits non-zero right after it is spawned
// (a relay refusing the account) while another helper is still running; the first proof then fails and removal succeeds.
// Mode 'no-lease' opens a session of LIFETIME_MS without an owner lease, from a program that serves its controller the saved settings.
// Mode 'long-life' is the same with a lifetime that no test waits for.
async function world(t, mode = 'ok') {
  let dispose;
  const home = await scratch({ after: hook => { dispose = hook; } });
  const directory = join(home, `port-${PORT}`), module = join(home, 'controller.mjs'), owner = join(home, 'owner.mjs');
  await writeFile(module, `import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { adoptFixtureIdentity, stubAdapter } from ${url('test/node/route-schema-check.mjs')};
export default async function () {
  const directory = process.argv[3];
  const mode = ${JSON.stringify(mode)};
  let providerLoss = null;
  if (!['no-lease', 'long-life'].includes(mode)) adoptFixtureIdentity(directory, 'fixture-host-boot');
  const adapter = stubAdapter('stub-b'), create = adapter.create.bind(adapter), remove = adapter.remove.bind(adapter);
  adapter.create = async (ctx, plan) => {
    const helper = spawn(process.execPath, ['-e', ${JSON.stringify(HELPER)}], { stdio: ['ignore', 'pipe', 'ignore'] });
    const grandchild = await new Promise(resolve => helper.stdout.once('data', data => resolve(Number(String(data)))));
    helper.once('exit', () => { if (mode === 'long-life') void providerLoss({}); });
    writeFileSync(directory + '/helpers.json', JSON.stringify({ helper: helper.pid, grandchild }));
    if (mode === 'failed-start') {
      const refused = spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: 'ignore' });
      const code = await new Promise(resolve => refused.once('exit', resolve));
      writeFileSync(directory + '/refused-exit', String(code));
    }
    return create(ctx, plan);
  };
  if (mode === 'failed-start') adapter.verify = async () => ({ status: 'unverified', checkedAt: new Date().toISOString() });
  // Removal leaves the helpers running: only the controller's exit path may end them.
  adapter.remove = async (...args) => { writeFileSync(directory + '/removed', 'yes', { flag: 'a' }); return remove(...args); };
  return { adapters: [adapter], effectContext: ({ session }) => { providerLoss = session?.onProviderLoss; return {}; }, validation: 'none',
    readContext: { now: () => Date.now(), configuration: async () => null, probe: async () => ({ ok: true }), verifyChallenge: async () => ({ status: 'verified' }) } };
}
`);
  await writeFile(owner, `import { openSessionRoute } from ${url('packages/gozar-node/attached-route.mjs')};
import { query, stubAdapter, tokenStubs } from ${url('test/node/route-schema-check.mjs')};
const [home, module] = process.argv.slice(2), tokens = tokenStubs();
const q = query({ home, target: '127.0.0.1:${PORT}', usage: { kind: 'session', lifetimeMs: 600_000 } });
const hosted = {}, approved = {}, held = ${['no-lease', 'long-life'].includes(mode)};
if (held) {
  const { createEmbeddingServices } = await import(${url('packages/gozar-node/embedding-services.mjs')}), { registryIdentity } = await import(${url('packages/gozar-node/registry-identity.mjs')});
  const { routeConsentReview } = await import(${url('packages/gozar-node/consent-facts.mjs')}), { completeProperties, checksFor } = await import(${url('packages/gozar-node/route-view.mjs')});
  const { catalogFactsFor } = await import(${url('packages/gozar-node/catalog-facts.mjs')}), { ownershipFor } = await import(${url('packages/gozar-node/adapter-runtime.mjs')});
  q.usage.lifetimeMs = ${mode === 'long-life' ? 600_000 : LIFETIME_MS};
  hosted.registryId = await registryIdentity();
  hosted.embeddingServices = createEmbeddingServices({ registryId: hosted.registryId, identity: { instanceId: 'fixture-instance', bootId: 'fixture-host-boot' } });
  // What the catalog would have shown the person: the approval is bound to its digest.
  const adapter = stubAdapter('stub-b'), configuration = await hosted.embeddingServices.readConfiguration({ home, owner: q.owner, providerId: adapter.id }), detected = await adapter.detect();
  const declared = completeProperties(adapter.properties(), adapter.definition, 'session');
  approved.consentFactsDigest = routeConsentReview({ registryId: hosted.registryId, adapter, providerId: adapter.id, usage: q.usage, configuration, target: q.target, origin: q.origin, ownership: ownershipFor(adapter.definition),
    properties: { ...declared, proof: { ...declared.proof, checks: checksFor(declared.proof.checks, { sse: false }) } }, disclosure: { ...adapter.definition.disclosure, revision: 'disc-stub-b' },
    facts: catalogFactsFor({ adapter, facts: detected.facts }) }).consentFactsDigest;
  approved.configurationRevision = configuration.revision;
}
const { token } = await tokens.issue({ home, binding: tokens.consentBinding(q, home, 'disc-stub-b'), grant: { ...approved, adapterId: 'stub-b', planDigest: 'plan-stub-b-' + q.target, observedResource: 'res-stub-b' } });
const route = await openSessionRoute({ ...q, ...(held ? {} : { ownerLease: true }), wait: 'verified', approval: { ...(held ? { kind: 'route', consentFactsDigest: approved.consentFactsDigest } : {}), candidateToken: token, disclosureRevision: 'disc-stub-b' } },
  { ...hosted, adapters: [stubAdapter('stub-b')], redeem: tokens.redeem, consentBinding: tokens.consentBinding, platform: process.platform, controllerModule: module,
    readContext: { now: () => Date.now(), configuration: async () => null, probe: async () => ({ ok: true }), verifyChallenge: async () => ({ status: 'verified' }) },
    leaseExpiryMs: ${LEASE_MS}, heartbeatMs: ${HEARTBEAT_MS}, startTimeoutMs: 30_000 })
  .catch(error => ({ state: 'failed', code: error.code, cleanup: error.route?.cleanup?.state ?? null }));
process.stdout.write(JSON.stringify({ state: route.state, code: route.code, cleanup: route.cleanup?.state ?? route.cleanup, handle: route.handle }) + '\\n');
setInterval(() => {}, 1_000);
`);
  const ownerProcess = spawn(process.execPath, [owner, home, module], { stdio: ['ignore', 'pipe', 'inherit'] });
  const tracked = [];
  t.after(async () => {
    // Only what this test started: the owner, and the processes it recorded by PID and start identity.
    if (ownerProcess.exitCode === null && ownerProcess.signalCode === null) ownerProcess.kill('SIGKILL');
    for (const entry of tracked) if (await alive(entry)) { try { process.kill(entry.pid, 'SIGKILL'); } catch { /* gone */ } }
    await dispose();
  });
  const reply = await new Promise((resolve, reject) => {
    let text = '';
    ownerProcess.stdout.on('data', chunk => { text += chunk; if (text.includes('\n')) resolve(JSON.parse(text.split('\n')[0])); });
    ownerProcess.once('exit', code => reject(new Error(`owner exited early (${code})`)));
  });
  assert.equal(reply.state, mode === 'failed-start' ? 'failed' : 'usable', JSON.stringify(reply));
  const control = JSON.parse(await readFile(join(directory, 'control.json'), 'utf8'));
  const helpers = JSON.parse(await readFile(join(directory, 'helpers.json'), 'utf8'));
  const record = async pid => { const entry = { pid, identity: await processIdentity(pid) }; tracked.push(entry); return entry; };
  const controller = await record(control.pid);
  const children = [await record(helpers.helper), await record(helpers.grandchild)];
  if (mode !== 'failed-start') {
    for (const entry of [controller, ...children]) assert.ok(await alive(entry), `process ${entry.pid} runs while the owner holds the lease`);
    assert.ok(new RegExp(`gozar-helper-lifeline ${controller.pid}\\b`).test(await listing()), 'the controller started its lifeline');
  } else assert.equal(await readFile(join(directory, 'refused-exit'), 'utf8'), '3', 'the refused helper exited non-zero right after spawn');
  return { owner: ownerProcess, controller, children, directory, reply };
}

async function everythingGone(t, w, controllerBoundMs) {
  const controllerExit = await within(controllerBoundMs, async () => !await alive(w.controller));
  assert.notEqual(controllerExit, null, `the controller exited within ${controllerBoundMs} ms`);
  const helpersExit = await within(HELPER_EXIT_BOUND_MS, async () => !(await Promise.all(w.children.map(alive))).some(Boolean));
  assert.notEqual(helpersExit, null, `every helper exited within ${HELPER_EXIT_BOUND_MS} ms of the controller`);
  const lifelineExit = await within(HELPER_EXIT_BOUND_MS, async () => !new RegExp(`gozar-helper-lifeline ${w.controller.pid}\\b`).test(await listing()));
  assert.notEqual(lifelineExit, null, 'the lifeline exited too');
  t.diagnostic(`controller exit ${controllerExit} ms; helpers gone ${helpersExit} ms after it; lifeline gone ${lifelineExit} ms after them`);
}

test('the owner is SIGKILLed: the controller removes the route after the lease and no process it started survives', async t => {
  const w = await world(t);
  const killed = Date.now();
  w.owner.kill('SIGKILL');
  await everythingGone(t, w, LEASE_MS + 10_000);
  assert.equal(await readFile(join(w.directory, 'removed'), 'utf8'), 'yes', 'the route was removed, not merely abandoned');
  t.diagnostic(`owner kill to all gone: ${Date.now() - killed} ms`);
});

test('a session without a lease whose program was killed: after its lifetime the controller removes the route, records once what is owed, and exits', async t => {
  const w = await world(t, 'no-lease');
  w.owner.kill('SIGKILL');
  await sleep(1_000);
  assert.ok(await alive(w.controller), 'without a lease the route keeps its lifetime');
  await everythingGone(t, w, LIFETIME_MS + 6_000);
  assert.equal(await readFile(join(w.directory, 'removed'), 'utf8'), 'yes', 'the route was removed, once');
  const read = async () => JSON.parse(await readFile(join(w.directory, 'state.json'), 'utf8')), owed = await read();
  assert.deepEqual([owed.lastView.published, owed.lastView.cleanup.state, owed.resourceRemoval?.handle], [null, 'unconfirmed', w.reply.handle],
    'the saved settings still count as used by this route, and the record says so');
  // A later program frees them and closes the record; it needs no controller for that.
  const registryId = await registryIdentity(), home = join(w.directory, '..'), owner = 'example-app';
  await createEmbeddingServices({ registryId, identity: { instanceId: 'fixture-instance', bootId: 'next-host-boot' } })
    .releaseConfigurationUse({ home, owner, providerId: 'stub-b', handle: w.reply.handle });
  await finishCleanupController({ home, handle: w.reply.handle, owner });
  const settled = await read();
  assert.deepEqual([settled.lastView.cleanup.state, settled.resourceRemoval], ['confirmed', null]);
});

test('a session without a lease whose program was killed: when its provider ends too, the controller does not wait for the end of the lifetime', async t => {
  const w = await world(t, 'long-life');
  w.owner.kill('SIGKILL');
  await sleep(1_000);
  assert.ok(await alive(w.controller), 'without a lease the route keeps its lifetime');
  process.kill(w.children[0].pid, 'SIGKILL');
  await everythingGone(t, w, 15_000);
  const owed = JSON.parse(await readFile(join(w.directory, 'state.json'), 'utf8'));
  assert.deepEqual([owed.lastView.cleanup.state, owed.resourceRemoval?.handle], ['unconfirmed', w.reply.handle], 'what is still owed is in the record');
});

test('a session without a lease whose program was killed: a full disk at the end of its lifetime does not lose what is owed', async t => {
  const w = await world(t, 'no-lease');
  t.after(() => chmod(w.directory, 0o700).catch(() => {}));
  await writeFile(join(w.directory, 'removed'), '');
  await chmod(w.directory, 0o500);  // nothing can be saved, as on a full disk
  w.owner.kill('SIGKILL');
  assert.ok(await within(LIFETIME_MS + 6_000, async () => await readFile(join(w.directory, 'removed'), 'utf8') === 'yes'), 'removed at the end of its lifetime');
  await sleep(2_500);
  assert.ok(await alive(w.controller), 'the controller stays until it has saved what is owed');
  await chmod(w.directory, 0o700);
  await everythingGone(t, w, 10_000);
  const owed = JSON.parse(await readFile(join(w.directory, 'state.json'), 'utf8'));
  assert.deepEqual([owed.lastView.cleanup.state, owed.resourceRemoval?.handle], ['unconfirmed', w.reply.handle]);
});

test('the controller is SIGTERMed: it removes the route, exits, and its helpers exit with it', async t => {
  const w = await world(t);
  process.kill(w.controller.pid, 'SIGTERM');
  await everythingGone(t, w, 10_000);
  assert.equal(await readFile(join(w.directory, 'removed'), 'utf8'), 'yes');
});

test('the controller is SIGKILLed: its helpers still exit, through the lifeline', async t => {
  const w = await world(t);
  process.kill(w.controller.pid, 'SIGKILL');
  await everythingGone(t, w, 2_000);
});

test('cleanup after a failed start: the controller and every helper it started exit, and the route ends released with cleanup confirmed', async t => {
  const w = await world(t, 'failed-start');
  await everythingGone(t, w, 10_000);
  const state = JSON.parse(await readFile(join(w.directory, 'state.json'), 'utf8'));
  assert.equal(await readFile(join(w.directory, 'removed'), 'utf8'), 'yes', 'the failed start removed its route');
  assert.equal(state.lastView.published, null);
  assert.equal(state.lastView.cleanup.state, 'confirmed');
  assert.equal(w.reply.code, 'verification_failed');
});
