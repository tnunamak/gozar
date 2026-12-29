import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp, { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouteApi } from '../../packages/gozar-node/route-api.mjs';
import { cleanupReferenceRecord, listRecordedRoutes, retainedOperationView, retryRecordedReferenceCleanup, startingRoute } from '../../packages/gozar-node/route-operations.mjs';
import { releasedView } from '../../packages/gozar-node/route-view.mjs';
import { canonicalDigest } from '../../packages/gozar-node/consent-token.mjs';
import { statusRoutes } from '../../packages/gozar-node/durable-route.mjs';
import { classifyRequest, resetIngressRegistry } from '../../packages/gozar-node/ingress-registry.mjs';
import { attachedInventory, sessionInventory } from '../../packages/gozar-node/session-directory.mjs';
import { observeAttachedRoute } from '../../packages/gozar-node/attached-route.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const write = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
const owner = 'example';
const handleAt = n => ({ kind: 'attached', id: 'att_' + n.toString(16).padStart(16, '0'), generation: 1 });

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'ended-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  resetIngressRegistry();
  t.after(resetIngressRegistry);
  for (const name of ['reference-cleanup', 'operations', 'routes']) await mkdir(join(home, name), { mode: 0o700 });
  async function add(n) {
    const handle = handleAt(n), operationId = 'open-' + n;
    const view = releasedView(startingRoute(handle, '127.0.0.1:9', operationId), handle);
    const operation = { schemaVersion: 1, owner, operationId, intentDigest: 'fixture', phase: 'terminal', view };
    const op = join(home, 'operations', hash(JSON.stringify([owner, operationId])) + '.json');
    await write(op, operation);
    const scope = { home, owner, handle, registryId: 'fixture', providerId: 'fixture' };
    const cleanup = { schemaVersion: 1, kind: 'configuration-reference-cleanup', scope, scopeDigest: canonicalDigest(scope),
      phase: 'terminal', metadataReleased: true, resourceView: view, view };
    const ref = join(home, 'reference-cleanup', hash(JSON.stringify([handle.kind, handle.id, 1])) + '.json');
    await write(ref, cleanup);
    const routeId = 'ended-' + n;
    await write(join(home, 'routes', hash(routeId) + '.stopped'), { routeId, stoppedAt: '2026-01-01' });
    return { handle, op, ref, operation, cleanup };
  }
  return { home, add, api: createRouteApi({ adapters: [] }) };
}

// Count the actual opens, including synchronous inventory reads and background work.
async function opens(home, action) {
  const paths = [], restore = [];
  for (const [module, method] of [[fs, 'openSync'], [fsp, 'open'], [fsp, 'readFile']]) {
    const original = module[method];
    module[method] = (path, ...args) => {
      if (String(path).startsWith(home + '/')) paths.push(path);
      return original(path, ...args);
    };
    restore.push(() => { module[method] = original; });
  }
  syncBuiltinESMExports();
  try { await action(); return paths; }
  finally { for (const undo of restore) undo(); syncBuiltinESMExports(); }
}

test('a single address opens only its own records and fixed bookkeeping after discovery', async t => {
  const { home, add, api } = await fixture(t);
  const { handle } = await add(0);
  const ask = async () => {
    assert.equal((await api.routeStatus({ home, handle })).cleanup.state, 'confirmed');
    assert.equal((await retainedOperationView({ home, handle })).cleanup.state, 'confirmed');
    assert.equal((await retryRecordedReferenceCleanup({ home, handle })).cleanup.state, 'confirmed');
    assert.equal((await statusRoutes({ home, routeId: 'ended-0' })).stoppedRoutes.length, 1);
  };
  const measure = async () => {
    await api.listRoutes({ home });
    await ask();
    resetIngressRegistry();
    const paths = await opens(home, ask);
    assert.ok(paths.some(path => path.includes('/operations/')));
    return paths.length;
  };
  const one = await measure();
  for (let n = 1; n < 12; n++) await add(n);
  const many = await measure();
  t.diagnostic('Single-address opens with one and twelve addresses: ' + one + ', ' + many);
  assert.equal(many, one);
  assert.equal(classifyRequest({ headers: {} }).through, 'unknown');
  await api.listRoutes({ home });
  assert.equal(classifyRequest({ headers: {} }).through, 'not-a-route');
  await assert.rejects(cleanupReferenceRecord({ home, handle: { ...handle, generation: 2 } }), { code: 'route_conflict' });
});

