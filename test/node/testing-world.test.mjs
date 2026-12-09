import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestingWorld } from '../../packages/gozar-node/testing.mjs';

test('clock tracks elapsed time separately and never waits on a real timer', async () => {
  const { clock } = createTestingWorld({ now: 100, monotonicNow: 7 });
  clock.advance(5);
  await clock.sleep(30);
  assert.deepEqual([clock.now(), clock.monotonicNow()], [135, 12]);
  assert.throws(() => clock.advance(-1), RangeError);
  assert.deepEqual([clock.now(), clock.monotonicNow()], [135, 12]);
  await assert.rejects(() => clock.sleep(Infinity), RangeError);
});

test('interface inventory is copied and the recipe reads its latest snapshot', async () => {
  const interfaces = { demo: [{ address: '192.0.2.2', internal: false }] };
  const { network, effects: [effect] } = createTestingWorld({ interfaces });
  interfaces.demo[0].address = '192.0.2.3';
  assert.equal(network.networkInterfaces().demo[0].address, '192.0.2.2');
  network.networkInterfaces().demo.pop();
  assert.equal(network.networkInterfaces().demo.length, 1);
  network.change({});
  assert.deepEqual(JSON.parse((await effect.handle({ recipe: { kind: 'interfaces' } })).stdout), {
    interfaces: {},
  });
  await assert.rejects(effect.handle({ recipe: { kind: 'unmapped' } }));
});

test('fake process SIGKILL leaves a live orphan and only touches its own table', () => {
  const { processTable } = createTestingWorld();
  const pid = processTable.spawn({ label: 'parent' });
  const child = processTable.spawn({ parentPid: pid, label: 'child' });
  assert.equal(processTable.kill9(pid), true);
  assert.deepEqual(processTable.read(pid).signal, 'SIGKILL');
  assert.equal(processTable.kill9(pid), false);
  assert.equal(processTable.read(child).state, 'running');
  assert.equal(processTable.read(child).parentPid, null);
  assert.equal(processTable.read(child).orphaned, true);
  assert.equal(createTestingWorld().processTable.read(child), null);
});

test('provider script issues, rotates, exits, and restarts independently of the real host', () => {
  const { provider, processTable } = createTestingWorld({ providers: { demo: [
    { kind: 'issue', origin: 'https://first.invalid' },
    { kind: 'rotate', origin: 'https://rotated.invalid' },
    { kind: 'exit', code: 3 },
    { kind: 'restart' },
  ] } });
  const first = provider.next('demo');
  assert.equal(first.generation, 1);
  assert.equal(first.origin, 'https://first.invalid');
  const rotated = provider.next('demo');
  assert.equal(rotated.origin, 'https://rotated.invalid');
  assert.equal(rotated.pid, first.pid);
  assert.equal(provider.next('demo').running, false);
  assert.equal(processTable.read(first.pid).exitCode, 3);
  const restarted = provider.next('demo');
  assert.equal(restarted.generation, 2);
  assert.notEqual(restarted.pid, first.pid);
  assert.equal(restarted.origin, rotated.origin);
  assert.deepEqual(provider.read('demo'), restarted);
  assert.equal(provider.next('demo'), null);
});

test('the secret backend isolates worlds and scopes and copies stored bytes', async () => {
  const { secretBackend } = createTestingWorld();
  const input = { scopeId: 'a', inputId: 'synthetic', revision: '1', bytes: Uint8Array.of(5, 6) };
  const { handle } = await secretBackend.put(input);
  input.bytes[0] = 9;
  const request = { scopeId: 'a', handle };
  const incorrect = { scopeId: 'b', handle };
  const first = await secretBackend.withSecret(request, async bytes => {
    assert.deepEqual([...bytes], [5, 6]);
    bytes[0] = 10;
    return bytes;
  });
  assert.deepEqual([...first], [0, 0]);
  assert.deepEqual(await secretBackend.withSecret(request, async bytes => [...bytes]), [5, 6]);
  assert.deepEqual(await secretBackend.presence(incorrect), { known: true, value: false });
  assert.deepEqual(await secretBackend.delete(incorrect), { deleted: false });
  await assert.rejects(secretBackend.withSecret(incorrect, async bytes => bytes));
  const other = createTestingWorld().secretBackend;
  assert.deepEqual(await other.presence(request), { known: true, value: false });
  assert.notEqual((await other.put(input)).handle, handle);
  assert.deepEqual(await secretBackend.delete(request), { deleted: true });
  assert.deepEqual(await secretBackend.presence(request), { known: true, value: false });
});
