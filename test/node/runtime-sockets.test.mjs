import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';

const implementation = new URL('../../packages/gozar-node/runtime-sockets.mjs', import.meta.url);
const unixOnly = { skip: typeof process.getuid !== 'function' };
const disposable = async t => {
  const dir = await mkdtemp(join(await realpath('/tmp'), 'gz-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const closeServer = server => server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve();
async function ping(path) {
  const socket = net.createConnection(path);
  try {
    socket.setTimeout(3000, () => socket.destroy(new Error('fixture socket timed out')));
    const [body] = await once(socket, 'data');
    return body.toString();
  } finally { socket.destroy(); }
}

test('short runtime socket foundation', unixOnly, async t => {
  // The base intentionally lacks the module. Assert this as a red, not a module-loading error.
  await assert.doesNotReject(() => access(implementation), 'the runtime endpoint implementation must exist');
  const { allocateRuntimeSocket, resolveRuntimeSocket } = await import(implementation.href);

  await t.test('real cells have bounded paths and retire without touching each other', async t => {
    const serverA = net.createServer(socket => socket.end('app A'));
    const serverB = net.createServer(socket => socket.end('app B'));
    t.after(() => Promise.all([closeServer(serverA), closeServer(serverB)]));
    const parent = await disposable(t);
    const a = await allocateRuntimeSocket(parent);
    const b = await allocateRuntimeSocket(parent);
    assert.notEqual(a.path, b.path);
    assert.ok(Buffer.byteLength(a.path, 'utf8') <= 103);
    const first = await a.bind(serverA);
    const second = await b.bind(serverB);
    assert.equal(first.version, 1);
    assert.match(first.root.ino, /^\d+$/);
    assert.match(first.socket.dev, /^\d+$/);
    assert.equal((await lstat(dirname(a.path))).mode & 0o777, 0o700);
    assert.equal((await lstat(a.path)).mode & 0o777, 0o600);
    assert.deepEqual(await resolveRuntimeSocket({ runtimeSocket: first }), { kind: 'bound', path: a.path });
    assert.equal(await ping(first.path), 'app A');
    assert.equal((await a.retire()).state, 'confirmed');
    await assert.rejects(lstat(dirname(a.path)), { code: 'ENOENT' });
    assert.equal(await ping(second.path), 'app B');
    assert.equal((await b.retire()).state, 'confirmed');
  });

  await t.test('over-budget roots are refused before making a child', async t => {
    const parent = await disposable(t);
    const deep = join(parent, 'é'.repeat(50));
    await mkdir(deep, { mode: 0o700 });
    await assert.rejects(allocateRuntimeSocket(deep), error => {
      // The refusal says what to do: the numbers, a shorter socketDirectory or none, and that the home and TMPDIR do not matter.
      assert.equal(error.code, 'invalid_input');
      assert.match(error.message, /too long: its runtime socket path would be \d+ bytes, and the most a portable Unix socket path can be is 103\./);
      assert.match(error.message, /Pass a socketDirectory of at most \d+ bytes to createGozar, or leave it unset to use \/tmp\./);
      assert.match(error.message, /The Gozar home and TMPDIR do not affect this path\./);
      return true;
    });
    assert.deepEqual(await readdir(deep), []);
  });

  await t.test('retiring an unbound allocation preserves an unrelated entry or directory', async t => {
    const parent = await disposable(t);
    const a = await allocateRuntimeSocket(parent);
    const child = dirname(a.path), marker = join(child, 'fixture.txt');
    await writeFile(marker, 'untouched');
    assert.equal((await a.retire()).state, 'unconfirmed');
    assert.equal((await lstat(marker)).isFile(), true);
    await rm(marker);
    assert.equal((await a.retire()).state, 'confirmed');

    const b = await allocateRuntimeSocket(parent);
    const other = dirname(b.path);
    await rename(other, other + '-old');
    await mkdir(other, { mode: 0o700 });
    await writeFile(join(other, 'fixture.txt'), 'other directory');
    assert.equal((await b.retire()).state, 'unconfirmed');
    assert.equal((await lstat(join(other, 'fixture.txt'))).isFile(), true);
  });

  await t.test('a live replacement socket survives retirement of the original allocation', async t => {
    let endpoint, moved;
    const original = net.createServer(socket => socket.end('original'));
    const foreign = net.createServer(socket => socket.end('replacement'));
    // Dispose listeners before the parent's recursive fixture cleanup.
    t.after(async () => {
      await closeServer(foreign);
      if (moved) await rename(moved, endpoint.path);
      if (endpoint) assert.equal((await endpoint.retire()).state, 'confirmed');
      await closeServer(original);
    });
    const parent = await disposable(t);
    endpoint = await allocateRuntimeSocket(parent);
    await endpoint.bind(original);
    moved = endpoint.path + '.original';
    await rename(endpoint.path, moved);
    await new Promise((resolve, reject) => {
      foreign.once('error', reject); foreign.listen(endpoint.path, resolve);
    });
    assert.equal((await endpoint.retire()).state, 'unconfirmed');
    assert.equal(await ping(endpoint.path), 'replacement');
    assert.equal(original.listening, true);
  });

  await t.test('malformed or mismatched descriptions do not choose a legacy path', async t => {
    const server = net.createServer();
    t.after(() => closeServer(server));
    const parent = await disposable(t);
    const endpoint = await allocateRuntimeSocket(parent);
    const descriptor = await endpoint.bind(server);
    const legacyPath = join(parent, 'legacy.sock');
    assert.deepEqual(await resolveRuntimeSocket({}, { legacyPath }), { kind: 'legacy', path: legacyPath });
    await assert.rejects(resolveRuntimeSocket({ runtimeSocket: null }, { legacyPath }), { code: 'invalid_input' });
    const mismatch = { ...descriptor, socket: { ...descriptor.socket, ino: '0' } };
    await assert.rejects(resolveRuntimeSocket({ runtimeSocket: mismatch }, { legacyPath }), { code: 'invalid_input' });
    assert.equal((await endpoint.retire()).state, 'confirmed');
    await assert.rejects(resolveRuntimeSocket({ runtimeSocket: descriptor }, { legacyPath }), { code: 'invalid_input', gone: true });
  });

  await t.test('retiring during bind does not publish a descriptor or keep the listener', async t => {
    const server = net.createServer();
    t.after(() => closeServer(server));
    const parent = await disposable(t);
    const endpoint = await allocateRuntimeSocket(parent);
    const binding = assert.rejects(endpoint.bind(server), /retirement already requested/);
    const retiring = endpoint.retire();
    await binding;
    assert.equal((await retiring).state, 'confirmed');
    assert.equal(server.listening, false);
    await assert.rejects(lstat(dirname(endpoint.path)), { code: 'ENOENT' });
  });

  // A controller that ends by itself retires its endpoint while a close command is still waiting for its answer on a connection.
  await t.test('a caller that must still answer joins a retirement that waits for its connection', { timeout: 20_000 }, async t => {
    const served = [];
    const server = net.createServer(socket => { served.push(socket); socket.on('error', () => {}); });
    t.after(() => { for (const socket of served) socket.destroy(); return closeServer(server); });
    const endpoint = await allocateRuntimeSocket(await disposable(t));
    const { path } = await endpoint.bind(server);
    const client = net.createConnection(path); t.after(() => client.destroy());
    const accepted = once(server, 'connection');
    await once(client, 'connect'); await accepted;
    let ended = false;
    const ending = endpoint.retire().then(result => { ended = true; return result; });
    while (server.listening) await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(ended, false, 'an ordinary retirement waits for the open connection');
    assert.equal((await endpoint.retire({ leaveConnected: true })).state, 'confirmed');
    assert.equal((await ending).state, 'confirmed');
    const answer = once(client, 'data');
    served[0].end('closed');
    assert.equal(String((await answer)[0]), 'closed', 'the waiting caller still gets its answer');
  });

  await t.test('two callers that close at the same late moment are both answered', { timeout: 20_000 }, async t => {
    const served = [];
    const server = net.createServer(socket => { served.push(socket); socket.on('error', () => {}); });
    t.after(() => { for (const socket of served) socket.destroy(); return closeServer(server); });
    const endpoint = await allocateRuntimeSocket(await disposable(t));
    const { path } = await endpoint.bind(server);
    const clients = [];
    for (let i = 0; i < 2; i++) {
      const accepted = once(server, 'connection'), client = net.createConnection(path);
      clients.push(client); t.after(() => client.destroy());
      await once(client, 'connect'); await accepted;
    }
    const ending = endpoint.retire();
    while (server.listening) await new Promise(resolve => setTimeout(resolve, 5));
    const closes = await Promise.all([endpoint.retire({ leaveConnected: true }), endpoint.retire({ leaveConnected: true })]);
    assert.deepEqual([...closes, await ending].map(result => result.state), ['confirmed', 'confirmed', 'confirmed']);
    const answers = clients.map(client => once(client, 'data'));
    for (const socket of served) socket.end('closed');
    assert.deepEqual((await Promise.all(answers)).map(([data]) => String(data)), ['closed', 'closed']);
    await assert.rejects(lstat(dirname(path)), { code: 'ENOENT' });
  });
});
