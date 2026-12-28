// What a fault means for an address that somebody approved and still wants, answered here and nowhere else:
//   Does it say anything about the address?  A check that never got out of this computer does not: the address is kept.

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

const always = code => NO_NETWORK[code] === 'always';
/** Was this thrown because this computer has no network path? `reason` is what the route API keeps of it. */
export const networkFailure = error => error?.reason === 'network' ||
  [error, error?.cause, error?.cause?.cause].some(item => always(item?.code) || always(item?.errno));
/** Did this check fail before it could say anything about the address, because this computer has no network path? */
export const networkMissing = failure => always(failure?.reason) || (failure?.step === 'name-server' && NO_NETWORK[failure.reason] === 'name-server');
