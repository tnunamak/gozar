import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, symlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { readDummyBody } from '../../harness/dummy-server.mjs';
import { spawn } from 'node:child_process';
import { Journal, processIdentity } from '../../packages/gozar-node/journal.mjs';
import { EffectDriver } from '../../packages/gozar-node/driver.mjs';
import { fixture, effect, persist } from './helpers.mjs';

for (const failOwnership of [false, true]) test('owned child close is retained while its journal ownership write is held' + (failOwnership ? ' and rejects' : ''), async t => {
  const { driver } = await fixture(t, {});
  const child = new EventEmitter();
  child.pid = process.pid; // Identity observation only; never signal the real process.
  const signals = [];
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = signal => { signals.push(signal); };
  driver.spawnProcess = () => { queueMicrotask(() => child.emit('spawn')); return child; };
  let started, release;
  const entered = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let resource;
  driver.journal.own = async value => { resource = value; started(); await held; driver.journal.value.owned[value.id] = value; if (failOwnership) throw new Error('fixture ownership write refused'); };
  const pending = driver.runProcess({ program:'fixture-binary', args:[], id:'fixture-close', generation:1, longRunning:true, timeoutMs:50 });
  try {
    await entered;
    child.emit('close', 1);
    release();
    await assert.rejects(pending, failOwnership ? /fixture ownership write refused/ : /Owned process exited before its initial output was collected/);
    assert.deepEqual(signals, [], 'a child already known closed is never signaled');
    assert.equal(driver.journal.value.owned[resource.id].pid, child.pid);
  } finally {
    release();
    await pending.catch(()=>{});
    if(resource) delete driver.journal.value.owned[resource.id];
    driver.children.clear();
  }
});

test('effect replay history is bounded without reopening old IDs', async t => {
  const recipe = { kind: 'interfaces' };
  const { driver } = await fixture(t, { detect: recipe });
  const request = (generation, sequence) => ({ ...recipe, id: `test:${generation}:${sequence}`, sessionId: 'test', generation, operation: 'detect', adapterId: 'fake' });
  for (let generation = 1; generation <= 1280; generation++) {
    const current = request(generation, generation * 2);
    assert.equal((await driver.execute(current)).ok, true);
    assert.equal((await driver.execute(current)).ok, false);
    assert.ok(driver.issued.size <= 128, 'retained replay state is bounded');
  }
  assert.equal((await driver.execute(request(1, 2))).ok, false, 'old replay');
  assert.equal((await driver.execute(request(1280, 2559))).ok, false, 'unseen out-of-order ID');
  assert.equal((await driver.execute({ ...request(1280, 2561), id: 'test:1279:2561' })).ok, false, 'ID generation mismatch');
  assert.equal((await driver.execute({ ...request(1280, 2561), id: 'test:1280:02561' })).ok, false, 'noncanonical sequence');
  assert.equal((await driver.execute(request(1280, 2561))).ok, true, 'invalid requests do not consume valid IDs');
});

test('fresh older-generation cleanup remains allowed but its replay does not', async t => {
  const { driver } = await fixture(t, {});
  // Isolate replay admission from ownership I/O, which has separate tests above.
  driver.admitInspection = () => {};
  driver.inspectOwnership = async () => ({});
  const request = (generation, sequence) => ({ id: `test:${generation}:${sequence}`, sessionId: 'test', generation, operation: 'remove', action: 'inspect' });
  assert.equal((await driver.execute(request(9, 10))).ok, true);
  assert.equal((await driver.execute(request(2, 11))).ok, true);
  assert.equal((await driver.execute(request(2, 11))).ok, false);
  assert.equal((await driver.execute(request(2, 9))).ok, false);
});

test('legacy opaque replay IDs fail closed at their bounded capacity', async t => {
  const recipe = { kind: 'interfaces' };
  const { driver } = await fixture(t, { detect: recipe });
  const request = id => ({ ...recipe, id, sessionId: 'test', generation: 1, operation: 'detect', adapterId: 'fake' });
  for (let i = 0; i < 128; i++) assert.equal((await driver.execute(request(`opaque-${i}`))).ok, true);
  assert.equal((await driver.execute(request('opaque-128'))).ok, false);
  assert.equal((await driver.execute(request('opaque-0'))).ok, false);
  assert.equal(driver.issued.size, 128);
});

const program = process.execPath;
const spawnRecipe = { kind: 'spawn', program, args: ['-e', 'process.stdout.write("ok")'], timeoutMs: 1000, maxOutputBytes: 100 };

test('direct argv runs and completion preserves exact protocol identity', async t => {
  const { driver } = await fixture(t, { detect: spawnRecipe });
  const result = await driver.execute(effect(spawnRecipe));
  assert.deepEqual(result, { type: 'effect-result', effectId: 'test:1:1', sessionId: 'test', generation: 1,
    ok: true, result: { stdout: 'ok', stderr: '', exitCode: 0 } });
  assert.equal((await driver.execute(effect(spawnRecipe))).ok, false);
  assert.equal((await driver.execute(effect({ ...spawnRecipe, args: ['-e', 'process.exit(99)'] }, 'detect', 'changed'))).ok, false);
});

test('a missing provider executable reports launch failure and a later detection can succeed', async t => {
  const recipe = { ...spawnRecipe, timeoutMs: 10_000 };
  let installed = false;
  const { directory, driver, journal } = await fixture(t, { detect: recipe }, {
    resolveProgram: () => installed ? program : join(directory, 'missing-provider-program'),
  });
  const unavailable = await driver.execute(effect(recipe, 'detect', 'missing-command'));
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.result.code, 'ENOENT');
  assert.deepEqual(Object.keys(journal.value.owned), []);
  installed = true;
  const recovered = await driver.execute(effect(recipe, 'detect', 'restored-command'));
  assert.equal(recovered.ok, true);
  assert.deepEqual(recovered.result, { stdout: 'ok', stderr: '', exitCode: 0 });
});

