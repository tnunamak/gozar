// A temporary Tailscale address ends with its program. When a person closed it with Tailscale's own command, an app must not open it to
// the internet again without a question; after an outage it comes back by itself. The stand-in program ends the way Tailscale 1.106.6 does.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createForward } from '../../packages/gozar-node/forward.mjs';
import { openForwardState } from '../../packages/gozar-node/forward-state.mjs';
import { providerWorld } from './session-provider-fixtures.mjs';

const run = promisify(execFile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what, { ms = 40_000, state } = {}) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const value = await check(); if (value) return value; }
  assert.fail(`timed out: ${what}${state ? `\n${state()}` : ''}`);
}
const answerOf = step => ({ stepId: step.id, stepRevision: step.revision, generation: step.generation, approve: true });
const programOf = w => [...w.owned.values()].at(-1).child;
const command = (w, ...args) => run(join(w.fake.bin, 'tailscale'), args);

const ENDINGS = {
  '`tailscale funnel reset`': { end: w => command(w, 'funnel', 'reset'), byHand: true },
  'Ctrl-C at its program': { end: async w => programOf(w).kill('SIGINT'), byHand: true },
  'Tailscale that stops': { byHand: false, end: async w => {
    await w.fake.update(state => { state.status = { ...state.status, BackendState: 'Stopped' }; });
    programOf(w).kill('SIGINT');
  } },
  'Tailscale that crashes': { end: async w => programOf(w).kill('SIGUSR2'), byHand: false },
  'a signal to its program': { end: async w => programOf(w).kill('SIGTERM'), byHand: false },
};

for (const [name, { end, byHand }] of Object.entries(ENDINGS)) {
  test(`tailscale-funnel: an address ended by ${name} ${byHand ? 'says' : "doesn't say"} that somebody ended it outside Gozar`, async t => {
    const w = await providerWorld(t, 'tailscale-funnel');
    const route = await w.expose(await w.approvedRequest());
    assert.equal(route.reason, undefined);
    await end(w);
    const view = await until(async () => {
      const seen = await w.api.routeStatus({ home: w.home, handle: route.handle }).catch(() => null);
      // While Tailscale is away, the removal can't be confirmed yet.
      return ['confirmed', 'unconfirmed'].includes(seen?.cleanup.state) && seen;
    }, 'the ended address was removed, or its removal is owed');
    assert.equal(view.published, null);
    assert.equal(view.reason, byHand ? 'ended-outside' : undefined);
    await w.fake.update(state => { state.status = { ...state.status, BackendState: 'Running' }; });
    const closed = await w.host.close(w.api, route.handle);
    assert.equal(closed.cleanup.state, 'confirmed');
    assert.equal(closed.reason, byHand ? 'ended-outside' : undefined, 'whoever removes the route learns it too');
  });
}

test('tailscale-private: a private address that somebody closed gives no reason, because it may come back by itself', async t => {
  const w = await providerWorld(t, 'tailscale-private');
  const route = await w.expose(await w.approvedRequest());
  await command(w, 'serve', 'reset');
  const view = await until(async () => {
    const seen = await w.api.routeStatus({ home: w.home, handle: route.handle }).catch(() => null);
    return seen?.state === 'released' && seen;
  }, 'the ended address is removed');
  assert.equal(view.reason, undefined);
});

/** The fixture host proves only addresses that it acknowledged; here the app is `forward`, which asks for each new one. */
async function forwarded(t, { beforeCheck, inCheck, inStart, before, options = {} } = {}) {
  let looked = false;
  const w = await providerWorld(t, 'tailscale-funnel', { before: before && ((effect, input) => before(w, effect, input)),
    hold: async () => { if (!looked) { looked = true; await inCheck?.(w); } }, acknowledge: async request => {
    if (w.events.filter(event => event.at === 'ack').length === 1) await beforeCheck?.(w);
    w.host.approvesChallengeAuthority = () => true;
    return { acknowledged: true, origin: request.origin, handle: { id: request.handle.id, generation: request.handle.generation }, attemptId: request.attemptId };
  } });
  const start = () => createForward(w.api, { home: w.home, reconnect: { attempts: 5, baseMs: 20, capMs: 100 }, ...options })
    .start({ app: 'faravan', port: Number(w.target.split(':')[1]), owner: w.owner, way: 'tailscale-funnel:session', policy: { lifetime: 'session' } });
  const route = start();
  t.after(() => route.stop().catch(() => {}));
  const asked = await until(() => ['needs-you', 'off'].includes(route.snapshot().status) && route.snapshot(), 'the first question');
  assert.equal(asked.status, 'needs-you', JSON.stringify(asked.error));
  await route.answer(answerOf(asked.step));
  const began = Date.now(), seen = [];
  const note = setInterval(() => {
    const { status, error, step, cleanup } = route.snapshot();
    const line = JSON.stringify({ status, error: error && { code: error.code, message: error.message }, step: step && { kind: step.kind, reason: step.reason }, cleanup: cleanup?.state, events: w.events.length });
    if (line !== seen.at(-1)?.line) seen.push({ after: Date.now() - began, line });
  }, 100);
  t.after(() => clearInterval(note));
  const state = () => [...seen.map(({ after, line }) => `${after} ms ${line}`), JSON.stringify(w.events)].join('\n');
  const opened = () => w.events.filter(event => event.at === 'allocate').length;
  if (inStart) { await until(() => opened() === 1, 'its program runs'); await inStart(w); }
  if (beforeCheck || inCheck || inStart || before) return { w, route, opened, state };
  await until(() => route.snapshot().status === 'on', 'the address is on');
  assert.equal(opened(), 1);
  return { w, route, opened, state, start };
}

