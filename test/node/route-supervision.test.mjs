// Route supervision: the owner lease for sessions (`ownerLease: true`), owner absence counted in awake time on one boot,
// resume handling for proof, and adoption of a held lease by a restarted owner. Deterministic: an in-process controller,
// a stub adapter, and injected wall and monotonic clocks that only move when a test moves them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { adoptRouteLease, attachedStatus, closeAttachedRoute, controlAttached, finishCleanupController, observeAttachedRoute, preflightExpose, runAttachedController } from '../../packages/gozar-node/attached-route.mjs';
import { processIdentity } from '../../packages/gozar-node/process-identity.mjs';
import { fixture } from './helpers.mjs';
import { awakeClock, bootEnded, bootIdentity } from '../../packages/gozar-node/lease-clock.mjs';
import { canonicalHome } from '../../packages/gozar-node/service-state.mjs';
import { registryIdentity } from '../../packages/gozar-node/registry-identity.mjs';
import { query, scratch, stubAdapter } from './route-schema-check.mjs';

const EXPIRY_MS = 200, TICK_MS = 50, STEP_MS = 40;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
async function until(read, accept, ms = 5_000) {
  const end = Date.now() + ms;
  for (;;) { const value = await read(); if (accept(value)) return value; assert.ok(Date.now() < end, `expected observation did not arrive: ${JSON.stringify(value)}`); await sleep(10); }
}
// After hooks run in the order they were added: the home is removed only after the controller using it has stopped.
async function home(t) {
  let dispose;
  const directory = await canonicalHome(await scratch({ after: hook => { dispose = hook; } }), true);
  return { directory, dispose: () => dispose() };
}
const bounded = (promise, ms, what) => Promise.race([promise, sleep(ms).then(() => { throw new Error(`${what} did not settle within ${ms} ms`); })]);

// --- The clock and the boot -----------------------------------------------------------------------

test('awake clock: steady ticks count; a sleep counts at most one tick whichever way the platform clock behaves', () => {
  const c = { wall: 1_000_000, mono: 0 };
  const clock = awakeClock({ now: () => c.wall, monotonicNow: () => c.mono, tickMs: 1_000 });
  for (let i = 0; i < 5; i++) { c.wall += 1_000; c.mono += 1_000; assert.deepEqual(clock.sample(), { awake: (i + 1) * 1_000, resumed: false }); }
  // Linux: CLOCK_MONOTONIC stops during suspend, the wall clock does not.
  c.wall += 3_600_000; c.mono += 400;
  assert.deepEqual(clock.sample(), { awake: 5_400, resumed: true });
  // macOS: mach_continuous_time keeps counting through sleep, so both clocks jump; the gap past the tick is the signal.
  c.wall += 3_600_000; c.mono += 3_600_000;
  assert.deepEqual(clock.sample(), { awake: 6_400, resumed: true });
  // A wall clock stepped back is a resume too: proof validity would otherwise read as fresh.
  c.wall -= 60_000; c.mono += 1_000;
  assert.deepEqual(clock.sample(), { awake: 7_400, resumed: true });
  // Jitter inside twice the tick is not a resume.
  c.wall += 2_500; c.mono += 2_900;
  assert.deepEqual(clock.sample(), { awake: 10_300, resumed: false });
  assert.equal(clock.resumes, 3);
});

test('boot identity: Linux boot_id, macOS boot session uuid, otherwise unknown; boot time is never used', async () => {
  const uuid = '0f2c6a2e-5a0b-4d9e-9a51-6f8f3f7c1d2e';
  assert.equal(await bootIdentity({ platform: 'linux', readProc: async () => `${uuid.toUpperCase()}\n` }), `linux:${uuid}`);
  assert.equal(await bootIdentity({ platform: 'linux', readProc: async () => { throw Object.assign(new Error('no'), { code: 'ENOENT' }); } }), null);
  assert.equal(await bootIdentity({ platform: 'linux', readProc: async () => 'garbage' }), null);
  assert.equal(await bootIdentity({ platform: 'darwin', sysctl: async name => name === 'kern.bootsessionuuid' ? uuid.toUpperCase() : null }), `darwin:${uuid}`);
  // kern.boottime follows the wall clock, so it is not a boot identity: without the session uuid the boot is unknown.
  assert.equal(await bootIdentity({ platform: 'darwin', sysctl: async name => name === 'kern.boottime' ? '{ sec = 1765000000, usec = 42 } Mon Dec  8 12:00:00 2025' : null }), null);
  assert.equal(await bootIdentity({ platform: 'darwin', sysctl: async () => null }), null);
  assert.equal(await bootIdentity({ platform: 'win32' }), null);
  if (process.platform === 'linux') assert.match(await bootIdentity(), /^linux:[0-9a-f-]{36}$/);
});

test('another boot is proved only by two known identities from the same source; unknown is never another boot', async () => {
  const a = 'darwin:0f2c6a2e-5a0b-4d9e-9a51-6f8f3f7c1d2e', b = 'darwin:7a1d0c3b-1111-4222-8333-944455556666';
  const now = id => async () => id;
  assert.equal(await bootEnded(a, now(b)), true, 'two known boot session uuids that differ');
  assert.equal(await bootEnded(a, now(a)), false, 'the same boot');
  assert.equal(await bootEnded(a, now(null)), false, 'this boot cannot be read: unknown');
  assert.equal(await bootEnded(undefined, now(a)), false, 'nothing recorded: unknown');
  assert.equal(await bootEnded(null, now(a)), false);
  // A record from the old boot-time fallback, read now from the session uuid, compares unlike forms: unknown, not ended.
  assert.equal(await bootEnded('darwin-boottime:1765000000.42', now(a)), false);
  assert.equal(await bootEnded('linux:0f2c6a2e-5a0b-4d9e-9a51-6f8f3f7c1d2e', now(a)), false, 'another platform\'s form is not comparable');
});

