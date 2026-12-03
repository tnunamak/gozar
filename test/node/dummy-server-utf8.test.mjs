import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { startDummy } from '../../harness/dummy-server.mjs';

test('dummy MCP echo preserves UTF-8 split across HTTP body writes', async t => {
  const service = await startDummy({toolName:'echo'});
  t.after(() => service.close());
  const body = Buffer.from(JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call',
    params:{name:'echo',arguments:{echo:'caf\u00e9'}}}));
  const split = body.indexOf(Buffer.from('\u00e9')) + 1;
  assert.ok(split > 0);
  const result = await new Promise((resolve,reject) => {
    const req = request(service.origin + '/mcp', {method:'POST'}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks))); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.write(body.subarray(0,split), () => setImmediate(() => req.end(body.subarray(split))));
  });
  assert.equal(result.result.structuredContent.echo, 'caf\u00e9');
});

test('aborted incomplete POST does not terminate the dummy server process', async t => {
  const dummyUrl = new URL('../../harness/dummy-server.mjs', import.meta.url).href;
  const script = `import { startDummy } from ${JSON.stringify(dummyUrl)};
    const dummy = await startDummy({ toolName: 'echo' });
    process.once('SIGTERM', () => dummy.close());
    console.log(dummy.origin);`;
  const child = spawn(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'close', { signal: AbortSignal.timeout(12_000) });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    lines.close();
    child.kill('SIGTERM');
    const escalation = setTimeout(() => child.kill('SIGKILL'), 2000);
    try {
      assert.deepEqual(await exited, [0, null], stderr);
    } finally { clearTimeout(escalation); }
  });
  const [origin] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5000) }),
    exited.then(() => assert.fail(`dummy subprocess exited early: ${stderr}`)),
  ]);
  await new Promise((resolve, reject) => {
    const req = request(origin + '/mcp', {
      method: 'POST', headers: { expect: '100-continue', 'content-length': '1024' },
      signal: AbortSignal.timeout(5000),
    });
    req.once('error', reject);
    req.once('continue', () => req.write('{"jsonrpc":"2.0"', () => {
      req.once('close', resolve);
      req.removeListener('error', reject);
      req.on('error', () => {});
      req.destroy();
    }));
    req.flushHeaders();
  });
  const identity = await fetch(origin + '/identity', { signal: AbortSignal.timeout(2000) });
  assert.equal(identity.status, 200);
  assert.equal((await identity.json()).protocol, 'gozar-harness-v1');
});
