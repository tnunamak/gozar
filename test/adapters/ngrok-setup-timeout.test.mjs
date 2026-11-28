import test from 'node:test';
import assert from 'node:assert/strict';
import { ngrokSetup } from '../../adapters/providers/ngrok-https-edge/setup.mjs';

test('inventory observation stops locally when the host dispatch is still pending at timeout', async t => {
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  let enterDispatch, releaseDispatch, watchdog, dispatchEnvelope;
  const entered = new Promise(resolve => { enterDispatch = resolve; });
  const pending = new Promise(resolve => { releaseDispatch = resolve; });
  const unexpectedNative = t.mock.fn(() => { throw new Error('unexpected native request'); });
  const setup = ngrokSetup({
    definition: { disclosure: { revision: 'fixture' } },
    authAction: { id: 'auth', kind: 'provide-secret' },
    domainAction: { id: 'reserved-domain', kind: 'provide-value' },
    sdkAvailable: async () => true,
    fetchManagement: unexpectedNative,
  });
  const deadlines = Symbol('watchdog');
  const watchdogResult = new Promise(resolve => {
    watchdog = setTimeout(() => resolve(deadlines), 500);
  });
  try {
    const result = setup.observeSetup({
      now: () => 0,
      platform: 'linux',
      hasManagementSecret: () => true,
      configurationPresence: async () => ({
        values: { 'ngrok-domain-source': 'inventory' },
        credentials: { auth: { known: true, value: true } },
      }),
      withManagementSecret: (_, invoke) => invoke(new TextEncoder().encode('inert-test-key')),
      dispatchEffect: envelope => {
        dispatchEnvelope = envelope;
        enterDispatch(true);
        return pending;
      },
    }, { id: 'fixture', lastActionId: 'ngrok-setup', cancelled: false });
    assert.equal(await Promise.race([entered, watchdogResult]), true, 'inventory effect was entered');
    assert.equal(timeout.mock.callCount(), 1);
    assert.deepEqual(timeout.mock.calls[0].arguments, [5000]);
    assert.equal(Object.hasOwn(dispatchEnvelope.input, 'signal'), false);
    controller.abort(new DOMException('fixture timeout', 'TimeoutError'));

    const observation = await Promise.race([result, watchdogResult]);
    assert.notEqual(observation, deadlines, 'host effect still pending; caller must finish independently');
    assert.equal(observation.state, 'blocked');
    assert.equal(observation.nextAction.id, 'ngrok-management-key');
    assert.match(observation.evidence.summary, /did not return a complete domain inventory/);
    assert.equal(unexpectedNative.mock.callCount(), 0);
  } finally {
    clearTimeout(watchdog);
    releaseDispatch({ status: 503 });
  }
});