// --- An in-process controller with stopped clocks ------------------------------------------------------

async function controller(t, { kind = 'attached', ownerLease = false, owner, mark, verify, remove, prove, bootId = 'boot-a', ready = phase => phase === 'usable' } = {}) {
  const scratchHome = await home(t), homePath = scratchHome.directory;
  const id = kind === 'attached' ? 'att_0123456789abcdef' : 'port-18790:lease-fixture';
  const directory = kind === 'attached' ? join(homePath, 'attached', id) : join(homePath, 'port-18790');
  if (kind === 'attached') { await mkdir(join(homePath, 'attached'), { mode: 0o700 }); await chmod(join(homePath, 'attached'), 0o700); }
  await mkdir(directory, { mode: 0o700 });
  const clock = { t: Date.parse('2026-12-01T12:00:00Z'), mono: 0 };
  const adapter = stubAdapter('fake-lease');
  const seen = { verifies: 0 };
  if (prove) adapter.operationalDefinition = { recipes: { create: {} } };
  adapter.verify = async () => { seen.verifies++; return verify ? verify(clock) : { status: 'verified', checkedAt: new Date(clock.t).toISOString() }; };
  if (prove) adapter.verify = (context, receipt) => context.verifyChallenge(receipt.origin);
  if (remove) { const removeStub = adapter.remove.bind(adapter); adapter.remove = async (...args) => remove(removeStub, ...args); }
  const handle = { kind, id, generation: 1 }, target = '127.0.0.1:18790';
  await writeFile(join(directory, 'bootstrap.json'), JSON.stringify({ schemaVersion: 1, id, home: homePath, platform: process.platform, adapterId: adapter.id, request: { target },
    plan: { digest: 'plan', origin: null, resourceKey: 'res-fake-lease', effects: [], readback: null, cleanup: null, precondition: null }, operationId: null, leaseExpiryMs: EXPIRY_MS,
    // A published view needs a proof subject, which names the host instance that holds the route.
    identity: { instanceId: 'fixture-instance', bootId: 'fixture-host-boot' },
    ...(kind === 'session' ? { execution: 'generic-session-v1', handle, expiresAtMs: clock.t + 3_600_000, ...(ownerLease ? { ownerLease: true } : {}) } : {}),
    ...(owner ? { owner } : {}), ...(mark ? { ingressMark: mark } : {}) }));
  const runtime = { adapters: [adapter], effectContext: ({ session }) => { seen.loss = session?.onProviderLoss; return { prove }; }, validation: prove ? 'gate' : 'none',
    readContext: { now: () => clock.t, configuration: async () => null, probe: async () => ({ ok: true }), verifyChallenge: async () => ({ status: 'verified' }) },
    now: () => clock.t, monotonicNow: () => clock.mono, bootId: () => bootId, ownerLossTeardownMs: 300, ownerLossLocalCloseMs: 30 };
  let settled = false;
  const run = runAttachedController(directory, runtime).finally(() => { settled = true; });
  run.catch(() => {});
  t.after(async () => {
    if (!settled) {
      await controlAttached(directory, { type: 'close', handleId: id, generation: 1 }, 2_000).catch(() => {});
      await controlAttached(directory, { type: 'finalize-removal', handleKind: kind, handleId: id, generation: 1 }, 2_000).catch(() => {});
      await bounded(run.catch(() => {}), 3_000, 'fixture controller');
    }
    await scratchHome.dispose();
  });
  await until(async () => (await json(join(directory, 'state.json')).catch(() => null))?.phase, ready, prove ? 9000 : 5000);
  // The controller's own view (not the host projection, which also needs a host identity this fixture does not have).
  const status = async () => (await controlAttached(directory, { type: 'status', handleId: id, generation: 1 })).view;
  return {
    home: homePath, directory, handle, adapter, clock, seen, run, status, settled: () => settled,
    beat: () => controlAttached(directory, { type: 'heartbeat' }),
    // The machine stays awake: both clocks move less than a tick per monitor sample.
    awake: async ms => { for (let moved = 0; moved < ms; moved += STEP_MS) { clock.t += STEP_MS; clock.mono += STEP_MS; await sleep(TICK_MS + 5); } },
    sleepMachine: ({ wall, mono }) => { clock.t += wall; clock.mono += mono; },
  };
}

test('ownerLease: a session whose owner is gone is removed after the lease expiry, counted in awake time', async t => {
  const c = await controller(t, { kind: 'session', ownerLease: true });
  assert.deepEqual((await json(join(c.directory, 'state.json'))).ownerLease, { kind: 'heartbeat', bootId: 'boot-a' });
  await c.beat();
  await sleep(4 * TICK_MS);
  assert.equal(c.settled(), false, 'stopped clocks: no awake time, no absence');
  await c.awake(EXPIRY_MS + 4 * STEP_MS);
  const view = await bounded(c.run, 3_000, 'owner-loss teardown');
  assert.equal(c.adapter.calls.remove, 1, 'one removal');
  assert.equal(view.published, null);
});

