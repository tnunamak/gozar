import assert from 'node:assert/strict';
import test from 'node:test';
import { createForward } from '../../packages/gozar-node/forward.mjs';
import { managedDurableStatus } from '../../packages/gozar-node/route-api.mjs';
import { world } from './tailscale-world.mjs';

const lasting = { way: 'tailscale-funnel:durable' };
const on = now => now.status === 'on';
const paused = now => now.status === 'down' && now.exposure === 'none';
function until(route, wanted) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error('Last status: ' + JSON.stringify(route.snapshot().down)));
    }, 25_000);
    const off = route.on('snapshot', now => {
      if (wanted(now)) { clearTimeout(timer); off(); resolve(now); }
    });
  });
}

async function running(t, request = lasting) {
  const w = await world(t, { state: 'Running', https: true,
    caps: ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000'] });
  const route = w.start(request);
  await route.answer((await until(route, now => now.step)).step, { approve: true });
  await until(route, on);
  return { w, route };
}

test('renaming a paused address cannot expose the other program, even briefly', async t => {
  const { w, route } = await running(t);
  await w.atPort('other');
  await until(route, paused);
  const writes = w.daemon.writes();
  w.daemon.host = 'renamed.example-tailnet.ts.net';
  w.daemon.version++;
  const waiting = await until(route, now => w.daemon.writes() > writes || /changed|renamed/i.test(now.down?.words));
  assert.equal(w.daemon.writes(), writes, 'no rule was written under the new name');
  assert.match(waiting.down.words, /another program/i);
  assert.deepEqual(Object.keys(w.daemon.config.AllowFunnel ?? {}), []);
  await route.release({ deadlineMs: 2000 });
  const next = w.start(lasting);
  const again = await until(next, now => w.daemon.writes() > writes || /another program/i.test(now.down?.words));
  assert.equal(w.daemon.writes(), writes, 'a restart cannot open the renamed address for the other program');
  assert.match(again.down.words, /changed|renamed/i);
  await w.atPort('app');
  const back = await until(next, now => on(now) || now.step);
  assert.equal(new URL(back.address.url).hostname, w.daemon.host);
});

test('a redirected tailnet rule explains where to check the unconfirmed removal', async t => {
  const { w, route } = await running(t, { way: 'tailscale-private:durable', needs: { reach: 'tailnet' } });
  Object.values(w.daemon.config.Web)[0].Handlers['/'].Proxy = 'http://127.0.0.1:9';
  w.daemon.version++;
  const changed = structuredClone(w.daemon.config);
  const blocked = await until(route, now => now.cleanup.state === 'unconfirmed' || now.error || now.step);
  assert.match(blocked.down?.words ?? '', /check the forwarding rule with the provider/i);
  assert.match(blocked.cleanup.next.words, /check the forwarding rule with the provider/i);
  assert.deepEqual(w.daemon.config, changed);
});

test('a matching public rule put back by hand ends the claim that nothing is exposed', async t => {
  const { w, route } = await running(t);
  const old = structuredClone(w.daemon.config);
  await w.atPort('other');
  await until(route, paused);
  w.daemon.config = structuredClone(old);
  w.daemon.version++;
  const blocked = await until(route, now => /check the forwarding rule/i.test(now.down?.words));
  assert.notEqual(blocked.exposure, 'none');
  assert.deepEqual(w.daemon.config, old);
  w.daemon.config = {};
  w.daemon.version++;
});

for (const when of ['while asking', 'after yes']) {
  test(`one failed status read ${when} neither hides the question nor loses the answer`, { timeout: 35_000 }, async t => {
    const { w, route } = await running(t);
    await route.release({ deadlineMs: 2000 });
    const observed = Promise.withResolvers();
    let fail = false, failed = false;
    const api = { ...w.gozar, [managedDurableStatus]: async request => {
      const view = await w.gozar[managedDurableStatus](request);
      if (fail) {
        fail = false;
        failed = true;
        return { ...view, state: 'unknown' };
      }
      if (failed) observed.resolve();
      return view;
    } };
    const port = await w.another();
    const next = w.keep(createForward(api, { home: w.home }).start(w.request({ ...lasting, port })));
    const { step } = await until(next, now => now.step);
    const missing = [];
    const off = next.on('snapshot', now => { if (!now.step) missing.push(now.status); });
    fail = true;
    if (when === 'while asking') {
      await observed.promise;
      assert.deepEqual(missing, []);
      assert.equal(next.snapshot().step?.revision, step.revision);
    }
    off();
    await next.answer(step, { approve: true });
    const result = await until(next, now => on(now) || now.step || now.error);
    assert.equal(failed, true);
    assert.equal(result.status, 'on');
    assert.equal(Object.values(w.daemon.config.Web)[0].Handlers['/'].Proxy, 'http://127.0.0.1:' + port);
  });
}
