import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('forward-start prints the address only when the snapshot is on', () => {
  const example = fileURLToPath(new URL('../../examples/forward-start.mjs', import.meta.url));
  // Observe the real example's output using an invented route and no real listener.
  const modules = {
    'node:http': `export function createServer() {
      return { listening: true, once() {}, listen(_port, _host, done) { done(); },
        address() { return {port: 23456}; }, close(done) { done(); }, closeAllConnections() {} };
    }`,
    'node:readline/promises': `export function createInterface() { return { on() {}, close() {} }; }`,
    '@tnunamak/gozar': `export function createServiceVerifier() { return () => false; }
      export const forward = { start() {
        let current = { status: 'ready', address: { url: 'https://not-ready.invalid' }, cleanup: {state: 'confirmed'} };
        return { snapshot() { return current; }, on(_event, callback) {
          queueMicrotask(() => {
            current = { status: 'on', address: { url: 'https://verified.invalid' }, cleanup: {state: 'confirmed'} };
            callback(current);
            setImmediate(() => process.emit('SIGINT'));
          });
          return () => {};
        }, async stop() {} };
      } };`,
  };
  const hook = `import { registerHooks } from 'node:module';
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true });
    const modules = ${JSON.stringify(modules)};
    registerHooks({ resolve(specifier, context, next) {
      if (Object.hasOwn(modules, specifier)) return {
        url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]), shortCircuit: true
      };
      return next(specifier, context);
    } });`;
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), example], {
    encoding: 'utf8', timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Verified address: https:\/\/verified\.invalid/);
  assert.doesNotMatch(result.stdout, /not-ready\.invalid/);
});
