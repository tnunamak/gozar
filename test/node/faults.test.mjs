// What each fault means for an address that was approved and is still wanted (packages/gozar-node/faults.mjs), a test per row.
import assert from 'node:assert/strict';
import test from 'node:test';
import { networkFailure, networkMissing, NO_NETWORK } from '../../packages/gozar-node/faults.mjs';

const thrown = (code, extra = {}) => Object.assign(new Error('fixture'), { code, ...extra });

for (const [reason, when] of Object.entries({ ENETUNREACH: 'always', ENETDOWN: 'always', EHOSTUNREACH: 'always', EADDRNOTAVAIL: 'always', EAI_AGAIN: 'always',
  TIMEOUT: 'name-server', ETIMEDOUT: 'name-server', ECONNREFUSED: 'name-server', ECONNRESET: 'name-server', UND_ERR_CONNECT_TIMEOUT: 'name-server',
  ENOTFOUND: 'never', DNS_NO_ADDRESS: 'never', DNS_PRIVATE_ADDRESS: 'never', HTTP_502: 'never', WRONG_INSTANCE: 'never', HOST_UNREACHABLE: 'never', CERT_HAS_EXPIRED: 'never' }))
  test(`${reason} ${{ always: 'never says anything about the address', 'name-server': 'says nothing about the address while the name server is asked', never: 'is about the address' }[when]}`, () => {
    assert.equal(NO_NETWORK[reason] ?? 'never', when);
    assert.equal(networkMissing({ step: 'name-server', reason }), when !== 'never');
    for (const step of ['connect', 'tls', 'request', 'answer', 'check']) assert.equal(networkMissing({ step, reason }), when === 'always', step);
    // The same fault as a thrown error gives the same answer.
    assert.equal(networkFailure(thrown(reason)), when === 'always');
    assert.equal(networkFailure(thrown('provider_unavailable', { cause: thrown(reason) })), when === 'always');
  });
