// Why a proof did not pass, for the person who has to find out: which step, a reason, how long it took and which limit
// ended it. The reason is a system error's code or one of Gozar's own words for it, never a message, so it holds no path
// of the address, no nonce and no token. It is made for people, but proof-patience.mjs also reads the reason: it decides whether an
// address that fails a re-check stays published while Gozar looks again.
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** A proof's own refusal, with the reason it will show. */
export const proofError = (reason, message) => Object.assign(new Error(message), { proofReason: reason });

const reasonOf = error => [error?.proofReason, error?.cause?.code, error?.code, ['AbortError', 'TimeoutError'].includes(error?.name) ? 'TIMEOUT' : null]
  .find(code => typeof code === 'string' && CODE.test(code)) ?? 'ERROR';

// For a request made with `fetch`, which does not say how far it got: the step its reason names.
const stepOf = reason => /^(ENOTFOUND|EAI_)/.test(reason) ? 'name-server' : /CERT|TLS|SSL|^DEPTH_|^UNABLE_TO_/.test(reason) ? 'tls'
  : /^(ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT)$/.test(reason) ? 'connect' : 'request';

// A verifier, an adapter or an outside validator states a failure; only these words and numbers of it are shown.
const STEPS = ['name-server', 'connect', 'tls', 'request', 'answer', 'check'];
const REQUESTS = ['identity', 'stream', 'application'];
const LIMITS = ['request', 'probe', 'proof'];
const whole = value => Number.isSafeInteger(value) && value >= 0;
const requestOf = value => REQUESTS.includes(value) ? value : null;
const limitOf = value => LIMITS.includes(value?.name) && whole(value.ms) ? { name: value.name, ms: value.ms } : null;
const codeOf = value => typeof value === 'string' && CODE.test(value) ? value : null;

/** A failure as someone else states it, taken field by field. */
export const statedFailure = value => ({ step: STEPS.includes(value?.step) ? value.step : 'check', request: requestOf(value?.request),
  reason: codeOf(value?.reason) ?? 'ERROR', elapsedMs: whole(value?.elapsedMs) ? value.elapsedMs : 0, limit: limitOf(value?.limit) });

/** `progress` is what the verifier wrote while it worked; an error that already carries a reason keeps its step. */
export function failedProof(error, { progress = {}, elapsedMs, limit = null }) {
  const known = error?.proof ?? progress, reason = codeOf(error?.proof?.reason) ?? reasonOf(error);
  return { step: STEPS.includes(known.step) ? known.step : stepOf(reason), request: requestOf(known.request), reason, elapsedMs: Math.max(0, Math.round(elapsedMs)),
    limit: limitOf(limit ?? error?.proof?.limit ?? error?.limit) };
}
