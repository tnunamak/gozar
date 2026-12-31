import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createForward } from '../../packages/gozar-node/forward.mjs';
import { openForwardState } from '../../packages/gozar-node/forward-state.mjs';
import { managedDurableStatus } from '../../packages/gozar-node/route-api.mjs';
import { until } from './helpers.mjs';
import { world } from './tailscale-world.mjs';

const running = { state: 'Running', https: true,
  caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000'] };
const lasting = { way: 'tailscale-funnel:durable' };
const open = w => Object.keys(w.daemon.config.AllowFunnel ?? {}).length;
const wait = (route, wanted) => until(() => {
  const now = route.snapshot();
  return wanted(now) && now;
}, () => JSON.stringify(route.snapshot().down ?? route.snapshot().error), { limitMs: 8000 });

async function start(route) {
  const first = await wait(route, now => now.step || now.status === 'on');
  if (first.step) await route.answer(first.step, { approve: true });
  await wait(route, now => now.status === 'on');
}

async function recordPath(home, folder) {
  const dir = join(home, folder);
  const files = (await readdir(dir)).filter(name => name.endsWith('.json'));
  assert.equal(files.length, 1);
  return join(dir, files[0]);
}

test('a stop interrupted just before sending the delete can still remove its rule', async t => {
  const w = await world(t, running);
  const route = w.start(lasting);
  await start(route);
  await route.release();
  const { run } = await openForwardState({ home: w.home, app: 'demo' }).read();
  const remove = () => w.gozar.closeRoute({ home: w.home, handle: run.handle, mode: 'remove' });
  const file = await recordPath(w.home, 'routes');
  const send = w.daemon.request;
  let saved;
  w.daemon.request = async request => {
    if (request.method !== 'POST') return send(request);
    saved ??= await readFile(file);
    throw new Error('interrupted before sending');
  };
  await remove().catch(() => {});
  w.daemon.request = send;
  assert.equal(open(w), 1);
  await writeFile(file, saved);
  const result = await remove();
  assert.deepEqual([result.cleanup.state, open(w)], ['confirmed', 0]);
});

test('a stale first offer can retry with a host that waits for allocation', async t => {
  const calls = [];
  const w = await world(t, { ...running, acknowledgeOrigin: async request => {
    calls.push(open(w));
    return { ...request, acknowledged: !!open(w) };
  } });
  let attempts = 0;
  const api = { ...w.gozar, ensureRoute: request => {
    if (++attempts === 1) throw Object.assign(new Error('offer changed before allocation'), { code: 'candidate_stale' });
    return w.gozar.ensureRoute(request);
  } };
  const route = w.keep(createForward(api, { home: w.home }).start(w.request(lasting)));
  await route.answer((await wait(route, now => now.step)).step, { approve: true });
  await wait(route, now => calls.length || now.error || now.step);
  assert.deepEqual([attempts, calls[0]], [2, 1]);
  await wait(route, now => now.status === 'on');
});

test('a restart after approval still allocates first until an operation could have written', async t => {
  const calls = [], checkpoints = [], journals = [];
  const w = await world(t, { ...running, acknowledgeOrigin: async request => {
    calls.push(open(w));
    return { ...request, acknowledged: !!open(w) };
  } });
  const openState = scope => {
    const store = openForwardState(scope);
    return { ...store, commit: async (...args) => {
      const saved = await store.commit(...args);
      if (!w.daemon.writes()) checkpoints.push(saved);
      return saved;
    } };
  };
  // After the last forward save, the operation and then the route intent
  // become durable. Neither has a receipt when the write is sent.
  const send = w.daemon.request;
  w.daemon.request = async request => {
    if (request.method === 'POST' && !journals.length) {
      for (const folder of ['operations', 'routes']) {
        const path = await recordPath(w.home, folder);
        journals.push({ folder, name: basename(path), bytes: await readFile(path) });
      }
    }
    return send(request);
  };
  const first = w.keep(createForward(w.gozar, { home: w.home, openState }).start(w.request(lasting)));
  await start(first);
  w.daemon.request = send;
  await first.stop();
  const file = await recordPath(w.home, 'forward');
  assert.ok(checkpoints.some(saved => !saved.step && !saved.approval));
  assert.ok(checkpoints.some(saved => saved.step && !saved.approval));
  assert.ok(checkpoints.some(saved => saved.approval && !saved.run.operationId));
  assert.ok(checkpoints.some(saved => saved.run.operationId));
  assert.equal(journals.length, 2);
  const cuts = checkpoints.map(saved => ({ saved, files: [] }));
  for (let i = 1; i <= journals.length; i++) cuts.push({ saved: checkpoints.at(-1), files: journals.slice(0, i) });
  for (const { saved, files } of cuts) {
    const home = join(w.home, 'restart-' + saved.revision + '-' + files.length);
    // An older home can have a lock directory even if this app never opened an address.
    if (saved.step && !saved.approval) await mkdir(join(home, 'routes', '.locks'), { recursive: true, mode: 0o700 });
    const forward = { folder: 'forward', name: basename(file), bytes: JSON.stringify(saved) };
    for (const { folder, name, bytes } of [forward, ...files]) {
      await mkdir(join(home, folder), { recursive: true, mode: 0o700 });
      await writeFile(join(home, folder, name), bytes, { mode: 0o600 });
    }
    calls.length = 0;
    const next = w.keep(createForward(w.gozar, { home }).start(w.request(lasting)));
    if (files.length === 1) {
      // As in 0.10.0, the journal alone cannot confirm removal of a missing route.
      const blocked = await wait(next, now => now.error || now.step || now.status === 'on');
      assert.deepEqual([blocked.error?.code, open(w)], ['cleanup_debt', 0]);
      continue;
    }
    const ready = await wait(next, now => now.step || calls.length || now.error);
    if (ready.step) await next.answer(ready.step, { approve: true });
    await wait(next, now => calls.length || now.error);
    // A saved operation ID can be the only evidence left by 0.10.0.
    const marked = !!saved.run.operationId;
    assert.equal(calls[0], marked ? 0 : 1, 'first acknowledgment in ' + home);
    if (!marked) await wait(next, now => now.status === 'on');
    assert.equal(open(w), marked ? 0 : 1);
    await next.stop();
    assert.equal(open(w), 0);
  }
});

test('the write mark survives a crash before the put even if the route ID is lost', async t => {
  const calls = [];
  const w = await world(t, { ...running, acknowledgeOrigin: async request => {
    calls.push(open(w));
    return { ...request, acknowledged: !!open(w) };
  } });
  const send = w.daemon.request;
  const home = join(w.home, 'restart'), folder = join(home, 'forward');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  w.daemon.request = async request => {
    if (request.method === 'POST') {
      // Copy only what was durable before the fake provider received the put.
      const file = await recordPath(w.home, 'forward');
      const saved = JSON.parse(await readFile(file, 'utf8'));
      const history = file.replace(/\.json$/, '.write');
      const bytes = await readFile(history);
      assert.equal(JSON.parse(bytes).operationId, saved.run.operationId);
      await writeFile(join(folder, basename(history)), bytes, { mode: 0o600 });
      saved.run.operationId = null;
      await writeFile(join(folder, basename(file)), JSON.stringify(saved), { mode: 0o600 });
    }
    return send(request);
  };
  const first = w.start({ ...lasting, routeId: 'custom-address' });
  await start(first);
  w.daemon.request = send;
  await first.stop();
  calls.length = 0;
  const writes = w.daemon.writes();
  const next = w.keep(createForward(w.gozar, { home }).start(w.request(lasting)));
  const ready = await wait(next, now => now.step || calls.length || now.error);
  if (ready.step) await next.answer(ready.step, { approve: true });
  await wait(next, now => calls.length || now.error);
  assert.deepEqual([calls[0], w.daemon.writes()], [0, writes]);
});

test('a confirmed stop supersedes an unknown status reading', async t => {
  const w = await world(t, running);
  const route = w.start(lasting);
  await start(route);
  await route.release();
  const api = { ...w.gozar, [managedDurableStatus]: async () => ({ state: 'unknown' }) };
  const next = w.keep(createForward(api, { home: w.home }).start(w.request(lasting)));
  await wait(next, now => now.status === 'down');
  assert.equal(open(w), 1);
  const off = await next.stop();
  assert.deepEqual([off.status, off.cleanup.state, open(w), off.exposure], ['off', 'confirmed', 0, 'none']);
});