test('a failed interface inventory is not reported as an empty inventory', async t => {
  const recipe = { kind: 'interfaces' };
  const { driver } = await fixture(t, { detect: recipe });
  driver.interfaceInventory = async () => {
    throw Object.assign(new Error('fixture inventory unavailable'), { code: 'inventory_unavailable' });
  };
  const failed = await driver.execute(effect(recipe, 'detect', 'inventory-failed'));
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.result, { code: 'inventory_unavailable', detail: 'fixture inventory unavailable' });
  driver.interfaceInventory = async () => ({ interfaces: {} });
  const next = await driver.execute(effect(recipe, 'detect', 'inventory-recovered'));
  assert.equal(next.ok, true);
  assert.deepEqual(next.result, { interfaces: {} });
});

test('mutation requires a matching, single-use, durable receipt; failed sync cannot authorize it', async t => {
  const recipe = { ...spawnRecipe, longRunning: true, collectMs: 20, args: ['-e', 'process.stdout.write("ok");setInterval(()=>{},1000)'] };
  const { driver, journal } = await fixture(t, { create: recipe });
  assert.equal((await driver.execute(effect(recipe, 'create'))).ok, false);
  assert.equal((await persist(driver)).result.durable, true);
  assert.equal((await driver.execute(effect(recipe, 'create', 'create-good'))).ok, true);
  assert.equal((await driver.execute(effect(recipe, 'create', 'create-again'))).ok, false);
  const failing = new EffectDriver({ adapters: driver.adapters, journal: { ...journal, value: journal.value, intent: async () => { throw new Error('disk failure'); } }, sessionId: 'test' });
  failing.authorize('fake');
  assert.equal((await persist(failing)).ok, false);
  assert.equal((await failing.execute(effect(spawnRecipe, 'create', 'after-failed-sync'))).ok, false);
});

test('persist validates exact scope and never stores raw output', async t => {
  const { driver, journal } = await fixture(t, { create: spawnRecipe });
  const result = await driver.execute({ kind: 'persist', operation: 'create', sessionId: 'test', generation: 1, id: 'wrong', adapterId: 'fake',
    record: { operation: 'create', sessionId: 'other', generation: 1, adapterId: 'fake' } });
  assert.equal(result.ok, false);
  await persist(driver);
  const text = await readFile(journal.path, 'utf8');
  assert.equal(text.includes('stdout'), false);
  assert.equal((await stat(journal.path)).mode & 0o777, 0o600);
});

test('external-owned, shell recipes and unsupported guard fields cannot mutate', async t => {
  const guarded = { ...spawnRecipe, before: [{ assert: 'something' }] };
  const { driver } = await fixture(t, { create: guarded });
  await persist(driver);
  assert.equal((await driver.execute(effect(guarded, 'create', 'guarded'))).ok, false);
  const external = await fixture(t, { create: spawnRecipe });
  external.driver.adapters[0].ownership = 'external-owned';
  await persist(external.driver);
  assert.equal((await external.driver.execute(effect(spawnRecipe, 'create', 'external'))).ok, false);
  const shell = { kind: 'spawn', program: 'sh', args: ['-c', 'exit 0'] };
  const shellFixture = await fixture(t, { detect: shell });
  assert.equal((await shellFixture.driver.execute(effect(shell))).ok, false);
});

test('spawn timeout and output limits return failure with bounded transient data', async t => {
  for (const recipe of [
    { ...spawnRecipe, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 25 },
    { ...spawnRecipe, args: ['-e', 'process.stdout.write("x".repeat(1000))'], maxOutputBytes: 20 },
  ]) {
    const { driver } = await fixture(t, { detect: recipe });
    const result = await driver.execute(effect(recipe));
    assert.equal(result.ok, false);
    assert.equal(result.result.stdout, undefined);
  }
});

test('owned child survives driver restart, exact stop preserves unrelated process', async t => {
  const recipe = { ...spawnRecipe, args: ['-e', 'console.log("http://127.0.0.1:8123");setInterval(()=>{},1000)'], longRunning: true, collectMs: 20 };
  const { driver, directory, journal, adapter } = await fixture(t, { create: recipe, remove: { kind: 'spawn', program: 'unused', args: [] } });
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  await new Promise(resolve => unrelated.once('spawn', resolve));
  t.after(() => unrelated.kill('SIGKILL'));
  const unrelatedIdentity = await processIdentity(unrelated.pid);
  const exitListeners = process.listenerCount('exit');
  await persist(driver);
  const created = await driver.execute(effect(recipe, 'create', 'child'));
  assert.equal(created.ok, true);
  const resourceId = created.result.resourceId;
  const owned = journal.value.owned[resourceId];
  const originalChild = driver.children.get(resourceId);
  assert.ok(originalChild, 'the original driver still owns the ChildProcess handle');
  assert.equal(process.listenerCount('exit'), exitListeners + 1, 'the live child installed the hook');
  const originalExit = once(originalChild, 'exit', { signal: AbortSignal.timeout(5000) });
  // Handle timeout even if an earlier removal assertion fails; the awaited result still rejects.
  void originalExit.catch(() => {});
  assert.ok(await processIdentity(owned.pid));
  const restartedJournal = new Journal(directory); await restartedJournal.load();
  const restarted = new EffectDriver({ adapters: [adapter], journal: restartedJournal, sessionId: 'test' });
  restarted.authorize('fake');
  assert.equal((await persist(restarted, 'remove', resourceId, 2)).ok, true);
  const removed = await restarted.execute(effect(adapter.recipes.remove, 'remove', 'remove-child', { resourceId, generation: 2 }));
  assert.equal(removed.ok, true);
  assert.equal(await processIdentity(owned.pid), null);
  assert.equal(await processIdentity(unrelated.pid), unrelatedIdentity);
  assert.equal(Object.keys(restartedJournal.value.owned).length, 0);
  assert.deepEqual(await restarted.closeLocal(), []);
  assert.deepEqual(await restarted.closeLocal(), []);
  // Recovered PID removal proves OS state, not that the original JS exit handlers ran.
  await originalExit;
  assert.equal(process.listenerCount('exit'), exitListeners, 'cleanup detaches the exit hook');
});

test('PID identity mismatch never kills an unrelated process', async t => {
  const { driver, journal } = await fixture(t, {});
  await journal.own({ id: 'stale', kind: 'process', sessionId: 'test', pid: process.pid, nonce: randomUUID(), startIdentity: 'not-current' });
  await driver.removeProcess('stale');
  assert.ok(await processIdentity(process.pid));
});

