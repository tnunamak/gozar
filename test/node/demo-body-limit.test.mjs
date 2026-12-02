import test from 'node:test';
import assert from 'node:assert/strict';
import { startDummy } from '../../harness/dummy-server.mjs';

test('the demo server limits MCP request bodies by UTF-8 bytes', async t => {
  const dummy = await startDummy({ toolName: 'echo' });
  t.after(dummy.close);
  const request = echo => fetch(dummy.origin + '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { echo } } }),
  });
  const small = await request('café');
  assert.equal(small.status, 200);
  assert.equal((await small.json()).result.structuredContent.echo, 'café');
  const large = await request('é'.repeat(9000));
  assert.equal(large.status, 413);
  await large.text();
});
