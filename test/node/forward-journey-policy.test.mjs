import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { forwardWays, selectForwardCandidate } from '../../packages/gozar-node/forward-policy.mjs';

const definition = id => JSON.parse(readFileSync(new URL(`../../adapters/providers/${id}/definition.json`, import.meta.url), 'utf8')).adapter;
const provider = ({ providerId, ownership = 'gozar-owned', kind, setup, eligible = false }) => ({ kind,
  candidate: { providerId, ownership, properties: definition(providerId).capabilities, setup, eligible,
    candidateToken: eligible ? 'fixture-candidate' : null, availability: { [kind]: { state: 'available' } } },
});

test('plain LAN HTTP is selectable with disclosed network readers, never as HTTPS', () => {
  const lan = provider({ providerId: 'lan', kind: 'session', setup: { state: 'ready', actions: [] }, eligible: true });
  const candidates = [lan], needs = { reach: 'lan', transport: 'http' }, way = 'lan:session';
  assert.equal(forwardWays({ candidates, needs }).ways[0]?.candidate.providerId, 'lan');
  assert.equal(selectForwardCandidate({ candidates, needs, way }).outcome, 'selected');
  assert.equal(selectForwardCandidate({ candidates, needs: { ...needs, transport: 'https' }, way }).outcome, 'requirements_unsatisfied');
  for (const [field, value] of [['readers', []], ['readers', ['', 'the local network path']], ['readers', [null, 'the local network path']], ['evidenceRef', '']]) {
    const unproven = structuredClone(lan);
    unproven.candidate.properties.traffic[field] = value;
    assert.equal(selectForwardCandidate({ candidates: [unproven], needs, way }).outcome, 'requirements_unsatisfied');
  }
});

test('an owner-run HTTPS address is listed but only offered when chosen and not selected before reach is observed', () => {
  const origin = { id: 'origin', kind: 'provide-value', valueFormat: 'https-origin' };
  const own = provider({ providerId: 'own-address', ownership: 'external-owned', kind: 'durable',
    setup: { state: 'action-required', actions: [origin] } });
  const candidates = [own], way = 'own-address:durable';
  assert.equal(forwardWays({ candidates }).ways[0]?.ready, false);
  assert.equal(selectForwardCandidate({ candidates }).outcome, 'requirements_unsatisfied');
  const offered = selectForwardCandidate({ candidates, way });
  assert.equal(offered.outcome, 'action');
  assert.equal(offered.action, origin);

  const wrongReach = structuredClone(own);
  wrongReach.candidate.properties.reach = 'lan';
  assert.equal(selectForwardCandidate({ candidates: [wrongReach], way }).outcome, 'requirements_unsatisfied');

  const withoutOrigin = structuredClone(own);
  withoutOrigin.candidate.setup.actions[0].id = 'other-field';
  assert.equal(selectForwardCandidate({ candidates: [withoutOrigin], way }).outcome, 'requirements_unsatisfied');

  const originNotOfferedFirst = structuredClone(own);
  originNotOfferedFirst.candidate.setup.actions.unshift({ id: 'other-field', kind: 'provide-value' });
  assert.equal(selectForwardCandidate({ candidates: [originNotOfferedFirst], way }).outcome, 'requirements_unsatisfied');

  for (const extra of [{ step: { purpose: 'authorize' } }, null]) {
    const moreThanOrigin = structuredClone(own);
    if (extra) Object.assign(moreThanOrigin.candidate.setup.actions[0], extra);
    else moreThanOrigin.candidate.setup.actions.push({ id: 'other-field', kind: 'provide-value' });
    assert.equal(selectForwardCandidate({ candidates: [moreThanOrigin], way }).outcome, 'requirements_unsatisfied');
  }

  const ready = structuredClone(own);
  Object.assign(ready.candidate, { eligible: true, candidateToken: 'fixture-candidate', setup: { state: 'ready', actions: [] } });
  assert.equal(selectForwardCandidate({ candidates: [ready], way }).outcome, 'requirements_unsatisfied');
  ready.candidate.properties.reach = 'internet';
  assert.equal(selectForwardCandidate({ candidates: [ready], way }).outcome, 'selected');
  assert.equal(selectForwardCandidate({ candidates: [ready] }).outcome, 'requirements_unsatisfied');
});