test('file reads require scoped regular non-symlink handle and byte bound', async t => {
  const recipe = { kind: 'read-file', handleRef: 'config', maxOutputBytes: 4 };
  const { driver, directory } = await fixture(t, { detect: recipe });
  const path = join(directory, 'config'); await writeFile(path, 'test');
  driver.handles.config = path;
  assert.equal((await driver.execute(effect(recipe))).result.stdout, 'test');
  await writeFile(path, 'too long');
  assert.equal((await driver.execute(effect(recipe, 'detect', 'large'))).ok, false);
  const link = join(directory, 'link'); await symlink(path, link); driver.handles.config = link;
  assert.equal((await driver.execute(effect(recipe, 'detect', 'link'))).ok, false);
});

test('a missing scoped handle produces a distinct error', async t => {
  const { driver } = await fixture(t, {});
  await assert.rejects(driver.readHandle({ handleRef: 'missing-fixture' }), {
    message: 'Unknown scoped file handle',
  });
});

test('a known handle whose file vanished fails instead of returning an empty read', async t => {
  const { driver, directory } = await fixture(t, {});
  const missing = join(directory, 'no-longer-present');
  driver.handles.removed = missing;

  await assert.rejects(driver.readHandle({ handleRef: 'removed' }), {
    code: 'ENOENT',
    path: missing,
  });
});

test('scoped reads count UTF-8 bytes, preserving exact-limit text', async t => {
  const { driver, directory } = await fixture(t, {});
  const path = join(directory, 'text-fixture.txt');
  await writeFile(path, 'éé');
  driver.handles.text = path;
  assert.deepEqual(await driver.readHandle({ handleRef: 'text', maxOutputBytes: 4 }),
    { stdout: 'éé', stderr: '', exitCode: 0 });
  await assert.rejects(driver.readHandle({ handleRef: 'text', maxOutputBytes: 3 }),
    { message: 'File exceeds output limit' });
});

test('scoped reads reject a directory instead of returning empty output', async t => {
  const { driver, directory } = await fixture(t, {});
  driver.handles.folder = directory;
  await assert.rejects(driver.readHandle({ handleRef: 'folder' }),
    { message: 'Handle is not a regular file' });
});

test('local probe never claims a public, tailnet or LAN vantage', async t => {
  const { driver } = await fixture(t, {});
  for (const vantage of ['public', 'tailnet', 'lan']) {
    driver.origin = 'https://example.invalid';
    const result = await driver.execute({ id: `probe-${vantage}`, sessionId: 'test', generation: 1,
      kind: 'http-probe', operation: 'probe', url: driver.origin, vantage });
    assert.equal(result.ok, false);
    assert.equal(result.result.code, 'needs-validation');
    assert.notEqual(result.result.vantage, vantage);
  }
});

test('HTTP validates exact URL, rejects redirects, and SSE only reports event receipt', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: '/' }); return res.end(); }
    if (req.url === '/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: one\n\n'); return; }
    res.end('ok');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const { driver } = await fixture(t, {}, { origin: url });
  for (const [path, sse, ok] of [['/', false, true], ['/redirect', false, false], ['/events', true, true]]) {
    driver.adapters[0].recipes.probe = { kind: 'http-probe', url: `${url}${path}`, vantage: 'local', sse };
    const result = await driver.execute({ id: path, sessionId: 'test', generation: 1, kind: 'http-probe', operation: 'probe', url: `${url}${path}`, vantage: 'local', sse });
    assert.equal(result.ok, ok, JSON.stringify(result));
    if (sse) { assert.equal(result.result.sseEventReceived, true); assert.equal(result.result.timedStreamingVerified, false); }
  }
  const changed = await driver.execute({ id: 'wrong-origin', sessionId: 'test', generation: 1, kind: 'http-probe', operation: 'probe', url: 'http://127.0.0.1:1' });
  assert.equal(changed.ok, false);
});

for (const [label, contentType, body, detail] of [
  ['wrong content type', 'text/plain', 'data: looks like an event\n\n', 'SSE content type missing'],
  ['incomplete event at EOF', 'text/event-stream', 'data: partial\n', 'SSE ended before a complete event'],
]) {
  test(`SSE probe rejects ${label} and releases its request`, async t => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': contentType });
      res.end(body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const { driver } = await fixture(t, {}, { origin: url });
    driver.adapters[0].recipes.probe = { kind: 'http-probe', url, vantage: 'local', sse: true };
    const result = await driver.execute({
      id: 'sse-failure', sessionId: 'test', generation: 1, kind: 'http-probe',
      operation: 'probe', url, vantage: 'local', sse: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.result.detail, detail);
    assert.equal(driver.activeRequests.size, 0);
  });
}

test('HTTP probe decodes split UTF-8 chunks without losing bytes', async t => {
  const driver = Object.assign(Object.create(EffectDriver.prototype), { host: {}, activeRequests: new Set() });
  const bytes = Buffer.from('café 😀', 'utf8');
  const request = Object.assign(new EventEmitter(), { destroy() {} });
  const mock = t.mock.method(http, 'get', (_url, _options, callback) => {
    queueMicrotask(() => {
      const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
      callback(response);
      response.emit('data', bytes.subarray(0, 4));
      response.emit('data', bytes.subarray(4, 7));
      response.emit('data', bytes.subarray(7));
      response.emit('end');
    });
    return request;
  });
  try {
    const result = await driver.probe({ url: 'http://127.0.0.1:8080', vantage: 'local' });
    assert.equal(result.stdout, 'café 😀');
    assert.equal(result.exitCode, 0);
    assert.equal(driver.activeRequests.size, 0);
    assert.equal(mock.mock.callCount(), 1);
  } finally {
    mock.mock.restore();
  }
});

test('HTTP probe reports an unavailable service and releases the request', async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(503);
    res.end('fixture unavailable');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const { driver } = await fixture(t, {}, { origin: url });
  const probe = { kind: 'http-probe', url, vantage: 'local' };
  driver.adapters[0].recipes.probe = probe;
  const result = await driver.execute({ ...probe, id: 'unavailable', sessionId: 'test', generation: 1, operation: 'probe' });
  assert.equal(result.ok, true, 'the HTTP exchange completed');
  assert.deepEqual(result.result, { status: 503, stdout: 'fixture unavailable', stderr: '', exitCode: 1, vantage: 'local' });
  assert.equal(driver.activeRequests.size, 0);
});

