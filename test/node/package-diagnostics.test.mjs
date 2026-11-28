import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

test('package check names the malformed candidate file without echoing its contents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gozar-package-diagnostics-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, 'scripts/check-package.mjs');
  await mkdir(dirname(script), { recursive: true });
  await copyFile(new URL('../../scripts/check-package.mjs', import.meta.url), script);
  const put = async (path, contents, options) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents, options);
  };
  await put('packages/gozar-node/core.mjs', 'export async function loadCore() {}');
  await put('packages/gozar-core/generated/package.json', '{"type":"commonjs","license":"Apache-2.0"}');
  await put('packages/gozar-core/generated/gozar_core_bg.wasm', Buffer.from([0, 97, 115, 109]));
  await put('bin/npm', '#!/bin/sh\nprintf \'%s\\n\' \'[{"files":[]}]\'\n', { mode: 0o700 });
  const marker = 'MALFORMED_CONTENT_MUST_NOT_LEAK';
  await put('adapters/manifest.json', marker);

  const run = spawnSync(process.execPath, [script], {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, PATH: join(root, 'bin') + delimiter + process.env.PATH },
  });
  assert.ifError(run.error);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /Invalid JSON in adapters\/manifest\.json/);
  assert.match(run.stderr, /repair[^\n]*rerun/i);
  assert.doesNotMatch(run.stderr + run.stdout, new RegExp(marker));
});