test('without ownerLease a session keeps its lifetime-only behaviour: owner absence never removes it', async t => {
  const c = await controller(t, { kind: 'session' });
  assert.deepEqual((await json(join(c.directory, 'state.json'))).ownerLease, { kind: 'none', bootId: 'boot-a' });
  await c.awake(4 * EXPIRY_MS);
  assert.equal(c.settled(), false);
  assert.equal(c.adapter.calls.remove, 0);
  assert.equal((await c.status()).state, 'usable');
});

for (const [platform, jump] of [['linux', { wall: 3_600_000, mono: 10 }], ['darwin', { wall: 3_600_000, mono: 3_600_000 }], ['a wall clock stepped back', { wall: -3_600_000, mono: 10 }]]) {
  test(`sleep is not owner absence, and proof from before it is stale until proved again (${platform})`, async t => {
    let hold = null;
    const c = await controller(t, { verify: async clock => { if (hold) await hold.promise; return { status: 'verified', checkedAt: new Date(clock.t).toISOString() }; } });
    await c.awake(EXPIRY_MS - 2 * STEP_MS);
    assert.equal(c.settled(), false);
    const before = c.seen.verifies;
    hold = deferred();
    c.sleepMachine(jump);
    // The first reading after the resume already withdraws the old proof, before any re-proof finishes.
    const stale = await c.status();
    assert.equal(stale.state, 'unverified');
    assert.equal(stale.published, null);
    await until(async () => c.seen.verifies, count => count === before + 1);
    assert.equal((await c.status()).published, null, 'still stale while the new proof is pending');
    hold.resolve(); hold = null;
    await until(c.status, view => view.state === 'usable' && view.published === 'https://example.invalid');
    // The owner was away 2 steps before the sleep and is back: the sleep did not count, so the route is still held.
    await c.beat();
    await c.awake(EXPIRY_MS - 2 * STEP_MS);
    assert.equal(c.settled(), false, 'sleep never counted as owner absence');
    assert.equal(c.adapter.calls.remove, 0);
  });
}

test('adoptRouteLease: a restarted owner keeps the route past the expiry; stop() hands it back to the expiry', async t => {
  // The mark is read back from the field the route's start writes (`ingressMark`), so a reattached app gets it again.
  const mark = randomBytes(32).toString('base64url');
  const c = await controller(t, { mark });
  const lease = await adoptRouteLease({ home: c.home, handle: c.handle }, { heartbeatMs: 20, bootId: () => 'boot-a' });
  assert.equal(lease.mark, mark);
  await c.awake(3 * EXPIRY_MS);
  assert.equal(c.settled(), false, 'adopted beats hold the lease');
  await lease.stop();
  await c.awake(EXPIRY_MS + 4 * STEP_MS);
  await bounded(c.run, 3_000, 'owner-loss teardown after stop');
  assert.equal(c.adapter.calls.remove, 1);
  await assert.rejects(adoptRouteLease({ home: c.home, handle: c.handle }, { bootId: () => 'boot-a' }), { code: 'route_not_found' }, 'a released route cannot be adopted');
});

test('adoptRouteLease: a manager released during its take-back never ends the heartbeats of the manager after it', async t => {
  const c = await controller(t);
  // The first manager's take-back is held before it reaches the controller; it finishes only after the second holds the lease.
  let resume;
  const held = new Promise(resolve => { resume = resolve; });
  const first = adoptRouteLease({ home: c.home, handle: c.handle }, { heartbeatMs: 20, bootId: async () => { await held; return 'boot-a'; } });
  const second = await adoptRouteLease({ home: c.home, handle: c.handle }, { heartbeatMs: 20, bootId: () => 'boot-a' });
  resume();
  await (await first).stop();  // the first manager was released: it ends what it took back
  await c.awake(3 * EXPIRY_MS);
  assert.equal(c.settled(), false, "the second manager's beats still hold the route");
  assert.equal(c.adapter.calls.remove, 0);
  await second.stop();
  await c.awake(EXPIRY_MS + 4 * STEP_MS);
  await bounded(c.run, 3_000, 'owner-loss teardown after the second stop');
  assert.equal(c.adapter.calls.remove, 1);
});

test('adoptRouteLease: a manager that closed during its take-back starts no heartbeats', async t => {
  const c = await controller(t);
  // current() is the manager's own check, made after the last await of the take-back: it has closed by then.
  await adoptRouteLease({ home: c.home, handle: c.handle }, { heartbeatMs: 20, bootId: () => 'boot-a', current: () => false });
  await c.awake(EXPIRY_MS + 4 * STEP_MS);
  await bounded(c.run, 3_000, 'owner-loss teardown without beats');
  assert.equal(c.adapter.calls.remove, 1, 'nothing kept the route after its manager closed');
});

