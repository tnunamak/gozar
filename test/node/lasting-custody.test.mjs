import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServiceVerifier } from '@tnunamak/gozar/service';
import { stopRoute } from '../../packages/gozar-node/durable-route.mjs';
import { managedDurableStatus, managedTargetCheck } from '../../packages/gozar-node/route-api.mjs';
import { openForwardState } from '../../packages/gozar-node/forward-state.mjs';
import { until } from './helpers.mjs';
import { world } from './tailscale-world.mjs';

const lasting = { way: 'tailscale-funnel:durable' };
const wait = (route, wanted) => until(() => {
  const now = route.snapshot();
  return wanted(now) && now;
}, () => JSON.stringify(route.snapshot().down ?? route.snapshot().error), { limitMs: 8000 });
const open = w => Object.keys(w.daemon.config.AllowFunnel ?? {}).length;
const running = { state: 'Running', https: true,
  caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000'] };

for (const restart of [false, true]) test('first opening allocates before acknowledgment' + (restart ? ' after a restart at consent' : ''), async t => {
  const calls = [];
  const w = await world(t, { ...running, acknowledgeOrigin: async request => {
    calls.push(open(w));
    return { ...request, acknowledged: true };
  } });
  let first = w.start(lasting);
  if (restart) {
    assert.equal((await wait(first, now => now.step)).step.reason, 'first-time');
    await first.release({ deadlineMs: 2000 });
    first = w.start(lasting);
  }
  await first.answer((await wait(first, now => now.step)).step, { approve: true });
  await wait(first, now => now.status === 'on');
  assert.deepEqual(calls, [1]);
});

async function active(t, { acknowledgeOrigin, ...options } = {}) {
  const w = await world(t, { ...running, acknowledgeOrigin });
  const first = w.start({ ...lasting, ...options });
  await first.answer((await wait(first, now => now.step)).step, { approve: true });
  await wait(first, now => now.status === 'on');
  await first.release({ deadlineMs: 2000 });
  const state = openForwardState({ home: w.home, app: 'demo' });
  const { schemaVersion, kind, app, revision, ...content } = await state.read();
  const dir = join(w.home, 'routes');
  const file = join(dir, (await readdir(dir)).find(name => name.endsWith('.json')));
  const { reviewQuery } = JSON.parse(await readFile(file, 'utf8'));
  delete reviewQuery.operationId;
  const ref = { home: w.home, handle: content.run.handle };
  const resume = () => w.gozar.ensureRoute({ ...reviewQuery, [managedTargetCheck]: true });
  const remove = () => w.gozar.closeRoute({ ...ref, mode: 'remove' });
  return { w, state, content, revision, file, ref, resume, remove };
}

for (const point of ['during the write', 'before the receipt', 'after the receipt', 'with no saved proof']) test('a 404 ' + point + ' cannot keep a replacement open', async t => {
  const { w, ref, file, resume } = await active(t);
  await w.gozar.suspendRoute(ref);
  const send = w.daemon.request;
  let saved;
  const other = () => w.atPort((req, res) => res.writeHead(404).end());
  w.daemon.request = async request => {
    if (request.method !== 'POST' || saved) return send(request);
    saved = await readFile(file, 'utf8');
    const result = send(request);
    if (point === 'during the write') await other();
    return result;
  };
  let reply = await resume();
  assert.ok(saved);
  if (point !== 'during the write') {
    const completed = JSON.parse(await readFile(file, 'utf8'));
    const intent = point === 'with no saved proof' ? { ...completed, verification: null } : JSON.parse(saved);
    if (point === 'after the receipt') intent.receipt = completed.receipt;
    await writeFile(file, JSON.stringify(intent));
    await other();
    reply = await resume();
  }
  assert.deepEqual([reply.state, open(w)], ['suspended', 0]);
});

test('a replacement that fails its public proof returns to the reserved slot', async t => {
  const { w, ref, resume } = await active(t);
  await w.gozar.suspendRoute(ref);
  w.net.away = true;
  const reply = await resume();
  assert.deepEqual([reply.state, open(w)], ['suspended', 0]);
  w.net.away = false;
  assert.equal((await resume()).state, 'usable');
});

test('losing a nondefault route ID cannot turn a replacement into a first opening', async t => {
  const { w, content, state, revision, remove } = await active(t, { routeId: 'custom-address' });
  await remove();
  await state.commit({ ...content, origin: null, run: { ...content.run, handle: null, operationId: null, phase: 'starting' } }, { expectedRevision: revision });
  await w.atPort('other');
  const before = w.daemon.writes(), next = w.start(lasting);
  const decided = now => w.daemon.writes() > before || /another program/i.test(now.down?.words);
  const first = await wait(next, now => now.step || decided(now));
  if (first.step) await next.answer(first.step, { approve: true });
  await wait(next, decided);
  assert.equal(w.daemon.writes(), before);
  await w.atPort('app');
  await wait(next, now => now.status === 'on');
  assert.equal(open(w), 1);
});

test('a manager discovering an interrupted write through status withdraws an unanswered rule', async t => {
  const { w, file, ref, resume } = await active(t);
  await w.gozar.suspendRoute(ref);
  const send = w.daemon.request;
  let intent;
  w.daemon.request = async request => {
    if (request.method === 'POST') intent = await readFile(file, 'utf8');
    return send(request);
  };
  const { handle } = await resume();
  w.daemon.request = send;
  await writeFile(file, intent);
  await w.atPort(null);
  const { owner, adapterId } = JSON.parse(intent);
  const seen = await w.gozar[managedDurableStatus]({ handle, home: w.home, owner, providerId: adapterId });
  assert.deepEqual([seen.state, open(w)], ['suspended', 0]);
});

test('an app can learn its replacement hostname from the acknowledgment', async t => {
  let host;
  const { w, state } = await active(t, { acknowledgeOrigin: async request => {
    host = new URL(request.origin).host;
    return { ...request, acknowledged: true };
  } });
  const verify = createServiceVerifier();
  await w.atPort((req, res) => {
    if (req.headers.host !== host || !verify(req, res)) res.end('unrecognized host');
  });
  w.daemon.host = 'renamed.example-tailnet.ts.net';
  w.daemon.version++;
  const next = w.start(lasting);
  const result = await wait(next, now => now.status === 'on' || /another program/i.test(now.down?.words));
  assert.equal(result.status, 'on');
  assert.equal(host, w.daemon.host);
  assert.deepEqual(Object.keys((await state.read()).origin).sort(), ['observedAt', 'url']);
});

test('a stop with unconfirmed cleanup withdraws the closed indication', async t => {
  const { w } = await active(t);
  const original = structuredClone(w.daemon.config);
  const next = w.start({ ...lasting, protection: 'sign-in-required' });
  const asked = await wait(next, now => now.step);
  w.daemon.config = original;
  w.daemon.version++;
  try {
    await stopRoute({ home: w.home, routeId: 'forward-demo' }, { adapters: [] });
    await next.answer(asked.step, { approve: true });
    const now = await wait(next, now => now.cleanup.state === 'unconfirmed' || now.error || now.step);
    assert.equal(open(w), 1);
    assert.equal(now.exposure, 'unknown');
  } finally { w.daemon.config = {}; w.daemon.version++; }
});

for (const crash of [false, true]) test('cleanup leaves a restored rule alone ' + (crash ? 'after a crash' : 'on retry'), async t => {
  const { w, remove, file } = await active(t);
  const original = structuredClone(w.daemon.config);
  const send = w.daemon.request;
  let restored = false, saved;
  w.daemon.request = async request => {
    if (request.method === 'POST') saved = await readFile(file, 'utf8');
    const result = send(request);
    if (!restored && request.method === 'POST' && !open(w)) {
      restored = true;
      w.daemon.config = original;
      w.daemon.version++;
    }
    return result;
  };
  try {
    await remove();
    assert.ok(restored);
    if (crash) await writeFile(file, saved);
    const writes = w.daemon.writes();
    assert.equal((await remove()).cleanup.state, 'unconfirmed');
    assert.deepEqual([w.daemon.writes(), open(w)], [writes, 1]);
  } finally { w.daemon.config = {}; w.daemon.version++; }
});
