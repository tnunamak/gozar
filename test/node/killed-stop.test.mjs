// What a stop leaves in the state folders when it is killed must not keep the next stop from closing the address.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRouteApi } from '../../packages/gozar-node/route-api.mjs';
import { cleanupReferenceRecord, prepareCleanupReference } from '../../packages/gozar-node/route-operations.mjs';
import { fakeReadContext, fakeRegistry } from '../../packages/gozar-node/testing.mjs';

const stopHeld = fileURLToPath(new URL('./fixtures/stop-held.mjs', import.meta.url));
const requirements = { reach: 'this-device', transport: 'any', payloadAccess: 'allow-provider', address: 'any', setup: 'none', protocols: [] };

async function scratch(t) {
  await mkdir(join(homedir(), '.tmp'), { recursive: true });
  const root = await realpath(await mkdtemp(join(homedir(), '.tmp', 'gozar-killed-stop-')));
  const ends = [];
  t.after(async () => { for (const end of ends) await end(); await rm(root, { recursive: true, force: true }); });
  const home = join(root, 'home');
  await mkdir(home, { mode: 0o700 });
  return { root, home, ends };
}
const answer = url => fetch(url, { headers: { connection: 'close' }, signal: AbortSignal.timeout(5000) }).then(reply => reply.text(), error => error.cause?.code ?? error.name);

// An app with an open address on this computer, held by a real controller process.
async function open(t) {
  const { root, home, ends } = await scratch(t);
  const app = http.createServer((request, response) => response.end('the app'));
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  ends.push(() => new Promise(resolve => { app.closeAllConnections(); app.close(resolve); }));
  const registry = await fakeRegistry({ id: 'this-computer', kinds: ['attached'], reach: 'this-device', transport: 'http', dir: join(root, 'registry') });
  const world = { manifest: registry.manifest, root: registry.root }, api = createRouteApi(world);
  const query = { schemaVersion: 1, home, owner: 'fixture-owner', target: `127.0.0.1:${app.address().port}`, usage: { kind: 'attached' }, requirements };
  const [choice] = (await api.catalogRoutes(query)).candidates;
  const route = await api.expose({ ...query, providerId: choice.providerId, wait: 'verified',
    approval: { kind: 'route', candidateToken: choice.candidateToken, consentFactsDigest: choice.consentFactsDigest, disclosureRevision: choice.disclosure.revision } });
  const request = { home, owner: query.owner, handle: route.handle, mode: 'remove' };
  // A test that fails leaves its address open. Without the leftovers any version of the library closes it.
  ends.unshift(async () => {
    const dir = join(home, 'reference-cleanup');
    for (const name of await readdir(dir).catch(() => [])) if (name.startsWith('.cleanup-lock')) await rm(join(dir, name));
    await api.closeRoute(request);
  });
  assert.equal(await answer(route.published), 'the app');
  return { home, api, world, request, address: route.published };
}
// `gozar route-status`, `gozar routes` and `gozar watch` read through these.
async function readable({ api, home, request, address }, when) {
  const { mode, ...look } = request;
  assert.equal((await api.routeStatus(look)).published, address, `status ${when}`);
  assert.equal((await api.listRoutes({ home })).routes.length, 1, `list ${when}`);
  const events = api.watchRoutes({ home, handle: request.handle, signal: AbortSignal.timeout(10_000) });
  try { assert.equal((await events.next()).value.route.published, address, `watch ${when}`); } finally { await events.return(); }
}
async function closes({ api, request, address }) {
  assert.equal(await answer(address), 'the app', 'the address is open before the stop');
  assert.equal((await api.closeRoute(request)).cleanup.state, 'confirmed');
  assert.equal(await answer(address), 'ECONNREFUSED', 'the address is gone');
}

const token = randomUUID();
const dead = JSON.stringify({ version: 1, token, pid: process.pid, identity: 'an earlier process with this number' });
const leftovers = [['owner', dead], [`cand-${randomUUID()}`, dead], [`cand-${randomUUID()}`, ''], [`break-${token}-0`, dead]];
const plant = async (lock, files) => {
  await writeFile(lock, '', { mode: 0o600 });
  for (const [name, text] of files) await writeFile(`${lock}.${name}`, text, { mode: 0o600 });
};

for (const [label, files] of [['its lock', [leftovers[0]]], ['its place in the queue', [leftovers[1]]], ['a half-written place in the queue', [leftovers[2]]],
  ['its claim on a dead lock', [leftovers[3]]], ['all of them', leftovers]])
  test(`a stop closes the address although a killed one left ${label}`, { timeout: 60_000 }, async t => {
    const world = await open(t);
    await mkdir(join(world.home, 'reference-cleanup'), { mode: 0o700 });
    await plant(join(world.home, 'reference-cleanup', '.cleanup-lock'), files);
    await readable(world, 'with the leftovers');
    await closes(world);
  });

