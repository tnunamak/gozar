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

test('restart at each save before the first write preserves a first opening until approval', async t => {
  const calls = [], checkpoints = [], journals = [];
  const w = await world(t, { ...running, acknowledgeOrigin: async request => {
    calls.push(open(w));
    return { ...request, acknowledged: true };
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
    await start(next);
    // Before approval the host can wait for allocation. Once approval is
    // saved, a restart must check the app before risking a replacement.
    assert.equal(calls[0], saved.approval ? 0 : 1, 'first acknowledgment in ' + home);
    assert.equal(open(w), 1);
    await next.stop();
    assert.equal(open(w), 0);
  }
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