test('adoptRouteLease refuses another boot, an unknown boot, an expired lease, a lease-less session and another owner', async t => {
  const c = await controller(t, { owner: 'fixture-owner' });
  await assert.rejects(adoptRouteLease({ home: c.home, handle: c.handle }, { bootId: () => 'boot-b' }), { code: 'route_not_found' });
  // The controller refuses another boot itself, too, for a caller that reaches it.
  await assert.rejects(controlAttached(c.directory, { type: 'adopt-lease', handleKind: 'attached', handleId: c.handle.id, generation: 1, bootId: 'boot-b' }), { code: 'route_not_found' });
  await assert.rejects(adoptRouteLease({ home: c.home, handle: c.handle }, { bootId: () => null }), { code: 'route_not_found' });
  await assert.rejects(adoptRouteLease({ home: c.home, handle: c.handle, owner: 'another-app' }, { bootId: () => 'boot-a' }), { code: 'route_conflict' });
  await assert.rejects(adoptRouteLease({ home: c.home, handle: { ...c.handle, generation: 2 } }, { bootId: () => 'boot-a' }), { code: 'route_conflict' });
  const plain = await controller(t, { kind: 'session' });
  await assert.rejects(adoptRouteLease({ home: plain.home, handle: plain.handle }, { bootId: () => 'boot-a' }), { code: 'unsupported' });
  // Expired: the absence passed the expiry. Adoption must not revive it, even before the monitor's next tick.
  const late = await controller(t, { kind: 'session', ownerLease: true });
  // Awake absence, sampled in steps under the resume threshold (a tick plus twice the tick).
  for (const step of [100, 100, 60]) { late.clock.t += step; late.clock.mono += step; await late.status().catch(() => {}); }
  await assert.rejects(adoptRouteLease({ home: late.home, handle: late.handle }, { bootId: () => 'boot-a' }), { code: 'route_not_found' });
  await bounded(late.run, 3_000, 'expired lease teardown');
  assert.equal(late.adapter.calls.remove, 1);
});

test('expose: ownerLease must be a boolean, and an attached route cannot turn its lease off', async () => {
  const request = (kind, ownerLease) => ({ ...query({ home: '/nonexistent', usage: kind === 'session' ? { kind, lifetimeMs: 60_000 } : { kind } }),
    wait: 'verified', approval: { candidateToken: 'tok', disclosureRevision: 'rev' }, ownerLease });
  await assert.rejects(preflightExpose(request('session', 'yes')), { code: 'invalid_input' });
  await assert.rejects(preflightExpose(request('attached', false)), { code: 'invalid_input' });
  for (const [kind, flag] of [['session', true], ['session', false], ['session', undefined], ['attached', true], ['attached', undefined]]) await preflightExpose(request(kind, flag));
});

// --- After a restart -----------------------------------------------------------------------------------------
// The fixture controller runs on 'boot-a' and keeps running, as a reused PID would look. The caller is injected onto 'boot-b':
// it must answer from the record at once and never take the live controller for the route's own.

const restarted = { bootId: async () => 'boot-b' };

for (const [kind, options] of [['attached', { owner: 'fixture-owner' }], ['session', { kind: 'session', ownerLease: true, owner: 'fixture-owner' }]]) {
  test(`after a restart, status of a retained ${kind} route answers lost at once without asking its controller; a cleaned-up one answers released`, async t => {
    const c = await controller(t, options);
    const asked = Date.now();
    const lost = await attachedStatus({ home: c.home, handle: c.handle }, restarted);
    assert.ok(Date.now() - asked < 1_000, 'answered from the record, not after a socket wait');
    assert.equal(lost.state, 'lost');
    assert.equal(lost.published, null);
    assert.equal(lost.cleanup.state, 'unconfirmed', 'a close still owes the cleanup');
    assert.equal((await observeAttachedRoute({ home: c.home, handle: c.handle }, { asStatus: true, bootId: restarted.bootId })).state, 'lost');
    assert.equal((await c.status()).state, 'usable', 'the controller was never asked: on its own boot it still holds the route');
    assert.equal((await attachedStatus({ home: c.home, handle: c.handle }, { bootId: async () => 'boot-a' })).state, 'usable', 'the same boot still asks the controller');
    // Cleanup confirmed before the restart: released.
    await controlAttached(c.directory, { type: 'close', handleId: c.handle.id, generation: 1 }, 2_000);
    await controlAttached(c.directory, { type: 'finalize-removal', handleKind: kind, handleId: c.handle.id, generation: 1 }, 2_000).catch(() => {});
    await bounded(c.run, 3_000, 'fixture controller close');
    const released = await attachedStatus({ home: c.home, handle: c.handle }, restarted);
    assert.equal(released.state, 'released');
    assert.equal(released.cleanup.state, 'confirmed');
  });
}

test('after a restart, close removes the route from its record: the controller recorded on the earlier boot counts as gone', async t => {
  const c = await controller(t);
  // The caller's own adapter instance: a removal counted there ran in the caller, not in the controller.
  const callerAdapter = stubAdapter('fake-lease');
  const deps = { ...restarted, adapters: [callerAdapter], effectContext: () => ({}),
    readContext: { now: () => c.clock.t, configuration: async () => null, probe: async () => ({ ok: true }), verifyChallenge: async () => ({ status: 'verified' }) } };
  const control = await readFile(join(c.directory, 'control.json'), 'utf8');
  const closed = await closeAttachedRoute({ home: c.home, handle: c.handle }, deps);
  assert.equal(closed.state, 'released');
  assert.equal(closed.cleanup.state, 'confirmed');
  assert.equal(callerAdapter.calls.remove, 1, 'removed once, in the caller, from the saved receipt');
  assert.equal(c.adapter.calls.remove, 0, 'the controller recorded on the earlier boot was never asked');
  assert.equal(c.settled(), false, 'the live process that holds the recorded PID was not asked to close');
  assert.equal((await attachedStatus({ home: c.home, handle: c.handle }, restarted)).state, 'released');
  // Close dropped the dead controller's record. Put it back so this test can stop the fixture controller it started.
  await writeFile(join(c.directory, 'control.json'), control, { mode: 0o600 });
});

