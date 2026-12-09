// The two facts an app shows beside a way and never derives itself: whether its address carries a port number (with Gozar's note),
// and whether the account the way needs is free. Unit rules first, then the provider inventory an app reads before any route exists.
import assert from 'node:assert/strict';
import test from 'node:test';
import { PORT_NOTE, accountFreeOf, addressFacts, portInAddress } from '../../packages/gozar-node/address-facts.mjs';
import { loadAdapters, providerPresentation } from '../../packages/gozar-node/adapter-runtime.mjs';

const known = value => ({ known: true, value });
const unknown = reason => ({ known: false, reason });

test('an origin answers for itself: only a port other than 443 counts', () => {
  assert.equal(portInAddress('https://device.example.ts.net', { ports: [443, 8443] }), false);
  assert.equal(portInAddress('https://device.example.ts.net:8443', { ports: [443, 8443] }), true);
  assert.equal(portInAddress('http://192.0.2.10:49152', null), true);
  assert.equal(portInAddress('tcp://0.tcp.example:443', null), true, 'a raw address needs its port, even 443');
  assert.equal(portInAddress('http://192.0.2.10:443', null), true);
  assert.equal(portInAddress('https://device.example.ts.net:443', null), false);
});

test('before an origin exists, the ports the way may use answer, then the definition, else nothing is claimed', () => {
  assert.equal(portInAddress(null, { ports: [8443, 10000] }), true);
  assert.equal(portInAddress(null, { ports: [443] }), false);
  assert.equal(portInAddress(null, { ports: [443, 8443, 10000] }), null, 'chosen as the route starts');
  assert.equal(portInAddress(null, { ports: null, portInAddress: false }), false);
  assert.equal(portInAddress(null, { ports: null }), null);
});

test('the note travels with an address that has or may have a port, word for word, and never with one that has none', () => {
  assert.equal(PORT_NOTE, 'Some assistants do not accept an address with a port number.');
  assert.deepEqual(addressFacts({ ports: [443, 8443] }, 'https://a.example:8443'), { ports: [443, 8443], portInAddress: true, portNote: PORT_NOTE });
  assert.deepEqual(addressFacts({ ports: [443, 8443] }), { ports: [443, 8443], portInAddress: null, portNote: PORT_NOTE });
  assert.deepEqual(addressFacts({ ports: [443, 8443] }, 'https://a.example'), { ports: [443, 8443], portInAddress: false, portNote: null });
});

test('an account is free only when the way needs one and its cost is declared free', () => {
  assert.equal(accountFreeOf({ needsAccount: true, cost: { kind: 'free' } }), true);
  assert.equal(accountFreeOf({ needsAccount: true, cost: { kind: 'paid' } }), false);
  assert.equal(accountFreeOf({ needsAccount: true, cost: { kind: 'unknown' } }), null);
  assert.equal(accountFreeOf({ needsAccount: false, cost: { kind: 'free' } }), null, 'no account, nothing to call free');
});

test('the provider inventory carries the facts as the installed definitions declare them', async () => {
  const rows = Object.fromEntries((await loadAdapters()).map(adapter => [adapter.id, providerPresentation(adapter, adapter.definition.capabilities)]));
  const pick = ({ accountFree, portInAddress: port, portNote, needsAccount, addressStability }) => ({ accountFree, portInAddress: port, portNote, needsAccount, addressStability });
  assert.deepEqual(pick(rows['tailscale-funnel']), { accountFree: known(true), portInAddress: unknown('decided-at-start'), portNote: PORT_NOTE,
    needsAccount: known(true), addressStability: known('stable') });
  assert.deepEqual(pick(rows['localhost-run']), { accountFree: unknown('no-account'), portInAddress: known(false), portNote: null,
    needsAccount: known(false), addressStability: known('ephemeral') });
  assert.deepEqual(pick(rows['tunnl-gg']), { accountFree: known(true), portInAddress: known(false), portNote: null,
    needsAccount: known(true), addressStability: known('stable') });
  assert.deepEqual(pick(rows['ngrok-https-edge']).accountFree, unknown('not-declared'), 'ngrok does not settle its cost');
  assert.deepEqual(pick(rows.lan).portInAddress, known(true));
  assert.equal(pick(rows.lan).portNote, PORT_NOTE);
  assert.deepEqual(pick(rows['own-address']).portInAddress, unknown('not-declared'));
});

test('the Funnel plan chooses only a port the node policy allows, and checks that one chosen port again before it starts', async () => {
  const funnel = (await loadAdapters()).find(adapter => adapter.id === 'tailscale-funnel').operationalDefinition;
  const steps = Object.fromEntries(funnel.recipes.create.before.map(step => [step.id, step]));
  const policy = { type: 'capability-ports', pointer: '/Self/CapMap', prefix: 'https://tailscale.com/cap/funnel-ports?ports=' };
  assert.deepEqual(steps.status.captures.funnelPorts, policy);
  assert.deepEqual(steps.permission.captures.permittedPorts, policy);
  assert.deepEqual(funnel.bindings.port.permitted, { source: 'status', pointer: '/funnelPorts' });
  assert.ok(funnel.recipes.create.requires.some(rule => rule.op === 'port-in-set' && rule.source === 'permission' && rule.port === '{port}'));
  assert.ok(!JSON.stringify(funnel.recipes.create.before).includes('funnel-ports?ports=443'), 'no fixed all-ports policy key is required');
  assert.deepEqual(funnel.bindings.port.candidates, [443, 8443, 10000], '443 first, then the ports used before');
});