test('listing keeps both lifecycle passes and does not scan the whole cleanup folder per address', async t => {
  const { home, add, api } = await fixture(t);
  for (let n = 0; n < 8; n++) await add(n);
  const paths = await opens(home, async () => assert.equal((await api.listRoutes({ home })).routes.length, 8));
  assert.equal(paths.filter(path => path.includes('/reference-cleanup/')).length, 16);
});

test('a replaced sibling, interrupted rename and damaged index agree with a full reading', async t => {
  const { home, add, api } = await fixture(t);
  const { handle } = await add(0), other = await add(1);
  const index = join(home, 'summaries', 'operations.json');
  async function answers() {
    const retained = await retainedOperationView({ home, handle });
    const listed = await api.listRoutes({ home });
    return { retained, listed };
  }
  const compare = async () => {
    const warm = await answers();
    await rm(join(home, 'summaries'), { recursive: true, force: true });
    assert.deepEqual(warm, await answers());
    return warm;
  };
  await answers();
  const summary = await readFile(index);
  const temp = other.op + '.' + randomUUID() + '.tmp';
  const time = new Date('2020-01-01');
  await utimes(other.op, time, time);
  await answers();
  const sameSize = { ...other.operation, view: { ...other.operation.view, handle } };
  await write(temp, sameSize);
  await utimes(temp, time, time);
  assert.equal((await stat(temp)).size, (await stat(other.op)).size);
  assert.equal((await compare()).listed.routes.length, 2);
  await rename(temp, other.op);
  const matched = await opens(home, () => retainedOperationView({ home, handle }));
  assert.ok(matched.includes(other.op), 'same size and mtime must not hide the replacement');
  await compare();
  const debt = { ...other.operation, phase: 'recovery', view: { ...other.operation.view, handle, state: 'uncertain', cleanup: { state: 'unconfirmed' } } };
  await write(temp, debt);
  await compare();
  await rename(temp, other.op);
  assert.equal((await compare()).retained.cleanup.state, 'unconfirmed');
  for (const damage of [summary, summary.subarray(0, 12), Buffer.from('{}')]) {
    await writeFile(index, damage);
    assert.equal((await compare()).retained.cleanup.state, 'unconfirmed');
  }
  await writeFile(other.op, '{');
  await assert.rejects(answers());
  await rm(join(home, 'summaries'), { recursive: true });
  await assert.rejects(answers());
});

test('session status agrees with controller observation after each write, including a reversal of release', async t => {
  const { home } = await fixture(t), dir = join(home, 'port-9');
  await mkdir(dir, { mode: 0o700 });
  const handle = { kind: 'session', id: 'port-9:fixture', generation: 1 };
  const bootstrap = { home, handle, owner, execution: 'generic-session-v1' };
  const live = startingRoute(handle, '127.0.0.1:9'), ended = releasedView(live, handle);
  const state = join(dir, 'state.json'), control = join(dir, 'control.json');
  const compare = async () => {
    const [row] = await sessionInventory(home);
    const view = await observeAttachedRoute({ home, handle }, { asStatus: true }).catch(error => ({ error: error.message }));
    if (view.error) assert.equal(row.error, view.error);
    else {
      assert.deepEqual([row.handle, row.state, row.cleanup, row.origin], [handle, view.state, view.cleanup.state, view.published ?? null]);
      assert.ok(['listening', 'nothing listening'].includes(row.targetCheck));
    }
  };
  await write(join(dir, 'bootstrap.json'), bootstrap);
  await compare();
  await write(state, { handle, phase: 'starting', lastView: live });
  await compare();
  await write(control, { pid: 19000000, startIdentity: 'gone' });
  await compare();
  await write(state, { handle, phase: 'released', lastView: ended });
  await compare();
  const paths = await opens(home, () => sessionInventory(home));
  assert.equal(paths.filter(path => path.endsWith('/bootstrap.json')).length, 1);
  await write(state, { handle, phase: 'uncertain', lastView: { ...live, cleanup: { state: 'unconfirmed' } } });
  await compare();
  await rm(control);
  await compare();
  await writeFile(state, '{');
  await compare();
});

