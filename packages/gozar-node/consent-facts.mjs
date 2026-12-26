// consent-v1 is an encoding contract. Changing its meaning requires a new version.
import { createHash } from 'node:crypto';
import { validateShape } from './adapter-runtime.mjs';
import { approvedAction } from './setup-approval.mjs';
import { operationalScopeOf } from './operational-scope.mjs';
const invalid = () => { throw Object.assign(new Error('Consent data must be unambiguous JSON'), { code: 'invalid_input' }); };

export function canonicalConsentValue(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : invalid();
  if (typeof value !== 'object' || ancestors.has(value)) return invalid();
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== 'string')) return invalid();
  const next = new Set(ancestors).add(value);
  if (Array.isArray(value)) {
    if (keys.length !== value.length + 1 || keys.some(key => key !== 'length' && !/^(0|[1-9][0-9]*)$/.test(key))) return invalid();
    return Array.from({ length: value.length }, (_, index) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !('value' in descriptor)) return invalid();
      return canonicalConsentValue(descriptor.value, next);
    });
  }
  return Object.fromEntries(keys.sort().map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor.enumerable || !('value' in descriptor)) return invalid();
    return [key, canonicalConsentValue(descriptor.value, next)];
  }));
}

export function consentFactRows(facts) {
  if (!Array.isArray(facts)) return invalid();
  const seen = new Set(), rows = [];
  for (const fact of facts) {
    canonicalConsentValue(fact);
    if (!fact || ['id', 'label', 'group', 'source'].some(key => typeof fact[key] !== 'string' || !fact[key]) ||
        typeof fact.known !== 'boolean' || typeof fact.affectsConsent !== 'boolean' || seen.has(fact.id)) return invalid();
    seen.add(fact.id);
    if (!(fact.value === null || ['string', 'boolean', 'number'].includes(typeof fact.value)) ||
        (!fact.known && (typeof fact.reason !== 'string' || !fact.reason)) ||
        (fact.reason !== undefined && fact.reason !== null && typeof fact.reason !== 'string')) return invalid();
    if (fact.affectsConsent) rows.push({ id: fact.id, label: fact.label, value: fact.known ? fact.value : null,
      known: fact.known, reason: fact.reason ?? null, group: fact.group, affectsConsent: true, source: fact.source });
  }
  return rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** A fact's label is a word for a person. Its id and value are what an approval covers. */
export const approvedFactRows = rows => rows.map(({ label, ...approved }) => approved);

// `canonicalInput` is what an app shows, labels included. The digest is over the same input without the labels.
export function consentReview({ scope, typedDisclosures, facts }) {
  const canonicalInput = canonicalConsentValue({ version: 'consent-v1', scope, typedDisclosures, facts: consentFactRows(facts) });
  // The registry identity stays in the shown scope for cleanup and storage, but an approval is bound to `operationalScope` instead.
  const { registryId, ...rest } = canonicalInput.scope;
  const approvedScope = 'operationalScope' in canonicalInput.scope ? rest : canonicalInput.scope;
  const canonicalJson = JSON.stringify({ ...canonicalInput, scope: approvedScope, facts: approvedFactRows(canonicalInput.facts) });
  return { canonicalInput, canonicalJson, consentFactsDigest: `consent-v1:${createHash('sha256').update(canonicalJson, 'utf8').digest('hex')}` };
}

// Compatibility evidence exists only on reviews produced from the loaded adapter definition; it is not a field a
// caller can set in a catalog or a saved record. Keep the approved digest unchanged and compare a reconstructed
// historical digest with exactly one substituted operational scope. A list never carries over transitively.
const compatibility = new WeakMap();
const scopePattern = /^operational-v1:[0-9a-f]{64}$/;
const digestPattern = /^consent-v1:[0-9a-f]{64}$/;

export function consentMatches(approvedDigest, current) {
  if (typeof approvedDigest !== 'string' || !digestPattern.test(approvedDigest) || !current ||
      typeof current.consentFactsDigest !== 'string' || !digestPattern.test(current.consentFactsDigest)) return false;
  if (approvedDigest === current.consentFactsDigest) return true;
  const trusted = compatibility.get(current);
  if (!trusted || trusted.digest !== current.consentFactsDigest) return false;
  try {
    const input = current.canonicalInput ?? { scope: current.scope, typedDisclosures: current.disclosures, facts: current.facts };
    const recomputed = consentReview(input);
    return recomputed.canonicalJson === trusted.canonicalJson && trusted.approvedDigests.includes(approvedDigest);
  } catch { return false; }
}

// Keep the selected fields explicit: observations and polling dates do not grant authority.
export function routeConsentReview({ registryId, adapter, providerId, usage, configuration, target, origin, ownership, properties, disclosure, facts }) {
  // `portInAddress` and `portNote` are display hints written for an app to show; they grant nothing. Leaving them out
  // keeps a route approved before they existed verified: its approved digest is the one computed today.
  const { portInAddress, portNote, ...address } = properties.address;
  const cost = canonicalConsentValue(properties.cost);
  if (validateShape('Cost', cost).length) return invalid();
  const review = consentReview({ scope: { kind: 'route', registryId, operationalScope: operationalScopeOf(adapter, registryId), providerId, configurationRevision: configuration.revision,
    scopeId: configuration.scopeId, query: { usage, reach: properties.reach, transport: properties.transport, target, expectedOrigin: origin ?? null } },
  typedDisclosures: { ownership, reach: properties.reach, transport: properties.transport, traffic: properties.traffic,
    address, cost, lifetimes: properties.lifetimes,
    supervision: properties.supervision, protocols: properties.protocols, disclosure },
    facts });
  const earlier = adapter?.definition?.approvedScopes;
  const scope = review.canonicalInput.scope;
  if (adapter?.id === providerId && Number.isInteger(adapter.definition.operationalRevision) &&
      scopePattern.test(scope.operationalScope) && Array.isArray(earlier) && earlier.every(value => typeof value === 'string' && scopePattern.test(value)) &&
      new Set(earlier).size === earlier.length) {
    const approvedDigests = earlier.map(operationalScope => consentReview({ ...review.canonicalInput,
      scope: { ...scope, operationalScope } }).consentFactsDigest);
    compatibility.set(review, { digest: review.consentFactsDigest, canonicalJson: review.canonicalJson, approvedDigests });
  }
  return review;
}

// A browser handoff is live authorization data, even when its action is public.
export function safeSetupAction(action) {
  const { consent, review, ...safe } = canonicalConsentValue(action);
  if (safe.step?.browser) delete safe.href;
  return safe;
}
export const needsSetupOperation = action => !!action?.step;

export function setupConsentReview({ registryId, adapter, providerId, configuration, draftId = null, action, facts, operation }) {
  // Words (label, help, instructions, placeholders, `person`, `obtainUrl`) are not part of an approval, so rewording them never asks
  // anyone to approve the action again. See setup-approval.mjs for what stays.
  const approved = approvedAction(safeSetupAction(action));
  return consentReview({ scope: { kind: 'setup', registryId, operationalScope: operationalScopeOf(adapter, registryId), scopeId: configuration.scopeId, providerId,
    configurationRevision: configuration.revision, draftId, actionId: action.id,
    disclosureRevision: action.disclosure.revision, actionDigest: action.digest, ...(operation && {operation}) },
    typedDisclosures: { action: approved }, facts });
}

/** Display exactly the redacted authority-bearing values; timestamps carry no approval. */
export function consentSnapshot(review){
  const snapshot = structuredClone({scope:review.canonicalInput.scope,consentFactsDigest:review.consentFactsDigest,
    facts:review.canonicalInput.facts.map(row=>({...row,asOf:null})),disclosures:review.canonicalInput.typedDisclosures});
  const trusted = compatibility.get(review);
  if (trusted) compatibility.set(snapshot, trusted);
  return snapshot;
}
