// The helper lifeline signals only the process group its controller led. It stays a member of that group until its last
// signal, so the group cannot end and its id cannot be reused while it signals (POSIX: a process group ID is not reused
// until the group's lifetime ends). A controller that cannot prove it leads its group, or whose lifeline does not become
// ready, refuses to start. Real processes for the group facts (Linux and macOS); fakes for the refusals.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { HELPER_EXIT_BOUND_MS, leadsOwnGroup, startHelperLifeline } from '../../packages/gozar-node/attached-route.mjs';
import { processIdentity } from '../../packages/gozar-node/process-identity.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const moduleUrl = pathToFileURL(fileURLToPath(new URL('../../packages/gozar-node/attached-route.mjs', import.meta.url))).href;
const pgidOf = pid => new Promise(resolve => execFile('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], (error, stdout) => resolve(error ? null : Number(String(stdout).trim()))));
const groupExists = pgid => { try { process.kill(-pgid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
const alive = async ({ pid, identity }) => identity !== null && await processIdentity(pid) === identity;
async function within(ms, check) {
  const start = Date.now();
  for (;;) { if (await check()) return Date.now() - start; if (Date.now() - start > ms) return null; await sleep(20); }
}

// A stand-in controller: detached, so it leads its own group, like the real one. It starts the lifeline, then a helper
// that ignores SIGTERM, so only the lifeline's final SIGKILL can end it.
const CONTROLLER = `import { startHelperLifeline } from ${JSON.stringify(moduleUrl)};
import { spawn } from 'node:child_process';
const lifeline = await startHelperLifeline();
const helper = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
await new Promise(resolve => helper.stdout.once('data', resolve));
process.stdout.write(JSON.stringify({ lifeline: lifeline.pid, helper: helper.pid }) + '\\n');
setInterval(() => {}, 1000);
`;

test('the lifeline stays in the group its controller led and holds that group until its last signal', { skip: !['linux', 'darwin'].includes(process.platform) }, async t => {
  const controller = spawn(process.execPath, ['--input-type=module', '-e', CONTROLLER], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const tracked = [];
  t.after(async () => {
    // Only what this test started, by recorded PID and start identity.
    if (controller.exitCode === null && controller.signalCode === null) controller.kill('SIGKILL');
    for (const entry of tracked) if (await alive(entry)) { try { process.kill(entry.pid, 'SIGKILL'); } catch { /* gone */ } }
  });
  const started = await new Promise((resolve, reject) => {
    let text = '';
    controller.stdout.on('data', chunk => { text += chunk; if (text.includes('\n')) resolve(JSON.parse(text.split('\n')[0])); });
    controller.once('exit', code => reject(new Error(`controller exited early (${code})`)));
  });
  const lifeline = { pid: started.lifeline, identity: await processIdentity(started.lifeline) };
  const helper = { pid: started.helper, identity: await processIdentity(started.helper) };
  tracked.push(lifeline, helper);
  const group = controller.pid;
  assert.equal(await pgidOf(lifeline.pid), group, 'the lifeline is a member of the controller\'s group');
  assert.equal(await pgidOf(helper.pid), group);

  controller.kill('SIGKILL');
  await within(2_000, async () => await processIdentity(controller.pid) === null);
  // The leader is gone, but its group is not: the lifeline is still a member, so no other process can take this group id.
  assert.equal(groupExists(group), true, 'the group outlives its leader while the lifeline signals');
  assert.ok(await alive(helper), 'a helper that ignores SIGTERM is still running before the escalation');
  assert.equal(await pgidOf(lifeline.pid), group);
  const helperGone = await within(HELPER_EXIT_BOUND_MS, async () => !await alive(helper));
  assert.notEqual(helperGone, null, `the helper exited within ${HELPER_EXIT_BOUND_MS} ms of the controller`);
  const groupGone = await within(HELPER_EXIT_BOUND_MS, async () => !groupExists(group));
  assert.notEqual(groupGone, null, 'the group ended once its last signal was sent');
  assert.equal(await alive(lifeline), false);
  t.diagnostic(`helper gone ${helperGone} ms after the controller; group gone ${groupGone} ms after that`);
});

test('a controller that cannot prove it leads its group refuses to start helpers; one that does not lead it gets no lifeline', async () => {
  assert.equal(await leadsOwnGroup({ platform: 'linux', pid: 42, readProc: async () => '42 (node) S 1 42 42 0' }), true);
  assert.equal(await leadsOwnGroup({ platform: 'linux', pid: 42, readProc: async () => '42 (node) S 1 7 7 0' }), false);
  assert.equal(await leadsOwnGroup({ platform: 'linux', pid: 42, readProc: async () => 'garbage' }), null);
  assert.equal(await leadsOwnGroup({ platform: 'linux', pid: 42, readProc: async () => { throw new Error('EACCES'); } }), null);
  assert.equal(await leadsOwnGroup({ platform: 'darwin', pid: 42, run: async () => '   42\n' }), true);
  assert.equal(await leadsOwnGroup({ platform: 'darwin', pid: 42, run: async () => null }), null);
  assert.equal(await leadsOwnGroup({ platform: 'win32' }), null);
  let spawned = 0;
  const spawnCounted = () => { spawned++; throw new Error('must not spawn'); };
  await assert.rejects(startHelperLifeline({ leads: async () => null, spawn: spawnCounted }), { code: 'unsupported' });
  assert.equal(await startHelperLifeline({ leads: async () => false, spawn: spawnCounted }), null);
  assert.equal(spawned, 0, 'nothing was started without proved leadership');
});

function fakeLifeline() {
  const child = new EventEmitter();
  child.pid = 99_999_999; child.stdout = new EventEmitter(); child.stdin = new EventEmitter(); child.killed = [];
  child.kill = signal => { child.killed.push(signal); };
  return child;
}

test('a lifeline that is not ready in time, or exits first, fails the start and is killed', async () => {
  const silent = fakeLifeline();
  await assert.rejects(startHelperLifeline({ leads: async () => true, spawn: () => silent, readyMs: 50 }), { code: 'provider_unavailable', message: /did not start/ });
  assert.deepEqual(silent.killed, ['SIGKILL']);
  const early = fakeLifeline();
  const started = startHelperLifeline({ leads: async () => true, spawn: () => early, readyMs: 5_000 });
  setImmediate(() => early.emit('exit', 127, null));
  await assert.rejects(started, { code: 'provider_unavailable', message: /exited before it was ready/ });
});
