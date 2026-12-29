// The two Tailscale session providers against a fake `tailscale`, through the public factory and the generic session runtime.
// Funnel sessions take 443, then 8443, then 10000, the same order as durable routes; private Serve sessions take 9444 then 9445.
// A session never adopts, rewrites or resets a rule it does not own: other apps' bytes in the serve config survive start and stop.
// Ported from the earlier-controller tests of the same names (funnel-session-ports.test.mjs); the matrix is in the delivery report.
import assert from 'node:assert/strict';
import test from 'node:test';
import { dnsName, persistentRule } from './fake-tailscale.mjs';
import { providerWorld } from './session-provider-fixtures.mjs';
import { PORT_NOTE } from '../../packages/gozar-node/address-facts.mjs';

// On 443 the address has no port number, as a browser and tailscaled both write it.
const origin = port => port === 443 ? `https://${dnsName}` : `https://${dnsName}:${port}`;
const merge = (...rules) => Object.fromEntries(['TCP', 'Web', 'AllowFunnel'].map(key => [key, Object.assign({}, ...rules.map(rule => rule[key] ?? {}))]));
// Version and status reads are not writes: only `funnel` and a `serve` that is not `serve status` change the provider.
const writes = async w => (await w.fake.read()).calls.filter(call => call[0] === 'funnel' || (call[0] === 'serve' && call[1] !== 'status'));
const OPEN = { funnel: ['tailscale-funnel', 443, 8443, 10000], private: ['tailscale-private', 9444, 9445] };

for (const [name, [providerId, first, second, ...rest]] of Object.entries(OPEN)) {
  const all = [first, second, ...rest];
  test(`${name}: a session takes ${first} when it is free, and asks for no other port`, async t => {
    const w = await providerWorld(t, providerId);
    const route = await w.expose(await w.approvedRequest());
    assert.equal(route.published, origin(first));
    assert.deepEqual(await w.fake.funnelPorts(), name === 'funnel' ? [first] : []);
    // The way's row an app lists says what the address may be before any route exists; the route's own data says what it is.
    const row = (await w.api.listProviders({ home: w.home, owner: w.owner })).providers.find(item => item.providerId === providerId);
    assert.deepEqual(row.portInAddress, name === 'funnel' ? { known: false, reason: 'decided-at-start' } : { known: true, value: true });
    assert.equal(row.portNote, PORT_NOTE);
    assert.equal(row.needsAccount.value, true);
    assert.equal(route.properties.address.portInAddress, name !== 'funnel');
    assert.equal(route.properties.address.portNote, name === 'funnel' ? null : PORT_NOTE);
    assert.equal(w.ownedNow(), 1);
    assert.equal((await w.host.close(w.api, route.handle)).cleanup.state, 'confirmed');
  });

  test(`red: ${name}: a session starts on ${second} when a durable-style rule holds ${first}, and never asks for ${first}`, async t => {
    const w = await providerWorld(t, providerId, { tailscale: { config: persistentRule(first) } });
    const before = structuredClone((await w.fake.read()).config);
    const route = await w.expose(await w.approvedRequest());
    assert.equal(route.published, origin(second));
    assert.equal(route.properties.address.portInAddress, true);
    assert.equal(route.properties.address.portNote, PORT_NOTE);
    const asked = (await w.fake.read()).calls.filter(call => call[0] === 'funnel' || (call[0] === 'serve' && call[1] !== 'status')).map(call => Number(call.find(arg => arg.startsWith('--https='))?.slice(8)));
    assert.deepEqual(asked, [second], 'only the free port was ever requested');
    assert.equal((await w.host.close(w.api, route.handle)).cleanup.state, 'confirmed');
    assert.deepEqual((await w.fake.read()).config, before, 'the other rule is byte-identical after the session ends');
  });

  test(`red: ${name}: a second session starts on ${second} while a first session in the same home still holds ${first}`, async t => {
    const w = await providerWorld(t, providerId);
    const one = await w.expose(await w.approvedRequest());
    assert.equal(one.published, origin(first));
    const other = await w.another();
    const two = await w.expose(await w.approvedRequest(other));
    assert.equal(two.published, origin(second));
    assert.equal(w.ownedNow(), 2);
    assert.equal((await w.host.close(w.api, two.handle)).cleanup.state, 'confirmed');
    assert.equal(w.ownedNow(), 1, 'closing the second removed only the second');
    assert.equal((await w.host.close(w.api, one.handle)).cleanup.state, 'confirmed');
    assert.equal(w.ownedNow(), 0);
  });

  test(`red: ${name}: when only other listeners hold every session port it is requirements_unsatisfied, with a next action, before anything changes`, async t => {
    const taken = merge(...all.map(port => persistentRule(port)));
    const w = await providerWorld(t, providerId, { tailscale: { config: taken } });
    const before = structuredClone((await w.fake.read()).config);
    const failure = await w.expose(await w.approvedRequest()).then(() => null, error => error);
    assert.equal(failure?.code, 'requirements_unsatisfied', failure?.message);
    assert.match(failure.message, new RegExp(all.length === 2 ? `${first} and ${second}` : all.join(', ')));
    assert.deepEqual(failure.nextAction.instructions.match(/\d+/g), all.map(String));
    assert.deepEqual(await writes(w), [], 'no listener was started, so no port was touched');
    assert.deepEqual((await w.fake.read()).config, before);
    assert.deepEqual(Object.keys((await w.fake.read()).foreground), []);
    assert.equal(w.ownedNow(), 0);
    assert.equal(failure.route?.cleanup?.state, 'confirmed', 'a start that changed nothing ends confirmed, not as debt');
  });

  test(`red: ${name}: when another session in this home holds the ports it is route_conflict and names that session and how to stop it`, async t => {
    const w = await providerWorld(t, providerId, { tailscale: { config: merge(...[second, ...rest].map(port => persistentRule(port))) } });
    const one = await w.expose(await w.approvedRequest());
    assert.equal(one.published, origin(first));
    const other = await w.another();
    const failure = await w.expose(await w.approvedRequest(other)).then(() => null, error => error);
    assert.equal(failure?.code, 'route_conflict', failure?.message);
    assert.match(failure.message, new RegExp(`session on port ${w.target.split(':')[1]}`));
    assert.match(JSON.stringify(failure.nextAction), /stop/);
    assert.equal(w.ownedNow(), 1, 'the first session is untouched');
    assert.equal((await w.host.close(w.api, one.handle)).cleanup.state, 'confirmed');
  });
}