test('after a restart, finishing cleanup decides the boot first and never asks the controller recorded on the earlier boot', async t => {
  const c = await controller(t, { owner: 'fixture-owner' });
  // Same boot: the controller is asked, and refuses, since it has recorded no removal.
  await assert.rejects(finishCleanupController({ home: c.home, handle: c.handle }, { bootId: async () => 'boot-a' }), { code: 'cleanup_debt' });
  // Another boot: the record alone decides; the live process holding the recorded PID is not asked.
  await finishCleanupController({ home: c.home, handle: c.handle }, restarted);
  assert.equal(c.settled(), false);
  assert.equal((await c.status()).state, 'usable', 'the controller on its own boot was left alone');
});

test('a failed start that still owes cleanup stops serving and lets its controller exit, keeping the exact receipt for a later close', async t => {
  // A session without the owner lease: before, only its lifetime (an hour here) would have ended its controller.
  let removals = 0;
  const c = await controller(t, { kind: 'session', verify: clock => ({ status: 'unverified', checkedAt: new Date(clock.t).toISOString() }),
    remove: async () => { removals++; return { removed: false, debt: { message: 'The provider refused the removal' } }; },
    ready: phase => phase === 'uncertain' });
  const failed = await json(join(c.directory, 'state.json'));
  assert.equal(failed.lastView.cleanup.state, 'unconfirmed');
  assert.ok(failed.receipt, 'the exact receipt is recorded');
  // The owner's start gives up and closes; the removal is refused again.
  const closed = (await controlAttached(c.directory, { type: 'close', startFailed: true, handleId: c.handle.id, generation: 1 }, 2_000)).view;
  assert.equal(closed.cleanup.state, 'unconfirmed');
  assert.equal(closed.published, null);
  await c.awake(EXPIRY_MS + 4 * STEP_MS);
  const view = await bounded(c.run, 3_000, 'failed-start controller exit');
  assert.equal(view.cleanup.state, 'unconfirmed', 'the controller exits without claiming the cleanup');
  assert.equal(removals, 3, 'the failed start, the owner\'s close and one bounded retry on exit');
  const record = await json(join(c.directory, 'state.json'));
  assert.ok(record.receipt, 'a later close removes the route from this receipt');
  assert.equal(record.lastView.cleanup.state, 'unconfirmed');
  assert.equal(record.lastView.published, null);
});

test('after a restart, cleanup treats a helper recorded on the earlier boot as gone and never signals its PID', async t => {
  const { driver } = await fixture(t, {});
  // A live process stands in for one that reused the helper's PID with the same start identity.
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await once(child, 'spawn');
  const startIdentity = await processIdentity(child.pid);
  const resource = { id: 'helper-before-restart', sessionId: 'test', adapterId: 'fake', kind: 'process', pid: child.pid, startIdentity,
    bootId: 'boot-a', continuityRef: 'fixture-continuity', nonce: 'fixture-nonce', bindings: {}, artifacts: [] };
  driver.journal.value.owned[resource.id] = resource;
  driver.currentBoot = async () => 'boot-a';
  assert.notEqual(await driver.continuity(resource.id), null, 'on its own boot the helper is live');
  driver.currentBoot = restarted.bootId;
  assert.equal(await driver.continuity(resource.id), null, 'after the restart it is not');
  assert.deepEqual(await driver.removeProcess(resource.id), { exitCode: 0, removed: true, resourceId: resource.id });
  assert.equal(driver.journal.value.owned[resource.id], undefined, 'the record is settled');
  assert.equal(await processIdentity(child.pid), startIdentity, 'the process now holding that PID was never signalled');
  // On its own boot the same record is the helper, and removal ends it.
  driver.journal.value.owned[resource.id] = resource;
  driver.currentBoot = async () => 'boot-a';
  const exited = once(child, 'exit');
  await driver.removeProcess(resource.id);
  await bounded(exited, 3_000, 'same-boot helper exit');
});

// --- A withdrawn session's confirmed cleanup survives its provider process exiting ----------------------------
// The first proof fails, so the controller removes the route and releases the configuration reference. The provider
// process then exits, which calls the session's provider-loss callback (a second release). The order of events is set by
// controlled promises and a real child process that exits on cue; no clock moves.

