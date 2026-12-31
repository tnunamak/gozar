import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { command } from '../../harness/process.mjs';
import { acquireLiveLock } from '../../harness/live-safety.mjs';

for (const route of ['tailscale-private', 'lan']) test(`${route} refuses a public relay substitute before live baseline or allocation`, async () => {
  const result = await command(process.execPath, [fileURLToPath(new URL('../../harness/drop1a.mjs', import.meta.url)), '--route', route, '--proof-class', 'public-relay']);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.result, 'failed'); assert.match(report.error, /genuine appropriate peer/);
  assert.deepEqual(report.commands, []); assert.equal(report.before, undefined); assert.equal(report.realRoute, false);
});

test('own-address refuses an unowned ingress substitute before any live work', async () => {
  const result = await command(process.execPath, [fileURLToPath(new URL('../../harness/drop1a.mjs', import.meta.url)), '--route', 'own-address']);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout);
  assert.match(report.error, /disposable independently owned ingress/);
  assert.deepEqual(report.commands, []); assert.equal(report.before, undefined);
});

test('Drop1a accepts only scoped bridge arguments before any live work', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gozar-bridge-options-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const optionsPath = join(directory, 'options.json');
  // A file in place of the run directory prevents acquiring a lock even on the old code.
  const workDirectory = join(directory, 'blocked');
  await writeFile(workDirectory, '');
  const args = [fileURLToPath(new URL('../../harness/drop1a.mjs', import.meta.url)),
    '--route', 'tailscale-private', '--proof-class', 'remote-executor',
    '--executor-id', 'fixture-worker', '--cli-options', optionsPath, '--work-directory', workDirectory];
  const supported = ['--probe-directory', join(workDirectory, 'private-probes'),
    '--probe-executor-id', 'fixture-worker', '--probe-wait-ms', '30000'];
  async function check(extra, expected) {
    await writeFile(optionsPath, JSON.stringify(extra));
    const result = await command(process.execPath, args, { env: { ...process.env, GOZAR_TEST_TMPDIR: directory } });
    assert.equal(result.code, 1);
    const report = JSON.parse(result.stdout);
    assert.match(report.error, expected);
    assert.deepEqual(report.commands, []);
    assert.equal(report.before, undefined);
  }
  await check(supported, /session CLI has no probe bridge/);
  for (const unwanted of [['--home', 'fixture-home'], ['--home=fixture-home'], ['--port=12345'],
    ['--probe-executor-id', 'fixture-worker'], ['--'], ['--probe-request', 'other.json']]) {
    await check([...supported, ...unwanted], /bridge options/i);
  }
  await check([...supported.slice(0, -1), 'too-long'], /--probe-wait-ms/);
  await check([...supported.slice(0, 3), 'other-worker', ...supported.slice(4)], /executor identity/);
});

test('a competing live check cannot take the lock or release a replacement', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gozar-live-contention-'));
  const previous = process.env.GOZAR_TEST_TMPDIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.GOZAR_TEST_TMPDIR;
    else process.env.GOZAR_TEST_TMPDIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  process.env.GOZAR_TEST_TMPDIR = directory;
  const lock = join(directory, 'gozar-drop1a-live.lock');
  const release = await acquireLiveLock('tailscale-funnel');
  await assert.rejects(acquireLiveLock('localhost-run'), { code: 'EEXIST' });
  await release();
  const again = await acquireLiveLock('localhost-run');
  await rename(lock, lock + '.original');
  await writeFile(lock, 'replacement', { flag: 'wx' });
  await assert.rejects(again(), /live lock replaced/);
  assert.equal(await readFile(lock, 'utf8'), 'replacement');
});
