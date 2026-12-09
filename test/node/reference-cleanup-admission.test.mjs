// Cleanup admission of a private configuration-reference cleanup record (packages/gozar-node/route-operations.mjs):
// a record whose recorded configuration release was done needs no admission, but only once the address removal was recorded.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cleanupReferenceRecord, prepareCleanupReference } from '../../packages/gozar-node/route-operations.mjs';

async function scratch(t) {
  await mkdir(join(homedir(), '.tmp'), { recursive: true });
  const home = await realpath(await mkdtemp(join(homedir(), '.tmp', 'gozar-admission-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('a cleanup record whose address removal is not recorded is admitted only by its own registry, whatever it says about the configuration release', async t => {
  const home = await scratch(t);
  const handle = { kind: 'session', id: 'fixture-session', generation: 1 };
  const scope = { home, owner: 'fixture-owner', providerId: 'fixture-provider', registryId: 'registry-v1:recorded', handle };
  await prepareCleanupReference(scope);
  const dir = join(home, 'reference-cleanup');
  const [name] = (await readdir(dir)).filter(entry => entry.endsWith('.json'));
  const record = JSON.parse(await readFile(join(dir, name), 'utf8'));
  await writeFile(join(dir, name), JSON.stringify({ ...record, metadataReleased: true }));
  const other = { registryId: 'registry-v1:other', lineage: null };
  await assert.rejects(cleanupReferenceRecord({ home, handle }, other), error => error.code === 'cleanup_debt');
  assert.equal((await cleanupReferenceRecord({ home, handle }, { registryId: scope.registryId })).phase, 'prepared', 'its own registry still reads it');
});

test('the configuration custodian holds a route use registered by an earlier registry of its lineage, as its release would drop it', async t => {
  const { createEmbeddingServices } = await import('../../packages/gozar-node/embedding-services.mjs');
  const home = await scratch(t);
  const earlier = `registry-v1:${'a'.repeat(64)}`, current = `registry-v1:${'b'.repeat(64)}`;
  const use = { home, owner: 'fixture-owner', providerId: 'fixture-provider', handle: { kind: 'session', id: 'fixture-session', generation: 1 } };
  // The earlier registry, with no lineage, stored its configuration and the route's use under its own scope.
  const before = createEmbeddingServices({ registryId: earlier });
  const { revision } = await before.readConfiguration(use);
  await before.registerConfigurationUse({ ...use, revision });
  const lineage = { id: 'fixture-lineage', replaces: [earlier] };
  const next = createEmbeddingServices({ registryId: current, lineage });
  assert.equal(await next.holdsConfigurationUse(use), true, 'the not yet migrated earlier record holds the use');
  assert.equal(await next.holdsConfigurationUse({ ...use, handle: { ...use.handle, generation: 2 } }), false, 'only the exact handle');
  assert.equal(await next.holdsConfigurationUse({ ...use, owner: 'another-owner' }), false, 'only the exact owner');
  assert.equal(await next.holdsConfigurationUse({ ...use, providerId: 'another-provider' }), false, 'only the exact provider');
  assert.equal(await createEmbeddingServices({ registryId: current, lineage: { id: 'other-lineage', replaces: [] } }).holdsConfigurationUse(use), false,
    'another lineage holds nothing');
  await next.releaseConfigurationUse(use);
  assert.equal(await next.holdsConfigurationUse(use), false, 'released');
});
