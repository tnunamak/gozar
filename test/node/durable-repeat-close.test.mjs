import assert from 'node:assert/strict';
import test from 'node:test';
import { query } from './route-schema-check.mjs';
import { world } from './tailscale-world.mjs';

test('two requests for one private address, then two closes, both confirm the same removal', async t => {
  const { home, port, daemon, gozar } = await world(t, { state: 'Running', caps: ['https'], https: true });
  const request = query({ home, target: `127.0.0.1:${port}`, providerId: 'tailscale-private',
    usage: { kind: 'durable', routeId: 'shared' },
    requirements: { ...query().requirements, reach: 'tailnet', address: 'stable', setup: 'allow' } });
  const ensure = async operationId => {
    const [candidate] = (await gozar.catalogRoutes(request)).candidates;
    return gozar.ensureRoute({ ...request, operationId, approval: { kind: 'route',
      candidateToken: candidate.candidateToken, disclosureRevision: candidate.disclosure.revision,
      consentFactsDigest: candidate.consentFactsDigest } });
  };
  const first = await ensure('first'), second = await ensure('next-start');
  assert.equal(first.state, 'usable');
  assert.equal(second.state, 'usable');
  assert.deepEqual(second.handle, first.handle);
  assert.equal(daemon.writes(), 1);
  const close = handle => gozar.closeRoute({ home, owner: request.owner, handle, mode: 'remove' });
  assert.equal((await close(first.handle)).cleanup.state, 'confirmed');
  assert.deepEqual(daemon.config, {});
  assert.equal((await close(second.handle)).cleanup.state, 'confirmed');
  assert.equal(daemon.writes(), 2);
});