test('HTTP probe rejects an oversized response without returning partial data', async t => {
  const server = http.createServer((_req, res) => res.end('12345'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const { driver } = await fixture(t, {}, { origin: url });
  const probe = { kind: 'http-probe', url, vantage: 'local', maxOutputBytes: 4 };
  driver.adapters[0].recipes.probe = probe;
  const result = await driver.execute({ ...probe, id: 'response-too-large', sessionId: 'test', generation: 1, operation: 'probe' });
  assert.equal(result.ok, false);
  assert.deepEqual(result.result, { code: 'blocked', detail: 'Probe output limit exceeded' });
  assert.equal(driver.activeRequests.size, 0);
});

test('cancelling an active HTTP probe reports cancellation and removes its request', { timeout: 6000 }, async t => {
  const server = http.createServer(() => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const { driver } = await fixture(t, {}, { origin: url });
  const probe = { kind: 'http-probe', url, vantage: 'local', timeoutMs: 5000 };
  driver.adapters[0].recipes.probe = probe;
  const accepted = once(server, 'request', { signal: AbortSignal.timeout(3500) });
  const pending = driver.execute({ ...probe, id: 'cancelled-probe', sessionId: 'test', generation: 1, operation: 'probe' });
  await accepted;
  driver.cancelProbes();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.deepEqual(result.result, { code: 'blocked', detail: 'Probe cancelled' });
  assert.equal(driver.activeRequests.size, 0);
});

test('a local probe interrupted before HTTP headers is not a service result', async t => {
  const server = http.createServer(req => req.socket.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const { driver } = await fixture(t, {}, { origin: url });
  const probe = { kind: 'http-probe', url, vantage: 'local' };
  driver.adapters[0].recipes.probe = probe;
  const result = await driver.execute({ ...probe, id: 'connection-interrupted', sessionId: 'test', generation: 1, operation: 'probe' });
  assert.equal(result.ok, false);
  assert.equal(result.result.code, 'ECONNRESET');
  assert.equal(result.result.status, undefined);
  assert.equal(driver.activeRequests.size, 0);
});

test('owned loopback forwarder selects ephemeral port, serves exact target, removes exact socket', async t => {
  const target = net.createServer(socket => socket.end('target'));
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  t.after(() => target.close());
  const recipe = { kind: 'local-forwarder', bindAddress: '127.0.0.1', port: 0 };
  const { driver, journal } = await fixture(t, { create: recipe, remove: { kind: 'local-forwarder' } }, { targetPort: target.address().port });
  await persist(driver);
  const created = await driver.execute(effect(recipe, 'create'));
  assert.equal(created.ok, true);
  const actual = await new Promise((resolve, reject) => {
    let text = ''; const socket = net.connect({ host: '127.0.0.1', port: created.result.port });
    socket.on('data', chunk => { text += chunk; }); socket.on('end', () => resolve(text)); socket.on('error', reject);
  });
  assert.equal(actual, 'target');
  await persist(driver, 'remove', created.result.resourceId, 2);
  const removed = await driver.execute(effect({ kind: 'local-forwarder' }, 'remove', 'remove', { resourceId: created.result.resourceId, generation: 2 }));
  assert.equal(removed.ok, true);
  assert.equal(Object.keys(journal.value.owned).length, 0);
});

test('LAN bind needs exact interface and explicit firewall prerequisite', async t => {
  const recipe = { kind: 'local-forwarder', bindAddress: '0.0.0.0' };
  const { driver } = await fixture(t, { create: recipe });
  await persist(driver);
  const result = await driver.execute(effect(recipe, 'create'));
  assert.equal(result.ok, false);
  assert.match(result.result.detail, /Firewall prerequisite/);
});

test('opt-in process observer captures later bounded transient output without journal persistence', async t => {
  const recipe={kind:'spawn',program:process.execPath,args:['-e','console.log("initial-output");setTimeout(()=>console.log("later-output"),100);setInterval(()=>{},1000)'],longRunning:true,collectMs:20,timeoutMs:1000,maxOutputBytes:1000};
  const {driver,journal}=await fixture(t,{create:recipe});driver.observeProcessOutput=true;
  await persist(driver);
  const result=await driver.execute(effect(recipe,'create'));
  assert.equal(result.ok,true);
  await new Promise(resolve=>setTimeout(resolve,150));
  const events=driver.readProcessOutput();
  assert.ok(events.some(event=>event.output.includes('initial-output')));
  assert.ok(events.some(event=>event.output.includes('later-output')));
  assert.ok(events.every(event=>event.resourceId===result.result.resourceId&&Number.isSafeInteger(event.observedAtMs)));
  assert.equal((await readFile(journal.path,'utf8')).includes('later-output'),false);
  assert.equal(driver.readProcessOutput(events.at(-1).sequence).length,0);
});

test('process observer discards an overlong line and resumes at the next newline',()=>{
 const lines=[];
 const driver=new EffectDriver({adapters:[],journal:{},sessionId:'synthetic',resolveProgram:()=>null,
  onProcessOutput:event=>{if(event.completeLine!==undefined)lines.push(event.completeLine);}});
 const resource={id:'fake-child',generation:1,adapterId:'fake',continuityRef:'fake'};
 driver.routeOutputReady.add(resource.id);
 driver.processOutput({id:'output'},resource,'stdout',Buffer.from('x'.repeat(4097)));
 driver.processOutput({id:'output'},resource,'stdout',Buffer.from('\nrecovered\r\n'));
 assert.deepEqual(lines,['recovered']);
});

test('process observer discards a line that exceeds the cap across two chunks', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const effect = { id: 'synthetic-effect' };
  const lines = [];
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  driver.onProcessOutput = row => { if (row.completeLine !== undefined) lines.push(row.completeLine); };
  driver.processOutput(effect, resource, 'stdout', Buffer.from('x'.repeat(4096)));
  driver.processOutput(effect, resource, 'stdout', Buffer.from('y'));
  driver.processOutput(effect, resource, 'stdout', Buffer.from('\nkept\n'));
  assert.deepEqual(lines, ['kept']);
});

test('complete-line output does not mix partial frames from two resources', () => {
  const driver = makeOutputOnlyDriver();
  const first = { id: 'fixture-a', generation: 2, adapterId: 'example' };
  const second = { id: 'fixture-b', generation: 2, adapterId: 'example' };
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([first.id, second.id]);
  const seen = [];
  driver.onProcessOutput = row => {
    if (row.completeLine !== undefined) seen.push([row.resourceId, row.completeLine]);
  };
  driver.processOutput({ id: 'output' }, first, 'stdout', Buffer.from('alpha '));
  driver.processOutput({ id: 'output' }, second, 'stdout', Buffer.from('beta\n'));
  driver.processOutput({ id: 'output' }, first, 'stdout', Buffer.from('done\n'));
  assert.deepEqual(seen, [[second.id, 'beta'], [first.id, 'alpha done']]);
});

test('an ASCII line at exactly the frame limit is delivered once', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'fixture-limit', generation: 2, adapterId: 'example' };
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  const seen = [];
  driver.onProcessOutput = row => {
    if (row.completeLine !== undefined) seen.push(row.completeLine);
  };
  const line = 'x'.repeat(4096);
  driver.processOutput({ id: 'output' }, resource, 'stdout', Buffer.from(line));
  assert.deepEqual(seen, []);
  driver.processOutput({ id: 'output' }, resource, 'stdout', Buffer.from('\n'));
  assert.deepEqual(seen, [line]);
});

test('complete output lines preserve UTF-8 characters split between pipe chunks', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const effect = { id: 'synthetic-effect' };
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  const lines = [];
  driver.onProcessOutput = row => {
    if (row.completeLine !== undefined) lines.push([row.stream, row.completeLine]);
  };
  const output = Buffer.from('caf\u00e9 \ud83d\ude00\n');
  driver.processOutput(effect, resource, 'stdout', output.subarray(0, 4));
  driver.processOutput(effect, resource, 'stderr', Buffer.from('other stream\n'));
  driver.processOutput(effect, resource, 'stdout', output.subarray(4, 8));
  driver.processOutput(effect, resource, 'stdout', output.subarray(8));

  assert.deepEqual(lines, [['stderr', 'other stream'], ['stdout', 'caf\u00e9 \ud83d\ude00']]);
});