async function withdrawnSession(t, { exitAt, releases }) {
  const scratchHome = await home(t), id = 'port-18791:withdrawn-fixture', directory = join(scratchHome.directory, 'port-18791');
  await mkdir(directory, { mode: 0o700 });
  const clock = { t: Date.parse('2026-12-01T12:00:00Z'), mono: 0 };
  const handle = { kind: 'session', id, generation: 1 }, adapter = stubAdapter('fake-withdrawn');
  const provider = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  await once(provider, 'spawn');
  t.after(() => { if (provider.exitCode === null && provider.signalCode === null) provider.kill('SIGKILL'); });
  let onProviderLoss, loss;
  const providerExits = async () => { provider.kill('SIGTERM'); await once(provider, 'exit'); };
  const calls = [];
  adapter.verify = async () => { if (exitAt === 'before-removal') await providerExits(); return { status: 'unverified', checkedAt: new Date(clock.t).toISOString() }; };
  adapter.remove = async () => { if (exitAt === 'during-removal') await providerExits(); return { removed: true, debt: null }; };
  const resolver = {
    releaseConfigurationUse: async request => {
      calls.push(request);
      if (exitAt === 'during-reference-release' && calls.length === 1) await providerExits();
      if (releases[calls.length - 1] !== 'ok') throw Object.assign(new Error('secret backend gone'), { code: 'secret_backend_unavailable' });
    },
    close() {},
  };
  await writeFile(join(directory, 'bootstrap.json'), JSON.stringify({ schemaVersion: 1, id, home: scratchHome.directory, platform: process.platform, adapterId: adapter.id, request: { target: '127.0.0.1:18791' },
    plan: { digest: 'plan', origin: null, resourceKey: 'res-fake-withdrawn', effects: [], readback: null, cleanup: null, precondition: null }, operationId: null,
    execution: 'generic-session-v1', handle, expiresAtMs: clock.t + 3_600_000,
    owner: 'fixture-owner', registryId: await registryIdentity(), resolver: { fixture: true } }));
  const runtime = { adapters: [adapter], validation: 'none', connectResolver: async () => resolver,
    // The provider process is the session's owned helper: its exit is the provider-loss signal.
    effectContext: ({ session }) => { onProviderLoss = session.onProviderLoss; provider.once('exit', () => { loss = Promise.resolve(onProviderLoss()).catch(() => {}); }); return {}; },
    readContext: { now: () => clock.t, configuration: async () => null, probe: async () => ({ ok: true }), verifyChallenge: async () => ({ status: 'verified' }) },
    now: () => clock.t, monotonicNow: () => clock.mono, bootId: () => 'boot-a' };
  let settled = false;
  const run = runAttachedController(directory, runtime).finally(() => { settled = true; });
  run.catch(() => {});
  t.after(async () => {
    if (!settled) {
      releases.push('ok', 'ok');
      await controlAttached(directory, { type: 'close', handleId: id, generation: 1 }, 2_000).catch(() => {});
      await bounded(run.catch(() => {}), 3_000, 'fixture controller');
    }
    await scratchHome.dispose();
  });
  // The provider-loss callback's own work (it may save the record) has finished: the test reads after it, never during it.
  return { directory, run, calls, provider, providerExits, providerLoss: () => loss, settled: () => settled };
}

for (const exitAt of ['before-removal', 'during-removal', 'during-reference-release']) {
  test(`withdrawn session: the provider exiting ${exitAt.replace(/-/g, ' ')} keeps cleanup confirmed and releases the reference once`, async t => {
    const s = await withdrawnSession(t, { exitAt, releases: ['ok', 'refuse'] });
    const view = await bounded(s.run, 5_000, 'withdrawn controller');
    if (s.provider.exitCode === null && s.provider.signalCode === null) await s.providerExits();
    await s.providerLoss();
    assert.equal(s.calls.length, 1, 'the configuration reference is released exactly once');
    assert.equal(view.cleanup.state, 'confirmed');
    const state = await json(join(s.directory, 'state.json'));
    assert.equal(state.lastView.cleanup.state, 'confirmed', 'the journal never turns confirmed cleanup back into debt');
  });
}

test('withdrawn session: the provider exiting after confirmed cleanup cannot release the reference again', async t => {
  const s = await withdrawnSession(t, { exitAt: 'after-controller', releases: ['ok', 'refuse'] });
  const view = await bounded(s.run, 5_000, 'withdrawn controller');
  await s.providerExits();
  await s.providerLoss();
  assert.equal(view.cleanup.state, 'confirmed');
  assert.equal(s.calls.length, 1);
  assert.equal((await json(join(s.directory, 'state.json'))).lastView.cleanup.state, 'confirmed');
});

for (const [second, expected] of [['ok', 'confirmed'], ['refuse', 'unconfirmed']]) {
  test(`withdrawn session with the reference still owed: the provider exit retries it once (${second} -> ${expected})`, async t => {
    const s = await withdrawnSession(t, { exitAt: 'during-reference-release', releases: ['refuse', second] });
    await until(async () => s.calls.length, count => count === 2);
    const state = await until(async () => json(join(s.directory, 'state.json')), record => expected === 'unconfirmed'
      ? /configuration reference release remains unconfirmed/.test(record.lastView.cleanup.message ?? '') : record.phase === 'released' && record.lastView.cleanup.state === 'confirmed');
    assert.equal(state.lastView.cleanup.state, expected);
    if (expected === 'unconfirmed') {
      assert.match(state.lastView.cleanup.message, /configuration reference release remains unconfirmed/);
      assert.ok(state.resourceRemoval, 'the owed reference stays recorded and retryable');
      assert.equal(s.settled(), false, 'the controller keeps the debt');
    } else {
      await bounded(s.run, 3_000, 'controller after the retried release');
    }
  });
}

// --- A re-check without a usable answer -------------------------------------------------------------------

