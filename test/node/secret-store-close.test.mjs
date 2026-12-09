import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { storeSecret } from '../../packages/gozar-node/secret-store.mjs';

test('a failed secret file close still clears the exact write buffer', async t => {
  const home = await fs.mkdtemp(join(tmpdir(), 'gozar-secret-close-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const originalOpen = fs.open;
  const failure = new Error('synthetic close failure');
  let written;
  fs.open = async (...args) => {
    if (!/\/secrets\/sec_[a-f0-9]{32}$/.test(String(args[0]))) return originalOpen(...args);
    return {
      async writeFile(bytes) {
        written = bytes;
        assert.equal(bytes.toString(), 'synthetic');
      },
      async sync() {},
      async close() { throw failure; },
    };
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(storeSecret({ home, value: 'synthetic' }), error => error === failure);
    assert.ok(written?.every(byte => byte === 0));
  } finally {
    fs.open = originalOpen;
    syncBuiltinESMExports();
  }
});
