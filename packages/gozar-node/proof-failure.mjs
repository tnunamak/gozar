// Why a proof did not pass, for the person who has to find out: which step, a reason, how long it took and which limit
// ended it. The reason is a system error's code or one of Gozar's own words for it, never a message, so it holds no path
// of the address, no nonce and no token. It decides nothing.
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** A proof's own refusal, with the reason it will show. */
export const proofError = (reason, message) => Object.assign(new Error(message), { proofReason: reason });

const reasonOf = error => [error?.proofReason, error?.cause?.code, error?.code, ['AbortError', 'TimeoutError'].includes(error?.name) ? 'TIMEOUT' : null]
  .find(code => typeof code === 'string' && CODE.test(code)) ?? 'ERROR';

// For a request made with `fetch`, which does not say how far it got: the step its reason names.
const stepOf = reason => /^(ENOTFOUND|EAI_)/.test(reason) ? 'name-server' : /CERT|TLS|SSL|^DEPTH_|^UNABLE_TO_/.test(reason) ? 'tls'
  : /^(ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT)$/.test(reason) ? 'connect' : 'request';

/** `progress` is what the verifier wrote while it worked; an error that already carries a reason keeps its step. */
export function failedProof(error, { progress = {}, elapsedMs, limit = null }) {
  const known = error?.proof ?? progress, reason = error?.proof?.reason ?? reasonOf(error);
  return { step: known.step ?? stepOf(reason), request: known.request ?? null, reason, elapsedMs: Math.max(0, Math.round(elapsedMs)),
    limit: limit ?? error?.proof?.limit ?? error?.limit ?? null };
}
