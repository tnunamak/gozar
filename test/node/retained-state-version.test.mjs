import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openAttachedRoute} from '../../packages/gozar-node/attached-route.mjs';

test('reopening a session with future saved state refuses without changing the saved route', async t => {
  const home = await mkdtemp(join(tmpdir(), 'gozar-retained-version-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const handle = {kind: 'session', id: 'port-18765', generation: 1};
  const directory = join(home, 'retained');
  await mkdir(directory, {mode: 0o700});
  const prior = JSON.stringify({schemaVersion: 1, execution: 'generic-session-v1', handle});
  const state = JSON.stringify({schemaVersion: 2, handle, lastView: {cleanup: {state: 'confirmed'}}});
  await writeFile(join(directory, 'bootstrap.json'), prior, {mode: 0o600});
  await writeFile(join(directory, 'state.json'), state, {mode: 0o600});
  const request = {
    schemaVersion: 1, owner: 'fixture-owner', target: '127.0.0.1:18765', home,
    usage: {kind: 'session', lifetimeMs: 900_000},
    requirements: {reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'none', protocols: []},
    approval: {candidateToken: 'fixture', disclosureRevision: 'fixture'}, wait: 'allocated',
  };
  let started = 0;
  const failure = await openAttachedRoute(request, {
    adapters: [],
    sessionExecution: {handle, directory, redeemed: {}},
    // This is the first host-side entry after the retained state would have
    // been deleted. Throw here so a failing test never starts a controller.
    embeddingServices: {async resolveIdentity() {
      started += 1;
      throw new Error('fixture stopped before controller start');
    }},
  }).then(() => null, error => error);
  assert.equal(failure?.code, 'unsupported');
  assert.equal(started, 0);
  assert.equal(await readFile(join(directory, 'bootstrap.json'), 'utf8'), prior);
  assert.equal(await readFile(join(directory, 'state.json'), 'utf8'), state);
});
