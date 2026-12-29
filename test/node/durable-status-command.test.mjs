import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { statusRoutes } from '../../packages/gozar-node/durable-route.mjs';

test('read-only status shows the documented route flag in the command for a stopped route', async t => {
  const home = await mkdtemp(join(tmpdir(), 'gozar-status-text-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'routes');
  await mkdir(dir, { mode: 0o700 });
  const routeId = 'fixture-route';
  const path = join(dir, createHash('sha256').update(routeId).digest('hex') + '.stopped');
  const fixture = JSON.stringify({ schemaVersion: 1, routeId, stoppedAt: '2026-01-01T00:00:00.000Z' });
  await writeFile(path, fixture, { mode: 0o600 });
  const status = await statusRoutes({ home });
  assert.equal(status.stoppedRoutes[0].allow, `gozar allow --route fixture-route --home '${home}'`);
  assert.equal(await readFile(path, 'utf8'), fixture);
});
