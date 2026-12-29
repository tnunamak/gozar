// What each fault means for an address that was approved and is still wanted (packages/gozar-node/faults.mjs), a test per row.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { canPass, networkFailure, networkMissing, NO_NETWORK, PASSES } from '../../packages/gozar-node/faults.mjs';

const { frozenErrorCodes } = JSON.parse(readFileSync(new URL('../../runtime/error-normalization.json', import.meta.url), 'utf8'));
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

// Any fault that Gozar does not know, and two that mostly ask for a decision: they count as not passing.
const UNLISTED = ['internal_error', 'handing_back', 'address_changed'];
test('every error code of the contract says whether it can pass by itself', () => {
  assert.deepEqual([...Object.keys(PASSES), ...UNLISTED].sort(), [...frozenErrorCodes].sort());
});
for (const code of ['provider_unavailable', 'verification_failed', 'busy', 'route_not_found', 'candidate_stale', 'configuration_stale',
  'operation_conflict', 'step_changed', 'secret_backend_locked', 'secret_backend_unavailable'])
  test(`${code} can pass by itself`, () => assert.equal(canPass(thrown(code)), true));
for (const code of ['requirements_unsatisfied', 'setup_required', 'invalid_input', 'consent_required', 'consent_unknown', 'consent_expired', 'consent_mismatch',
  'preference_conflict', 'route_conflict', 'ambiguous_route', 'unsupported', 'host_policy_denied', 'artifact_integrity_failed', 'configuration_in_use',
  'configuration_migration_required', 'secret_in_use', 'proof_refresh_unsupported', 'cleanup_debt', 'stopped_by_user', ...UNLISTED])
  test(`${code} needs a person`, () => assert.equal(canPass(thrown(code)), false));

test('any fault without a network can pass, and so can a service that could not be read', () => {
  assert.equal(canPass(thrown('setup_required', { reason: 'network' })), true);
  assert.equal(canPass(thrown('requirements_unsatisfied', { unread: true })), true);
  assert.equal(canPass(undefined), false);
});
