// Managed public addresses with the real engine and stand-in providers. See test/model/LastingAddress.tla.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createServiceVerifier } from '@tnunamak/gozar/service';
import { stopRoute } from '../../packages/gozar-node/durable-route.mjs';
import { join } from 'node:path';
import { createForward } from '../../packages/gozar-node/forward.mjs';
import { openForwardState } from '../../packages/gozar-node/forward-state.mjs';
import { createRouteApi } from '../../packages/gozar-node/route-api.mjs';
import { fakeReadContext, fakeRegistry } from '../../packages/gozar-node/testing.mjs';
import { scratch } from './route-schema-check.mjs';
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
const LONG = 17_000;  // outlast the original 15-second proof

/** The address is on at port 8443: 443 was taken when it was opened, and is free now. A new allocation would go to 443. */
async function onAt8443(t, more = {}, beforeWrite) {
  const w = await world(t, { state: 'Running', caps: CAPS, https: true });
  const taken = { TCP: { 443: { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9' } } } } };
  w.daemon.config = structuredClone(taken); w.daemon.version++;
  const send = w.daemon.request;
  if (beforeWrite) w.daemon.request = async request => {
    if (request.method === 'POST') await beforeWrite(w.home);
    return send(request);
  };
  const route = w.start({ ...LASTING, ...more });
  const initial = await until(route, now => asks(now) || now.error);
  assert.ok(initial.step, initial.error?.code);
  const { step } = initial;
  await route.answer(step, { approve: true });
  const { address } = await until(route, isOn);
  assert.equal(address.url, `https://${HOST}:8443`);
  w.daemon.request = send;
  delete w.daemon.config.TCP[443]; delete w.daemon.config.Web[`${HOST}:443`]; w.daemon.version++;
  return { w, route, url: address.url, writes: w.daemon.writes() };
}

// Each test has its own home, ports and provider, and mostly waits: they run side by side.
describe('a lasting address', { concurrency: 5 }, () => {
test('a listener that never answers eventually gets a warning and the address stays reserved', async t => {
  const { w, route, writes } = await onAt8443(t);
  await w.atPort(() => {});
  try {
    await until(route, isDown);
    // Advance both clocks together, so this is not a wake from sleep.
    w.net.elapsed += 5 * 60_000;
    const later = await until(route, now => /another program|something else/.test(now.down?.words) || w.daemon.writes() > writes, 40_000);
    assert.match(later.down?.words ?? '', /another program|something else/);
    const { routes } = await w.gozar.listRoutes({ home: w.home });
    assert.ok(routes.some(item => item.origin === `https://${HOST}:8443` && item.cleanup.state === 'none'));
  } finally { w.net.elapsed = 0; await w.atPort('app'); }
});

test('an app that answers 503 for five seconds during a restart keeps its address', async t => {
  const { w, route, url, writes } = await onAt8443(t);
  await w.atPort((req, res) => res.writeHead(503).end());
  await until(route, isDown);
  await sleep(5000);
  await w.atPort('app');
  assert.equal(w.daemon.writes(), writes, 'a restart fits between checks that could remove the rule');
  assert.equal((await until(route, isOn)).address.url, url);
});

test('the gateway answers 504 while the Wi-Fi stays on: the address stays and comes back by itself', async t => {
  const { w, route, url, writes } = await onAt8443(t);
  w.net.away = true;
  await until(route, isDown);
  await sleep(LONG);
  const now = route.snapshot();
  assert.deepEqual([now.status, now.down?.retrying, open(w)], ['down', true, [`${HOST}:8443`]]);
  assert.ok(now.down.words);
  w.net.away = false;
  assert.equal((await until(route, isOn)).address.url, url);
  assert.equal(w.daemon.writes(), writes, 'nothing was closed or opened');
});

test('the app closes its port for a moment: the address stays, and the state says that the app does not answer', async t => {
  const { w, route, url, writes } = await onAt8443(t);
  await w.atPort(null);
  await until(route, isDown);
  await sleep(LONG);
  assert.deepEqual(open(w), [`${HOST}:8443`]);
  assert.match(route.snapshot().down?.words ?? '', /not listening|does not answer/);
  await w.atPort('app');
  assert.equal((await until(route, isOn)).address.url, url);
  assert.equal(w.daemon.writes(), writes);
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

test('another program answers at the port: the address is closed, says so, and opens again as the same one when the app is back', async t => {
  const { w, route, url } = await onAt8443(t);
  await w.atPort('other');
  const now = await until(route, now => isDown(now) && ((open(w).length === 0 && now.exposure === 'none') || w.daemon.writes() > 2));
  assert.deepEqual([open(w), now.exposure], [[], 'none']);
  const writes = w.daemon.writes();
  await sleep(1500);
  assert.equal(w.daemon.writes(), writes, 'it is not opened again while the other program is there');
  await w.atPort('app');
  const back = await until(route, now => isOn(now) || asks(now));
  assert.equal(back.address?.url, url, 'nobody is asked, and the address is the same');
});

test('another program answers at the port while the gateway returns 504: the address is closed too', async t => {
  const { w, route, url } = await onAt8443(t);
  w.net.away = true;
  await until(route, isDown);
  await w.atPort('other');
  await until(route, () => open(w).length === 0 || w.daemon.writes() > 2);
  assert.deepEqual(open(w), []);
  await w.atPort('app');
  await sleep(500);
  assert.notEqual(route.snapshot().status, 'on');
  w.net.away = false;
  assert.equal((await until(route, isOn)).address.url, url);
});

test('a closed address that is stopped, or left over a restart: a stop leaves nothing, and a start brings the same address back', async t => {
  const { w, route, url } = await onAt8443(t);
  await w.atPort('other');
  await until(route, () => open(w).length === 0 || w.daemon.writes() > 2);
  assert.deepEqual(open(w), []);
  await route.release({ deadlineMs: 2000 });
  const next = w.start(LASTING);
  await until(next, now => isDown(now) || asks(now) || now.error);
  assert.deepEqual(open(w), []);
  await w.atPort('app');
  assert.equal((await until(next, isOn)).address.url, url);
  await w.atPort('other');
  await until(next, () => open(w).length === 0);
  const off = await next.stop();
  assert.deepEqual([off.status, off.cleanup.state], ['off', 'confirmed']);
  await w.atPort('app');
  await sleep(500);
  assert.deepEqual([open(w), (await w.gozar.listRoutes({ home: w.home })).routes.filter(item => item.cleanup.state !== 'confirmed')], [[], []]);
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

test('the app starts on another port: the old address stays open while the person is asked', async t => {
  const { w, route } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const port = await w.another(), next = w.start({ ...LASTING, port });
  const asked = await until(next, asks);
  assert.deepEqual([asked.step.reason, open(w), asked.exposure], ['changed', [`${HOST}:8443`], 'published']);
  assert.match(asked.step.words.help, /stays open while you decide/);
  await sleep(1000);
  assert.deepEqual([next.snapshot().step?.id, open(w)], [asked.step.id, [`${HOST}:8443`]]);
});

test('a no to the question closes the old address', async t => {
  const { w, route } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const next = w.start({ ...LASTING, port: await w.another() });
  await next.answer((await until(next, asks)).step, { approve: false });
  await until(next, now => now.status === 'off');
  assert.deepEqual(open(w), []);
});

test('another program takes the old port while the person is asked: the address is closed and the question says so', async t => {
  const { w, route } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const next = w.start({ ...LASTING, port: await w.another() });
  await until(next, asks);
  await w.atPort('other');
  assert.equal(open(w).length, 1, 'the old address should still be open when the port changes hands');
  const asked = await until(next, now => asks(now) && /another program/.test(now.step.words.help));
  assert.deepEqual([open(w), asked.exposure], [[], 'none']);
});

test('the protection changed: the address is closed before the question, and the same address opens after the yes', async t => {
  const { w, route, url } = await onAt8443(t, { protection: 'sign-in-required' });
  await route.release({ deadlineMs: 2000 });
  const next = w.start({ ...LASTING, protection: 'open' });
  const asked = await until(next, asks);
  assert.equal(asked.step.reason, 'changed');
  assert.deepEqual(open(w), []);
  assert.equal(asked.exposure, 'none');
  await next.answer(asked.step, { approve: true });
  assert.equal((await until(next, isOn)).address.url, url);
});

/** One home with a lasting address opened by one release; `start` runs the next one, whose facts need a new yes. */
async function updated(t, { pause = false } = {}) {
  const home = await scratch(t), fact = value => ({ id: 'fixture.region', label: 'Region', value, known: true, affectsConsent: true, group: 'provider', source: 'definition', asOf: null });
  const verifier = createServiceVerifier();
  const app = http.createServer((req, res) => { if (!verifier(req, res)) res.end('app'); });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const lineage = { id: 'fixture-lineage', replaces: [] }, check = { verified: true };
  const release = async value => {
    const made = await fakeRegistry({ id: 'fixture-lasting', kinds: ['durable'], reach: 'internet', transport: 'https', facts: [fact(value)] });
    t.after(() => made.cleanup());
    const api = createRouteApi({ manifest: made.manifest, root: made.root, readContext: fakeReadContext({ home }), registryLineage: lineage,
      verify: async () => ({ status: check.verified ? 'verified' : 'failed', method: 'challenge', scope: 'controller-origin', checkedAt: new Date().toISOString(), error: null,
        ...(check.verified ? {} : { failure: { step: 'connect', request: 'identity', reason: 'ENETUNREACH', elapsedMs: 1, limit: null } }) }) });
    return { api, store: join(made.root, 'providers', 'fixture-lasting', 'store.json') };
  };
  const a = await release('a'), b = await release('b'), routes = [];
  const start = api => {
    const route = createForward(api, { home, reconnect: { attempts: 2, baseMs: 20, capMs: 100 }, pollMs: 50 }).start({ app: 'demo', port: app.address().port });
    routes.push(route); return route;
  };
  t.after(async () => { for (const route of routes) await route.stop().catch(() => {}); app.closeAllConnections(); await new Promise(resolve => app.close(resolve)); });
  // If the address is given up a fresh request gets slot a, visibly different from b.
  const state = JSON.parse(await readFile(a.store, 'utf8'));
  state.entries.a = { foreign: true };
  await writeFile(a.store, JSON.stringify(state));
  const first = start(a.api);
  await first.answer((await until(first, now => asks(now) || now.error)).step, { approve: true });
  const { address } = await until(first, isOn);
  await first.release({ deadlineMs: 2000 });
  assert.equal(address.url, 'https://b.fixture-lasting.invalid');
  if (pause) {
    const { handle } = (await a.api.listRoutes({ home })).routes[0];
    assert.equal((await a.api.suspendRoute({ home, handle })).state, 'suspended');
  }
  // The provider keeps its rules across releases, but the earlier slot is free now.
  const rules = JSON.parse(await readFile(a.store, 'utf8'));
  delete rules.entries.a;
  await writeFile(b.store, JSON.stringify(rules));
  return { url: address.url, start: () => start(b.api), check, rules: () => readFile(b.store, 'utf8') };
}

test('an update needs a new yes: the address stays open while the person is asked, and stays the same after it', async t => {
  const s = await updated(t), before = await s.rules();
  const route = s.start(), asked = await until(route, now => asks(now) || now.error);
  assert.equal(asked.step?.reason, 'changed', asked.error?.code);
  assert.equal(await s.rules(), before, 'the rule stands');
  await route.answer(asked.step, { approve: true });
  assert.equal((await until(route, now => isOn(now) || asks(now))).address?.url, s.url);
  assert.equal(await s.rules(), before, 'it was never closed');
  await route.release({ deadlineMs: 2000 });
  const again = s.start();
  assert.equal((await until(again, now => isOn(now) || asks(now))).address?.url, s.url, 'the next start does not ask');
});

test('the internet is away when the person says yes after an update: the yes holds, and the same address comes back', async t => {
  const s = await updated(t), before = await s.rules(), route = s.start();
  const asked = await until(route, asks);
  s.check.verified = false;
  await route.answer(asked.step, { approve: true });
  await until(route, isDown);
  await sleep(1000);
  s.check.verified = true;
  const now = await until(route, now => isOn(now) || asks(now));
  assert.equal(now.address?.url, s.url);
  assert.equal(await s.rules(), before);
});

test('a yes after the address was paused and the facts changed keeps its original slot', async t => {
  const s = await updated(t, { pause: true });
  const route = s.start(), asked = await until(route, now => asks(now) || now.error);
  assert.equal(asked.step?.reason, 'changed');
  await route.answer(asked.step, { approve: true });
  const back = await until(route, now => isOn(now) || asks(now) || now.error);
  assert.equal(back.address?.url, s.url);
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

test('a manager restarted after a put without its receipt finishes the exact rule in place', async t => {
  const snapshot = new Map();
  const { w, route, url, writes } = await onAt8443(t, {}, async home => {
    for (const folder of ['routes', 'operations', 'forward']) {
      const dir = join(home, folder);
      const files = (await readdir(dir)).filter(name => name.endsWith('.json'));
      assert.equal(files.length, 1);
      const path = join(dir, files[0]);
      snapshot.set(path, await readFile(path));
    }
  });
  await route.release({ deadlineMs: 2000 });
  // As at process death, the three records are from before the put, the provider still has its result.
  assert.equal(snapshot.size, 3);
  for (const [path, bytes] of snapshot) await writeFile(path, bytes);
  const next = w.start(LASTING);
  const back = await until(next, now => asks(now) || isOn(now) || now.error);
  assert.equal(back.address?.url, url);
  assert.equal(w.daemon.writes(), writes);
});

test('a manager restarted after a confirmed pause opens the same slot', async t => {
  const { w, route, url } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const { handle } = (await w.gozar.listRoutes({ home: w.home })).routes[0];
  assert.equal((await w.gozar.suspendRoute({ home: w.home, handle })).state, 'suspended');
  const next = w.start(LASTING);
  const back = await until(next, now => asks(now) || isOn(now) || now.error);
  assert.equal(back.address?.url, url);
});

test('a manager restarted between saving the pause and deleting the rule keeps the same address', async t => {
  const { w, url, before } = await leftAtWrite(t, 'pause');
  w.daemon.config = before;
  w.daemon.version++;
  const next = w.start(LASTING);
  const back = await until(next, now => asks(now) || isOn(now) || now.error);
  assert.equal(back.address?.url, url);
});

test('a refused pause retains the rule and its address through the next start', async t => {
  const { w, route, url } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const { handle } = (await w.gozar.listRoutes({ home: w.home })).routes[0];
  const send = w.daemon.request;
  w.daemon.request = request => request.method === 'POST' ? { status: 500, headers: {}, body: '' } : send(request);
  try { await assert.rejects(w.gozar.suspendRoute({ home: w.home, handle })); }
  finally { w.daemon.request = send; }
  assert.deepEqual(open(w), [`${HOST}:8443`]);
  const next = w.start(LASTING);
  const back = await until(next, now => asks(now) || isOn(now) || now.error);
  assert.equal(back.address?.url, url);
});
});

test('a refused pause while another program answers is retried without giving up the address', async t => {
  const { w, route, url } = await onAt8443(t);
  const send = w.daemon.request;
  let refused = false;
  w.daemon.request = request => {
    if (request.method !== 'POST' || refused) return send(request);
    refused = true;
    return { status: 500, headers: {}, body: '' };
  };
  await w.atPort('other');
  const closed = await until(route, now => now.error || (isDown(now) && now.exposure === 'none'));
  assert.equal(refused, true);
  assert.equal(closed.error, null);
  assert.deepEqual(open(w), []);
  await w.atPort('app');
  assert.equal((await until(route, isOn)).address.url, url);
});

async function pausedAdoption(t) {
  const w = await world(t, { state: 'Running', caps: CAPS, https: true });
  const query = { schemaVersion: 1, home: w.home, owner: 'forward:demo', target: `127.0.0.1:${w.port}`,
    usage: { kind: 'durable', routeId: 'adopted' }, providerId: 'tailscale-funnel',
    requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'none', protocols: [] } };
  const [row] = (await w.gozar.catalogRoutes(query)).candidates;
  const existing = await w.gozar.ensureRoute({ ...query, approval: { kind: 'route', consentFactsDigest: row.consentFactsDigest,
    candidateToken: row.candidateToken, disclosureRevision: row.disclosure.revision } });
  assert.equal(existing.operationId, null);
  const route = w.start({ ...LASTING, adopt: existing.handle });
  assert.equal((await until(route, now => asks(now) || isOn(now))).address?.url, existing.published);
  await w.atPort('other');
  await until(route, now => isDown(now) && now.exposure === 'none');
  return { w, route, url: existing.published };
}

describe('recovery of a reserved slot', { concurrency: 4 }, () => {
for (const phase of ['outage', 'recovery']) test(`a failed ${phase} save still leaves a watch that closes the address for another listener`, { timeout: 45000 }, async t => {
  const { w, route, url } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const failed = Promise.withResolvers();
  let once = true, down = false;
  const openState = scope => {
    const store = openForwardState(scope);
    return { ...store, commit: (content, options) => {
      if (content.downSince) down = true;
      if (once && down && Boolean(content.downSince) === (phase === 'outage')) {
        once = false;
        failed.resolve();
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return store.commit(content, options);
    } };
  };
  const next = w.keep(createForward(w.gozar, { home: w.home, openState, pollMs: 50 }).start(w.request(LASTING)));
  await until(next, isOn);
  w.net.away = true;
  if (phase === 'recovery') {
    await until(next, isDown);
    w.net.away = false;
  }
  await failed.promise;
  await w.atPort('other');
  const closed = await until(next, now => now.error || (isDown(now) && now.exposure === 'none'));
  assert.deepEqual([closed.error?.code, open(w)], [undefined, []]);
  w.net.away = false;
  await w.atPort('app');
  assert.equal((await until(next, isOn)).address.url, url);
});

for (const status of [403, 500, 412]) test(`a refused reopen (${status}) retries 8443 even when 443 is free`, async t => {
  const { w, route, url } = await onAt8443(t);
  await w.atPort('other');
  await until(route, now => isDown(now) && now.exposure === 'none');
  const send = w.daemon.request, attempts = [];
  const refusals = status === 412 ? 3 : 1;
  w.daemon.request = request => {
    if (request.method === 'POST') {
      attempts.push(Object.keys(request.body.AllowFunnel ?? {}));
      if (attempts.length <= refusals) return { status, headers: {}, body: '' };
    }
    return send(request);
  };
  await w.atPort('app');
  const back = await until(route, now => isOn(now) || asks(now) || now.error);
  assert.equal(back.address?.url, url);
  assert.deepEqual(attempts, Array.from({ length: refusals + 1 }, () => [`${HOST}:8443`]));
});

test('public to private closes the public address before asking about the tailnet', async t => {
  const { w, route } = await onAt8443(t);
  await route.release({ deadlineMs: 2000 });
  const next = w.start({ way: 'tailscale-private:durable', needs: { reach: 'tailnet' } });
  const asked = await until(next, now => asks(now) || now.error || isOn(now), 10000);
  assert.deepEqual([asked.step?.disclosures?.reach, open(w)], ['tailnet', []]);
  await next.answer(asked.step, { approve: true });
  assert.equal((await until(next, isOn)).address.reach, 'tailnet');
  assert.deepEqual(open(w), []);
});

for (const when of ['right away', 'after readback']) test(`an adopted address can be stopped ${when} if the reopen applied but answered 500`, { timeout: 45000 }, async t => {
  const { w, route, url } = await pausedAdoption(t);
  const send = w.daemon.request, applied = Promise.withResolvers();
  w.daemon.request = request => {
    const reply = send(request);
    if (request.method !== 'POST') return reply;
    w.daemon.request = send;
    applied.resolve();
    return { status: 500, headers: {}, body: '' };
  };
  await w.atPort('app');
  await applied.promise;
  assert.equal(open(w).length, 1);
  if (when === 'after readback') {
    const writes = w.daemon.writes();
    assert.equal((await until(route, now => asks(now) || isOn(now) || now.error)).address?.url, url);
    assert.equal(w.daemon.writes(), writes, 'the successful write was never repeated');
  }
  const off = await route.stop();
  assert.deepEqual([off.cleanup.state, open(w)], ['confirmed', []]);
});

test('exposure during an approved move from a pause includes the new rule before publication', async t => {
  const { w, route } = await onAt8443(t);
  await w.atPort('other');
  await until(route, now => isDown(now) && now.exposure === 'none');
  await route.release({ deadlineMs: 2000 });
  let during;
  const api = { ...w.gozar, ensureRoute: async request => {
    const result = await w.gozar.ensureRoute(request);
    during = [open(w).length, next.snapshot().exposure];
    return result;
  } };
  const next = w.keep(createForward(api, { home: w.home }).start(w.request({ ...LASTING, port: await w.another() })));
  await next.answer((await until(next, asks)).step, { approve: true });
  await until(next, isOn);
  assert.equal(during[0], 1);
  assert.notEqual(during[1], 'none');
});

test('an adopted address survives a crash between the reopen and its receipt', async t => {
  const { w, route, url } = await pausedAdoption(t);
  const send = w.daemon.request, snapshot = new Map();
  w.daemon.request = async request => {
    if (request.method === 'POST') {
      for (const folder of ['routes', 'forward']) {
        const dir = join(w.home, folder);
        const file = join(dir, (await readdir(dir)).find(name => name.endsWith('.json')));
        snapshot.set(file, await readFile(file));
      }
    }
    return send(request);
  };
  await w.atPort('app');
  await until(route, isOn);
  await route.release({ deadlineMs: 2000 });
  w.daemon.request = send;
  assert.equal(snapshot.size, 2);
  for (const [file, bytes] of snapshot) await writeFile(file, bytes);
  const writes = w.daemon.writes(), next = w.start(LASTING);
  const back = await until(next, now => isOn(now) || asks(now) || now.error, 10000);
  assert.equal(back.address?.url, url);
  assert.equal(w.daemon.writes(), writes);
  assert.equal((await next.stop()).cleanup.state, 'confirmed');
  assert.deepEqual(open(w), []);
});
});

describe('changes at the provider', { concurrency: 4 }, () => {
  for (const away of [false, true]) {
    const when = away ? 'while the app is away' : 'while the app runs';
    for (const reach of ['internet', 'tailnet']) test(`a renamed computer keeps the approved ${reach} audience ${when}`, async t => {
      const w = await world(t, { state: 'Running', caps: CAPS, https: true });
      const request = reach === 'internet' ? LASTING : { way: 'tailscale-private:durable', needs: { reach } };
      const first = w.start(request);
      await first.answer((await until(first, asks)).step, { approve: true });
      await until(first, isOn);
      if (away) await first.release({ deadlineMs: 2000 });
      w.daemon.host = 'new.example-tailnet.ts.net';
      w.daemon.version++;
      const route = away ? w.start(request) : first;
      const back = await until(route, now => asks(now) || now.error || now.address?.url.includes(w.daemon.host), 18000);
      assert.equal(back.address?.reach, reach);
      const rules = Object.keys(w.daemon.config.Web);
      assert.equal(rules.length, 1);
      assert.ok(rules[0].startsWith(w.daemon.host + ':'));
      assert.deepEqual(open(w), reach === 'internet' ? rules : []);
    });

    for (const edit of ['made private', 'redirected']) test(`a public rule ${edit} ${when} ends approval`, async t => {
      const { w, route } = await onAt8443(t);
      if (away) await route.release({ deadlineMs: 2000 });
      const slot = HOST + ':8443';
      if (edit === 'made private') delete w.daemon.config.AllowFunnel[slot];
      else w.daemon.config.Web[slot].Handlers['/'].Proxy = 'http://127.0.0.1:9';
      w.daemon.version++;
      const changed = structuredClone(w.daemon.config);
      const next = away ? w.start(LASTING) : route;
      const asked = await until(next, now => asks(now) || now.error, 18000);
      assert.equal(asked.step?.reason, 'approval-ended');
      if (edit === 'made private') assert.deepEqual(open(w), []);
      else assert.deepEqual(w.daemon.config, changed);
      await next.stop();
      if (edit === 'redirected') assert.deepEqual(w.daemon.config, changed, 'stop leaves the other program alone');
    });
  }

  test('an unreadable provider keeps the original address until the rules can be checked', async t => {
    const { w, route, url, writes } = await onAt8443(t);
    await route.release({ deadlineMs: 2000 });
    const send = w.daemon.request;
    w.daemon.request = request => request.method === 'GET' && request.path === '/localapi/v0/serve-config'
      ? { status: 403, headers: {}, body: '' } : send(request);
    const next = w.start(LASTING);
    const down = await until(next, now => isDown(now) || asks(now) || isOn(now) || now.error);
    assert.match(down.down?.words ?? '', /read its forwarding rules/);
    assert.deepEqual(open(w), [HOST + ':8443']);
    w.daemon.request = send;
    assert.equal((await until(next, isOn)).address.url, url);
    assert.equal(w.daemon.writes(), writes);
  });

  test('a changed rule while considering a move invalidates the pending approval', async t => {
    const { w, route } = await onAt8443(t);
    await route.release({ deadlineMs: 2000 });
    const next = w.start({ ...LASTING, port: await w.another() });
    assert.equal((await until(next, asks)).step.reason, 'changed');
    delete w.daemon.config.AllowFunnel[HOST + ':8443'];
    w.daemon.version++;
    await until(next, now => now.step?.reason === 'approval-ended', 10000);
    assert.deepEqual(open(w), []);
  });

  test('a private rule after a lost reopen reply needs a manual check before approval', async t => {
    const { w, route } = await pausedAdoption(t);
    const send = w.daemon.request, applied = Promise.withResolvers();
    w.daemon.request = request => {
      const reply = send(request);
      if (request.method !== 'POST') return reply;
      w.daemon.request = send;
      delete w.daemon.config.AllowFunnel[open(w)[0]];
      w.daemon.version++;
      applied.resolve(structuredClone(w.daemon.config));
      return { status: 500, headers: {}, body: '' };
    };
    await w.atPort('app');
    const changed = await applied.promise;
    const blocked = await until(route, now => asks(now) || isOn(now) || now.error || /check the forwarding rule/i.test(now.down?.words), 12000);
    assert.equal(blocked.status, 'down');
    assert.match(blocked.down.words, /remove/i);
    assert.deepEqual(w.daemon.config, changed, 'a changed rule without a receipt cannot be claimed or removed');
    w.daemon.config = {};
    w.daemon.version++;
    const asked = await until(route, now => asks(now) || isOn(now) || now.error);
    assert.equal(asked.step?.reason, 'approval-ended');
    assert.deepEqual(open(w), []);
  });
});

test('every route state has a decision for a managed lasting address', async () => {
  const { lastingAction } = await import('../../packages/gozar-node/forward.mjs');
  const schema = JSON.parse(await readFile(new URL('../../runtime/route-catalog.schema.json', import.meta.url)));
  const decisions = {
    usable: 'check', unverified: 'check',
    creating: 'resume', suspending: 'resume', suspended: 'resume',
    lost: 'settle', released: 'settle', releasing: 'settle', address_changed: 'settle',
    'handing-back': 'handover', unknown: 'retry', uncertain: 'inspect',
  };
  assert.deepEqual(Object.keys(decisions).sort(), [...schema.$defs.RouteView.properties.state.enum].sort());
  for (const [state, action] of Object.entries(decisions)) assert.equal(lastingAction({ state }), action, state);
  assert.equal(lastingAction({ state: 'suspended', reason: 'ended-outside' }), 'settle');
  assert.equal(lastingAction({ state: 'uncertain', cleanupReason: 'rule-changed' }), 'settle');
  for (const cleanupReason of ['unattributed-rule', 'readback-mismatch', 'write-outcome-unconfirmed', 'future-reason'])
    assert.equal(lastingAction({ state: 'uncertain', cleanupReason }), 'inspect');
  assert.equal(lastingAction({ state: 'creating', cleanupReason: 'write-outcome-unconfirmed' }), 'resume');
  assert.equal(lastingAction({ state: 'suspending', cleanupReason: 'pause-outcome-unconfirmed' }), 'resume');
  assert.equal(lastingAction({ state: 'unverified', cleanupReason: 'publication-write-unconfirmed' }), 'check');
  for (const state of ['unknown', 'future-state']) {
    // A failed read can still carry an old cleanup message. Only a fresh mismatch counts.
    assert.equal(lastingAction({ state, cleanupReason: 'rule-changed' }), 'retry');
  }
});
