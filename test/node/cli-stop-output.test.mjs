import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('stop reports failure instead of success when cleanup is unconfirmed', () => {
  const cli = fileURLToPath(new URL('../../bin/gozar.mjs', import.meta.url));
  // Inject only the observed cleanup result; no session or process is stopped.
  const hook = `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier.endsWith('/session-directory.mjs')) {
        return { url: 'data:text/javascript,' + encodeURIComponent(
          "export async function stopSessionByPort() { return { cleanup: { state: 'unconfirmed', message: 'fixture cleanup remains' } }; }"
        ), shortCircuit: true };
      }
      return next(specifier, context);
    } });
  `;
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), cli, 'stop', '--port', '23456'], {
    encoding: 'utf8', timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.match(result.stdout, /not confirmed stopped.*fixture cleanup remains/);
  assert.doesNotMatch(result.stdout, /Stopped the session/);
  assert.equal(result.status, 1, result.stderr);
});
