// When a published address that fails a re-check is withdrawn. Fake clock: awake time only moves when a test moves it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { RECHECK_PAUSES_MS, WITHDRAW_WITHIN_MS, inconclusive, proofPatience } from '../../packages/gozar-node/proof-patience.mjs';

const timeout = { step: 'name-server', reason: 'TIMEOUT' };
/** Moves the clock one second at a time, as the controller's tick does, and answers each planned look with `answer(look)`. */
function run(answer, { until = 60_000 } = {}) {
  const patience = proofPatience(), looks = [];
  let at = 0, published = patience.failed(timeout, at);
  while (published && patience.waiting && at < until) {
    at += 1_000;
    const due = patience.tick(at);
    if (due === 'withdraw') published = false;
    if (due !== 'check') continue;
    looks.push(at);
    const failure = answer(looks.length);
    if (failure === 'hangs') continue;
    if (failure) published = patience.failed(failure, at); else patience.reset();
  }
  return { published, at, looks };
}

test('one failed check and then a good one: the address was never withdrawn', () => {
  assert.deepEqual(run(() => null), { published: true, at: 1_000, looks: [1_000] });
});

test('three failed checks and then a good one: still never withdrawn', () => {
  assert.deepEqual(run(look => look < 3 ? timeout : null), { published: true, at: 7_000, looks: [1_000, 3_000, 7_000] });
});

test('a dead address is withdrawn after the fourth failed check', () => {
  assert.deepEqual(run(() => timeout), { published: false, at: 7_000, looks: [1_000, 3_000, 7_000] });
});

test('a check that never comes back cannot keep the address past the bound', () => {
  assert.deepEqual(run(() => 'hangs'), { published: false, at: WITHDRAW_WITHIN_MS, looks: [1_000] });
});

test('a planned look is not used up while the check before it is still ending', () => {
  const patience = proofPatience();
  patience.failed(timeout, 0);
  assert.equal(patience.tick(1_000, true), null);
  assert.equal(patience.tick(3_000, true), null);
  assert.equal(patience.tick(4_000), 'check', 'it comes as soon as that check is over');
  assert.equal(patience.tick(5_000), null, 'and only once');
  assert.equal(patience.tick(WITHDRAW_WITHIN_MS, true), 'withdraw', 'the bound does not wait for anything');
});

test('the bound leaves room for three checks that each use their whole 5 s', () => {
  assert.equal(RECHECK_PAUSES_MS.reduce((sum, ms) => sum + ms, 0) + 3 * 5_000, WITHDRAW_WITHIN_MS);
});

test('an answer from something else withdraws at once, also in the middle of a doubt', () => {
  assert.equal(proofPatience().failed({ step: 'answer', reason: 'WRONG_INSTANCE' }, 0), false);
  assert.deepEqual(run(() => ({ step: 'answer', reason: 'WRONG_INSTANCE' })), { published: false, at: 1_000, looks: [1_000] });
});

test('a good check starts the count again', () => {
  const patience = proofPatience();
  for (let round = 0; round < 10; round++) {
    assert.equal(patience.failed(timeout, round * 60_000), true);
    patience.reset();
    assert.equal(patience.waiting, false);
    assert.equal(patience.tick(round * 60_000 + 30_000), null, 'nothing is due for a healthy address');
  }
});

test('which failures leave the address in doubt', () => {
  for (const [step, reason] of [['name-server', 'TIMEOUT'], ['name-server', 'DNS_NO_ADDRESS'], ['name-server', 'CERT_HAS_EXPIRED'], ['connect', 'ECONNREFUSED'],
    ['request', 'TIMEOUT'], ['request', 'ECONNRESET'], ['answer', 'HTTP_502'], ['answer', 'HTTP_429'], ['answer', 'FRAMES_BUFFERED']])
    assert.equal(inconclusive({ step, reason }), true, `${step} ${reason}`);
  for (const [step, reason] of [['name-server', 'DNS_PRIVATE_ADDRESS'], ['tls', 'CERT_HAS_EXPIRED'], ['tls', 'PEER_MISMATCH'], ['answer', 'REDIRECT'], ['answer', 'HTTP_404'], ['answer', 'HTTP_500'],
    ['answer', 'WRONG_INSTANCE'], ['answer', 'BAD_CONTENT_TYPE'], ['check', 'NOT_VERIFIED'], ['check', 'OBSERVATION_DISCARDED'], ['check', 'ERROR']])
    assert.equal(inconclusive({ step, reason }), false, `${step} ${reason}`);
  assert.equal(inconclusive(undefined), false, 'a failure without a reason is not a doubt');
});