test('line framing does not count the CRLF delimiter against the payload cap', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'fixture', generation: 2, adapterId: 'fixture' };
  const effect = { id: 'fixture-effect' };
  const lines = [];
  const exact = 'x'.repeat(4096);
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  driver.onProcessOutput = event => {
    if (event.completeLine !== undefined) lines.push(event.completeLine);
  };

  driver.processOutput(effect, resource, 'stderr', Buffer.from(exact + '\r'));
  assert.deepEqual(lines, []);
  driver.processOutput(effect, resource, 'stderr', Buffer.from('\n'));
  assert.deepEqual(lines.map(line => line.length), [4096]);
  assert.equal(lines[0], exact);

  driver.processOutput(effect, resource, 'stderr', Buffer.from(exact + '\ry\r\nnext\r\n'));
  assert.deepEqual(lines.slice(1), ['next']);
});

test('dummy MCP request body preserves a split UTF-8 code point', async () => {
  const codepoint = Buffer.from('é');
  const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 'café' }));
  const split = bytes.indexOf(codepoint) + 1;
  const request = Readable.from((async function* () {
    yield bytes.subarray(0, split);
    await new Promise(resolve => setImmediate(resolve));
    yield bytes.subarray(split);
  })(), { objectMode: false });
  assert.equal(JSON.parse(await readDummyBody(request)).id, 'café');
});

test('line framing consumes a CRLF delimiter split across chunks exactly once', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'fixture', generation: 2, adapterId: 'fixture' };
  const effect = { id: 'fixture-effect' };
  const lines = [];
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  driver.onProcessOutput = event => {
    if (event.completeLine !== undefined) lines.push(event.completeLine);
  };
  driver.processOutput(effect, resource, 'stderr', Buffer.from('first\r'));
  assert.deepEqual(lines, []);
  driver.processOutput(effect, resource, 'stderr', Buffer.from('\nsecond\r\n'));
  assert.deepEqual(lines, ['first', 'second']);
});

test('a failing output observer does not discard retained diagnostics',()=>{
 const driver=new EffectDriver({adapters:[],journal:{},sessionId:'synthetic',resolveProgram:()=>null,
  observeProcessOutput:true,onProcessOutput:()=>{throw new Error('synthetic observer stopped');}});
 const resource={id:'fake-child',generation:1,adapterId:'fake',continuityRef:'fake'};
 driver.processOutput({id:'first'},resource,'stderr',Buffer.from('first'));
 driver.processOutput({id:'second'},resource,'stderr',Buffer.from('second'));
 const events=driver.readProcessOutput();
 assert.deepEqual(events.map(event=>event.output),['first','second']);
 assert.deepEqual(driver.readProcessOutput(events[0].sequence).map(event=>event.output),['second']);
});

test('owned process output frames complete lines across chunks without diagnostic observation', async t => {
  const { driver } = await fixture(t, {});
  const lines = [];
  driver.onProcessOutput = event => { if (event.completeLine !== undefined) lines.push(event); };
  const resource = { id: 'owned', generation: 2, adapterId: 'adapter', continuityRef: 'ledger-ref' };
  const effect = { id: 'create', generation: 8 };
  driver.processOutput(effect, resource, 'stdout', Buffer.from('https://a.lhr.life\r\n'));
  assert.equal(lines.length, 0, 'initial output is buffered until the create effect is settled');
  driver.routeOutputReady.add(resource.id);
  driver.processOutput(effect, resource, 'stderr', Buffer.from('https://split.'));
  driver.processOutput(effect, resource, 'stdout', Buffer.from('https://b.lhr.'));
  driver.processOutput(effect, resource, 'stdout', Buffer.from('life\n'));
  driver.processOutput(effect, resource, 'stderr', Buffer.from('lhr.life\n'));
  driver.processOutput(effect, resource, 'stdout', Buffer.from(`${'x'.repeat(4097)}\nhttps://c.lhr.life\n`));
  assert.deepEqual(lines.map(line => line.completeLine), ['https://b.lhr.life', 'https://split.lhr.life', 'https://c.lhr.life']);
  assert.deepEqual(lines.map(line => [line.generation, line.adapterId, line.continuityRef]),
    Array.from({ length: 3 }, () => [2, 'adapter', 'ledger-ref']));
  assert.equal(JSON.stringify(driver.journal.value).includes('lhr.life'), false);
});