test('an interrupted or concurrent index publication cannot hide cleanup changes', async t => {
  const { home, add } = await fixture(t);
  const { handle, ref, cleanup } = await add(0);
  const other = await add(1);
  const index = join(home, 'summaries', 'reference-cleanup.json');
  const read = () => cleanupReferenceRecord({ home, handle });
  const fresh = async () => {
    const warm = await read();
    await rm(index, { force: true });
    assert.deepEqual(await read(), warm);
    return warm;
  };
  assert.deepEqual(await read(), cleanup);
  const old = await readFile(index);
  // A stop may leave a partial file or a complete temporary beside an older index.
  const temp = index + '.' + randomUUID() + '.tmp';
  await writeFile(temp, old.subarray(0, 12), { mode: 0o600 });
  assert.deepEqual(await fresh(), cleanup);
  await writeFile(temp, old);
  const debt = { ...cleanup, phase: 'resource-removed', view: { ...cleanup.view, state: 'uncertain', cleanup: { state: 'unconfirmed' } } };
  await write(ref, debt);
  assert.deepEqual(await fresh(), debt);
  await rename(temp, index);
  assert.deepEqual(await fresh(), debt);
  await write(other.ref, { ...other.cleanup, scopeDigest: 'damaged' });
  await assert.rejects(read(), { code: 'cleanup_debt' });
  await rm(index);
  await assert.rejects(read(), { code: 'cleanup_debt' });
});

test('a port filter preserves bootstrap errors and skips unrelated session reads after discovery', async t => {
  const { home } = await fixture(t);
  const { status } = await import('../../packages/gozar-node/api.mjs');
  const inspect = () => status({ home, port: 9 });
  const add = async port => {
    const directory = join(home, 'port-' + port);
    await mkdir(directory, { mode: 0o700 });
    await write(join(directory, 'bootstrap.json'), { execution: 'earlier' });
    await write(join(directory, 'session.json'), { owned: {} });
  };
  await add(9);
  await add(10);
  const expected = await inspect();
  const small = await opens(home, inspect);
  await add(11);
  await add(12);
  assert.deepEqual(await inspect(), expected);
  const large = await opens(home, inspect);
  assert.equal(large.length, small.length);
  await writeFile(join(home, 'port-12', 'bootstrap.json'), '{');
  await assert.rejects(inspect(), SyntaxError);
});

test('listing sees cleanup confirmed during the final read of an unconfirmed record', async t => {
  const { home, add, api } = await fixture(t);
  const { cleanup, ref } = await add(0);
  await write(ref, { ...cleanup, phase: 'resource-removed',
    view: { ...cleanup.view, state: 'uncertain', cleanup: { state: 'unconfirmed' } } });
  const replacement = join(home, 'replacement');
  await write(replacement, cleanup);
  const open = fs.openSync;
  let reads = 0;
  fs.openSync = (path, ...args) => {
    const fd = open(path, ...args);
    // The descriptor still reads the old bytes after another writer commits.
    if (path === ref && ++reads === 2) fs.renameSync(replacement, ref);
    return fd;
  };
  syncBuiltinESMExports();
  try {
    const { routes } = await api.listRoutes({ home });
    assert.ok(reads >= 2);
    assert.deepEqual(routes, [cleanup.view]);
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
  }
});

