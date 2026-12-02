import test from 'node:test';
import assert from 'node:assert/strict';
import { exec, runner_ } from './journey-world.mjs';

test('a journey runner must exit successfully even when it prints a complete reply', async () => {
  const reply = JSON.stringify({ result: { ready: true } });
  const runFailedChild = () => exec(process.execPath, ['-e', `console.log(${JSON.stringify(reply)}); process.exitCode = 7;`]);
  const run = runner_({}, runFailedChild);
  await assert.rejects(run('statusServices', {}), error => error.code === 7 && error.stdout.trim() === reply);
  const declaredRefusal = await runner_({})('noSuchFixtureOperation', {});
  assert.equal(declaredRefusal.error.code, 'not_implemented');
});
