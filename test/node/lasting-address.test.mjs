// Managed public addresses with the real engine and stand-in providers. See test/model/LastingAddress.tla.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { stopRoute } from '../../packages/gozar-node/durable-route.mjs';
import { join } from 'node:path';
import { createForward } from '../../packages/gozar-node/forward.mjs';
import { world } from './tailscale-world.mjs';

const LASTING = { way: 'tailscale-funnel:durable' }, HOST = 'laptop.example-tailnet.ts.net';
const CAPS = ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = (route, wanted, ms = 25_000) => new Promise((resolve, reject) => {
  let off = () => {};
  const timer = setTimeout(() => {
    off();
    const { status, down, error } = route.snapshot();
    reject(new Error(`Timed out at ${status} (${down?.cause ?? error?.code ?? 'no error'})`));
  }, ms);
  const look = now => { if (wanted(now)) { clearTimeout(timer); off(); resolve(now); } };
  off = route.on('snapshot', look); look(route.snapshot());
});
const isOn = now => now.status === 'on', isDown = now => now.status === 'down', asks = now => now.step !== null;
const open = w => Object.keys(w.daemon.config.AllowFunnel ?? {});

/** The address is on at port 8443: 443 was taken when it was opened, and is free now. A new allocation would go to 443. */
async function onAt8443(t, more = {}) {
  const w = await world(t, { state: 'Running', caps: CAPS, https: true });
  const taken = { TCP: { 443: { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9' } } } } };
  w.daemon.config = structuredClone(taken); w.daemon.version++;
  const route = w.start({ ...LASTING, ...more });
  const initial = await until(route, now => asks(now) || now.error);
  assert.ok(initial.step, initial.error?.code);
  const { step } = initial;
  await route.answer(step, { approve: true });
  const { address } = await until(route, isOn);
  assert.equal(address.url, `https://${HOST}:8443`);
  delete w.daemon.config.TCP[443]; delete w.daemon.config.Web[`${HOST}:443`]; w.daemon.version++;
  return { w, route, url: address.url, writes: w.daemon.writes() };
}

// Each test has its own home, ports and provider, and mostly waits: they run side by side.
describe('a lasting address', { concurrency: 5 }, () => {
test('an app that answers 503 for five seconds during a restart keeps its address', async t => {
  const { w, route, url, writes } = await onAt8443(t);
  await w.atPort((req, res) => res.writeHead(503).end());
  await until(route, isDown);
  await sleep(5000);
  await w.atPort('app');
  assert.equal(w.daemon.writes(), writes, 'a restart fits between checks that could remove the rule');
  assert.equal((await until(route, isOn)).address.url, url);
});

test('the service that carries the address stops for a moment: the address stays', async t => {
  const { w, route, url, writes } = await onAt8443(t);
  w.daemon.state = 'Stopped';
  await until(route, isDown);
  await sleep(4000);
  w.daemon.state = 'Running';
  assert.equal((await until(route, isOn)).address.url, url);
  assert.equal(w.daemon.writes(), writes);
});

test('the person closes the address outside while the gateway returns 504: it does not come back without a yes', async t => {
  const { w, route } = await onAt8443(t);
  w.net.away = true;
  await until(route, isDown);
  w.daemon.config = {}; w.daemon.version++;
  const asked = await until(route, now => asks(now) || w.daemon.writes() > 1);
  assert.equal(asked.step?.reason, 'approval-ended');
  w.net.away = false;
  await sleep(1000);
  assert.deepEqual(open(w), []);
});

test('a no to the question closes the old address', async t => {
  const { w, route } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const next = w.start({ ...LASTING, port: await w.another() });
  await next.answer((await until(next, asks)).step, { approve: false });
  await until(next, now => now.status === 'off');
  assert.deepEqual(open(w), []);
});

test('a yes to a new port takes one question and moves the rule to that app', async t => {
  const { w, route } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const port = await w.another(), next = w.start({ ...LASTING, port });
  const asked = await until(next, asks);
  assert.equal(asked.step.reason, 'changed');
  await next.answer(asked.step, { approve: true });
  const back = await until(next, now => isOn(now) || (asks(now) && now.step.revision !== asked.step.revision));
  assert.equal(back.step, null);
  assert.equal(open(w).length, 1);
  assert.equal(w.daemon.config.Web[open(w)[0]].Handlers['/'].Proxy, `http://127.0.0.1:${port}`);
});

test('an outside stop while the question stands wins over a late yes', { timeout: 30_000 }, async t => {
  const { w, route } = await onAt8443(t, { protection: 'sign-in-required' });
  await route.release({ deadlineMs: 2000 });
  const refused = Promise.withResolvers();
  const api = { ...w.gozar, ensureRoute: async request => {
    try { return await w.gozar.ensureRoute(request); }
    catch (error) { refused.resolve(error.code); throw error; }
  } };
  const next = w.keep(createForward(api, { home: w.home }).start(w.request({ ...LASTING, protection: 'open' })));
  const asked = await until(next, asks);
  // On main the provider rule is already gone. The CLI can still revoke approval while the question is up.
  assert.deepEqual(open(w), []);
  const writes = w.daemon.writes();
  await stopRoute({ home: w.home, routeId: 'forward-demo' }, { adapters: [] });
  await next.answer(asked.step, { approve: true });
  assert.equal(await refused.promise, 'stopped_by_user');
  assert.notEqual(next.snapshot().status, 'on');
  assert.deepEqual(open(w), []);
  assert.equal(w.daemon.writes(), writes);
});

// Replay the exact durable bytes saved before a provider write. A restart sees only those bytes and the provider's
// independent state. No process is killed and no manager runs while a snapshot is put back.
async function leftAtWrite(t, operation) {
  const { w, route, url } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const dir = join(w.home, 'routes');
  const file = join(dir, (await readdir(dir)).find(name => name.endsWith('.json')));
  const { reviewQuery, routeId, generation } = JSON.parse(await readFile(file, 'utf8'));
  const request = { ...reviewQuery };
  delete request.operationId;
  const ref = { home: w.home, handle: { kind: 'durable', id: routeId, generation } };
  const pause = () => w.gozar.suspendRoute(ref);
  const resume = () => w.gozar.ensureRoute(request);
  if (operation === 'open') await pause();
  const send = w.daemon.request;
  let saved, before;
  w.daemon.request = async request => {
    if (request.method === 'POST') {
      saved = await readFile(file, 'utf8');
      before = structuredClone(w.daemon.config);
    }
    return send(request);
  };
  try { await (operation === 'open' ? resume() : pause()); }
  finally { w.daemon.request = send; }
  assert.equal(JSON.parse(saved).state, operation === 'open' ? 'creating' : 'suspending');
  await writeFile(file, saved);
  return { w, url, before, resume };
}

test('the durable engine finishes a reopen interrupted between the write and its receipt', async t => {
  const { w, url, resume } = await leftAtWrite(t, 'open');
  const writes = w.daemon.writes();
  assert.equal((await resume()).published, url);
  assert.equal(w.daemon.writes(), writes);
});

test('an interrupted public pause with a missing rule asks again, as an outside close would', async t => {
  const { w } = await leftAtWrite(t, 'pause');
  const next = w.start(LASTING);
  const asked = await until(next, now => asks(now) || isOn(now) || now.error);
  assert.equal(asked.step?.reason, 'approval-ended');
  assert.deepEqual(open(w), []);
});

test('an explicit pause followed by stop leaves no address to reopen', async t => {
  const { w, route } = await onAt8443(t);
  const { handle } = (await w.gozar.listRoutes({ home: w.home })).routes[0];
  assert.equal((await w.gozar.suspendRoute({ home: w.home, handle })).state, 'suspended');
  const off = await route.stop();
  assert.deepEqual([off.status, off.cleanup.state], ['off', 'confirmed']);
  assert.deepEqual(open(w), []);
  assert.ok((await w.gozar.listRoutes({ home: w.home })).routes.every(item => item.cleanup.state === 'confirmed'));
});

});
