// An owner-run address is kept running by its owner, not by Gozar, so it cannot end with the app: `expose` refuses
// `ownerLease: true` for it with invalid_input before the approval is spent or anything is recorded. Real registered
// adapters, fake probes and the service tests' verification stand-in (`exit 0`): no network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRouteApi } from '../../packages/gozar-node/route-api.mjs';
import { loadAdapters } from '../../packages/gozar-node/adapter-runtime.mjs';
import { addService, statusServices } from '../../packages/gozar-node/service.mjs';
import { codeOf, query, scratch } from './route-schema-check.mjs';

const adapters = await loadAdapters();
const ownerId = adapters.find(adapter => adapter.definition.ownership === 'external-owned').id;
const readContext = { now: () => 0, configuration: async () => null, probe: async () => ({ ok: true }), verifyChallenge: async () => ({ status: 'verified', checkedAt: null }) };
const ORIGIN = 'https://owner.example.test';
const requirements = { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'stable', setup: 'none', protocols: [] };
const routeApproval = c => ({ kind: 'route', candidateToken: c.candidateToken, disclosureRevision: c.disclosure.revision, consentFactsDigest: c.consentFactsDigest });

for (const operationId of [undefined, 'op-owner-lease']) {
  test(`expose refuses ownerLease for an owner-run address before the approval is spent${operationId ? ' (with an operation id)' : ''}`, async t => {
    let services = 0;
    const api = createRouteApi({ adapters, platform: 'linux', readContext,
      service: { addService: input => { services++; return addService({ ...input, verifyCmd: 'exit 0' }); } } });
    const q = query({ home: await scratch(t), usage: { kind: 'session', lifetimeMs: 600_000 }, requirements, providerId: ownerId, origin: ORIGIN,
      ...(operationId ? { operationId } : {}) });
    const { candidates: [own] } = await api.catalogRoutes(q);
    assert.equal(own.eligible, true, JSON.stringify(own.unmet));
    const request = { ...q, wait: 'verified', approval: routeApproval(own) };
    const refused = await api.expose({ ...request, ownerLease: true }).then(() => null, error => error);
    assert.equal(refused?.code, 'invalid_input');
    assert.match(refused.message, /owner lease/);
    assert.equal(services, 0, 'no owner-run route was recorded');
    assert.deepEqual((await statusServices({ home: q.home })).routes, []);
    // The approval was not spent, and no operation was recorded under its id: the same request without the lease opens the route.
    const view = await api.expose({ ...request, ownerLease: false });
    assert.equal(view.handle.kind, 'external');
    assert.equal(view.origin, ORIGIN);
    assert.equal(services, 1);
    if (operationId) assert.deepEqual((await api.expose(request)).handle, view.handle, 'the operation replays its one route');
    else assert.equal(await codeOf(api.expose(request)), 'consent_unknown', 'the approval is single use once spent');
    assert.equal(services, 1);
  });
}
