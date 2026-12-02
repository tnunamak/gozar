import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { startEmbeddingBroker } from '../../packages/gozar-node/embedding-broker.mjs';
import { scratch } from './route-schema-check.mjs';

test('closing the host broker waits for its asynchronous loss notification', async t => {
  const home = await scratch(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let notifications = 0, finished = false;
  const broker = await startEmbeddingBroker({
    home, services: {}, identity: { instanceId: 'fixture', bootId: 'fixture-boot' },
    onLoss: async () => { notifications++; entered.resolve(); await release.promise; finished = true; },
  });
  const closing = broker.close();
  try {
    await entered.promise;
    const alsoClosing = broker.close();
    const bound = new AbortController();
    try {
      const settled = await Promise.race([
        closing.then(() => true), alsoClosing.then(() => true), setTimeout(300, false, { signal: bound.signal }),
      ]);
      assert.equal(settled, false, 'neither close may return while the callback is held');
    } finally {
      bound.abort();
      release.resolve();
      await alsoClosing;
    }
    await closing;
    assert.equal(finished, true);
    assert.equal(notifications, 1);
  } finally {
    release.resolve();
    await closing;
  }
});
