import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from './journey-world.mjs';
import { scratch } from './route-schema-check.mjs';

const harness = name => new URL(`../../harness/${name}`, import.meta.url);

test('outside observer bundling preserves literals and a module with no entry guard', async t => {
  const dir = await scratch(t);
  for (const name of ['make-outside-probe.mjs', 'outside-request.mjs']) {
    await copyFile(harness(name), join(dir, name));
  }
  await writeFile(join(dir, 'probe.mjs'), `export const message = "export text and if (process.argv[1] are data";`);
  await writeFile(join(dir, 'live-probe.mjs'), "import { message } from './probe.mjs';\nexport const observeLive = () => message");
  await writeFile(join(dir, 'probe-request.json'), JSON.stringify({
    origin: 'https://fixture.invalid', vantage: 'public',
    authorization: { nonceRef: 'nonce', verifierRef: 'verifier', expiresAtMs: Date.now() + 10000 },
    challenge: { nonce: 'challenge', identityPath: '/identity', streamPath: '/stream' },
  }));
  await writeFile(join(dir, 'service-context.json'), JSON.stringify({ serviceNonce: 'service', toolEcho: 'echo' }));
  await exec(process.execPath, [join(dir, 'make-outside-probe.mjs'), dir]);
  const { stdout } = await exec(process.execPath, [join(dir, 'outside-probe.mjs')]);
  assert.equal(JSON.parse(stdout), 'export text and if (process.argv[1] are data');
});

test('the harness rejects an equals-form reserved CLI option during validation', async t => {
  const dir = await scratch(t);
  const options = join(dir, 'options.json');
  const invalidParent = join(dir, 'regular-file');
  await writeFile(options, JSON.stringify(['--port=12345']));
  await writeFile(invalidParent, '');
  const report = join(dir, 'report.json');
  // This path makes workspace creation fail before any live effect, even if argument validation regresses.
  await assert.rejects(exec(process.execPath, [fileURLToPath(harness('drop1a.mjs')),
    '--route', 'localhost-run', '--proof-class', 'remote-executor', '--executor-id', 'fixture-worker',
    '--cli-options', options, '--report', report,
    '--work-directory', join(invalidParent, 'cannot-create')], { env: { ...process.env, GOZAR_TEST_TMPDIR: dir } }), { code: 1 });
  const failure = JSON.parse(await readFile(report, 'utf8'));
  assert.match(failure.error, /Invalid bridge options/);
  assert.deepEqual(failure.commands, []);
  assert.equal(failure.before, undefined);
});
