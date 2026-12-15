import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createEmbeddingServices } from '../../packages/gozar-node/embedding-services.mjs';

test('explicit adoption verifies earlier setup in its exact home and owner context', async t => {
  const home = await mkdtemp(join(homedir(), '.tmp', 'gozar-adopt-context-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fromRegistryId = 'registry-v1:' + 'c'.repeat(64);
  const request = { home, owner: 'adoption-owner', providerId: 'localhost-run', operationId: 'earlier-setup' };
  const earlier = createEmbeddingServices({ registryId: fromRegistryId });
  const configuration = await earlier.readConfiguration(request);
  await earlier.setupTransaction(request, async storage => storage.reserve({
    scopeId: configuration.scopeId, draftId: null, configurationRevision: configuration.revision,
    revision: 1, cancelled: false, management: {}, resources: [], offerKey: null,
  }));
  const observed = [];
  const current = createEmbeddingServices({
    registryId: 'registry-v1:' + 'd'.repeat(64),
    lineage: { id: 'adoption-context-fixture', replaces: [fromRegistryId] },
    currentInputKinds: async () => ({}),
    observeEarlierSetupOperation: async context => {
      observed.push(context);
      return context.home === home && context.owner === request.owner
        ? { state: 'complete', nextAction: null } : null;
    },
  });
  const adopted = await current.adoptConfiguration({ ...request, fromRegistryId });
  assert.notEqual(adopted.scopeId, configuration.scopeId);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].home, home);
  assert.equal(observed[0].owner, request.owner);
  assert.equal(observed[0].providerId, request.providerId);
  assert.equal(observed[0].registryId, fromRegistryId);
  assert.deepEqual(await current.adoptConfiguration({ ...request, fromRegistryId }), adopted);
  assert.equal(observed.length, 1, 'adoption replay does not observe the retired setup again');
});