test('complete output lines preserve UTF-8 characters split between pipe chunks', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const effect = { id: 'synthetic-effect' };
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  const lines = [];
  driver.onProcessOutput = row => {
    if (row.completeLine !== undefined) lines.push([row.stream, row.completeLine]);
  };
  const output = Buffer.from('caf\u00e9 \ud83d\ude00\n');
  driver.processOutput(effect, resource, 'stdout', output.subarray(0, 4));
  driver.processOutput(effect, resource, 'stderr', Buffer.from('other stream\n'));
  driver.processOutput(effect, resource, 'stdout', output.subarray(4, 8));
  driver.processOutput(effect, resource, 'stdout', output.subarray(8));

  assert.deepEqual(lines, [['stderr', 'other stream'], ['stdout', 'caf\u00e9 \ud83d\ude00']]);
});

test('startup output is retained but only ready resources emit complete route lines', () => {
  const driver = makeOutputOnlyDriver();
  const resource = {id: 'fixture', generation: 2, adapterId: 'example'};
  const effect = {id: 'fixture-effect'};
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set();
  const complete = [];
  driver.onProcessOutput = event => {
    if (event.completeLine !== undefined) complete.push(event.completeLine);
  };
  driver.processOutput(effect, resource, 'stdout', Buffer.from('startup\n'));
  driver.routeOutputReady.add(resource.id);
  driver.processOutput(effect, resource, 'stdout', Buffer.from('ready\n'));
  assert.deepEqual(complete, ['ready']);
  assert.deepEqual(driver.readProcessOutput().map(event => event.output), ['startup\n', 'ready\n']);
});

test('consecutive blank complete output lines are not dropped or coalesced', () => {
  const driver = makeOutputOnlyDriver();
  const resource = {id: 'fixture', generation: 2, adapterId: 'example'};
  const effect = {id: 'fixture-effect'};
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  const complete = [];
  driver.onProcessOutput = event => {
    if (event.completeLine !== undefined) complete.push(event.completeLine);
  };
  driver.processOutput(effect, resource, 'stdout', Buffer.from('first\n\n\nlast\n'));
  assert.deepEqual(complete, ['first', '', '', 'last']);
});

test('an observer callback failure does not discard diagnostic output', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const effect = { id: 'synthetic-effect' };
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  const seen = [];
  driver.onProcessOutput = row => {
    if (row.completeLine === 'first') throw new Error('synthetic observer failure');
    if (row.completeLine !== undefined) seen.push(row.completeLine);
  };
  driver.processOutput(effect, resource, 'stdout', Buffer.from('first\nsecond\n'));
  driver.processOutput(effect, resource, 'stdout', Buffer.from('third\n'));
  assert.deepEqual(seen, ['second', 'third']);
  assert.deepEqual(driver.readProcessOutput().map(row => row.output), ['first\nsecond\n', 'third\n']);
});

test('diagnostic reads return independent rows and a noninclusive sequence cursor', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const effect = { id: 'synthetic-effect' };
  driver.processOutput(effect, resource, 'stdout', Buffer.from('one'));
  driver.processOutput(effect, resource, 'stderr', Buffer.from('two'));
  const next = driver.readProcessOutput(1);
  assert.equal(next.length, 1);
  assert.equal(next[0].sequence, 2);
  next[0].output = 'client-local change';
  assert.deepEqual(driver.readProcessOutput().map(row => row.output), ['one', 'two']);
});

test('diagnostic retention evicts the oldest rows at the event count cap', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const effect = { id: 'synthetic-effect' };
  for (let index = 0; index < 130; index++) {
    driver.processOutput(effect, resource, 'stdout', Buffer.from('x'));
  }
  const rows = driver.readProcessOutput();
  assert.equal(rows.length, 128);
  assert.equal(rows[0].sequence, 3);
  assert.equal(rows.at(-1).sequence, 130);
});

test('diagnostic rows keep the newest bytes of an oversized chunk', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const effect = { id: 'synthetic-effect' };
  const tail = 'x'.repeat(8192 - 'end-marker'.length) + 'end-marker';

  driver.processOutput(effect, resource, 'stderr', Buffer.from('old-prefix-' + tail));

  const [row] = driver.readProcessOutput();
  assert.equal(row.stream, 'stderr');
  assert.equal(row.output, tail);
  assert.equal(driver.outputBytes, 8192);
});

test('diagnostic suffix does not split a valid UTF-8 character at the row cap', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const expected = 'x'.repeat(8191);
  driver.processOutput({ id: 'synthetic-effect' }, resource, 'stderr', Buffer.from('é' + expected));
  const [row] = driver.readProcessOutput();
  assert.equal(row.output, expected);
  assert.equal(driver.outputBytes, Buffer.byteLength(expected));
});

test('decoded malformed UTF-8 diagnostic output still stays within the row byte cap', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  driver.processOutput({ id: 'synthetic-effect' }, resource, 'stdout', Buffer.alloc(8192, 0xff));
  const [row] = driver.readProcessOutput();
  assert.ok(row.output.length > 0);
  assert.ok(Buffer.byteLength(row.output) <= 8192);
  assert.equal(driver.outputBytes, Buffer.byteLength(row.output));
});

test('a diagnostic cursor older than retained history starts at the first retained row', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const effect = { id: 'synthetic-effect' };
  for (let index = 0; index < 6; index++) {
    driver.processOutput(effect, resource, 'stdout', Buffer.alloc(8192, 65 + index));
  }

  assert.deepEqual(driver.readProcessOutput(1).map(row => row.sequence), [3, 4, 5, 6]);
  assert.deepEqual(driver.readProcessOutput(6), []);
});