test('red: an entry that lingers briefly after the watcher exits does not turn close into cleanup debt or fail the next start', async t => {
  const w = await providerWorld(t, 'tailscale-funnel', { tailscale: { config: persistentRule(10000), lingerMs: 1500 } });
  const one = await w.expose(await w.approvedRequest());
  assert.equal(one.published, origin(443));
  const closed = await w.host.close(w.api, one.handle);
  assert.equal(closed.cleanup.state, 'confirmed', JSON.stringify(closed.cleanup));
  const other = await w.another();
  const two = await w.expose(await w.approvedRequest(other));
  assert.equal(two.published, origin(443));
  assert.equal((await w.host.close(w.api, two.handle)).cleanup.state, 'confirmed');
});

test('red: a provider readback that fails during close is not an empty answer: the session is not confirmed gone, the failure is cleanup debt, and the next close can confirm it', async t => {
  const w = await providerWorld(t, 'tailscale-funnel');
  const route = await w.expose(await w.approvedRequest());
  await w.fake.update(state => { state.failServeStatus = true; });
  const before = (await w.fake.read()).calls.length;
  const closed = await w.host.close(w.api, route.handle);
  const reads = (await w.fake.read()).calls.slice(before).filter(call => call[0] === 'serve' && call[1] === 'status').length;
  assert.ok(reads <= 2, `serve status was read ${reads} times: one failed readback is not retried in a loop`);
  assert.notEqual(closed.cleanup.state, 'confirmed', 'an unreadable provider is never confirmed absent');
  assert.ok(closed.cleanup.nextAction, 'the debt names what to do');
  assert.deepEqual(await writes(w), [['funnel', '--yes', '--https=443', '--set-path=/', (await w.fake.read()).calls.find(call => call[0] === 'funnel')[4]]], 'close wrote nothing to the provider');
  await w.fake.update(state => { state.failServeStatus = false; });
  const again = await w.host.close(w.api, route.handle);
  assert.equal(again.cleanup.state, 'confirmed', JSON.stringify(again.cleanup));
  assert.equal(w.ownedNow(), 0);
});

test('other apps\' Funnel rules on 443 and 9443 and a tailnet-only rule on 8443 survive a session start and close byte-identical', async t => {
  const rule = (port, funnel) => ({ TCP: { [port]: { HTTPS: true } }, Web: { [`${dnsName}:${port}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${9000 + port % 1000}` } } } },
    AllowFunnel: funnel ? { [`${dnsName}:${port}`]: true } : {} });
  const config = merge(rule(443, true), rule(9443, true), rule(8443, false));
  const w = await providerWorld(t, 'tailscale-funnel', { tailscale: { config } });
  const before = structuredClone((await w.fake.read()).config);
  const route = await w.expose(await w.approvedRequest());
  assert.equal(route.published, origin(10000));
  assert.equal((await w.host.close(w.api, route.handle)).cleanup.state, 'confirmed');
  const after = await w.fake.read();
  assert.deepEqual(after.config, before);
  assert.deepEqual((await writes(w)).map(call => call.slice(0, 4)), [['funnel', '--yes', '--https=10000', '--set-path=/']], 'one narrow funnel call; no reset, off or other port');
});