test('forward asks before it opens a public address again that somebody closed with Tailscale\'s own command', async t => {
  const { w, route, opened } = await forwarded(t);
  await command(w, 'funnel', 'reset');
  const asked = await until(() => { const now = route.snapshot(); assert.ok(opened() === 1, 'nothing opens without an answer'); return now.status === 'needs-you' && now; }, 'the question');
  assert.equal(asked.step.reason, 'approval-ended');
  assert.ok((await openForwardState({ home: w.home, app: 'faravan' }).read()).approval.endedAt, 'the next start asks too');
  await route.answer(answerOf(asked.step));
  await until(() => route.snapshot().status === 'on', 'on again after the answer');
  assert.equal(opened(), 2);
});

test('forward still asks when it could not save who closed the address, and the app then starts again', async t => {
  // A state store that cannot save the end of the approval, like a full disk.
  let full = true, refused = 0;
  const openState = scope => { const real = openForwardState(scope); return { ...real, commit: async (next, options) => {
    if (full && next.approval?.endedAt) { refused++; throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); }
    return real.commit(next, options);
  } }; };
  const { w, route, opened, start } = await forwarded(t, { options: { openState } });
  await command(w, 'funnel', 'reset');
  await until(() => refused >= 2, 'the end of the approval could not be saved');
  await route.release({ deadlineMs: 5000 });
  full = false;
  const again = start();
  t.after(() => again.stop().catch(() => {}));
  const asked = await until(() => { const now = again.snapshot(); return ['needs-you', 'on', 'off'].includes(now.status) && now; }, 'the question');
  assert.deepEqual([asked.status, asked.step?.reason, opened()], ['needs-you', 'approval-ended', 1], JSON.stringify(asked));
});

test('forward opens the address again by itself after a crash of Tailscale', async t => {
  const { w, route, opened } = await forwarded(t);
  programOf(w).kill('SIGUSR2');
  await until(() => opened() === 2 && route.snapshot().status === 'on', 'on again without a question');
});

// Gozar reads what the program says for two seconds, reads the address back, and then checks it. The end of the program can reach Gozar
// before the check has failed, or a moment after it.
const inReadBack = end => {
  let done = false;
  return { before: async (w, effect, input) => {
    if (done || w.ownedNow() === 0 || input.longRunning || input.args?.[1] !== 'status') return;
    done = true; await end(w); await wait(800);
  } };
};
const EARLY = {
  ...Object.fromEntries([200, 1000, 1700].map(ms => [`${ms} ms after its program started`, end => ({ inStart: async w => { await wait(ms); await end(w); } })])),
  'while it is read back': inReadBack,
  'before its first check': end => ({ beforeCheck: async w => { await end(w); await wait(800); } }),
  'during its first check': end => ({ inCheck: end }),
};
test('an address that ends before its first check has passed', { concurrency: true }, async t => {
  await Promise.all(Object.entries(EARLY).flatMap(([when, at]) => [
    t.test(`forward asks before it opens a public address again that somebody closed ${when}`, async t => {
      const { route, opened, state } = await forwarded(t, at(w => command(w, 'funnel', 'reset')));
      const asked = await until(() => {
        const now = route.snapshot();
        assert.ok(opened() <= 1, 'nothing opens again without an answer');
        assert.notEqual(now.status, 'off', JSON.stringify(now.error));
        return now.status === 'needs-you' && opened() === 1 && now;
      }, 'the question', { state });
      assert.equal(asked.step.reason, 'approval-ended');
      await route.answer(answerOf(asked.step));
      await until(() => route.snapshot().status === 'on', 'on after the answer', { state });
      assert.equal(opened(), 2);
    }),
    t.test(`forward keeps the approval of a public address whose Tailscale crashed ${when}`, async t => {
      const { w, route, opened } = await forwarded(t, at(async w => programOf(w).kill('SIGUSR2')));
      await until(() => opened() >= 1 && ['on', 'off'].includes(route.snapshot().status) && !route.snapshot().step, 'the start has ended');
      assert.equal((await openForwardState({ home: w.home, app: 'faravan' }).read()).approval.endedAt ?? null, null);
    }),
  ]));
});