test('diagnostic retention counts multibyte characters by UTF-8 bytes', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  const effect = { id: 'synthetic-effect' };
  const chunk = Buffer.from('é'.repeat(4096));
  for (let index = 0; index < 5; index++) {
    driver.processOutput(effect, resource, 'stdout', chunk);
  }
  const rows = driver.readProcessOutput();
  assert.deepEqual(rows.map(row => row.sequence), [2, 3, 4, 5]);
  assert.equal(rows.reduce((bytes, row) => bytes + Buffer.byteLength(row.output), 0), 32768);
});

test('a callback-only observer does not retain diagnostic rows', () => {
  const driver = makeOutputOnlyDriver();
  driver.observeProcessOutput = false;
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set();
  const output = [];
  driver.onProcessOutput = row => output.push(row.output);
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  driver.processOutput({ id: 'sample' }, resource, 'stdout', Buffer.from('example status'));
  assert.deepEqual(output, ['example status']);
  assert.deepEqual(driver.readProcessOutput(), []);
});

test('a chunk received with no observers does not consume a diagnostic sequence', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'synthetic', generation: 2, adapterId: 'example' };
  driver.observeProcessOutput = false;
  driver.processOutput({ id: 'skipped' }, resource, 'stdout', Buffer.from('unobserved'));
  driver.observeProcessOutput = true;
  driver.processOutput({ id: 'observed' }, resource, 'stdout', Buffer.from('example status'));
  assert.deepEqual(driver.readProcessOutput().map(row => [row.sequence, row.output]), [[1, 'example status']]);
});

function makeOutputOnlyDriver() {
  return Object.assign(Object.create(EffectDriver.prototype), {
    sessionId: 'synthetic-session', observeProcessOutput: true, onProcessOutput: null,
    outputEvents: [], outputBytes: 0, outputSequence: 0, nowMs: () => 100,
  });
}

test('private-materialized process diagnostics never reach retention or callbacks', () => {
  const driver = makeOutputOnlyDriver();
  const callbacks = [];
  driver.onProcessOutput = event => callbacks.push(event);
  const resource = { id: 'synthetic-private', generation: 2, adapterId: 'example', privateMaterialized: true };
  driver.processOutput({ id: 'synthetic-effect' }, resource, 'stderr', Buffer.from('fixture only\n'));
  assert.deepEqual(callbacks, []);
  assert.deepEqual(driver.readProcessOutput(), []);
  assert.equal(driver.outputSequence, 0);
});

test('output without an owned resource yields no diagnostics and consumes no sequence', () => {
  const driver = makeOutputOnlyDriver();
  driver.processOutput({ id: 'missing-resource' }, undefined, 'stderr', Buffer.from('fixture noise'));
  const resource = { id: 'synthetic-existing', generation: 2, adapterId: 'example' };
  driver.processOutput({ id: 'owned-output' }, resource, 'stderr', Buffer.from('recorded fixture'));
  assert.deepEqual(driver.readProcessOutput().map(row => [row.sequence, row.resourceId, row.output]),
    [[1, resource.id, 'recorded fixture']]);
});

test('initial create URL is handled by the core result and never re-emitted as a route change', async t => {
  const recipe = { kind: 'spawn', program, args: ['-e', 'process.stdout.write("https://a.lhr.life\\n");setTimeout(()=>process.stdout.write("https://b.lhr.life\\n"),120);setInterval(()=>{},1000)'],
    timeoutMs: 1000, maxOutputBytes: 4096, longRunning: true, collectMs: 30 };
  const { driver } = await fixture(t, { create: recipe });
  const lines = [];
  let timeout;
  const laterRoute = new Promise((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('Timed out waiting for the later route output')), 2000);
    driver.onProcessOutput = event => {
      if (event.completeLine === undefined) return;
      lines.push(event.completeLine);
      if (event.completeLine === 'https://b.lhr.life') resolve();
    };
  });
  try {
    await persist(driver);
    const result = await driver.execute(effect(recipe, 'create'));
    assert.equal(result.ok, true);
    await laterRoute;
    assert.deepEqual(lines, ['https://b.lhr.life']);
  } finally {
    clearTimeout(timeout);
  }
});

async function exactChildStillRunning(pid, identity) {
  if (await processIdentity(pid) !== identity) return false;
  if (process.platform !== 'linux') return true;
  // Linux may retain a reparented zombie briefly; a zombie is already dead.
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return stat !== null && stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
}

