import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeMain } from '../../packages/gozar-node/route-cli.mjs';
import { getRoutePreferences, setRoutePreferences } from '../../packages/gozar-node/route-preferences.mjs';

test('preference set saves all --prefer flags in command-line order', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'gozar-preference-order-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const refs = ['pref_alpha', 'pref_beta', 'pref_gamma'];
  let stdout = '', stderr = '';
  const result = await routeMain([
    'preference', 'set', '--profile-home', profile, '--expected-revision', '0',
    ...refs.flatMap(ref => ['--prefer', ref]), '--json',
  ], {
    api: { getRoutePreferences, setRoutePreferences },
    stdout: { write: value => { stdout += value; } },
    stderr: { write: value => { stderr += value; } },
  });
  assert.equal(result, 0, stderr + stdout);
  assert.deepEqual(JSON.parse(stdout).adapterPreference, refs);
  assert.deepEqual((await getRoutePreferences({ profileHome: profile })).adapterPreference, refs);
});
