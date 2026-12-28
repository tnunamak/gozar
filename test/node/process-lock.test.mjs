import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readdir, readFile, open, unlink } from 'node:fs/promises';
import { link as linkCallback } from 'node:fs';
import { promisify } from 'node:util';
import { spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { acquireProcessLock, isProcessLockName, withProcessLock } from '../../packages/gozar-node/process-lock.mjs';
import { withExclusiveLock } from '../../packages/gozar-node/service-state.mjs';
import { processIdentity } from '../../packages/gozar-node/process-identity.mjs';
import { until } from './helpers.mjs';

const holderScript = fileURLToPath(new URL('./fixtures/lock-holder.mjs', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Settles when `count` more callers of this process wait in the queue for `path`.
const callersQueued = (path, count = 1) => new Promise(resolve => {
  const seen = message => { if (message.path === path && --count === 0) { unsubscribe('gozar.process-lock.queued', seen); resolve(); } };
  subscribe('gozar.process-lock.queued', seen);
});

async function scratch(t) {
  const base = process.env.GOZAR_TEST_TMPDIR ?? join(homedir(), '.cache', 'gozar', 'tests');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'gozar-lock-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// Wait for the other process's candidate without relying on a particular scheduling order.
async function waitForChildCandidate(path, child) {
  const end=Date.now()+20_000;
  while (true) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('the other process exited before it came to the lock');
    for (const name of await readdir(dirname(path))) {
      if (!name.startsWith(`${basename(path)}.cand-`)) continue;
      let text;
      try { text=await readFile(join(dirname(path),name),'utf8'); }
      catch (error) { if (error.code==='ENOENT') continue; throw error; }
      let candidate;
      try { candidate=JSON.parse(text); } catch (error) { if (error instanceof SyntaxError) continue; throw error; }
      if (candidate?.pid===child.pid) return;
    }
    assert.ok(Date.now()<end,'the other process never came to the lock');
    await sleep(5);
  }
}

// A holder in its own process, so SIGKILL really is a crash.
async function startHolder(t, path) {
  const child = spawn(process.execPath, [holderScript, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', () => reject(new Error('holder exited before holding the lock')));
  });
  return { child, exited };
}

test('two concurrent holders never overlap', async t => {
  const path = join(await scratch(t), 'a.lock');
  let inside = 0, peak = 0, finished = 0;
  const worker = async () => {
    const release = await acquireProcessLock(path, { waitMs: 20_000 });
    inside++; peak = Math.max(peak, inside);
    await sleep(15);
    inside--; finished++;
    await release();
  };
  await Promise.all(Array.from({ length: 12 }, worker));
  assert.equal(finished, 12);
  assert.equal(peak, 1);
  // A holder removes its candidate file without making the caller wait for it.
  let left;
  await until(async () => (left = (await readdir(join(path, '..'))).filter(name => name.startsWith('a.lock.'))).length === 0, () => `the last lock and claim files to go: ${left}`);
});

test('a holder killed with SIGKILL loses the lock to the next caller', async t => {
  const path = join(await scratch(t), 'b.lock');
  const { child, exited } = await startHolder(t, path);
  await assert.rejects(acquireProcessLock(path, { waitMs: 0 }), { code: 'busy' });
  child.kill('SIGKILL');
  await exited;
  const release = await acquireProcessLock(path, { waitMs: 0 });
  await release();
});

test('a waiting caller takes over when the holder dies during the wait', async t => {
  const path = join(await scratch(t), 'c.lock');
  const { child, exited } = await startHolder(t, path);
  const waiting = acquireProcessLock(path, { waitMs: 10_000 });
  await sleep(150);
  child.kill('SIGKILL');
  await exited;
  await (await waiting)();
});

test('many waiters on a dead holder: exactly one wins at a time', async t => {
  const path = join(await scratch(t), 'd.lock');
  const { child, exited } = await startHolder(t, path);
  child.kill('SIGKILL');
  await exited;
  let inside = 0, peak = 0, finished = 0;
  const worker = async () => {
    const release = await acquireProcessLock(path, { waitMs: 20_000 });
    inside++; peak = Math.max(peak, inside);
    await sleep(10);
    inside--; finished++;
    await release();
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  assert.equal(finished, 8);
  assert.equal(peak, 1, 'two waiters both took over the same stale lock');
});

test('the lock names every file that it makes, also while it takes over from a dead holder', async t => {
  const path = join(await scratch(t), 'names.lock'), made = new Set();
  const files = { readdir, unlink,
    open: (name, flags, ...rest) => { made.add(basename(name)); return open(name, flags, ...rest); },
    link: (from, to) => { made.add(basename(to)); return promisify(linkCallback)(from, to); } };
  const { child, exited } = await startHolder(t, path);
  child.kill('SIGKILL');
  await exited;
  // A holder killed right after it took the lock also leaves its candidate file, which the takeover then opens to clear it.
  await writeFile(`${path}.cand-${randomUUID()}`, await readFile(`${path}.owner`), { mode: 0o600 });
  await (await acquireProcessLock(path, { files }))();
  assert.deepEqual([...new Set([...made].map(name => /^names\.lock\.([a-z]+)/.exec(name)?.[1]))].sort(), ['break', 'cand', 'owner'], 'each kind of file was made');
  for (const name of [...made, 'names.lock']) assert.ok(isProcessLockName(path, name), name);
  for (const name of ['names.lock2', 'xnames.lock', 'names.lock.owner2', 'names.lock.cand-', 'names.lock.break-1', 'other.lock.owner', 'names'])
    assert.ok(!isProcessLockName(path, name), name);
});

test('a live holder is never broken, and non-blocking acquisition returns busy at once', async t => {
  const path = join(await scratch(t), 'e.lock');
  const release = await acquireProcessLock(path, { waitMs: 0 });
  const started = Date.now();
  await assert.rejects(acquireProcessLock(path, { waitMs: 0 }), { code: 'busy' });
  assert.ok(Date.now() - started < 1000);
  // A bounded wait ends in busy as well, and still does not break the holder.
  await assert.rejects(acquireProcessLock(path, { waitMs: 300 }), { code: 'busy' });
  await assert.rejects(acquireProcessLock(path, { waitMs: 0 }), { code: 'busy' });
  await release();
  await (await acquireProcessLock(path, { waitMs: 0 }))();
});

test('a recorded holder whose PID now has a different start time no longer holds the lock', async t => {
  // Same PID, different start time: the old holder is dead, a PID reuse must not keep the lock.
  const path = join(await scratch(t), 'f.lock');
  let ticks = 'start-1';
  const identity = pid => pid === process.pid ? Promise.resolve(ticks) : processIdentity(pid);
  const release = await acquireProcessLock(path, { waitMs: 0, identity });
  assert.ok(release);
  await assert.rejects(acquireProcessLock(path, { waitMs: 0, identity }), { code: 'busy' });
  ticks = 'start-2'; // the recorded holder's PID now belongs to a process that started later
  const second = await acquireProcessLock(path, { waitMs: 0, identity });
  await second();
});

test('a process that cannot read its own identity does not take locks', async t => {
  const path = join(await scratch(t), 'g.lock');
  await assert.rejects(acquireProcessLock(path, { waitMs: 0, identity: async () => null }), /Cannot verify this process identity/);
});

test('a lock record that is not ours is never broken', async t => {
  const directory = await scratch(t);
  const path = join(directory, 'h.lock');
  await writeFile(`${path}.owner`, 'not json', { mode: 0o600 });
  await assert.rejects(acquireProcessLock(path, { waitMs: 0 }), { code: 'busy', message: /unreadable/ });
  assert.equal(await readFile(`${path}.owner`, 'utf8'), 'not json');
});

test('withExclusiveLock keeps its contract: busy code, bounded wait, private anchor file', async t => {
  const path = join(await scratch(t), 'i.lock');
  let nested;
  await withExclusiveLock(path, async () => {
    nested = await withExclusiveLock(path, async () => 'inner').catch(error => error);
  });
  assert.equal(nested.code, 'busy');
  assert.equal(await withExclusiveLock(path, async () => 'free again', { waitSeconds: 1 }), 'free again');
  // The action's own errors pass through untouched, and the lock is released.
  await assert.rejects(withExclusiveLock(path, async () => { throw Object.assign(new Error('boom'), { code: 'busy-ish' }); }), { message: 'boom', code: 'busy-ish' });
  await withExclusiveLock(path, async () => {});
  // A lock file with loose permissions is refused, as before.
  await writeFile(join(path, '..', 'loose.lock'), '', { mode: 0o644 });
  await assert.rejects(withExclusiveLock(join(path, '..', 'loose.lock'), async () => {}), /chmod 600/);
});

test('parallel callers in one process queue instead of pausing on the file lock', async t => {
  const path = join(await scratch(t), 'j.lock');
  // Count the pauses by their cause: a failed try at the owner file is what each 5 to 50 ms pause
  // waits between. Queued callers never try while another caller here holds the lock.
  let failedTries = 0;
  const files = {
    link: async (from, to) => {
      try { return await promisify(linkCallback)(from, to); }
      catch (error) { if (to === `${path}.owner` && error.code === 'EEXIST') failedTries++; throw error; }
    },
    open, readdir, unlink,
  };
  let inside = 0, peak = 0, finished = 0;
  const worker = async () => {
    const release = await acquireProcessLock(path, { waitMs: 20_000, files });
    inside++; peak = Math.max(peak, inside);
    await sleep(15);
    inside--; finished++;
    await release();
  };
  await Promise.all(Array.from({ length: 12 }, worker));
  assert.equal(finished, 12);
  assert.equal(peak, 1);
  assert.equal(failedTries, 0, 'callers in this process paused on the file lock instead of queueing');
});

test('without a wait, a lock held in this process still fails at once as busy', async t => {
  const path = join(await scratch(t), 'k.lock');
  const release = await acquireProcessLock(path, { waitMs: 0 });
  const joined = callersQueued(path);
  const waiting = acquireProcessLock(path, { waitMs: 10_000 });
  await joined;
  const started = Date.now();
  await assert.rejects(acquireProcessLock(path, { waitMs: 0 }), { code: 'busy' });
  assert.ok(Date.now() - started < 1000);
  await release();
  await (await waiting)();
});

test('a waiting caller gives up at its own limit and does not block the ones behind it', async t => {
  const path = join(await scratch(t), 'l.lock');
  const release = await acquireProcessLock(path, { waitMs: 0 });
  let joined = callersQueued(path);
  // Its limit begins before it knows its own process, so that is looked up first.
  const ownIdentity = await processIdentity(process.pid);
  const short = assert.rejects(acquireProcessLock(path, { waitMs: 120, identity: async () => ownIdentity }), { code: 'busy' });
  await joined;
  joined = callersQueued(path);
  const behind = acquireProcessLock(path, { waitMs: 10_000 });
  await joined;
  await short;
  await release();
  await (await behind)();
});

test('a long queue in this process still lets another process take its turn', async t => {
  const path = join(await scratch(t), 'm.lock');
  const order = [];
  const release = await acquireProcessLock(path, { waitMs: 0 });
  const turn = async n => {
    const held = await acquireProcessLock(path, { waitMs: 10_000 });
    order.push(`here-${n}`);
    await sleep(100); // long beside the moment between two turns, so the other process does not get in by luck
    await held();
  };
  const queued = [];
  for (const n of [1, 2, 3, 4, 5]) { const joined = callersQueued(path); queued.push(turn(n)); await joined; }
  const child = spawn(process.execPath, [holderScript, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  const otherHeld = new Promise(resolve => child.stdout.once('data', () => { order.push('other'); resolve(); }));
  // Its candidate file stands beside the lock for as long as it waits.
  await waitForChildCandidate(path, child);
  await release();
  await otherHeld;
  // On a busy computer the other process can wake too late for one turn. Turn after turn it cannot.
  assert.ok(order.length < 5, `the queue here kept the file lock from the other process: ${order}`);
  child.kill('SIGKILL');
  await exited;
  await Promise.all(queued);
  assert.deepEqual(order.filter(who => who !== 'other'), ['here-1', 'here-2', 'here-3', 'here-4', 'here-5']);
});

test('an error or an abort frees the next caller, and taking the lock inside its own turn is as before', async t => {
  const path = join(await scratch(t), 'n.lock');
  let endTurn, turnStarted;
  const turnEnds = new Promise(resolve => { endTurn = resolve; }), inTurn = new Promise(resolve => { turnStarted = resolve; });
  const failing = withProcessLock(path, async () => {
    // Inside its own turn: no wait is busy at once, a wait gives up at its own limit.
    await assert.rejects(acquireProcessLock(path, { waitMs: 0 }), { code: 'busy' });
    await assert.rejects(acquireProcessLock(path, { waitMs: 120 }), { code: 'busy' });
    turnStarted();
    await turnEnds;
    throw new Error('boom');
  }, { waitMs: 10_000 });
  const failed = assert.rejects(failing, { message: 'boom' });
  await inTurn;
  const controller = new AbortController();
  const joined = callersQueued(path, 2);
  const aborted = assert.rejects(acquireProcessLock(path, { waitMs: 10_000, signal: controller.signal }), { name: 'AbortError' });
  const behind = acquireProcessLock(path, { waitMs: 10_000 });
  await joined;
  controller.abort();
  await aborted;
  endTurn();
  await failed;
  await (await behind)();
});

test('a short wait in the queue is not used up by the pause for another process', async t => {
  const path = join(await scratch(t), 'o.lock');
  // The waiting record of another live process, which never takes its turn in this test.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  await writeFile(`${path}.cand-other`, JSON.stringify({ version: 1, token: 'other', pid: child.pid, identity: await processIdentity(child.pid) }), { mode: 0o600 });
  // The clock stands still, so this does not depend on the speed of the computer. A whole number, because 400 ms more and back is not exactly 400 with a fraction.
  const now = Math.round(performance.now());
  t.mock.method(performance, 'now', () => now);
  const paused = [], timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => { paused.push(ms); return timer(run, ms === 400 ? 20_000 : ms, ...rest); });
  const release = await acquireProcessLock(path, { waitMs: 0 });
  const joined = callersQueued(path);
  const waiting = acquireProcessLock(path, { waitMs: 400 });
  await joined;
  await release();
  await (await waiting)();
  assert.deepEqual(paused, [400], 'the caller with 400 ms left paused before it looked at the free lock');
});

test('a very long limit, or one without an end, waits for the lock', async t => {
  const path = join(await scratch(t), 'p.lock');
  for (const waitMs of [2 ** 31, Infinity]) {
    const release = await acquireProcessLock(path, { waitMs: 0 });
    const joined = callersQueued(path);
    const waiting = acquireProcessLock(path, { waitMs });
    waiting.catch(() => {});
    await joined;
    await sleep(30); // a timer that is too long ends after 1 ms
    await release();
    await (await waiting)();
  }
});

test('an abort while the lock file is being taken leaves the lock free', async t => {
  const path = join(await scratch(t), 'q.lock');
  const controller = new AbortController();
  const files = {
    link: async (from, to) => { await promisify(linkCallback)(from, to); if (to === `${path}.owner`) controller.abort(); },
    open, readdir, unlink,
  };
  await assert.rejects(acquireProcessLock(path, { waitMs: 10_000, files, signal: controller.signal }), { name: 'AbortError' });
  await (await acquireProcessLock(path, { waitMs: 0 }))();
});

test('a clock that is set back does not lengthen the wait of a caller', async t => {
  const path = join(await scratch(t), 'set-back.lock');
  const real = Date.now; let back = 0;
  t.mock.method(Date, 'now', () => real() - back);
  // One waits in the queue of this process, the other on the lock file of another process. Everything slow comes before
  // the two waits begin, so that the clock is set back while both still wait.
  const release = await acquireProcessLock(path, { waitMs: 0 });
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const other = join(await scratch(t), 'other.lock');
  const known = new Map([[process.pid, await processIdentity(process.pid)], [child.pid, await processIdentity(child.pid)]]);
  await writeFile(`${other}.owner`, JSON.stringify({ version: 1, token: 'other', pid: child.pid, identity: known.get(child.pid) }), { mode: 0o600 });
  const ends = wait => new Promise(done => {
    const limit = setTimeout(done, 20_000, 'still waits');
    wait.then(() => 'gave lock', error => error.code).then(answer => { clearTimeout(limit); done(answer); });
  });
  const options = { waitMs: 500, identity: async pid => known.get(pid) };
  const joined = callersQueued(path);
  const both = Promise.all([ends(acquireProcessLock(path, options)), ends(acquireProcessLock(other, options))]);
  await joined;
  back = 3_600_000;
  const outcome = await both;
  back = 0; child.kill('SIGKILL'); await release();
  assert.deepEqual(outcome, ['busy', 'busy']);
});

test('a promoted caller past its deadline is refused and the next caller gets its turn', async t => {
  const path = join(await scratch(t), 'expired.lock');
  let now=performance.now(); t.mock.method(performance, 'now', ()=>now);
  const release=await acquireProcessLock(path,{waitMs:0});
  let joined=callersQueued(path);
  const expired=acquireProcessLock(path,{waitMs:1000});
  const checked=expired.then(async release=>{await release();return 'gave lock';},error=>error.code);
  await joined;
  joined=callersQueued(path);
  const next=acquireProcessLock(path,{waitMs:10000}); await joined;
  now+=2000; await release();
  const outcome=await checked;
  await (await next)();
  assert.equal(outcome,'busy');
});

test('a caller that expires during identity lookup leaves no abort listener',async t=>{
  const path=join(await scratch(t),'expired-signal.lock'), self=await processIdentity(process.pid);
  let now=performance.now(); t.mock.method(performance,'now',()=>now);
  const release=await acquireProcessLock(path,{waitMs:0});
  const controller=new AbortController();
  await assert.rejects(acquireProcessLock(path,{waitMs:1000,signal:controller.signal,identity:async()=>{now+=2000;return self;}}),{code:'busy'});
  const listeners=getEventListeners(controller.signal,'abort').length;
  await release();
  assert.equal(listeners,0);
});

test('candidate polling tolerates a half-written file and stops when its child has ended',async t=>{
  const path=join(await scratch(t),'partial.lock'),file=path+'.cand-fixture';
  const child={pid:123456,exitCode:null,signalCode:null};
  await writeFile(file,'{"pid":');
  const waiting=waitForChildCandidate(path,child);
  const written=sleep(20).then(()=>writeFile(file,JSON.stringify({pid:child.pid})));
  await Promise.all([waiting,written]);
  await unlink(file);child.exitCode=1;
  await assert.rejects(waitForChildCandidate(path,child),/other process exited before/);
});
