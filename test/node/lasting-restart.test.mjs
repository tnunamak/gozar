import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openForwardState } from '../../packages/gozar-node/forward-state.mjs';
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
