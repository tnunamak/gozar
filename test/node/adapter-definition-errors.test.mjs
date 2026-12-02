import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { recipeAdapter } from '../../packages/gozar-node/adapter-runtime.mjs';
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
