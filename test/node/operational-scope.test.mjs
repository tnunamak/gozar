// Regression cover for later changes: a retained route keeps its approval when a registry revision changes only words, and asks again for an operational change.
// This copies the current checkout and edits it. It does not install an older release or reopen a route saved by one.
// Each registry here is a real copy of the built-in adapters with its real registry identity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAdapters } from '../../packages/gozar-node/adapter-runtime.mjs';
import { registryIdentity } from '../../packages/gozar-node/registry-identity.mjs';
import { completeProperties } from '../../packages/gozar-node/route-view.mjs';
import { routeConsentReview } from '../../packages/gozar-node/consent-facts.mjs';
import { consentDisclosureRevision } from '../../packages/gozar-node/adopt-disclosure.mjs';
import { operationalScopeOf } from '../../packages/gozar-node/operational-scope.mjs';
import { currentRouteReview } from '../../packages/gozar-node/route-consent.mjs';
import { createEmbeddingServices } from '../../packages/gozar-node/embedding-services.mjs';
import { bundledLineage } from '../../packages/gozar-node/registry-lineage.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));

// A registry revision: the built-in adapters copied under a scratch directory (its `packages` is the repo's), edited, then loaded for real.
async function revision(t, edit = async () => {}) {
  const root = await mkdtemp(join(tmpdir(), 'registry-revision-'));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(join(repo, 'adapters'), join(root, 'adapters'), { recursive: true });
  await symlink(join(repo, 'packages'), join(root, 'packages'));
  await symlink(join(repo, 'runtime'), join(root, 'runtime'));
  await edit(join(root, 'adapters'));
  const manifest = join(root, 'adapters', 'manifest.json');
  return { root, adapters: await loadAdapters({ manifest }), registryId: await registryIdentity({ manifest, root: join(root, 'adapters') }) };
}

const edit = async (file, change) => writeFile(file, change(await readFile(file, 'utf8')));
const editJson = (file, change) => edit(file, text => { const data = JSON.parse(text); change(data); return JSON.stringify(data, null, 2) + '\n'; });

// What a retained route compares: the digest the review computes now against the one recorded when the person approved it.
const digests = ({ adapters, registryId }) => {
  const out = {};
  for (const adapter of adapters) for (const kind of adapter.definition.supportedKinds) {
    const properties = completeProperties(adapter.definition.capabilities, adapter.definition, kind);
    const facts = adapter.definition.facts ?? [];
    const disclosure = { ...adapter.definition.disclosure, revision: consentDisclosureRevision(adapter.definition) };
    out[adapter.id + '/' + kind] = routeConsentReview({ registryId, adapter, providerId: adapter.id, usage: { kind }, configuration: { revision: 'r1', scopeId: 'scope' },
      target: 'http://127.0.0.1:3000', origin: null, ownership: 'gozar-owned', properties, disclosure, facts }).consentFactsDigest;
  }
  return out;
};
const differing = (a, b) => Object.keys(a).filter(key => a[key] !== b[key]).map(key => key.split('/')[0]).filter((id, at, all) => all.indexOf(id) === at);

test('a registry revision that changes only words keeps every retained route approved', async t => {
  const before = await revision(t);
  const after = await revision(t, async adapters => {
    // A fact label, the person words, the setup words and a sentence inside a provider module: all words, none operational.
    await editJson(join(adapters, 'providers/lan/definition.json'), data => {
      data.adapter.person.address = 'Reworded: ' + data.adapter.person.address;
      data.adapter.person.confirm.body = 'Reworded: ' + data.adapter.person.confirm.body;
      data.adapter.setupCopy['lan-setup'].person.title = 'Reworded: ' + data.adapter.setupCopy['lan-setup'].person.title;
      for (const fact of data.adapter.facts ?? []) fact.label = 'Reworded: ' + fact.label;
    });
    await edit(join(adapters, 'providers/lan/index.mjs'), text => text.replace("'Choose a local network interface'", "'Pick a local network interface'"));
    await editJson(join(adapters, 'providers/tailscale-funnel/definition.json'), data => { data.adapter.person.readers = 'Reworded'; data.adapter.needs = 'Reworded. ' + data.adapter.needs; });
  });
  assert.notEqual(after.registryId, before.registryId, 'the full registry identity moved');
  assert.deepEqual(differing(digests(before), digests(after)), []);
  // The same through the review a kept route runs.
  const home = await mkdtemp(join(tmpdir(), 'retained-route-'));
  await chmod(home, 0o700);
  t.after(() => rm(home, { recursive: true, force: true }));
  const request = { home, usage: { kind: 'durable' }, target: 'http://127.0.0.1:3000', origin: 'https://app.example.test', intent: 'start', requirements: { protocols: [] } };
  const review = async ({ adapters, registryId }) => (await currentRouteReview(request, adapters.find(item => item.id === 'own-address'),
    { registryId, embeddingServices: createEmbeddingServices({ registryId, lineage: bundledLineage() }), readContext: { configuration: async () => null }, platform: 'linux' })).review;
  const approved = await review(before), current = await review(after);
  assert.equal(current.canonicalInput.scope.registryId === approved.canonicalInput.scope.registryId, false);
  assert.equal(current.canonicalInput.scope.operationalScope, approved.canonicalInput.scope.operationalScope);
  assert.deepEqual(current.canonicalInput.scope, { ...approved.canonicalInput.scope, registryId: current.canonicalInput.scope.registryId });
  assert.equal(current.consentFactsDigest, approved.consentFactsDigest);
});

test('an operational change asks again, and only for the provider that changed', async t => {
  const before = await digests(await revision(t));
  const cases = [
    ['a declared port', 'lan', async adapters => editJson(join(adapters, 'providers/lan/definition.json'), data => { data.adapter.capabilities.address.ports = [49152]; })],
    ['what a provider publishes', 'tunnl-gg', async adapters => editJson(join(adapters, 'providers/tunnl-gg/definition.json'), data => { data.adapter.disclosure.text += ' It also publishes more.'; })],
    ['a fact value', 'tailscale-private', async adapters => editJson(join(adapters, 'providers/tailscale-private/definition.json'), data => {
      const fact = data.adapter.facts.find(item => item.affectsConsent); fact.value = typeof fact.value === 'string' ? fact.value + ' changed' : !fact.value; fact.known = true; })],
    ['the plan the provider runs', 'localhost-run', async adapters => editJson(join(adapters, 'localhost-run.definition.json'), data => { data.definition.changedPlan = true; })],
    ['a module change its author marks operational', 'own-address', async adapters => {
      await edit(join(adapters, 'providers/own-address/index.mjs'), text => text + '\n// changes what the provider does\n');
      await editJson(join(adapters, 'providers/own-address/definition.json'), data => { data.adapter.operationalRevision = 2; });
    }],
  ];
  for (const [what, provider, change] of cases) {
    const after = await revision(t, change);
    assert.deepEqual(differing(before, digests(after)), [provider], what);
  }
});

test('an adapter that declares no operational revision stays bound to the full registry identity', async t => {
  const { adapters, registryId } = await revision(t);
  const adapter = { ...adapters[0], definition: { ...adapters[0].definition } };
  delete adapter.definition.operationalRevision;
  assert.equal(operationalScopeOf(adapter, registryId), registryId);
  assert.match(operationalScopeOf(adapters[0], registryId), /^operational-v1:[0-9a-f]{64}$/);
});
