import assert from 'node:assert/strict';
import test from 'node:test';
import { createServiceVerifier } from '@tnunamak/gozar/service';
import { stopRoute } from '../../packages/gozar-node/durable-route.mjs';
import { createForward } from '../../packages/gozar-node/forward.mjs';
import { openForwardState } from '../../packages/gozar-node/forward-state.mjs';
import { until } from './helpers.mjs';
import { world } from './tailscale-world.mjs';

const lasting = { way: 'tailscale-funnel:durable' };
const wait = (route, wanted) => until(() => {
  const now = route.snapshot();
  return wanted(now) && now;
}, () => JSON.stringify(route.snapshot().down ?? route.snapshot().error), { limitMs: 15_000 });

async function active(t) {
  const w = await world(t, { state: 'Running', https: true,
    caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000'] });
  const first = w.start(lasting);
  await first.answer((await wait(first, now => now.step)).step, { approve: true });
  await wait(first, now => now.status === 'on');
  await first.release({ deadlineMs: 2000 });
  return w;
}

function rename(w) {
  w.daemon.host = 'new.example-tailnet.ts.net';
  w.daemon.version++;
  const send = w.daemon.request;
  const puts = [];
  w.daemon.request = request => {
    const result = send(request);
    if (request.method === 'POST' && Object.keys(w.daemon.config.AllowFunnel ?? {}).length) puts.push(w.daemon.host);
    return result;
  };
  return puts;
}

test('a crash after saving the handle but before saving the URL cannot open a replacement for a different listener', async t => {
  const w = await active(t);
  const state = openForwardState({ home: w.home, app: 'demo' });
  const { schemaVersion, kind, app, revision, ...content } = await state.read();
  assert.ok(content.run.handle);
  await state.commit({ ...content, origin: null }, { expectedRevision: revision });
  await w.atPort('other');
  const puts = rename(w);
  const route = w.start(lasting);
  await wait(route, now => puts.length || /another program/i.test(now.down?.words));
  assert.deepEqual(puts, [], 'nothing written for the other listener');
  await route.release({ deadlineMs: 2000 });
  const next = w.start(lasting);
  await wait(next, now => puts.length || /another program/i.test(now.down?.words));
  assert.deepEqual(puts, [], 'the retired handle and missing URL cannot bypass the check on restart');
  await w.atPort('app');
  await wait(next, now => now.status === 'on');
  assert.deepEqual(puts, [w.daemon.host]);
});

test('the replacement challenge uses the new host before the provider opens it', async t => {
  const w = await active(t);
  const puts = rename(w);
  const verify = createServiceVerifier(), before = [];
  await w.atPort((req, res) => {
    if (!puts.length) before.push(req.headers.host);
    if (req.headers.host !== w.daemon.host || !verify(req, res)) res.end('unrecognized host');
  });
  const next = w.start(lasting);
  const result = await wait(next, now => now.status === 'on' || /another program/i.test(now.down?.words));
  assert.equal(result.status, 'on', result.down?.words);
  assert.equal(before.at(-1), w.daemon.host);
});

test('a provider conflict repeats the check before the next write attempt', async t => {
  const w = await active(t);
  const puts = rename(w);
  const send = w.daemon.request;
  let conflicted = false;
  w.daemon.request = async request => {
    if (!conflicted && request.method === 'POST' && Object.keys(request.body?.AllowFunnel ?? {}).length) {
      conflicted = true;
      await w.atPort('other');
      w.daemon.version++;
    }
    return send(request);
  };
  const next = w.start(lasting);
  await wait(next, now => puts.length || /another program/i.test(now.down?.words));
  assert.equal(conflicted, true);
  assert.deepEqual(puts, []);
});

test('a listener that changes during the provider write is closed before publication', async t => {
  const w = await active(t);
  const puts = rename(w);
  const send = w.daemon.request;
  let switched = false;
  w.daemon.request = async request => {
    const reply = send(request);
    if (!switched && puts.length) {
      switched = true;
      await w.atPort('other');
    }
    return reply;
  };
  const next = w.start(lasting);
  const result = await wait(next, now => now.status === 'on' || /another program/i.test(now.down?.words));
  assert.equal(result.status, 'down');
  assert.equal(result.exposure, 'none');
  assert.deepEqual(puts, [w.daemon.host]);
  assert.deepEqual(Object.keys(w.daemon.config.AllowFunnel ?? {}), []);
});

test('the previous release can read the record while a replacement waits for the app', async t => {
  const w = await active(t);
  await w.atPort('other');
  rename(w);
  const route = w.start(lasting);
  await wait(route, now => /another program/i.test(now.down?.words));
  // Stop the manager before both readers open the record. The warning can
  // arrive while the outage timestamp is still being saved.
  await route.release({ deadlineMs: 2000 });
  const ref = { home: w.home, app: 'demo' };
  const state = await openForwardState(ref).read();
  // A release check can supply the reader from the v0.10.0 tag alongside
  // its relative imports. The shape assertion runs in shallow checkouts too.
  if (process.env.GOZAR_010_READER) {
    const old = await import(process.env.GOZAR_010_READER);
    assert.deepEqual(await old.openForwardState(ref).read(), state);
  }
  assert.deepEqual(Object.keys(state.origin).sort(), ['observedAt', 'url']);
});

test('a stop outside the app ends a paused question without waiting for an answer', async t => {
  const w = await active(t);
  const next = w.start({ ...lasting, protection: 'sign-in-required' });
  const asked = await wait(next, now => now.step);
  assert.equal(asked.exposure, 'none');
  const writes = w.daemon.writes();
  await stopRoute({ home: w.home, routeId: 'forward-demo' }, { adapters: [] });
  const stopped = await wait(next, now => now.error || now.status === 'on' || (now.step && now.step.revision !== asked.step.revision));
  assert.equal(stopped.error?.code, 'stopped_by_user');
  assert.equal(stopped.status, 'off');
  assert.equal(stopped.step, null);
  assert.equal(w.daemon.writes(), writes);
  const { routes } = await w.gozar.listRoutes({ home: w.home });
  assert.deepEqual(routes.map(route => [route.state, route.cleanup.state]), [['released', 'confirmed']]);
});

test('a restored rule is visible while the paused address asks about a change', async t => {
  const w = await active(t);
  const original = structuredClone(w.daemon.config);
  const next = w.start({ ...lasting, protection: 'sign-in-required' });
  const asked = await wait(next, now => now.step);
  assert.equal(asked.exposure, 'none');
  w.daemon.config = original;
  w.daemon.version++;
  try {
    await until(() => next.snapshot().exposure !== 'none', 'the restored rule to be reported', { limitMs: 6000 });
    const seen = await wait(next, now => /check the forwarding rule/i.test(now.down?.words));
    assert.notEqual(seen.exposure, 'none');
  } finally { w.daemon.config = {}; w.daemon.version++; }
});

for (const fault of ['missing', 'thrown']) test('a yes survives one ' + fault + ' catalog result', async t => {
  const w = await active(t);
  let fail = false, failed = false;
  const api = { ...w.gozar, catalogRoutes: async request => {
    if (fail) {
      fail = false;
      failed = true;
      if (fault === 'thrown') throw Object.assign(new Error('brief outage'), { code: 'provider_unavailable' });
      return { candidates: [] };
    }
    return w.gozar.catalogRoutes(request);
  } };
  const port = await w.another();
  const next = w.keep(createForward(api, { home: w.home }).start(w.request({ ...lasting, port })));
  const { step } = await wait(next, now => now.step);
  fail = true;
  await next.answer(step, { approve: true });
  const result = await wait(next, now => failed && (now.status === 'on' || now.step || now.error));
  assert.equal(result.status, 'on');
  assert.equal(Object.values(w.daemon.config.Web)[0].Handlers['/'].Proxy, 'http://127.0.0.1:' + port);
});
