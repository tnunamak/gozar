import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('failed stream startup preserves the exact cleanup receipt if proof close fails', async t => {
  // Allow the exact file selector to run on its own without a global Node flag.
  if (typeof t.mock.module !== 'function') {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    try {
      const result = execFileSync(process.execPath, [
        '--experimental-test-module-mocks', '--test', '--test-reporter=tap', fileURLToPath(import.meta.url),
      ], { encoding: 'utf8', env, timeout: 60_000 });
      assert.match(result, /^# pass 1$/m);
    } catch (error) {
      if (error.stdout) assert.fail(error.stdout);
      throw error;
    }
    return;
  }
  const cleanupReceipt = { identity: { runtimeId: 'inert-runtime' } };
  const startupError = Object.assign(new Error('synthetic startup failure'), { cleanupReceipt });
  const open = t.mock.fn(async () => { throw startupError; });
  const close = t.mock.fn(async () => { throw new Error('synthetic proof-close failure'); });
  const root = new URL('../../', import.meta.url);
  const mock = (relative, namedExports) => t.mock.module(new URL(relative, root), { namedExports });
  mock('adapters/providers/_shared/sdk-lifecycle.mjs', { createListenerLifecycle: () => ({ open }) });
  mock('adapters/providers/_shared/listener-effects.mjs', { listenerSdk: async () => ({}) });
  mock('packages/gozar-node/adapter-runtime.mjs', {
    recipeAdapter: ({ definition, extend }) => extend({
      definition,
      platformOf: ctx => ctx.platform,
      unsupported: purpose => new Error('unexpected unsupported: ' + purpose),
    }),
    setupCopyFor: () => ({}),
    actionDigest: () => 'digest',
    effectError: (code, message) => Object.assign(new Error(message), { code }),
  });
  mock('adapters/providers/_shared/stream-proof.mjs', {
    hasProofCertificateTool: () => true,
    prepareStreamProof: async () => ({ target: 'tcp://127.0.0.1:10102', close }),
    streamAddress: url => ({ origin: url }),
  });
  const { createNgrokStreamAdapter } = await import('../../adapters/providers/_shared/ngrok-stream.mjs');
  const adapter = createNgrokStreamAdapter({ id: 'fixture-stream', capabilities: { transport: 'tcp' }, disclosure: {} });
  const request = { target: 'tcp://127.0.0.1:10101', origin: null };
  const attempt = { signal: new AbortController().signal, deadlineMs: 1000 };
  const ctx = { configuration: async () => ({ auth: 'inert-fixture' }) };
  const proof = await adapter.prepareProof(ctx, request, attempt);
  const plan = {
    effects: [{ kind: 'sdk-stream-listener', target: proof.target, origin: null }],
    readback: { kind: 'attached', target: request.target },
  };
  await assert.rejects(adapter.create(ctx, plan), error => {
    assert.strictEqual(error, startupError);
    assert.strictEqual(error.cleanupReceipt, cleanupReceipt);
    return true;
  });
  assert.equal(open.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});
