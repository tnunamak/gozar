import test from 'node:test';
import assert from 'node:assert/strict';
import { createProbeChallenge, executeTrustedProbe } from '../../harness/probe-receipt.mjs';
import { pollOutsideReceipt, probe, validateReceipt } from '../../harness/probe.mjs';
import { startDummy } from '../../harness/dummy-server.mjs';

test('fresh challenge labels alone cannot manufacture an external executor capability', async () => {
  const challenge = createProbeChallenge({ origin: 'https://proof.invalid', nonce: 'fixture', vantage: 'public', executorId: 'fixture-executor' });
  await assert.rejects(executeTrustedProbe(challenge, { identity: challenge.executorId, vantage: 'public', remote: true }), /capability/);
  await assert.rejects(executeTrustedProbe(challenge, { identity: challenge.executorId, vantage: 'public', execute() {} }), /remote/);
});

test('actual plain HTTP/MCP/timed SSE receipt cannot be promoted to public TLS', async () => {
  const server = await startDummy();
  try {
    const challenge = createProbeChallenge({ origin: server.origin, nonce: server.nonce, vantage: 'public', executorId: 'claimed-fixture-executor' });
    const receipt = await probe(challenge);
    assert.equal(receipt.tls, false); assert.equal(receipt.vantage, 'local');
    await assert.rejects(executeTrustedProbe(challenge, { identity: challenge.executorId, vantage: 'public', remote: true, execute: async () => receipt }), /vantage/);
  } finally { await server.close(); }
});

test('receipt conversion binds exact nonce/verifier/origin, expiry, remote execution and protocol observations', async () => {
  // Synthetic validator evidence only: this test never claims a real outside observation.
  const now = Date.now();
  const challenge = createProbeChallenge({ origin: 'https://fixture.invalid', nonce: 'fixture', vantage: 'public', executorId: 'fixture-job', nowMs: now - 1000 });
  const receipt = { ...challenge, remote: true, startedAt: now - 900, finishedAt: now - 100,
    observedAtMs: now - 100, expiresAtMs: now + 1000, tls: true, identity: true, mcp: true, toolCall: true, toolResult: { nonce: challenge.nonce, echo: challenge.toolEcho },
    events: [{ nonce: 'fixture', sequence: 1, timestamp: now - 800, receivedAt: now - 700 }, { nonce: 'fixture', sequence: 2, timestamp: now - 500, receivedAt: now - 400 }] };
  const capability = { identity: 'fixture-job', vantage: 'public', remote: true, execute: async () => receipt };
  const result = await executeTrustedProbe(challenge, capability);
  assert.equal(result.probeReceipt.remote, true); assert.equal(result.probeReceipt.sse, true); assert.equal(result.probeReceipt.oauthDcr, false);
  for (const patch of [{ nonceRef: 'stale' }, { verifierRef: 'other' }, { remote: false }, { expiresAtMs: now - 1 }, { origin: 'https://wrong.invalid' }]) {
    await assert.rejects(executeTrustedProbe(challenge, { ...capability, execute: async () => ({ ...receipt, ...patch }) }));
  }
  const premature = { ...receipt, observedAtMs: receipt.finishedAt - 1 };
  await assert.rejects(executeTrustedProbe(challenge, { ...capability, execute: async () => premature }), /fresh receipt/);
  const extended = { ...challenge, expiresAtMs: challenge.issuedAt + 60_000 };
  const deliveredAt = now + 45_000;
  const delayed = { ...receipt, expiresAtMs: extended.expiresAtMs };
  const delayedCapability = { ...capability, execute: async () => delayed };
  assert.equal((await executeTrustedProbe(extended, delayedCapability, { now: () => deliveredAt })).receipt, delayed);
  let clock = deliveredAt;
  await assert.rejects(executeTrustedProbe(extended, { ...delayedCapability, execute: async () => {
    clock = extended.expiresAtMs;
    return delayed;
  } }, { now: () => clock }), /fresh receipt/);
});

test('a matching but stale local receipt fails the current-time check', () => {
  const now = Date.now();
  const issuedAt = now - 31_000;
  const context = { origin: 'http://fixture.invalid', nonce: 'fixture', issuedAt, vantage: 'local', requireTls: false };
  const receipt = { ...context, executorId: 'local-node', startedAt: issuedAt, finishedAt: issuedAt + 500,
    identity: true, mcp: true, toolCall: true, toolResult: { nonce: context.nonce, echo: 'echo' },
    events: [100, 400].map((offset, index) => ({ nonce: context.nonce, sequence: index + 1,
      timestamp: issuedAt + offset, receivedAt: issuedAt + offset })) };
  assert.throws(() => validateReceipt(receipt, context), /fresh receipt/);
});

test('outside receipt deposit retries absent and partial JSON within its deadline', async () => {
  const partial = '{"ready":';
  let time = 0;
  let calls = 0;
  const absent = Object.assign(new Error('receipt absent'), { code: 'ENOENT' });
  const clock = { now: () => time, delay: async ms => { time += ms; }, timeoutMs: 750, intervalMs: 250 };
  assert.deepEqual(await pollOutsideReceipt('synthetic', {
    ...clock, read: async () => {
      if (++calls === 1) throw absent;
      return calls === 2 ? partial : '{"ready":true}';
    },
  }), { ready: true });
  assert.equal(calls, 3);
  time = 0;
  await assert.rejects(pollOutsideReceipt('synthetic', { ...clock, read: async () => partial }), SyntaxError);
  assert.equal(time, 750);
  time = 0;
  assert.equal(await pollOutsideReceipt('synthetic', { ...clock, read: async () => { throw absent; } }), undefined);
  assert.equal(time, 750);
  time = 0;
  assert.equal(await pollOutsideReceipt('synthetic', {
    ...clock, read: async () => { time = 750; return '{"ready":true}'; },
  }), undefined);
  time = 0;
  const denied = Object.assign(new Error('read failed'), { code: 'EACCES' });
  await assert.rejects(pollOutsideReceipt('synthetic', {
    ...clock, read: async () => { throw denied; },
  }), error => error === denied);
  assert.equal(time, 0);
});


test('outside receipt deadline bounds a stalled read and requests cancellation', async () => {
  let signal, finish, watchdog;
  const read = (_path, options) => { signal = options.signal; return new Promise(resolve => { finish = resolve; }); };
  try {
    const result = await Promise.race([
      pollOutsideReceipt('synthetic', { read, timeoutMs: 20 }),
      new Promise(resolve => { watchdog = setTimeout(() => resolve('read still pending'), 1000); }),
    ]);
    assert.equal(result, undefined, 'a stalled read must not outlive the receipt deadline');
    assert.equal(signal.aborted, true);
    finish('{"late":true}');
  } finally { clearTimeout(watchdog); }
});

test('outside receipt deadline preserves an earlier parse failure when the next read stalls', async () => {
  let reads = 0, watchdog;
  try {
    await assert.rejects(Promise.race([
      pollOutsideReceipt('synthetic', {
        timeoutMs: 20, intervalMs: 1,
        read: async () => ++reads === 1 ? '{' : new Promise(() => {}),
      }),
      new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error('read still pending')), 1000); }),
    ]), SyntaxError);
  } finally { clearTimeout(watchdog); }
});
