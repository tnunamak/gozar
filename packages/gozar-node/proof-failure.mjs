// Why a proof did not pass, for the person who has to find out: which step, a reason, how long it took and which limit
// ended it. The reason is a system error's code or one of Gozar's own words for it, never a message, so it holds no path
// of the address, no nonce and no token. It is made for people, but proof-patience.mjs also reads the reason: it decides whether an
// address that fails a re-check stays published while Gozar looks again.
import { inconclusive } from './proof-patience.mjs';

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

// Errors that say this computer has no network path, not that a route or its controller is gone.
const NETWORK_ERRORS = new Set(['ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'EAI_AGAIN']);
/** Was this thrown because this computer has no network path? `reason` is what the route API keeps of it. */
export const networkFailure = error => error?.reason === 'network' ||
  [error, error?.cause, error?.cause?.cause].some(item => NETWORK_ERRORS.has(item?.code) || NETWORK_ERRORS.has(item?.errno));
// No connection to the name server, which comes before anything about the address is known. A name server that answers was
// reached, whatever it said.
const NOT_REACHED = new Set([...NETWORK_ERRORS, 'TIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EADDRNOTAVAIL', 'UND_ERR_CONNECT_TIMEOUT']);
/** Did this check fail before it could say anything about the address, because this computer has no network path? */
export const networkMissing = failure => failure?.step === 'name-server' ? NOT_REACHED.has(failure.reason) : ['ENETUNREACH', 'ENETDOWN'].includes(failure?.reason);

const MOUNT = 'For HTTP targets, mount createServiceVerifier() before application routes and check the HTTPS path.';
const NETWORK = 'No answer came through the address. Check the network and that the app still runs, then start again.';
/** What the person can do about an address that did not pass its first check. Without a known reason: the usual cause. */
export function proofAdvice(failure) {
  const reason = codeOf(failure?.reason);
  if (!reason) return MOUNT;
  const { step } = failure;
  const words = () => {
    if (reason === 'DNS_PRIVATE_ADDRESS') return 'The name of the address leads into a private network. Correct its entry at the name server.';
    if (reason === 'ENOTFOUND' || reason === 'DNS_NO_ADDRESS') return 'The name server does not know the address yet. A new name can take some minutes; then start again.';
    if (step === 'name-server') return 'The name server gave no usable answer. Check the network, then start again.';
    if (['ENOSPC', 'EDQUOT'].includes(reason)) return 'This computer could not finish the check. Free some disk space, then start again.';
    if (reason === 'SETTINGS_UNREADABLE') return "Gozar could not read its saved settings on this computer. Check that its folder and the computer's key store can be opened.";
    if (reason === 'CANCELLED') return 'The check was stopped before it ended. Start again.';
    if (/^HTTP_(429|50[234])$/.test(reason)) return 'The address answered with an error, not with this app. Check that the app still runs, then start again.';
    if (['FRAMES_BUFFERED', 'STREAM_INCOMPLETE'].includes(reason)) return "The app's answer came late or was cut off. Start again; if it happens again, choose another provider.";
    // A connection can also break while the certificate is on its way; that says nothing about the certificate.
    if (inconclusive(failure)) return NETWORK;
    if (step === 'tls' || reason === 'PEER_MISMATCH') return "The certificate of the address was not accepted. Check the certificate and this computer's clock.";
    return MOUNT;
  };
  return `${words()} (${reason})`;
}
