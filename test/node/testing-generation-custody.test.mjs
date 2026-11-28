import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

test('late older route result cannot add teardown custody beside a newer active result', async () => {
  const facade = new URL('../../packages/gozar-node/testing.mjs', import.meta.url);
  const key = Symbol.for('gozar.testing-generation-custody.fixture');
  const defer = () => Promise.withResolvers();
  const old = defer(), recent = defer(), closed = [];
  let disposed = 0;
  const state = { api: {
    ensureRoute: ({ fixture }) => fixture === 'old' ? old.promise : recent.promise,
    async closeRoute({ handle }) {
      closed.push(handle.generation);
      return { handle, cleanup: { state: 'confirmed' } };
    },
  }, dispose: async () => { disposed++; } };
  globalThis[key] = state;
  const prelude = "const fixture = globalThis[Symbol.for('gozar.testing-generation-custody.fixture')];";
  const modules = new Map([
    ['./route-api.mjs', prelude + 'export const createRouteApi = () => fixture.api;'],
    ['./attached-route.mjs', prelude + 'export const disposeTestingRouteHosts = () => fixture.dispose();'],
    ['./service-state.mjs', 'export const canonicalHome = async home => home; export const verification = () => {};'],
    ['./adapter-runtime.mjs', 'export const createReadContext = () => {};'],
    ['./error-normalizer.mjs', 'export const gozarError = (code, message) => Object.assign(new Error(message), { code });'],
    ['./route-view.mjs', 'export const projectSession = () => {}, projectDurable = () => {}, projectAttached = () => {};'],
    ['./embedding-state.mjs', 'export const enrichRoute = () => {};'],
    ['./testing-network.mjs', 'export const testingFetch = () => { throw new Error("unexpected network fixture call"); };'],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === facade.href && modules.has(specifier)) {
        return { url: 'data:text/javascript,' + encodeURIComponent(modules.get(specifier)), shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { createTestingGozar } = await import(facade.href);
    const harness = await createTestingGozar({ effects: [] });
    const route = generation => ({ handle: { kind: 'session', id: 'fixture-route', generation }, cleanup: { state: 'none' } });
    const home = '/synthetic-home';
    const older = harness.gozar.ensureRoute({ home, fixture: 'old' });
    const newer = harness.gozar.ensureRoute({ home, fixture: 'new' });
    recent.resolve(route(2));
    assert.equal((await newer).handle.generation, 2);
    old.resolve(route(1));
    assert.equal((await older).handle.generation, 1);
    await harness.close();
    await harness.close();
    assert.deepEqual(closed, [2]);
    assert.equal(disposed, 1);
  } finally {
    hooks.deregister();
    delete globalThis[key];
  }
});
