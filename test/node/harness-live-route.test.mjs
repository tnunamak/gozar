import assert from 'node:assert/strict';
import test from 'node:test';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { routeMain } from '../../packages/gozar-node/route-cli.mjs';
import { scratch } from './route-schema-check.mjs';
import { liveRoute } from '../../harness/live-route.mjs';
import { consentBinding, issueConsentToken, peekConsentGrant } from '../../packages/gozar-node/consent-token.mjs';
import { startDummy } from '../../harness/dummy-server.mjs';
import { portListening } from '../../packages/gozar-node/target-check.mjs';

async function fixture(t, route = 'localhost-run') {
  const home = await scratch(t);
  const previous = process.env.GOZAR_TEST_TMPDIR;
  process.env.GOZAR_TEST_TMPDIR = home;
  t.after(() => {
    if (previous === undefined) delete process.env.GOZAR_TEST_TMPDIR;
    else process.env.GOZAR_TEST_TMPDIR = previous;
  });
  const query = join(home, 'query.json'), approval = join(home, 'approval.json');
  await writeFile(query, JSON.stringify({ schemaVersion: 1, owner: 'fixture', home, target: '127.0.0.1:18765',
    usage: { kind: 'session', lifetimeMs: 60000 }, requirements: { reach: 'internet', transport: 'https',
      address: 'any', setup: 'none', payloadAccess: 'allow-provider', protocols: [] } }));
  await writeFile(approval, JSON.stringify({ kind: 'route', candidateToken: 'fixture-only', disclosureRevision: 'one',
    consentFactsDigest: 'reviewed' }), { mode: 0o600 });
  const lock = join(home, 'gozar-drop1a-live.lock'), signals = new EventEmitter(), calls = [];
  const handle = { kind: 'session', id: 'port-18765:fixture', generation: 1 };
  const published = 'https://fixture.invalid';
  const view = { handle, published, state: 'usable', verification: { status: 'verified' } };
  const api = {
    async catalogRoutes(request) {
      assert.equal(request.providerId, route);
      const occupant = await readFile(lock, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      assert.ok(occupant === undefined || occupant === 'another run', 'catalog runs before taking the lock');
      return { candidates: [{ providerId: route, eligible: true, setup: { state: 'ready' },
        disclosure: { revision: 'one' }, consentFactsDigest: 'reviewed', candidateToken: 'never-report' }] };
    },
    async expose(request) {
      await access(lock);
      assert.equal(request.wait, 'verified');
      assert.equal(request.approval.candidateToken, 'fixture-only');
      assert.equal(request.target, '127.0.0.1:18765');
      view.operationId = request.operationId;
      return view;
    },
    async routeStatus(ref) { assert.deepEqual(ref, { home, handle }); return view; },
    async closeRoute(ref) {
      assert.deepEqual(ref, { home, handle, mode: 'remove' });
      return { handle, state: 'released', cleanup: { state: 'confirmed' } };
    },
  };
  const deps = {
    signals, listening: async () => false, peek: async () => ({ adapterId: route, consentFactsDigest: 'reviewed' }),
    start: async () => {
      await access(lock);
      calls.push('listen');
      return { port: 18765, origin: 'http://127.0.0.1:18765', close: async () => calls.push('stop') };
    },
    local: async () => {}, relay: async () => ({ remote: false }),
    run: async (program, [file, ...args]) => {
      assert.ok(file.endsWith('/bin/gozar.mjs'));
      calls.push(args[0]);
      let stdout = '';
      const code = await routeMain(args, { api, stdout: { write: chunk => { stdout += chunk; } }, stderr: { write() {} } });
      return { stdout, code };
    },
  };
  const report = { commands: [], realRoute: false, outsideProof: false };
  const run = () => liveRoute({ route, 'query-file': query, 'approval-file': approval }, report, deps);
  return { api, calls, deps, handle, home, lock, report, run, signals, view };
}

test('the live check passes the reviewed files to the route CLI and closes the exact verified handle', async t => {
  const f = await fixture(t);
  await f.run();
  assert.deepEqual(f.calls, ['catalog', 'listen', 'expose', 'route-status', 'close', 'stop']);
  assert.equal(f.report.zeroOwnedResidue, true);
  assert.doesNotMatch(JSON.stringify(f.report), /never-report|fixture-only/);
  await assert.rejects(access(f.lock), { code: 'ENOENT' });
});

test('a stale approval leaves a held lock untouched and starts no helper', async t => {
  const f = await fixture(t);
  await writeFile(f.lock, 'another run');
  f.deps.peek = async () => null;
  await assert.rejects(f.run(), /approval/i);
  assert.deepEqual(f.calls, []);
  assert.equal(await readFile(f.lock, 'utf8'), 'another run');
});

test('an approval from another owner is refused before locking and remains unspent', async t => {
  const f = await fixture(t);
  delete f.deps.peek;
  const query = JSON.parse(await readFile(join(f.home, 'query.json'), 'utf8'));
  const grant = { adapterId: 'localhost-run', planDigest: 'fake', observedResource: 'fixture', consentFactsDigest: 'reviewed' };
  const binding = consentBinding({ ...query, owner: 'other' }, f.home, 'one', 'reviewed');
  const { token } = await issueConsentToken({ home: f.home, binding, grant });
  await writeFile(join(f.home, 'approval.json'), JSON.stringify({ kind: 'route', candidateToken: token,
    disclosureRevision: 'one', consentFactsDigest: 'reviewed' }));
  await writeFile(f.lock, 'another run');
  await assert.rejects(f.run(), /approval/i);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await peekConsentGrant({ home: f.home, token, binding }), grant);
});

