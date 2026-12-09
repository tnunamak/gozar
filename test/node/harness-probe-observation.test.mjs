import test from 'node:test';
import assert from 'node:assert/strict';
import { probe } from '../../harness/probe.mjs';

const origin = 'http://127.0.0.1:9';
const nonce = 'fixture-nonce';
function requestFor(tool, events) {
  return async (address, options) => {
    if (address.endsWith('/identity')) return Response.json({ nonce, protocol: 'gozar-harness-v1' });
    if (options.method !== 'POST') return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
    const { method, id } = JSON.parse(options.body);
    const result = {
      initialize: { protocolVersion: '2025-03-26', serverInfo: { nonce } },
      'tools/list': { tools: [{ name: 'identity' }] },
      'tools/call': { content: tool },
    }[method];
    return Response.json({ jsonrpc: '2.0', id, result });
  };
}

test('the harness cancels a still-open stream once it has the timed proof', async t => {
  let cancelled = false;
  const encoder = new TextEncoder();
  let controller;
  const stream = new ReadableStream({ start: control => { controller = control; }, cancel: () => { cancelled = true; } });
  const emit = sequence => controller.enqueue(encoder.encode(
    `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: { nonce, sequence, timestamp: Date.now() } } })}\n\n`,
  ));
  // The second event follows the first by a fixed gap measured from the first emit, so a stalled event loop cannot shrink the gap the probe checks.
  let second;
  const first = setImmediate(() => { emit(1); second = setTimeout(() => emit(2), 190); });
  const fallback = setTimeout(() => { if (!cancelled) controller.close(); }, 800);
  t.after(() => { clearImmediate(first); clearTimeout(second); clearTimeout(fallback); });
  const toolEcho = 'fixture-echo';
  const tool = [{ type: 'text', text: JSON.stringify({ nonce, echo: toolEcho }) }];
  const receipt = await probe({ origin, nonce, toolEcho, request: requestFor(tool, stream) });
  assert.deepEqual(receipt.events.map(event => event.sequence), [1, 2]);
  assert.equal(cancelled, true, 'the observer must stop reading before the upstream closes');
});

test('the harness reports which tool-call evidence is invalid', async () => {
  for (const tool of [[], [{ type: 'text', text: 'not a payload' }]]) {
    await assert.rejects(probe({ origin, nonce, request: requestFor(tool) }), /tool result.*JSON/i);
  }
});
