import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { query } from './route-schema-check.mjs';
import { world } from './tailscale-world.mjs';

async function shared(t) {
  const { home, port, daemon, gozar } = await world(t, { state: 'Running', caps: ['https'], https: true });
  const request = query({ home, target: `127.0.0.1:${port}`, providerId: 'tailscale-private',
    usage: { kind: 'durable', routeId: 'shared' },
    requirements: { ...query().requirements, reach: 'tailnet', address: 'stable', setup: 'allow' } });
  const ensure = async (operationId, owner = request.owner) => {
    const start = { ...request, owner, operationId };
    const [candidate] = (await gozar.catalogRoutes(start)).candidates;
    const route = await gozar.ensureRoute({ ...start, approval: { kind: 'route',
      candidateToken: candidate.candidateToken, disclosureRevision: candidate.disclosure.revision,
      consentFactsDigest: candidate.consentFactsDigest } });
    assert.equal(route.state, 'usable');
    return route.handle;
  };
  const close = handle => gozar.closeRoute({ home, handle, mode: 'remove' });
  return { home, daemon, ensure, close, gozar, request };
}

for (const creator of ['first', undefined]) {
  test(`two requests for one private address, both closes confirm removal (creator ${creator})`, async t => {
    const { ensure, close, daemon } = await shared(t);
    const first = await ensure(creator), second = await ensure('next-start');
    assert.deepEqual(second, first);
    assert.equal(daemon.writes(), 1);
    assert.equal((await close(first)).cleanup.state, 'confirmed');
    assert.deepEqual(daemon.config, {});
    assert.equal((await close(second)).cleanup.state, 'confirmed');
    assert.equal(daemon.writes(), 2);
  });
}

for (const owner of [undefined, 'another-app']) {
  test(`replaying a close never removes a new address for ${owner ?? 'the same app'}`, async t => {
    const { ensure, close, daemon } = await shared(t);
    const old = await ensure('first');
    const second = await ensure('next-start');
    await close(old);
    const fresh = await ensure('replacement', owner);
    const standing = structuredClone(daemon.config);
    await assert.rejects(close(second), { code: 'route_conflict' });
    assert.deepEqual(daemon.config, standing);
    assert.ok(fresh.generation > old.generation);
    assert.equal((await close(fresh)).cleanup.state, 'confirmed');
  });
}

test('a crash before the operation journal gets the close receipt leaves an exact removal to retry', async t => {
  const { home, ensure, close, daemon } = await shared(t);
  const handle = await ensure('first');
  await ensure('next-start');
  const dir = join(home, 'operations');
  const files = (await readdir(dir)).filter(name => name.endsWith('.json')).map(name => join(dir, name));
  const saved = await Promise.all(files.map(path => readFile(path)));
  await close(handle);
  // Replay the cut after the engine discarded the record but before the facade wrote the journal.
  for (const [i, path] of files.entries()) await writeFile(path, saved[i]);
  assert.deepEqual(daemon.config, {});
  assert.equal((await close(handle)).cleanup.state, 'confirmed');
  assert.equal(daemon.writes(), 2);
});

test('an upgrade after an old close cannot give an old handle to a new address', async t => {
  const { home, ensure, close, daemon } = await shared(t);
  // Older versions kept the reservation lock anchor, but no generations or operation journals were required.
  const locks = join(home, 'routes', '.locks');
  await mkdir(locks, { recursive: true, mode: 0o700 });
  await writeFile(join(locks, 'reservation'), '', { mode: 0o600 });
  const fresh = await ensure('new');
  await assert.rejects(close({ ...fresh, generation: 1 }), { code: 'route_conflict' });
  assert.equal(daemon.writes(), 1);
  await close(fresh);
});

test('a refused request cannot close the first address later opened under that name', async t => {
  const { gozar, request, ensure, close, daemon } = await shared(t);
  const refused = await gozar.ensureRoute({ ...request, operationId: 'no-approval' }).catch(error => error);
  assert.equal(refused.code, 'consent_required');
  const fresh = await ensure('later', 'another-app');
  await assert.rejects(close(refused.route.handle), { code: 'route_conflict' });
  assert.equal(daemon.writes(), 1);
  await close(fresh);
});
