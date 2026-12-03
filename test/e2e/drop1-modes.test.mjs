import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  await check(supported, /EEXIST/);
  for (const unwanted of [['--home', 'fixture-home'], ['--home=fixture-home'], ['--port=12345'],
    ['--probe-executor-id', 'fixture-worker'], ['--'], ['--probe-request', 'other.json']]) {
    await check([...supported, ...unwanted], /bridge options/i);
  }
  await check([...supported.slice(0, -1), 'too-long'], /--probe-wait-ms/);
  await check([...supported.slice(0, 3), 'other-worker', ...supported.slice(4)], /executor identity/);
});

test('the live harness refuses a held shared lock before observing the provider and releases its own on failure', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gozar-live-contention-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const lock = join(directory, 'gozar-drop1a-live.lock');
  const baseline = join(directory, 'baseline');
  await writeFile(join(directory, 'tailscale'), `#!${process.execPath}
    const fs = require('node:fs');
    if (!['serve', 'funnel'].includes(process.argv[2]) || process.argv[3] !== 'status') process.exit(99);
    if (process.argv[2] === 'serve') {
      fs.appendFileSync(${JSON.stringify(baseline)}, fs.existsSync(${JSON.stringify(lock)}) ? 'locked' : 'unlocked');
      if (process.env.REPLACE_LIVE_LOCK) {
        fs.renameSync(${JSON.stringify(lock)}, ${JSON.stringify(lock + '.original')});
        fs.writeFileSync(${JSON.stringify(lock)}, 'replacement', { flag: 'wx' });
      }
    }
    console.log('{}');`, { mode: 0o700 });
  const entry = fileURLToPath(new URL('../../harness/run.mjs', import.meta.url));
  // Omitting the required origin forces an exit immediately after the stub baseline, before any setup.
  const args = [entry, '--live', '--own-address', '--adapter-id', 'own-address'];
  const run = async extra => {
    const result = await command(process.execPath, args, {
      env: { ...process.env, GOZAR_TEST_TMPDIR: directory, PATH: directory, ...extra },
    });
    assert.equal(result.code, 1, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const acquire = async () => {
    const previous = process.env.GOZAR_TEST_TMPDIR;
    process.env.GOZAR_TEST_TMPDIR = directory;
    try { return await acquireLiveLock('tailscale-private'); }
    finally {
      if (previous === undefined) delete process.env.GOZAR_TEST_TMPDIR;
      else process.env.GOZAR_TEST_TMPDIR = previous;
    }
  };
  const release = await acquire();
  try {
    const report = await run();
    await assert.rejects(readFile(baseline), { code: 'ENOENT' });
    assert.match(report.error, /EEXIST/);
    assert.equal(report.baseline, undefined);
  } finally { await release(); }

  const report = await run();
  assert.match(report.error, /own-address is validate-only and requires/);
  assert.equal(await readFile(baseline, 'utf8'), 'locked');
  await (await acquire())();

  const replaced = await run({ REPLACE_LIVE_LOCK: '1' });
  assert.match(replaced.error, /own-address is validate-only and requires/);
  assert.match(replaced.lockReleaseError, /live lock replaced/);
  assert.equal(await readFile(lock, 'utf8'), 'replacement');
});
