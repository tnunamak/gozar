import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { effectError, mapProviderError, recipeAdapter, runtimeFailure } from '../../packages/gozar-node/adapter-runtime.mjs';
import { scratch } from './route-schema-check.mjs';

test('missing, malformed and null recipe definitions report typed load failures', async t => {
  const directory = await scratch(t);
  const location = name => join(directory, name + '.json');
  await writeFile(location('malformed'), '{"adapter":');
  await writeFile(location('null'), 'null');
  for (const name of ['missing', 'malformed', 'null']) {
    assert.throws(() => recipeAdapter({ definition: location(name) }), { code: 'internal_error', adapterId: '(unknown)' }, name);
  }
});

test('provider errors preserve the typed code and omit provider-supplied text', () => {
  for (const code of ['precondition_failed', 'unsupported', 'provider_unavailable', 'setup_required']) {
    const mapped = mapProviderError(effectError(code, 'synthetic provider detail'));
    assert.equal(mapped.code, code);
    assert.doesNotMatch(mapped.message, /synthetic provider detail/);
  }
  const own = runtimeFailure(effectError('setup_required', 'Check the installed connector'));
  assert.equal(mapProviderError(own), own);
});
