import test from 'node:test';
import assert from 'node:assert/strict';
import { ngrokSetup } from '../../adapters/providers/ngrok-https-edge/setup.mjs';

for (const { status, chunkBytes, expected } of [
  { status: 200, chunkBytes: 262145, expected: /did not return a complete domain inventory/ },
  { status: 403, chunkBytes: 0, expected: /refused domain inventory/ },
]) test(`inventory status ${status} is classified without waiting on stream cancellation`, async () => {
  const cancel = Promise.withResolvers();
  let calls = 0, timer, requestedSignal;
  const body = new ReadableStream({
    start(controller) { if (chunkBytes) controller.enqueue(new Uint8Array(chunkBytes)); },
    cancel() { calls++; return cancel.promise; },
  });
  const setup = ngrokSetup({
    definition: { disclosure: { revision: 'fixture' } },
    authAction: { id: 'fixture-auth' }, domainAction: { id: 'fixture-domain' },
    sdkAvailable: async () => true,
    fetchManagement: async (_url, { signal }) => {
      requestedSignal = signal;
      return new Response(body, { status });
    },
  });
  const result = setup.observeSetup({
    platform: 'linux', now: () => 0,
    configurationPresence: async () => ({ values: { 'ngrok-domain-source': 'inventory' },
      credentials: { auth: { known: true, value: true } } }),
    withManagementSecret: async (_slot, use) => use(Buffer.from('synthetic-fixture-key')),
  }, { id: 'fixture-operation', lastActionId: 'ngrok-domain-source' });
  try {
    const watchdog = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('inventory waited for cancellation')), 500); });
    const outcome = await Promise.race([result, watchdog]);
    assert.equal(outcome.state, 'blocked');
    assert.match(outcome.evidence.summary, expected);
    assert.equal(calls, 1);
    assert.equal(requestedSignal.aborted, false, 'classification precedes the transport deadline');
    assert.equal(body.locked, false);
  } finally {
    clearTimeout(timer);
    cancel.resolve();
    await result;
  }
});
