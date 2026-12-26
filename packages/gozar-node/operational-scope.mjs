// What a route or setup approval is bound to about the code that runs it. Pure: no IO, no provider ids.
//
// The registry identity (`registry-identity.mjs`) hashes every provider file byte for byte. That is the right check that the code a child
// process runs is the code the host loaded, but it moves when only a sentence changes, and an approval bound to it asks again after every
// release. An approval is bound to the provider's operational scope instead: everything its definition and its plan declare except
// words, plus `operationalRevision`, which its authors raise whenever a provider module changes what it does. The guard test in
// `test/node/operational-modules.test.mjs` fails on any module edit until the author decides which it is. A provider that declares no
// `operationalRevision` (a host's own adapter, a test fixture) keeps the full registry identity, so it never loses coverage.
import { createHash } from 'node:crypto';

const DEFINITION_WORDS = ['label', 'needs', 'person', 'setupCopy', 'notOfferedReason', 'approvedScopes'];

const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, canonical(value[key])]))
    : value;

/** A definition without its words: the fact `label`s, each usage's `needs` sentence and the display fields. */
export function operationalDefinition(definition) {
  const out = {};
  for (const [key, value] of Object.entries(definition)) {
    if (DEFINITION_WORDS.includes(key)) continue;
    if (key === 'facts' && Array.isArray(value)) out[key] = value.map(({ label, ...fact }) => fact);
    else if (key === 'byUsage' && value && typeof value === 'object')
      out[key] = Object.fromEntries(Object.entries(value).map(([kind, entry]) => [kind, (({ needs, ...rest }) => rest)(entry)]));
    else out[key] = value;
  }
  return out;
}

/**
 * The scope a consent digest holds for one adapter: the operational scope when the adapter declares an `operationalRevision`, otherwise
 * the full registry identity.
 */
export function operationalScopeOf(adapter, registryId) {
  const definition = adapter?.definition;
  if (!Number.isInteger(definition?.operationalRevision)) return registryId;
  const body = canonical({ definition: operationalDefinition(definition), plan: adapter.operationalDefinition ?? null });
  return `operational-v1:${createHash('sha256').update(JSON.stringify(body)).digest('hex')}`;
}
