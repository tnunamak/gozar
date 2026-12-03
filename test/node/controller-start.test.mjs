import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openAttachedRoute } from '../../packages/gozar-node/attached-route.mjs';
import { attachedScratch, query, stubAdapter, tokenStubs } from './route-schema-check.mjs';
import { processIdentity } from '../../packages/gozar-node/process-identity.mjs';
import { recordController, stopController, withCleanupOutcome } from '../../packages/gozar-node/controller-start.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function scratch(t) {
  const base = process.env.GOZAR_TEST_TMPDIR ?? join(homedir(), '.cache', 'gozar', 'tests');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'gozar-start-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
// These children lead detached groups and never spawn descendants.
function detachedChild(t, script = 'setInterval(()=>{},1000)', stdio = 'ignore') {
  const child = spawn(process.execPath, ['-e', script], { detached: true, stdio });
  const record = once(child, 'spawn').then(() => recordController(child)).catch(() => null);
  t.after(async () => {
    const owned = await record;
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    if (owned?.startIdentity) {
      const outcome = await stopController(owned, { graceMs: 0, killWaitMs: 5000 });
      assert.notEqual(outcome.state, 'unconfirmed', 'could not stop detached test controller');
      if (outcome.state !== 'foreign' && child.exitCode === null && child.signalCode === null) {
        await once(child, 'exit', { signal: AbortSignal.timeout(5000) });
      }
    } else {
      // Without a recorded identity, only the direct child handle may be signalled.
      const closed = once(child, 'close', { signal: AbortSignal.timeout(5000) });
      child.kill('SIGKILL');
      await closed;
    }
  });
  return child;
}
const groupNow = pid => { try { process.kill(-pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
// A killed leader is a zombie, and so still a group member, until this process reaps it a moment later.
async function groupExists(pid) {
  for (let attempt = 0; attempt < 100 && groupNow(pid); attempt++) await sleep(10);
  return groupNow(pid);
}

const helperUrl = pathToFileURL(fileURLToPath(new URL('./route-schema-check.mjs', import.meta.url))).href;
const readContext = { now: () => Date.now(), configuration: async () => null, probe: async () => ({ ok: true }), verifyChallenge: async () => ({ status: 'verified' }) };

// The real start path: `openAttachedRoute` spawns the detached generic controller from `controllerModule`. A controller
// module that never settles stands in for a controller that never acknowledges; one that throws stands in for a failed start.
async function failedStart(t, moduleSource, deps = {}) {
  const home = await attachedScratch(t), dir = await scratch(t), module = join(dir, 'controller.mjs'), tokens = tokenStubs();
  await writeFile(module, moduleSource);
  const q = query({ home, usage: { kind: 'attached' } });
  const { token } = await tokens.issue({ home, binding: tokens.consentBinding(q, home, 'disc-stub-a'), grant: { adapterId: 'stub-a', planDigest: `plan-stub-a-${q.target}`, observedResource: 'res-stub-a' } });
  const request = { ...q, approval: { candidateToken: token, disclosureRevision: 'disc-stub-a' }, wait: 'verified' };
  const error = await openAttachedRoute(request, { adapters: [stubAdapter('stub-a')], redeem: tokens.redeem, consentBinding: tokens.consentBinding, platform: 'linux', readContext,
    controllerModule: module, leaseExpiryMs: 1500, heartbeatMs: 200, startTimeoutMs: 1500, ...deps }).then(() => assert.fail('the start should have failed'), failure => failure);
  const pid = error.controllerCleanup?.pid ?? error.cause?.controllerCleanup?.pid;
  assert.ok(pid, 'the start error names the controller it cleaned up');
  return { error, pid };
}
const HANGING = 'export default () => new Promise(() => { setInterval(() => {}, 1000); });\n';

test('a controller that never acknowledges is stopped, with its process group, when startup times out', async t => {
  const { error, pid } = await failedStart(t, HANGING);
  assert.equal(error.code, 'provider_unavailable');
  assert.match(error.message, /did not start in time/);
  assert.ok(['stopped', 'killed'].includes(error.controllerCleanup.state), error.controllerCleanup.state);
  assert.equal(await groupExists(pid), false, 'the controller process group is still running');
  assert.equal(await processIdentity(pid), null);
});

test('a controller that ignores SIGTERM is killed after the grace period', async t => {
  // The grace period is stopController's own parameter; the controller start path uses its default, so this is asserted on the function.
  // The child says so once its SIGTERM handler is installed; a fixed sleep raced the interpreter's start-up under load.
  const child = detachedChild(t, "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)",
    ['ignore', 'pipe', 'ignore']);
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
  const record = await recordController(child);
  const outcome = await stopController(record, { graceMs: 300, killWaitMs: 5000 });
  assert.equal(outcome.state, 'killed');
  assert.equal(await groupExists(child.pid), false);
});

test('a controller whose module throws at startup: the original error is reported and nothing is left', async t => {
  const { error, pid } = await failedStart(t, "export default async function () { throw Object.assign(new Error('fake controller failed to start'), { code: 'provider_unavailable' }); }\n", { startTimeoutMs: 15_000 });
  assert.match(error.message, /fake controller failed to start/);
  assert.equal(await groupExists(pid), false);
});

test('an identity that cannot be read after spawn still stops the controller', async t => {
  const failing = async () => { throw new Error('Cannot read process identity: ps failed (timed out)'); };
  const { error, pid } = await failedStart(t, HANGING, { identityRecorder: failing });
  // The public surface sanitizes an unknown fault to internal_error; the original stays as the cause.
  assert.equal(error.code, 'internal_error');
  assert.match(error.cause?.message ?? '', /Cannot read process identity/);
  assert.equal(await groupExists(pid), false, 'an unreadable identity was taken for a dead controller');
});

test('a live controller with a null identity is not mistaken for an exited one (the macOS failure)', async t => {
  // The start fails before any acknowledgement because the identity of a LIVE child reads as null.
  const { error, pid } = await failedStart(t, HANGING, { identityRecorder: async () => null });
  assert.match(error.message, /did not start in time/, 'a null identity must not read as "controller exited"');
  assert.equal(await groupExists(pid), false);
});

test('fixture teardown sends no signal to the former group after the leader closes', async t => {
  let cleanup;
  const child = detachedChild({ after: callback => { cleanup = callback; } });
  const closed = once(child, 'close');
  child.kill('SIGKILL');
  await closed;
  // A group at this ID could now be a replacement. Record attempted signals without sending any.
  const kill = t.mock.method(process, 'kill', () => true);
  await cleanup();
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), []);
});

test('a reused PID is not signalled', async t => {
  const bystander = detachedChild(t);
  await sleep(50);
  const signals = [];
  const outcome = await stopController({ pid: bystander.pid, startIdentity: 'a-different-process-start' },
    { kill: (pid, signal) => { signals.push([pid, signal]); }, graceMs: 50, killWaitMs: 50 });
  assert.equal(outcome.state, 'foreign');
  assert.deepEqual(signals, []);
  assert.ok(await processIdentity(bystander.pid), 'the bystander must still be running');
});

test('identity replacement between grace expiry and escalation is never signalled', async () => {
  const pid = 74123;
  const states = ['original', 'original', 'replacement'];
  const signals = [];
  const outcome = await stopController({ pid, startIdentity: 'original' }, {
    identity: async () => {
      assert.ok(states.length, 'unexpected identity observation after replacement');
      return states.shift();
    },
    kill: (...args) => signals.push(args),
    graceMs: 0,
    killWaitMs: 0,
  });
  assert.deepEqual(outcome, { state: 'stopped', pid });
  assert.deepEqual(states, []);
  assert.deepEqual(signals, [[-pid, 'SIGTERM']]);
});

test('an identity that becomes unreadable is not treated as gone or escalated', async () => {
  const pid = 74124;
  const error = new Error('fixture identity unavailable');
  const signals = [];
  let observed = false;
  const outcome = await stopController({ pid, startIdentity: 'original' }, {
    identity: async () => {
      if (observed) throw error;
      observed = true;
      return 'original';
    },
    kill: (...args) => signals.push(args),
    graceMs: 0,
  });
  assert.deepEqual(outcome, { state: 'unconfirmed', pid, error });
  assert.deepEqual(signals, [[-pid, 'SIGTERM']]);
});

test('absence with a recorded identity is gone; absence of a record is unconfirmed', async () => {
  const pid = 74125;
  const options = {
    identity: async () => null,
    kill: () => assert.fail('no signal may be sent'),
  };
  assert.deepEqual(await stopController({ pid, startIdentity: 'original' }, options),
    { state: 'gone', pid });
  const unknown = await stopController({ pid, startIdentity: null }, options);
  assert.equal(unknown.state, 'unconfirmed');
  assert.equal(unknown.pid, pid);
  assert.match(unknown.error.message, /no identity was recorded/);
});

test('acknowledged signals without observed cessation leave stop unconfirmed', async () => {
  const pid = 74126;
  const signals = [];
  const outcome = await stopController({ pid, startIdentity: 'original' }, {
    identity: async () => 'original',
    kill: (...args) => { signals.push(args); return true; },
    graceMs: 0,
    killWaitMs: 0,
  });
  assert.deepEqual(outcome, { state: 'unconfirmed', pid });
  assert.deepEqual(signals, [[-pid, 'SIGTERM'], [-pid, 'SIGKILL']]);
});

test('red: a group signal refused with EPERM (macOS, group already exiting) still stops the controller and reports it stopped', async t => {
  const child = detachedChild(t);
  await new Promise(resolve => child.once('spawn', resolve));
  const record = await recordController(child);
  const signals = [];
  const kill = (pid, signal) => {
    signals.push([pid, signal]);
    if (pid < 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' });
    process.kill(pid, signal);
  };
  const outcome = await stopController(record, { kill, graceMs: 2000 });
  assert.equal(outcome.state, 'stopped', JSON.stringify(outcome));
  assert.deepEqual(signals, [[-child.pid, 'SIGTERM'], [child.pid, 'SIGTERM']]);
  assert.equal(await processIdentity(child.pid), null);
});

test('an unconfirmed cleanup message keeps both sentences apart', () => {
  const wrapped = withCleanupOutcome(Object.assign(new Error('The route could not be started'), { code: 'provider_unavailable' }), { state: 'unconfirmed', pid: 42 });
  assert.match(wrapped.message, /^The route could not be started\. The controller \(pid 42\)/);
  assert.equal(wrapped.code, 'provider_unavailable');
});

test('the recorded controller is stopped by SIGTERM, and a stopped one reads as gone', async t => {
  const child = detachedChild(t);
  await new Promise(resolve => child.once('spawn', resolve));
  const record = await recordController(child);
  assert.ok(record.startIdentity);
  assert.equal((await stopController(record, { graceMs: 2000 })).state, 'stopped');
  assert.equal(await groupExists(child.pid), false);
  assert.equal((await stopController(record)).state, 'gone');
});
