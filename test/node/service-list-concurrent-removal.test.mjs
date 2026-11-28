import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addService, removeService, statusServices, withServiceContext } from '../../packages/gozar-node/service.mjs';
import { readRecord } from '../../packages/gozar-node/service-state.mjs';

test('service listing skips only a record removed after enumeration', async t => {
  const home = await fs.mkdtemp(join(tmpdir(), 'gozar-service-listing-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const services = join(home, 'services');
  const gone = 'https://gone.example.invalid', survivor = 'https://survivor.example.invalid';
  const nameOf = origin => createHash('sha256').update(origin).digest('hex') + '.json';
  const gonePath = join(services, nameOf(gone));
  const run = action => withServiceContext({ verify: async () => ({ status: 'unverified', checkedAt: null }) }, action);
  for (const origin of [gone, survivor]) await run(() => addService({ home, origin, target: '127.0.0.1:12345' }));

  const readdir = fs.readdir;
  let intercepted = false;
  const hook = t.mock.method(fs, 'readdir', async (dir, ...args) => {
    const names = await readdir(dir, ...args);
    if (String(dir) === services && !intercepted && names.includes(nameOf(gone))) {
      intercepted = true;
      assert.equal((await removeService({ home, origin: gone })).removed, true);
      await assert.rejects(readRecord(gonePath), { code: 'ENOENT' });
    }
    return names;
  });
  syncBuiltinESMExports();
  try {
    const result = await run(() => statusServices({ home, ownerKeptOnly: true }));
    assert.equal(intercepted, true);
    assert.deepEqual(result.routes.map(route => route.origin), [survivor]);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  await fs.writeFile(join(services, nameOf(survivor)), '{"corrupt":true}', { mode: 0o600 });
  await assert.rejects(run(() => statusServices({ home, ownerKeptOnly: true })));
});