for (const mode of ['normal', 'handled termination']) {
  test(`driver exit retires exact owned child only (${mode})`, { timeout: 6500 }, async t => {
    const { directory } = await fixture(t, {});
    // Bounded independent sibling; never signal it, even during test cleanup.
    const foreign = spawn(process.execPath, ['-e', 'setTimeout(()=>{},7500)'], { stdio: 'ignore' });
    await once(foreign, 'spawn');
    foreign.unref();
    const foreignIdentity = await processIdentity(foreign.pid);
    assert.ok(foreignIdentity);
    const code = `
import { Journal } from ${JSON.stringify(new URL('../../packages/gozar-node/journal.mjs', import.meta.url).href)};
import { EffectDriver } from ${JSON.stringify(new URL('../../packages/gozar-node/driver.mjs', import.meta.url).href)};
import { effect, persist } from ${JSON.stringify(new URL('./helpers.mjs', import.meta.url).href)};
const journal = new Journal(process.argv[1]); await journal.load();
const recipe = { kind: 'spawn', program: process.execPath, longRunning: true, collectMs: 15,
  timeoutMs: 3000, maxOutputBytes: 1024,
  args: ['-e', 'console.log("ready");setTimeout(()=>{},8000)'] };
const adapter = { id: 'fake', audience: 'local', ownership: 'owned', capabilities: { https: false }, recipes: { create: recipe } };
const driver = new EffectDriver({ adapters: [adapter], journal, sessionId: 'test' });
driver.authorize('fake');
const before = process.listenerCount('exit');
await persist(driver);
const created = await driver.execute(effect(recipe, 'create', 'child'));
if (!created.ok) throw new Error('fixture child did not start: ' + JSON.stringify(created));
const record = journal.value.owned[created.result.resourceId];
process.once('SIGTERM', () => process.exit(143));
process.stdin.once('data', () => process.exit(0));
console.log(JSON.stringify({ id: record.id, pid: record.pid, startIdentity: record.startIdentity,
  exitHooks: process.listenerCount('exit') - before }));
`;
    const controller = spawn(process.execPath, ['--input-type=module', '-e', code, directory],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = once(controller, 'close');
    t.after(async () => {
      if (controller.exitCode === null && controller.signalCode === null) controller.kill('SIGKILL');
      await closed;
    });
    let stderr = '';
    controller.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    controller.stdout.setEncoding('utf8');
    const ready = (async () => {
      let output = '';
      for await (const chunk of controller.stdout) {
        output += chunk;
        if (output.includes('\n')) return JSON.parse(output.slice(0, output.indexOf('\n')));
      }
      throw new Error('controller did not report its owned child: ' + stderr);
    })();
    const owned = await ready;
    assert.ok(await exactChildStillRunning(owned.pid, owned.startIdentity));
    if (mode === 'normal') controller.stdin.end('exit\n');
    else controller.kill('SIGTERM');
    assert.deepEqual(await closed, [mode === 'normal' ? 0 : 143, null]);
    const deadline = Date.now() + 1000;
    while (await exactChildStillRunning(owned.pid, owned.startIdentity) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(await exactChildStillRunning(owned.pid, owned.startIdentity), false, 'owned child must not outlive its controller');
    assert.equal(owned.exitHooks, 1, 'one process-exit hook covers live owned children');
    assert.equal(await processIdentity(foreign.pid), foreignIdentity, 'independent sibling remains unchanged');
    const journal = new Journal(directory); await journal.load();
    assert.equal(journal.value.owned[owned.id]?.startIdentity, owned.startIdentity, 'exit does not certify cleanup');
    assert.notEqual(journal.value.owned[owned.id]?.retired, true);
  });
}

test('line framing does not count the CRLF delimiter against the payload cap', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'fixture', generation: 2, adapterId: 'fixture' };
  const effect = { id: 'fixture-effect' };
  const lines = [];
  const exact = 'x'.repeat(4096);
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  driver.onProcessOutput = event => {
    if (event.completeLine !== undefined) lines.push(event.completeLine);
  };

  driver.processOutput(effect, resource, 'stderr', Buffer.from(exact + '\r'));
  assert.deepEqual(lines, []);
  driver.processOutput(effect, resource, 'stderr', Buffer.from('\n'));
  assert.deepEqual(lines.map(line => line.length), [4096]);
  assert.equal(lines[0], exact);

  driver.processOutput(effect, resource, 'stderr', Buffer.from(exact + '\ry\r\nnext\r\n'));
  assert.deepEqual(lines.slice(1), ['next']);
});

test('a timer with no requested delay settles once and leaves no timer entry', async t => {
  const recipe = { kind: 'timer' };
  const { driver } = await fixture(t, { detect: recipe });
  const request = effect(recipe, 'detect', 'timer-default');
  const result = await driver.execute(request);
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { elapsed: true });
  assert.equal(driver.timers.has(request.id), false);
});

test('cancelling an elapsed timer does not poison the next timer', async t => {
  const recipe = { kind: 'timer', delayMs: 1 };
  const { driver } = await fixture(t, { detect: recipe });
  const first = await driver.execute(effect(recipe, 'detect', 'timer-finished'));
  assert.deepEqual(first.result, { elapsed: true });
  driver.cancelTimers();
  assert.equal(driver.timers.size, 0);
  const next = await driver.execute(effect(recipe, 'detect', 'timer-after-finish'));
  assert.equal(next.ok, true);
  assert.deepEqual(next.result, { elapsed: true });
  assert.equal(driver.timers.size, 0);
});

test('cancelling a pending driver timer settles it and removes its timer entry', async t => {
  const recipe = { kind: 'timer', delayMs: 60_000 };
  const { driver } = await fixture(t, { detect: recipe });
  const request = effect(recipe);
  const pending = driver.execute(request);
  assert.equal(driver.timers.has(request.id), true);
  driver.cancelTimers();
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { cancelled: true });
  assert.equal(driver.timers.has(request.id), false);
});

test('cancelling several outstanding timers delivers one settled result for each', async t => {
  const recipe = { kind: 'timer', delayMs: 60_000 };
  const { driver } = await fixture(t, { detect: recipe });
  t.after(() => driver.cancelTimers());
  const requests = ['timer-first', 'timer-second'].map(id => effect(recipe, 'detect', id));
  const pending = requests.map(request => driver.execute(request));
  assert.equal(driver.timers.size, 2);
  driver.cancelTimers();
  driver.cancelTimers();
  const results = await Promise.all(pending);
  assert.deepEqual(results.map(result => [result.ok, result.result]), [
    [true, { cancelled: true }], [true, { cancelled: true }],
  ]);
  assert.equal(driver.timers.size, 0);
});

test('partial stdout and stderr lines for one resource stay independent', () => {
  const driver = makeOutputOnlyDriver();
  const resource = { id: 'fixture-two-streams', generation: 2, adapterId: 'example' };
  driver.routeLineBuffers = new Map();
  driver.routeOutputReady = new Set([resource.id]);
  const seen = [];
  driver.onProcessOutput = row => {
    if (row.completeLine !== undefined) seen.push([row.stream, row.completeLine]);
  };
  const effect = { id: 'fixture-output' };
  driver.processOutput(effect, resource, 'stdout', Buffer.from('stdout '));
  driver.processOutput(effect, resource, 'stderr', Buffer.from('stderr only\n'));
  driver.processOutput(effect, resource, 'stdout', Buffer.from('done\n'));
  assert.deepEqual(seen, [['stderr', 'stderr only'], ['stdout', 'stdout done']]);
});

test('a failed detection subprocess returns its nonzero exit and diagnostic text', async t => {
  const recipe = { ...spawnRecipe, timeoutMs: 5000,
    args: ['-e', 'process.stderr.write("fixture detect failed"); process.exitCode = 17;'] };
  const { driver } = await fixture(t, { detect: recipe });
  const result = await driver.execute(effect(recipe));
  assert.equal(result.ok, true, 'the admitted subprocess completed; its status carries the failure');
  assert.deepEqual(result.result, { stdout: '', stderr: 'fixture detect failed', exitCode: 17 });
});