test('interrupting an opening waits for its handle and then closes it before unlocking', async t => {
  const f = await fixture(t), open = f.api.expose;
  f.api.expose = async request => { f.signals.emit('SIGTERM'); return open(request); };
  await assert.rejects(f.run(), /interrupt/i);
  assert.deepEqual(f.calls, ['catalog', 'listen', 'expose', 'close', 'stop']);
  assert.equal(f.signals.listenerCount('SIGTERM'), 0);
  await assert.rejects(access(f.lock), { code: 'ENOENT' });
});

test('interrupting the relay check closes the real loopback helper and releases the lock', async t => {
  const f = await fixture(t);
  let dummy;
  f.deps.start = async () => dummy = await startDummy();
  delete f.deps.local;
  f.deps.relay = async () => {
    assert.ok(await portListening(dummy.port));
    f.signals.emit('SIGINT');
  };
  await assert.rejects(f.run(), /interrupt/i);
  assert.equal(await portListening(dummy.port), false);
  assert.deepEqual(f.calls, ['catalog', 'expose', 'route-status', 'close']);
  await assert.rejects(access(f.lock), { code: 'ENOENT' });
});

test('when all Funnel ports are occupied the check refuses before taking the lock', async t => {
  const f = await fixture(t, 'tailscale-funnel');
  await writeFile(f.lock, 'another run');
  f.deps.baseline = async () => ({ TCP: { 443: {}, 8443: {}, 10000: {} } });
  await assert.rejects(f.run(), /ports are occupied/);
  assert.deepEqual(f.calls, ['catalog']);
  assert.equal(await readFile(f.lock, 'utf8'), 'another run');
});

test('a lost opening reply recovers only this operation, even with another session listed', async t => {
  const f = await fixture(t);
  f.api.expose = async request => { f.view.operationId = request.operationId; throw new Error('reply lost'); };
  f.api.listRoutes = async () => ({ routes: [{ operationId: 'other', handle: { ...f.handle, id: 'other' } }, f.view] });
  await assert.rejects(f.run(), /expose/);
  assert.deepEqual(f.calls, ['catalog', 'listen', 'expose', 'routes', 'close', 'stop']);
  await assert.rejects(access(f.lock), { code: 'ENOENT' });
});

test('an unavailable offer refuses before the lock and the echo server', async t => {
  const f = await fixture(t);
  f.api.catalogRoutes = async () => ({ candidates: [] });
  await writeFile(f.lock, 'another run');
  await assert.rejects(f.run(), /fresh catalog/);
  assert.deepEqual(f.calls, ['catalog']);
  assert.equal(await readFile(f.lock, 'utf8'), 'another run');
});

test('a failed status check still closes the route, and a failed close leaves recovery information', async t => {
  const f = await fixture(t);
  f.api.routeStatus = async () => { throw new Error('unreachable'); };
  f.api.closeRoute = async () => ({ handle: f.handle, cleanup: { state: 'unconfirmed' } });
  await assert.rejects(f.run(), /cleanup failed/);
  assert.deepEqual(f.calls, ['catalog', 'listen', 'expose', 'route-status', 'close', 'stop']);
  assert.equal(f.report.zeroOwnedResidue, false);
  assert.equal(f.report.outsideProof, false);
  assert.deepEqual(JSON.parse(await readFile(join(f.report.directory, 'handle.json'), 'utf8')), { home: f.home, handle: f.handle });
  await assert.rejects(access(f.lock), { code: 'ENOENT' });
});