test('a damaged control record of a closed address does not stop the list of routes', async t => {
  const { home } = await fixture(t);
  const deps = { registryId: 'fixture', adapters: [{ id: 'fixture' }] };
  const session = { kind: 'session', id: 'port-9:fixture', generation: 1 };
  for (const [dir, handle, extra] of [[join(home, 'port-9'), session, { handle: session, execution: 'generic-session-v1' }],
    [join(home, 'attached', handleAt(1).id), handleAt(1), { id: handleAt(1).id }]]) {
    await mkdir(dir, { mode: 0o700, recursive: true });
    await write(join(dir, 'bootstrap.json'), { home, owner, adapterId: 'fixture', registryId: 'fixture', ...extra });
    await write(join(dir, 'state.json'), { handle, phase: 'released', lastView: releasedView(startingRoute(handle, '127.0.0.1:9'), handle) });
    await writeFile(join(dir, 'control.json'), '{', { mode: 0o600 });
  }
  const { routes } = await listRecordedRoutes({ home }, deps);
  assert.deepEqual(routes.map(route => [route.handle.kind, route.state, route.cleanup.state]).sort(),
    [['attached', 'released', 'confirmed'], ['session', 'released', 'confirmed']]);
});

test('status reads the record of a closed attached address once and lists it again when its release is undone', async t => {
  const { home } = await fixture(t), rows = [];
  for (let n = 0; n < 20; n++) {
    const handle = handleAt(n), dir = join(home, 'attached', handle.id);
    await mkdir(dir, { mode: 0o700, recursive: true });
    const live = startingRoute(handle, '127.0.0.1:9');
    await write(join(dir, 'bootstrap.json'), { home, id: handle.id, owner, adapterId: 'fixture' });
    await write(join(dir, 'control.json'), { pid: 19000000, startIdentity: 'gone' });
    // A controller that closed its own address leaves the receipt of the removal in its last record.
    await write(join(dir, 'state.json'), { handle, phase: 'released', lastView: releasedView(live, handle), resourceRemoval: n % 2 ? { handle } : null });
    rows.push({ handle, dir, live });
  }
  const link = home + '-link';
  await symlink(home, link);
  t.after(() => rm(link, { force: true }));
  for (const name of [home, link]) {
    const paths = await opens(home, async () => assert.deepEqual(await attachedInventory(name), []));
    assert.equal(paths.length, 3 * rows.length, 'three records for each closed address');
  }

  const { handle, dir, live } = rows[7], state = join(dir, 'state.json');
  const listed = async () => {
    const found = await attachedInventory(home);
    const view = await observeAttachedRoute({ home, handle }, { asStatus: true });
    assert.deepEqual(found.map(row => [row.handle, row.state, row.cleanup]), [[handle, view.state, view.cleanup.state]]);
  };
  await write(state, { handle, phase: 'uncertain', lastView: { ...live, cleanup: { state: 'unconfirmed' } } });
  await listed();
  await write(state, { handle, phase: 'released', resourceRemoval: { removed: true }, lastView: { ...live, cleanup: { state: 'unconfirmed' } } });
  assert.deepEqual(await attachedInventory(home), await (async () => {
    const view = await observeAttachedRoute({ home, handle }, { asStatus: true });
    return view.state === 'released' && view.cleanup.state === 'confirmed' ? [] : [handle];
  })());
  await write(state, { handle: { ...handle, generation: 2 }, phase: 'released', lastView: releasedView(live, handle) });
  assert.equal((await attachedInventory(home)).length, 1, 'a record of another generation proves nothing');
  await rm(join(dir, 'bootstrap.json'));
  assert.equal((await attachedInventory(home))[0].error, 'Missing attached address record');
});
