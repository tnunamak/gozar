import test from 'node:test';
import assert from 'node:assert/strict';
import { probe } from '../../harness/probe.mjs';

function fixtureRequest({ content, holdStream }) {
  const nonce = 'probe-nonce';
  const echo = 'probe-echo';
  const issuedAt = Date.now() - 1000;
  const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  let call = 0;
  const request = async (_url, options = {}) => {
    call += 1;
    if (call === 1) return json({ nonce, protocol: 'gozar-harness-v1' });
    if (call === 2) return json({ result: { protocolVersion: '2025-03-26', serverInfo: { nonce } } });
    if (call === 3 || call === 4) {
      const id = JSON.parse(options.body).id;
      const result = call === 3 ? { tools: [{ name: 'identity' }] } : { content };
      return json({ jsonrpc: '2.0', id, result });
    }
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        const send = (sequence) => controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: { nonce, sequence, timestamp: issuedAt + sequence * 200 } } })}\n\n`));
        send(1);
        setTimeout(() => {
          send(2);
          if (!holdStream) controller.close();
        }, 120);
        if (holdStream) options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };
  return { nonce, echo, issuedAt, request };
}

test('probe returns after the two required notifications while SSE stays open', async () => {
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => timeout(Math.min(ms, 300));
  const fixture = fixtureRequest({ content: [{ type: 'text', text: JSON.stringify({ nonce: 'probe-nonce', echo: 'probe-echo' }) }], holdStream: true });
  try {
    const started = Date.now();
    const receipt = await probe({ origin: 'http://probe.invalid', nonce: fixture.nonce, issuedAt: fixture.issuedAt, toolEcho: fixture.echo, request: fixture.request });
    assert.equal(receipt.events.length, 2);
    assert.ok(Date.now() - started < 280, 'did not wait for the open stream timeout');
  } finally {
    AbortSignal.timeout = timeout;
  }
});

test('probe finds the JSON tool result after a text preamble', async () => {
  const fixture = fixtureRequest({ content: [
    { type: 'text', text: 'The identity challenge result follows.' },
    { type: 'text', text: JSON.stringify({ nonce: 'probe-nonce', echo: 'probe-echo' }) },
  ], holdStream: false });
  const receipt = await probe({ origin: 'http://probe.invalid', nonce: fixture.nonce, issuedAt: fixture.issuedAt, toolEcho: fixture.echo, request: fixture.request });
  assert.deepEqual(receipt.toolResult, { nonce: fixture.nonce, echo: fixture.echo });
});
