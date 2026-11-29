import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { durableAdapters, ensureRoute, reserveSession, withRuntimeContext } from '../../packages/gozar-node/durable-route.mjs';

test('a timed-out observation releases the home reservation without provider writes', { timeout: 2500 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'gozar-observe-deadline-'));
  let abortSeen = false;
  let mutations = 0;
  try {
    // Keep only an admitted built-in declaration; every capability operation below is synthetic.
    const [definitionSource] = await durableAdapters();
    assert.ok(definitionSource, 'an admitted durable declaration must be available');
    const adapterId = definitionSource.id;
    const adapter = {
      id: adapterId,
      durable: {
        definition: definitionSource.durable.definition,
        observe({ signal }) {
          return new Promise((_, reject) => {
            const fallback = setTimeout(() => reject(new Error('fixture observation was not aborted')), 150);
            signal?.addEventListener('abort', () => {
              abortSeen = true;
              clearTimeout(fallback);
              reject(signal.reason);
            }, { once: true });
          });
        },
        put() { mutations++; throw new Error('unexpected write'); },
        delete() { mutations++; throw new Error('unexpected delete'); },
      },
    };
    const routes = join(home, 'routes');
    await mkdir(routes, { mode: 0o700 });
    await mkdir(join(home, 'port-23843'), { mode: 0o700 });
    for (const [routeId, port] of [['first', 23841], ['second', 23842]]) {
      const record = { schemaVersion: 1, routeId, ownership: 'gozar-owned', generation: 1,
        owner: 'fixture', target: '127.0.0.1:' + port, adapterId, state: 'usable' };
      const file = createHash('sha256').update(routeId).digest('hex') + '.json';
      await writeFile(join(routes, file), JSON.stringify(record), { mode: 0o600 });
    }
    await assert.rejects(withRuntimeContext({ observeDeadlineMs: 20 }, () => ensureRoute({
      home, owner: 'fixture', target: '127.0.0.1:23841', usage: { kind: 'durable', routeId: 'first' },
    }, { adapters: [adapter] })), { code: 'provider_observation_timeout' });
    assert.equal(abortSeen, true);
    assert.equal(mutations, 0);
    assert.equal((await reserveSession({ home, port: 23843 })).reserved, true);
  } finally { await rm(home, { recursive: true, force: true }); }
});