// A published session whose later checks answer as `relay.answer` says. The clocks move only in `pass`, 100 ms at a time.
async function doubted(t) {
  const relay = { answer: 'ok', held: null }, lost = { step: 'name-server', request: null, reason: 'TIMEOUT', elapsedMs: 5_000, limit: { name: 'proof', ms: 5_000 } };
  const c = await controller(t, { kind: 'session', verify: async clock => {
    if (relay.answer === 'hangs') await new Promise(() => {});
    if (relay.held) await relay.held.promise;
    const checkedAt = new Date(clock.t).toISOString();
    return relay.answer === 'ok' ? { status: 'verified', checkedAt } : { status: 'unverified', checkedAt, failure: relay.answer === 'lost' ? lost : { ...lost, step: 'answer', reason: relay.answer, limit: null } };
  } });
  const look = async () => (await controlAttached(c.directory, { type: 'status', fresh: true, handleId: c.handle.id, generation: 1 })).view;
  // Every command samples the clocks, so no two samples lie further apart than one step. A pause lets the controller's own tick run.
  const pass = async (ms, { ticks = true, each = () => {} } = {}) => {
    for (let moved = 0; moved < ms; moved += 100) {
      c.clock.t += 100; c.clock.mono += 100;
      each(await c.status(), moved + 100);
      if (ticks) await sleep(TICK_MS + 5);
    }
  };
  // The record says 'usable' a moment before the start is over, and no route is checked again before that.
  await until(() => controlAttached(c.directory, { type: 'status', handleId: c.handle.id, generation: 1 }), reply => reply.startupComplete);
  // The slow rhythm: the last proof is older than its own 15 s when the next check fails.
  await pass(16_000, { ticks: false });
  return { ...c, relay, look, pass };
}
const ADDRESS = 'https://example.invalid';
// One good check brings the address back. A failed check is over only when its record is written, a moment after its failure can be
// read; a look asked for in that moment joins it and gets its answer. So this asks until the address is back, and counts the checks.
async function comesBack(c) {
  const before = c.seen.verifies;
  c.relay.answer = 'ok';
  await until(c.look, view => view.published === ADDRESS);
  assert.equal(c.seen.verifies, before + 1, 'the first good check was enough');
}

test('one failed look and then a good one never withdraws the address, also when the last proof is old', async t => {
  const c = await doubted(t), before = c.seen.verifies;
  c.relay.answer = 'lost';
  const first = await c.look();
  assert.deepEqual([first.state, first.published, first.routeState, first.verification.failure?.reason], ['usable', ADDRESS, 'verified', 'TIMEOUT']);
  assert.ok(Date.parse(first.verification.validUntil.value) - c.clock.t >= 22_000, 'the address says until when it counts');
  assert.ok(c.clock.t - Date.parse(first.verification.checkedAt) >= 16_000, 'the proof keeps the time it was taken');
  assert.equal((await c.look()).published, ADDRESS);
  assert.equal(c.seen.verifies, before + 1, 'asking again does not use up a look');
  c.relay.answer = 'ok';
  await c.pass(1_500, { each: view => assert.deepEqual([view.state, view.published, view.routeState], ['usable', ADDRESS, 'verified']) });
  await until(c.status, view => !view.verification.failure);
  assert.equal(c.seen.verifies, before + 2, 'one quick look settled it');
});

test('a dead address is withdrawn after four failed looks, and a later good look brings it back', async t => {
  const c = await doubted(t), before = c.seen.verifies;
  c.relay.answer = 'lost';
  await c.look();
  let withdrawnAfter = null;
  await c.pass(8_500, { each: (view, passed) => { if (view.published === null) withdrawnAfter ??= passed; } });
  assert.ok(withdrawnAfter >= 7_000 && withdrawnAfter <= 8_500, `withdrawn after ${withdrawnAfter} ms`);
  assert.equal(c.seen.verifies, before + 4);
  const gone = await c.status();
  assert.deepEqual([gone.state, gone.routeState, gone.verification.failure?.reason], ['unverified', 'detected', 'TIMEOUT'], 'withdrawn, not over');
  await comesBack(c);
});

test('a look that hangs cannot keep the address past the bound', async t => {
  const c = await doubted(t);
  c.relay.answer = 'lost';
  await c.look();
  c.relay.answer = 'hangs';
  await c.pass(21_500, { ticks: false, each: view => assert.equal(view.published, ADDRESS) });
  await c.pass(1_000);
  const gone = await until(c.status, view => view.published === null);
  assert.deepEqual([gone.state, gone.routeState], ['unverified', 'detected']);
});

test('something else that answers between two quick looks withdraws the address at the next look, not after the count', async t => {
  const c = await doubted(t), before = c.seen.verifies;
  c.relay.answer = 'lost';
  await c.look();
  c.relay.answer = 'WRONG_INSTANCE';
  await c.pass(1_500);
  const gone = await until(c.status, view => view.published === null);
  assert.deepEqual([gone.state, gone.verification.failure?.reason, c.seen.verifies], ['unverified', 'WRONG_INSTANCE', before + 2]);
  await c.pass(5_000);
  assert.equal(c.seen.verifies, before + 2, 'the controller plans no more looks once the address is withdrawn');
});

test('a close during the quick looks ends them, and a look already under way cannot bring the address back', async t => {
  const c = await doubted(t), before = c.seen.verifies;
  c.relay.answer = 'lost';
  await c.look();
  c.relay.answer = 'ok'; c.relay.held = deferred();
  await c.pass(1_500);
  await until(async () => c.seen.verifies, count => count === before + 2);
  const closed = (await bounded(controlAttached(c.directory, { type: 'close', handleId: c.handle.id, generation: 1 }), 5_000, 'close during a look')).view;
  assert.deepEqual([closed.published, closed.cleanup.state], [null, 'confirmed']);
  c.relay.held.resolve();
  const ended = await bounded(c.run, 5_000, 'closed controller');
  assert.equal(ended.published, null, 'the good answer came too late to count');
  assert.equal((await json(join(c.directory, 'state.json'))).lastView.published, null);
  assert.deepEqual([c.seen.verifies, c.adapter.calls.remove], [before + 2, 1]);
});