test('a stop closes the address after others were killed at each moment of taking the lock', { timeout: 120_000 }, async t => {
  const world = await open(t), dir = join(world.home, 'reference-cleanup');
  // "taking" needs the lock of a dead holder, which "holding" leaves behind.
  for (const [moment, left] of [['queued', /^\.cleanup-lock\.cand-/], ['holding', /^\.cleanup-lock\.owner$/], ['taking', /^\.cleanup-lock\.break-/]]) {
    const child = spawn(process.execPath, [stopHeld, moment, JSON.stringify({ ...world.world, request: world.request })], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = new Promise(resolve => child.once('exit', resolve));
    t.after(async () => { child.kill('SIGKILL'); await exited; });
    const said = await Promise.race([new Promise(resolve => child.stdout.once('data', data => resolve(String(data)))), exited.then(code => `exit ${code}`)]);
    assert.equal(said, 'there\n', `the stop reached "${moment}"`);
    assert.ok((await readdir(dir)).some(name => left.test(name)), `"${moment}" has its file in the folder`);
    await readable(world, `while a stop is at "${moment}"`);
    child.kill('SIGKILL');
    await exited;
    await readable(world, `after a stop was killed at "${moment}"`);
  }
  await closes(world);
});

// These folders are read by the names of their records, so a lock's files never stopped them. The locks are taken over all the same.
const takenOver = async lock => assert.doesNotMatch(await readFile(`${lock}.owner`, 'utf8').catch(() => ''), new RegExp(token), `${lock} was taken over`);

test('the dead locks of the other state folders do not keep an address open', { timeout: 60_000 }, async t => {
  const world = await open(t), locks = ['operations/.reservation-lock', 'attached/.open.lock', '.embedding-lock'].map(name => join(world.home, name));
  for (const lock of locks) { await mkdir(dirname(lock), { recursive: true, mode: 0o700 }); await plant(lock, leftovers); }
  await readable(world, 'with the leftovers');
  await closes(world);
  for (const lock of locks) await takenOver(lock);
});

test('the dead lock of the lasting addresses does not keep one open', { timeout: 60_000 }, async t => {
  const { root, home } = await scratch(t), id = 'lasting', lock = join(home, 'routes/.locks/reservation');
  const registry = await fakeRegistry({ id, kinds: ['durable'], reach: 'internet', dir: join(root, 'registry') });
  const rules = async () => Object.keys(JSON.parse(await readFile(join(registry.root, 'providers', id, 'store.json'), 'utf8')).entries);
  const api = createRouteApi({ manifest: registry.manifest, root: registry.root, readContext: fakeReadContext({ home }) });
  const query = { schemaVersion: 1, home, owner: 'fixture-owner', target: '127.0.0.1:9', usage: { kind: 'durable', routeId: 'fixture' }, requirements: { ...requirements, reach: 'internet', transport: 'https' } };
  const [choice] = (await api.catalogRoutes(query)).candidates;
  const route = await api.ensureRoute({ ...query, approval: { kind: 'route', candidateToken: choice.candidateToken, consentFactsDigest: choice.consentFactsDigest, disclosureRevision: choice.disclosure.revision } });
  assert.deepEqual(await rules(), ['a'], 'the address is open');
  const state = async () => { const { state, origin } = await api.routeStatus({ home, handle: route.handle }); return { state, origin }; }, before = await state();
  await plant(lock, leftovers);
  assert.deepEqual(await state(), before, 'the leftovers change nothing that is told about it');
  assert.equal((await api.listRoutes({ home })).routes.length, 1);
  assert.equal((await api.closeRoute({ home, handle: route.handle, mode: 'remove' })).cleanup.state, 'confirmed');
  assert.deepEqual(await rules(), [], 'the address is gone');
  await takenOver(lock);
});

test('anything else in the cleanup folder is still refused', async t => {
  const { root, home } = await scratch(t), dir = join(home, 'reference-cleanup'), id = randomUUID();
  const handle = { kind: 'session', id: 'fixture-session', generation: 1 };
  await prepareCleanupReference({ home, owner: 'fixture-owner', providerId: 'fixture-provider', registryId: 'registry-v1:fixture', handle });
  const read = () => cleanupReferenceRecord({ home, handle });
  assert.equal((await read()).phase, 'prepared');
  const refused = async (name, make) => {
    await make(join(dir, name));
    await assert.rejects(read(), { code: 'cleanup_debt' }, name);
    await rm(join(dir, name), { recursive: true });
  };
  for (const name of ['.cleanup-lock.owner.old', '.cleanup-lock.owner2', '.cleanup-lock-owner', '.cleanup-lock.', '.cleanup-lock.cand-', '.cleanup-lock.cand-1', `.cleanup-lock.cand-${id}.tmp`,
    `.cleanup-lock.break-${id}`, `.cleanup-lock.break-${id}-`, `.cleanup-lock.break-${id}-x`, '.other-lock.owner', 'x.cleanup-lock.owner', '.cleanup-lock.owner\n', 'note.txt'])
    await refused(name, path => writeFile(path, dead, { mode: 0o600 }));
  await writeFile(join(root, 'elsewhere'), dead, { mode: 0o600 });
  await rm(join(dir, '.cleanup-lock'));
  for (const name of ['.cleanup-lock', '.cleanup-lock.owner', `.cleanup-lock.cand-${id}`, `.cleanup-lock.break-${id}-0`]) {
    await refused(name, path => symlink(join(root, 'elsewhere'), path));
    await refused(name, path => mkdir(path));
  }
  assert.equal((await read()).phase, 'prepared', 'and the folder is readable again without them');
});
