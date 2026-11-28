import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeStatus } from '../../packages/gozar-node/route-view.mjs';

test('legacy session history never presents its old checks or validity as current proof', async t => {
  const home = await mkdtemp(join(tmpdir(), 'gozar-legacy-proof-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, 'port-12345'), sessionId = 'earlier-session';
  await mkdir(directory, { mode: 0o700 });
  const observedAtMs = Date.parse('2026-11-13T12:00:00.000Z');
  const snapshot = {
    sessionId, adapterId: 'history-fixture', phase: 'published-ready',
    published: 'https://history.example.invalid', target: '127.0.0.1:12345',
  };
  const proof = { observedAtMs, expiresAtMs: observedAtMs + 60_000, vantage: 'public',
    tls: true, instanceMatched: true, sse: true };
  await writeFile(join(directory, 'bootstrap.json'), JSON.stringify({ sessionId }), { mode: 0o600 });
  await writeFile(join(directory, 'session.json'), JSON.stringify({
    snapshot, embeddingView: { snapshot, validation: { probeReceipt: proof } },
  }), { mode: 0o600 });

  const handle = { kind: 'session', id: 'port-12345:'+sessionId, generation: 1 };
  const route = await routeStatus({ home, handle }, { adapters: [], now: () => observedAtMs + 1 });
  assert.equal(route.state, 'uncertain');
  assert.equal(route.routeState, 'cleanup-unconfirmed');
  assert.equal(route.cleanup.state, 'unconfirmed');
  assert.equal(route.published, null);
  assert.equal(route.ingress, null);
  assert.equal(route.verification.status, 'unverified');
  assert.deepEqual(route.verification.checks, []);
  assert.equal(route.verification.checkedAt, new Date(observedAtMs).toISOString());
  assert.ok(route.verification.results.length >= 2, 'past checks remain visible as history');
  assert.ok(route.verification.results.every(check => check.status === 'unknown'));
  assert.equal(route.verification.validUntil.known, false);
});