// The fixture's session lives one hour, so this sleep ends well inside its lifetime.
for (const [platform, jump] of [['linux', { wall: 600_000, mono: 10 }], ['darwin', { wall: 600_000, mono: 600_000 }]]) {
  test(`a sleep during the quick looks withdraws the address; the first look after waking decides (${platform})`, async t => {
    const c = await doubted(t);
    c.relay.answer = 'lost';
    assert.equal((await c.look()).published, ADDRESS);
    c.relay.held = deferred();
    c.sleepMachine(jump);
    assert.equal((await c.status()).published, null, 'nothing is published before the look after waking');
    const before = c.seen.verifies;
    c.relay.held.resolve(); c.relay.held = null;
    const failed = await until(c.status, view => view.verification.failure?.reason === 'TIMEOUT');
    assert.deepEqual([failed.state, failed.published], ['unverified', null], 'a failed look after waking gets no second chance');
    assert.ok(c.seen.verifies - before <= 1);
    await comesBack(c);
    assert.equal(c.adapter.calls.remove, 0, 'withdrawn for a moment, never given up');
  });
}

test('a sleep past the end of the session itself ends the route: its lifetime counts by the wall clock', async t => {
  const c = await doubted(t);
  c.relay.answer = 'lost';
  assert.equal((await c.look()).published, ADDRESS);
  c.relay.answer = 'ok';
  c.sleepMachine({ wall: 3_600_000, mono: 10 });
  const ended = await bounded(c.run, 5_000, 'expired session');
  assert.deepEqual([ended.state, ended.published, c.adapter.calls.remove], ['released', null, 1]);
});

test('an answer from something else withdraws the address at once', async t => {
  const c = await doubted(t);
  c.relay.answer = 'WRONG_INSTANCE';
  assert.deepEqual([(await c.look()).state, (await c.status()).published], ['unverified', null]);
});

test('the session controller allows the public driver to finish a slow proof', async t => {
  const c = await controller(t, { kind: 'session', prove: async ({ signal }) => {
    await sleep(5250);
    signal.throwIfAborted();
    return { vantage: 'public' };
  }, ready: phase => ['usable', 'lost', 'released', 'uncertain'].includes(phase) });
  const state = await json(join(c.directory, 'state.json'));
  assert.equal(state.phase, 'usable', JSON.stringify([state.lastView.cleanup, await json(join(c.directory, 'failure.json')).catch(() => null)]));
});

test('a manual end survives owner loss while the controller cannot save', async t => {
  const c = await controller(t, { kind: 'session', ownerLease: true });
  c.adapter.endedByHand = async () => true;
  await chmod(c.directory, 0o500);
  try {
    await assert.rejects(c.seen.loss({ exitCode: 1 }), { code: 'EACCES' });
    await c.awake(EXPIRY_MS + 5 * STEP_MS);
    assert.equal(c.settled(), false, 'the only witness to the manual end must stay');
  } finally { await chmod(c.directory, 0o700); }
  await bounded(c.run, 3000, 'saving the manual end');
  const { lastView } = await json(join(c.directory, 'state.json'));
  assert.equal(lastView.reason, 'ended-outside');
  assert.notEqual(lastView.cleanup.state, 'none');
  assert.equal(c.adapter.calls.remove, 1);
});

async function endingSession(t, observe) {
  const { openAttachedRoute } = await import('../../packages/gozar-node/attached-route.mjs');
  const root = await scratch(t), directory = join(root, 'port-8799'), handle = { kind: 'session', id: 'port-8799:old', generation: 1 };
  await mkdir(directory, { mode: 0o700 });
  const state = join(directory, 'state.json');
  await writeFile(join(directory, 'bootstrap.json'), JSON.stringify({ execution: 'generic-session-v1', handle }));
  await writeFile(state, JSON.stringify({ handle, lastView: { cleanup: { state: 'confirmed' } } }));
  await writeFile(join(directory, 'control.json'), JSON.stringify({ pid: process.pid, startIdentity: await processIdentity(process.pid), bootId: 'before' }));
  // Stop before the new bootstrap, even if the old state was incorrectly discarded.
  const redeemed = { get home() { throw Object.assign(new Error('reached the next start'), { code: 'setup_required' }); } };
  const request = query({ home: root, wait: 'verified', approval: { candidateToken: 'fixture', disclosureRevision: 'shown' } });
  return { state, open: () => openAttachedRoute(request, { adapters: [], bootId: () => observe(state, handle),
    sessionExecution: { redeemed, handle: { ...handle, id: 'port-8799:new' }, directory } }) };
}

test('the last save of an ending session can still report cleanup owed', async t => {
  let looks = 0;
  const prior = await endingSession(t, async (state, handle) => {
    if (++looks === 1) return 'before';
    await writeFile(state, JSON.stringify({ handle, lastView: { cleanup: { state: 'unconfirmed' } } }));
    return 'after';
  });
  await assert.rejects(prior.open(), { code: 'route_conflict' });
  assert.equal((await json(prior.state)).lastView.cleanup.state, 'unconfirmed');
});

test('a failed look at the ending helper waits for the next slow poll', async t => {
  let first;
  const prior = await endingSession(t, async () => {
    if (!first) { first = performance.now(); throw new Error('process lookup failed'); }
    return 'after';
  });
  await assert.rejects(prior.open(), { code: 'setup_required', message: 'reached the next start' });
  assert.ok(performance.now() - first >= 225);
});