test('red: when another app\'s foreground Funnel takes 443 just before ours starts, the session starts on 8443, cleanup of the refused attempt is confirmed and the other app keeps 443', async t => {
  let fake = null, raced = false;
  const other = { TCP: { 443: { HTTPS: true } }, Web: { [`${dnsName}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9443' } } } }, AllowFunnel: { [`${dnsName}:443`]: true } };
  // Another program's own `tailscale funnel` watcher wins 443: a foreground session this route never owned.
  const before = async (effect, input) => {
    if (raced || effect.kind !== 'spawn' || effect.operation !== 'run' || !input.longRunning || !input.args.includes('--https=443')) return;
    raced = true;
    await fake.update(state => { state.foreground['other-app'] = { config: structuredClone(other) }; });
  };
  const w = await providerWorld(t, 'tailscale-funnel', { before });
  fake = w.fake;
  const route = await w.expose(await w.approvedRequest());
  assert.ok(raced, 'the race was staged at the 443 spawn');
  assert.equal(route.published, origin(8443));
  assert.deepEqual(await w.fake.funnelPorts(), [443, 8443], '443 was tried once, then 8443');
  assert.equal(w.ownedNow(), 1);
  assert.equal((await w.host.close(w.api, route.handle)).cleanup.state, 'confirmed');
  assert.deepEqual((await w.fake.read()).foreground['other-app'].config, other, 'the other app keeps its foreground 443 untouched');
});

for (const [allowed, expected] of [[[8443], 8443], [[443], 443], [[10000], 10000]]) {
  test(`red: a node whose Funnel policy allows only port ${allowed} starts on that port`, async t => {
    const w = await providerWorld(t, 'tailscale-funnel');
    await w.fake.update(state => {
      const caps = state.status.Self.CapMap;
      for (const key of Object.keys(caps)) if (key.includes('funnel-ports')) delete caps[key];
      caps[`https://tailscale.com/cap/funnel-ports?ports=${allowed.join(',')}`] = null;
    });
    const route = await w.expose(await w.approvedRequest());
    assert.equal(route.published, origin(expected));
    assert.deepEqual(await w.fake.funnelPorts(), [expected], 'no port the policy does not allow is ever asked for');
    assert.equal((await w.host.close(w.api, route.handle)).cleanup.state, 'confirmed');
  });
}

test('a node whose Funnel policy allows none of 443, 8443 and 10000 never starts a Funnel', async t => {
  const w = await providerWorld(t, 'tailscale-funnel');
  await w.fake.update(state => {
    const caps = state.status.Self.CapMap;
    for (const key of Object.keys(caps)) if (key.includes('funnel-ports')) delete caps[key];
    caps['https://tailscale.com/cap/funnel-ports?ports=9000'] = null;
  });
  await assert.rejects(async () => w.expose(await w.approvedRequest()));
  assert.deepEqual(await w.fake.funnelPorts(), [], 'no Funnel is ever asked for');
});

test('red: when another listener takes 443 after the port was chosen and before the Funnel starts, the session starts on 8443 and does not fail', async t => {
  let fake = null, raced = false;
  // Cut the world at the exact moment the Funnel watcher is spawned for 443: another app's rule lands on 443 first, so tailscaled refuses the listener.
  const before = async (effect, input) => {
    if (raced || effect.kind !== 'spawn' || effect.operation !== 'run' || !input.longRunning || !input.args.includes('--https=443')) return;
    raced = true;
    await fake.update(state => { Object.assign(state.config, merge(state.config, persistentRule(443))); });
  };
  const w = await providerWorld(t, 'tailscale-funnel', { before });
  fake = w.fake;
  const route = await w.expose(await w.approvedRequest());
  assert.ok(raced, 'the race was staged at the 443 spawn');
  assert.equal(route.published, origin(8443));
  assert.deepEqual(await w.fake.funnelPorts(), [443, 8443], '443 was tried once, then 8443');
  assert.equal(route.properties.address.portInAddress, true);
  assert.equal(route.properties.address.portNote, PORT_NOTE);
  assert.equal(w.ownedNow(), 1);
  const after = await w.fake.read();
  assert.ok(after.config.TCP['443'], 'the other app keeps 443');
  assert.equal((await w.host.close(w.api, route.handle)).cleanup.state, 'confirmed');
  assert.ok((await w.fake.read()).config.TCP['443'], 'closing the session leaves the other app on 443');
});
