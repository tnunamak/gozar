import assert from 'node:assert/strict';
import test from 'node:test';
import lan from '../../adapters/providers/lan/index.mjs';

const address = '192.168.50.8';
const request = {
  target: '127.0.0.1:45670',
  usage: { kind: 'session' },
};
const ctx = {
  platform: 'linux',
  configuration: async () => ({ interface: address, firewall: address }),
  observeInterfaces: async () => ({ interfaces: { en0: [{ address, internal: false }] } }),
};

test('LAN planning reports a safe recheck when the interface inventory cannot be read', async () => {
  const marker = 'SYNTHETIC_INVENTORY_DETAIL';
  await assert.rejects(lan.plan({ ...ctx, observeInterfaces: async () => { throw new Error(marker); } }, request), error => {
    assert.equal(error.code, 'provider_unavailable');
    assert.match(error.message, /Recheck the Gozar interface list/);
    assert.doesNotMatch(error.stack, new RegExp(marker));
    return true;
  });
});

test('valid LAN choices can plan, and undeclared kinds do not read the inventory', async () => {
  assert.match((await lan.plan(ctx, request)).digest, /^[0-9a-f]{64}$/);
  let observations = 0;
  const guarded = { ...ctx, observeInterfaces: async () => { observations++; return ctx.observeInterfaces(); } };
  await assert.rejects(lan.plan(guarded, { ...request, usage: { kind: 'fixture-unsupported' } }), { code: 'unsupported' });
  assert.equal(observations, 0);
});

test('unreadable LAN settings still report setup_required before inventory', async () => {
  let observations = 0;
  await assert.rejects(lan.plan({ ...ctx,
    configuration: async () => { throw new Error('fixture settings unavailable'); },
    observeInterfaces: async () => { observations++; return ctx.observeInterfaces(); },
  }, request), { code: 'setup_required', message: /Saved LAN settings could not be read/ });
  assert.equal(observations, 0);
});
