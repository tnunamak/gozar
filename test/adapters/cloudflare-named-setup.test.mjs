import assert from 'node:assert/strict';
import test from 'node:test';
import cloudflareNamed from '../../adapters/providers/cloudflare-named/index.mjs';

const opaqueHandle = Object.freeze({ fixture: true });

test('token setup gives safe recovery guidance when private storage cannot be read', async () => {
  const marker = 'SYNTHETIC_PRIVATE_STORAGE_DETAIL';
  await assert.rejects(cloudflareNamed.setup({ withSecret: async () => {
    throw Object.assign(new Error(marker), { code: 'EIO' });
  } }, 'token', opaqueHandle), error => {
    assert.equal(error.code, 'setup_required');
    assert.match(error.message, /could not read.*private storage/i);
    assert.match(error.message, /provide the tunnel token again and retry/i);
    assert.doesNotMatch(error.stack, new RegExp(marker));
    return true;
  });
});

test('token setup still accepts valid bytes and asks again for empty bytes', async () => {
  const withBytes = value => ({ withSecret: async (handle, visit) => {
    assert.equal(handle, opaqueHandle);
    return visit(new TextEncoder().encode(value));
  } });
  assert.deepEqual(await cloudflareNamed.setup(withBytes('fixture-value'), 'token', opaqueHandle),
    { state: 'complete', nextAction: null });
  const invalid = await cloudflareNamed.setup(withBytes('   '), 'token', opaqueHandle);
  assert.equal(invalid.state, 'blocked');
  assert.equal(invalid.nextAction.id, 'token');
});

test('token setup does not reclassify callback exceptions or explicit denial as a storage read failure', async () => {
  const validationError = new TypeError('invalid callback argument');
  const invalidBytes = { get length() { throw validationError; } };
  await assert.rejects(cloudflareNamed.setup({ withSecret: async (_handle, visit) => visit(invalidBytes) },
    'token', opaqueHandle), error => error === validationError);
  await assert.rejects(cloudflareNamed.setup({ withSecret: async () => {
    throw Object.assign(new Error('synthetic policy denial'), { code: 'permission_denied' });
  } }, 'token', opaqueHandle), { code: 'permission_denied' });
});
