// What a fault means for an address that somebody approved and still wants. Two questions, answered here and nowhere else:
//   Does it say anything about the address?  A check that never got out of this computer does not: the address is kept.
//   Can it pass by itself?                   Then Gozar waits and tries again. If not, the person is told, as at a first start.

/**
 * System errors and proof reasons (proof-failure.mjs) of a check that says nothing about the address.
 *   'always'       this computer has no way to the network, whatever it was doing
 *   'name-server'  only while the name server was asked, which comes before anything about the address is known. At a later step the
 *                  same reason is about the address. A name server that answers was reached, whatever it said.
 */
export const NO_NETWORK = Object.freeze({
  ENETUNREACH: 'always',
  ENETDOWN: 'always',
  EHOSTUNREACH: 'always',
  EADDRNOTAVAIL: 'always',
  EAI_AGAIN: 'always',
  TIMEOUT: 'name-server',
  ETIMEDOUT: 'name-server',
  ECONNREFUSED: 'name-server',
  ECONNRESET: 'name-server',
  UND_ERR_CONNECT_TIMEOUT: 'name-server',
});

/**
 * Can a fault with this code pass while nobody does anything? A code that is not listed can't: `internal_error` is any fault that
 * Gozar does not know, and `handing_back` and `address_changed` mostly ask for a decision.
 */
export const PASSES = Object.freeze({
  provider_unavailable: true,
  verification_failed: true,
  busy: true,
  route_not_found: true,             // the next try opens a new address
  candidate_stale: true,             // the next try reads the list again, and so for the four below
  configuration_stale: true,
  operation_conflict: true,
  step_changed: true,
  secret_backend_locked: true,       // it opens when the person signs in to the computer
  secret_backend_unavailable: true,
  requirements_unsatisfied: false,   // unless the approved service could not be read: `error.unread`
  setup_required: false,
  invalid_input: false,
  consent_required: false,
  consent_unknown: false,
  consent_expired: false,
  consent_mismatch: false,
  preference_conflict: false,
  route_conflict: false,             // another program or another app holds it
  ambiguous_route: false,
  unsupported: false,
  host_policy_denied: false,
  artifact_integrity_failed: false,
  configuration_in_use: false,
  configuration_migration_required: false,
  secret_in_use: false,
  proof_refresh_unsupported: false,
  cleanup_debt: false,               // the library's own verdict; a removal that only got no answer has no code
  stopped_by_user: false,
});

const always = code => NO_NETWORK[code] === 'always';
/** Was this thrown because this computer has no network path? `reason` is what the route API keeps of it. */
export const networkFailure = error => error?.reason === 'network' ||
  [error, error?.cause, error?.cause?.cause].some(item => always(item?.code) || always(item?.errno));
/** Did this check fail before it could say anything about the address, because this computer has no network path? */
export const networkMissing = failure => always(failure?.reason) || (failure?.step === 'name-server' && NO_NETWORK[failure.reason] === 'name-server');
/** Can this error, as the route API throws it, pass by itself? */
export const canPass = error => networkFailure(error) || error?.unread === true || PASSES[error?.code] === true;
