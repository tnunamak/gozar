import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { query } from './route-schema-check.mjs';
import { world } from './tailscale-world.mjs';

async function shared(t, more = {}) {
  const { home, port, daemon, gozar } = await world(t, { state: 'Running', caps: ['https'], https: true, ...more });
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

async function paths(home) {
  const dir = join(home, 'routes');
  const name = (await readdir(dir)).find(name => name.endsWith('.json'));
  return { record: join(dir, name), retired: join(dir, name.replace(/\.json$/, '.generation')) };
}

for (const state of ['suspended', 'lost']) {
  test(`close checks a ${state} rule on every retry without taking it back`, async t => {
    const { home, gozar, ensure, close, daemon } = await shared(t);
    const handle = await ensure();
    const standing = structuredClone(daemon.config);
    await gozar.suspendRoute({ home, handle });
    const { record } = await paths(home);
    if (state === 'lost') await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record)), state }));
    daemon.config = structuredClone(standing);
    for (let n = 0; n < 2; n++) {
      const view = await close(handle);
      assert.equal(view.cleanup.state, 'unconfirmed');
      assert.match(view.cleanup.message, /rule.*still|still.*rule/i);
      assert.deepEqual(daemon.config, standing);
    }
    daemon.config = {};
    assert.equal((await close(handle)).cleanup.state, 'confirmed');
    assert.equal(daemon.writes(), 2);
  });
}

for (const action of ['resume', 'close']) {
  test(`${action} keeps a higher retired generation beside a restored record`, async t => {
    const { home, gozar, ensure, close, request } = await shared(t);
    const handle = await ensure();
    const { retired } = await paths(home);
    const generation = 2 ** 40 + 8;
    await writeFile(retired, JSON.stringify({ routeId: handle.id, generation, owner: request.owner, confirmed: false }), { mode: 0o600 });
    if (action === 'resume') {
      await gozar.suspendRoute({ home, handle });
      const resumed = await gozar.ensureRoute(request);
      assert.equal(resumed.handle.generation, generation + 1);
      await close(resumed.handle);
    } else {
      assert.equal((await close(handle)).cleanup.state, 'confirmed');
      assert.equal(JSON.parse(await readFile(retired)).generation, generation);
      assert.equal((await close(handle)).cleanup.state, 'confirmed');
      await assert.rejects(close({ ...handle, generation }), { code: 'route_not_found' });
      const fresh = await ensure();
      assert.equal(fresh.generation, generation + 1);
      await close(fresh);
    }
  });
}

test('a copied routes directory without locks still reserves legacy generations', async t => {
  const { home, ensure, close } = await shared(t);
  const dir = join(home, 'routes');
  await mkdir(dir, { mode: 0o700 });
  await writeFile(join(dir, 'a'.repeat(64) + '.stopped'), '{}', { mode: 0o600 });
  const handle = await ensure();
  assert.ok(handle.generation > 2 ** 40);
  await close(handle);
});

test('an exact saved confirmation finishes unlinking even after the adapter disappears', async t => {
  const { home, ensure, close, daemon } = await shared(t);
  const handle = await ensure();
  const { record } = await paths(home);
  const before = JSON.parse(await readFile(record));
  await close(handle);
  // Crash between syncing the confirmation and unlinking the releasing record.
  await writeFile(record, JSON.stringify({ ...before, state: 'releasing', adapterId: 'removed-adapter' }), { mode: 0o600 });
  assert.equal((await close(handle)).cleanup.state, 'confirmed');
  await assert.rejects(readFile(record), { code: 'ENOENT' });
  assert.equal(daemon.writes(), 2);
});

test('a saved confirmation does not hide an equal rule that somebody put back', async t => {
  const { home, ensure, close, daemon } = await shared(t, { account: 'first' });
  const handle = await ensure();
  const { record } = await paths(home);
  const before = JSON.parse(await readFile(record));
  const standing = structuredClone(daemon.config);
  await close(handle);
  // Crash between syncing the confirmation and unlinking the releasing record, then the rule comes back from outside.
  await writeFile(record, JSON.stringify({ ...before, state: 'releasing' }), { mode: 0o600 });
  daemon.config = structuredClone(standing);
  for (let n = 0; n < 2; n++) {
    const view = await close(handle);
    assert.equal(view.cleanup.state, 'unconfirmed');
    assert.match(view.cleanup.message, /rule.*still|still.*rule/i);
    assert.deepEqual(daemon.config, standing);
  }
  // Signed in to another account nobody can see whether the rule stands. The record stays, for the way back.
  daemon.switchTo('second', 'laptop.other-tailnet.ts.net');
  assert.equal((await close(handle)).cleanup.state, 'unconfirmed');
  daemon.switchTo('first');
  assert.deepEqual(daemon.config, standing);
  assert.equal((await close(handle)).cleanup.state, 'unconfirmed');
  daemon.config = {};
  assert.equal((await close(handle)).cleanup.state, 'confirmed');
  await assert.rejects(readFile(record), { code: 'ENOENT' });
});

test('closing a refused request confirms that nothing was opened', async t => {
  const { gozar, request, close, daemon } = await shared(t);
  for (const operationId of ['refused', 'refused-again']) {
    const refused = await gozar.ensureRoute({ ...request, operationId }).catch(error => error);
    assert.equal(refused.code, 'consent_required');
    assert.equal(refused.route.handle.generation, 0);
    const view = await close(refused.route.handle);
    assert.equal(view.cleanup.state, 'confirmed');
    assert.equal(view.state, 'released');
    assert.equal(view.origin, null);
    assert.equal(view.cleanup.message, 'Nothing was opened.');
  }
  assert.equal(daemon.writes(), 0);
});
