import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createForward } from '../../packages/gozar-node/forward.mjs';
import { ExactAttemptHost } from './consumer-host-fixture.mjs';
import { until } from './helpers.mjs';
import { world } from './tailscale-world.mjs';

const lasting = { way: 'tailscale-funnel:durable' };
const running = { state: 'Running', https: true,
  caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000'] };
const open = w => Object.keys(w.daemon.config.AllowFunnel ?? {}).length;
const wait = (route, wanted) => until(() => {
  const now = route.snapshot();
  return wanted(now) && now;
}, () => JSON.stringify(route.snapshot().down ?? route.snapshot().error), { limitMs: 10000 });

async function fixture(t, needsAllocation = false) {
  const calls = [];
  const w = await world(t, { ...running, acknowledgeOrigin: request => {
    if (!host.applying) return { ...request, acknowledged: true };
    calls.push(open(w));
    return needsAllocation ? { ...request, acknowledged: !!open(w) } : host.acknowledgeOrigin(request);
  } });
  const host = new ExactAttemptHost({ home: w.home, owner: 'forward:demo' });
  const api = { ...w.gozar, ensureRoute: request => host.start(w.gozar, request) };
  const start = () => w.keep(createForward(api, { home: w.home }).start(w.request(lasting)));
  return { w, start, host, calls };
}

function conflictTwice(w) {
  const send = w.daemon.request;
  let puts = 0;
  w.daemon.request = request => {
    if (request.method === 'POST' && Object.keys(request.body?.AllowFunnel ?? {}).length && ++puts <= 2)
      w.daemon.version++;
    return send(request);
  };
  return () => puts;
}

for (const late of [false, true]) test('two conflicts on a first opening with ' +
  (late ? 'a host waiting for allocation' : 'the exact-attempt host'), async t => {
  const { w, start, calls, host } = await fixture(t, late);
  const puts = conflictTwice(w);
  const route = start();
  await route.answer((await wait(route, now => now.step)).step, { approve: true });
  const result = await wait(route, now => ['on', 'down'].includes(now.status) || now.error);
  assert.deepEqual([result.status, puts(), calls, host.refused.length], ['on', 3, [1], 0]);
});

test('a replacement keeps its earlier write and one acknowledgment through two conflicts', async t => {
  const { w, start, host, calls } = await fixture(t);
  const first = start();
  await first.answer((await wait(first, now => now.step)).step, { approve: true });
  await wait(first, now => now.status === 'on');
  await first.release();
  const original = await writeMark(w);
  calls.length = 0;
  w.daemon.host = 'renamed.example-tailnet.ts.net';
  w.daemon.version++;
  const puts = conflictTwice(w);
  const next = start();
  await wait(next, now => now.status === 'on' || host.refused.length || now.error);
  assert.deepEqual([next.snapshot().status, puts(), calls, host.refused.length], ['on', 3, [0], 0]);
  assert.deepEqual(await writeMark(w), original);
});

async function writeMark(w) {
  const dir = join(w.home, 'forward');
  const name = (await readdir(dir)).find(name => name.endsWith('.write'));
  return name ? JSON.parse(await readFile(join(dir, name), 'utf8')) : null;
}

for (const [result, status, body] of [['refused', 403, ''], ['conflict', 412, ''], ['unknown', 500, 'writing ServeConfig to StateStore']])
  test('a first write with outcome ' + result + ' records only possible exposure', async t => {
    const { w, start, calls } = await fixture(t, true);
    const send = w.daemon.request;
    let mark;
    w.daemon.request = async request => {
      if (request.method !== 'POST') return send(request);
      mark = await writeMark(w);
      return { status, headers: {}, body };
    };
    const route = start();
    await route.answer((await wait(route, now => now.step)).step, { approve: true });
    await wait(route, now => mark && (now.error || now.status === 'down' || now.status === 'cleanup-unconfirmed'));
    await route.release();
    w.daemon.request = send;
    assert.ok(mark?.operationId);
    const saved = await writeMark(w);
    if (result === 'unknown') assert.deepEqual(saved, mark);
    else {
      assert.ok(!saved || saved.notWritten);
      const next = start();
      const result = await wait(next, now => now.status === 'on' || now.error || now.step || calls.length);
      assert.equal(calls[0], 1, result.error?.code);
      await wait(next, now => now.status === 'on');
    }
  });
