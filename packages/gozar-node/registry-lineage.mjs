// Storage identity versus code identity. A configuration is stored under a stable custodian name, never under a
// content hash that changes with every release. A consent scope holds the provider's operational scope, so changed
// operation is still re-approved and changed words are not (operational-scope.mjs). The content registry id still
// verifies that the code a child runs is the code the host loaded. Prior art: Keychain service/account and VS Code extension id name the
// data; signer or publisher identity authorizes the caller (divan credential-storage entry, commit 3661b2b).

export const BUNDLED_LINEAGE_ID = 'gozar-bundled';

// Registry ids of every published release of the bundled registry whose state this package carries forward.
// Each was recomputed with registryIdentity() from the npm tarball and matches the published integrity:
//   0.4.0 sha512-OeRD1D4I...   0.5.0 sha512-Ia4F/HVi...   0.5.1 sha512-T9gYzZIe...
// The set is closed. A later release needs no entry because it keeps the stable custodian name.
export const PUBLISHED_REGISTRY_IDS = Object.freeze([
  'registry-v1:1abf43a22c7f2a249a649e263f92881a41b1ddb6efb0746dc665f2859ffe096f',
  'registry-v1:009cf0b7d0ee2fe6e21698457150dfecd23235daed30f74b51aca03969e34e7e',
  'registry-v1:95e8ffed8f49f082f266ad801eed598af066c3959e3d11909a4dcbd5d73c2a51',
]);

// Which saved inputs a provider may carry forward is not stored here: the provider's own current declaration decides
// (embedding-state.mjs inputKindsOf). This file names only the earlier registries, to rebuild their old storage scope.
const bundled = Object.freeze({ id: BUNDLED_LINEAGE_ID, replaces: PUBLISHED_REGISTRY_IDS });
export const bundledLineage = () => bundled;
export const isBundledLineage = lineage => lineage === bundled;

// Cleanup admission only. This never authorizes allocation, consent or publication.
export const cleanupRegistryMatches = (recorded, runtime) => recorded === runtime.registryId ||
  isBundledLineage(runtime.lineage) && PUBLISHED_REGISTRY_IDS.includes(recorded);

/**
 * Cleanup admission of one exact route this home holds. The registry id is a content digest, so every release whose provider files
 * change has a new one; it names the code that made a route, not who may remove it. A route is this runtime's to remove when the same
 * registry recorded it, when it is a published predecessor of the bundled registry, or when this runtime's configuration custodian
 * (its lineage: the bundled one, or the one its host declares) holds the use registered for exactly this route: owner, provider, home
 * and handle. Only a registry of the same custodian registers such a use, so a registry of another lineage, or of none, is refused
 * whatever its content, and a record whose owner, provider, home or handle was changed names no held use.
 * `use` is { home, owner, providerId, handle } as the route registered it.
 */
export async function cleanupAdmitted(recorded, use, runtime) {
  if (cleanupRegistryMatches(recorded, runtime)) return true;
  return !!runtime.lineage && await custodianHoldsUse(use, runtime);
}

/** Whether this runtime's configuration custodian holds the use registered for exactly this route. Unreadable is no. */
export async function custodianHoldsUse(use, runtime) {
  if (typeof runtime.embeddingServices?.holdsConfigurationUse !== 'function') return false;
  try { return await runtime.embeddingServices.holdsConfigurationUse(use) === true; } catch { return false; }
}
