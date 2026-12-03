import assert from 'node:assert/strict';
import test from 'node:test';
import { detectAdapter } from '../../packages/gozar-node/route-catalog.mjs';

test('preserves an adapter state when it handles a failed observation', async () => {
  const adapter = {
    id: 'example',
    detect: async context => {
      try { await context.probe(); } catch {}
      return { state: 'action-required', facts: { setupNeeded: true } };
    },
  };
  const detection = await detectAdapter(adapter, {
    probe: async () => { const error = new Error('missing'); error.code = 'ENOENT'; throw error; },
  }, 'linux');

  assert.equal(detection.state, 'action-required');
  assert.deepEqual(detection.facts, { setupNeeded: true });
  assert.equal(detection.failure.reason, 'software_missing');
});
