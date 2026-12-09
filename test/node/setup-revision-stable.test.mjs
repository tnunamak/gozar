// A way with no saved configuration: reading its setup state does not move the revision an answer is checked against,
// and a real change still refuses an answer made before it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createRouteApi, fakeRegistry, fakeReadContext } from '@tnunamak/gozar/testing';
import { scratch, query } from './route-schema-check.mjs';

const disclosure = { revision: 'test', text: 'Test setup', links: [] };
const actions = [{ id: 'auth', kind: 'provide-secret', label: 'Credential', digest: 'auth', disclosure },
  { id: 'domain', kind: 'provide-value', label: 'Domain', valueFormat: 'domain', digest: 'domain', disclosure }];

async function world(t) {
  const home = await scratch(t);
  const registry = await fakeRegistry({ id: 'stable-revision', kinds: ['session'], reach: 'internet', dir: join(home, 'registry'), setupActions: actions });
  t.after(registry.cleanup);
  const api = createRouteApi({ manifest: registry.manifest, root: registry.root, readContext: fakeReadContext({ home }), profileHome: join(home, 'profile') });
  const q = query({ home, usage: { kind: 'session', lifetimeMs: 60000 } });
  const read = async () => (await api.catalogRoutes(q)).candidates[0];
  const approval = action => ({ kind: 'setup', digest: action.digest, disclosureRevision: action.disclosure.revision, consentFactsDigest: action.consent.consentFactsDigest });
  return { home, api, q, read, approval };
}

test('a secret step answered with the revision from the first of two reads of an unsaved way is taken', async t => {
  const { home, api, q, read, approval } = await world(t);
  const first = await read();
  const second = await read();
  assert.equal(second.configuration.revision, first.configuration.revision, 'reading changes nothing');
  const { configuration } = first;
  const stored = await api.storeSecret({ home, owner: q.owner, providerId: first.providerId, inputId: 'auth', scopeId: configuration.scopeId,
    expectedConfigurationRevision: configuration.revision, bytes: new TextEncoder().encode('private-test-value') });
  const action = configuration.actions.find(a => a.id === 'auth');
  const done = await api.runSetupAction({ home, owner: q.owner, providerId: first.providerId, expectedConfigurationRevision: configuration.revision,
    actionId: 'auth', secretHandle: stored.handle, approval: approval(action) });
  assert.equal(done.state, 'complete');
});

test('an answer made before a real change of the configuration is still refused as stale', async t => {
  const { home, api, q, read, approval } = await world(t);
  const before = await read();
  const domain = before.configuration.actions.find(a => a.id === 'domain');
  await api.runSetupAction({ home, owner: q.owner, providerId: before.providerId, expectedConfigurationRevision: before.configuration.revision,
    actionId: 'domain', value: 'example.invalid', approval: approval(domain) });
  const after = await read();
  assert.notEqual(after.configuration.revision, before.configuration.revision);
  await assert.rejects(api.runSetupAction({ home, owner: q.owner, providerId: before.providerId, expectedConfigurationRevision: before.configuration.revision,
    actionId: 'domain', value: 'other.invalid', approval: approval(domain) }), error => error.code === 'configuration_stale');
});
