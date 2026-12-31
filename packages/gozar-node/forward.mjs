// The managed forward lifecycle behind the `forward` contract (docs/library-ux.md). The host owns its
// loopback listener, its UI and its saved On/Off intent; this engine owns provider selection, operation
// IDs, the current consent authority, verified publication, re-establishment and cleanup for one app.
//
// Boundary: createForward(api, { home, reconnect? }) returns forward({ app, port, policy, onAction? }).
// `api` is the real configured low-level route API (createGozar): its registry, secret backend, identity
// and host hooks stay in force, and this engine only composes them. Every effect — setup actions, secret
// intake, route allocation, proof, watch, removal — runs inside the engine through that api. The host sees
// only result objects and UI descriptors, never candidate tokens, consent digests or provider-name branches.
//
// Ownership rules the rest of the file enforces, stated once here:
//  * A run's authority is the CURRENT SDK candidate. Every allocation spends a fresh single-use catalog
//    token from a fresh observation; a remembered origin or stored bearer is never replayed. Saved user
//    assent (identities only, target included) is reusable only while the current exact candidate's scope,
//    disclosure and facts still match it — and the SDK's own redemption re-proves binding, grant and
//    expiry independently. Recovery of a retained route uses the same two checks plus the route's own
//    consent digest; it never invents a token.
//  * A new or restarted managed run uses a fresh operation ID. A retained operation is read for status
//    and exact cleanup only; it is never re-exposed as a fresh allocation.
//  * Custody before effect: the exact operation id and provider are persisted before any provider call, and
//    the exact handle is persisted before anything can remove or rely on it. A missing handle is not proof
//    of no effects: an operation with no recorded handle is resolved through the SDK's own operation
//    journal (listRoutes), and an unreadable journal blocks replacement. A setup operation this run reserved
//    is likewise persisted (run.setup) before it starts and settled by cancel, never merely forgotten.
//  * State is committed (CAS) after every held UI or SDK await; the record commit lock is never held
//    across a provider/network call. A separate process lease (forward-state.mjs forwardManagerLock)
//    proves live-manager ownership: a short CAS commit is not a lifetime claim.
//  * Stops and cleanup debt are recorded before confirmation. An outage is announced even when its save fails.
//    Unconfirmed owned effects are retained, never replaced by an optimistic record, and unconfirmed
//    cleanup blocks any replacement.
//  * The only shareable url is the CURRENT verified publication (null while down or unpublished). The
//    private record's `origin` is the historical last-verified origin; it is replayed to the first 'change'
//    subscriber only when a NEW verified origin differs from it, together with every change observed since
//    forward returned.
//  * While the managed intent is on, a terminal route, a withdrawn proof or a broken watch is handled by the
//    engine: bounded watch restarts, then confirmed cleanup of the old route, then a fresh scoped operation
//    under unchanged exact assent (a changed disclosure is a user step, offered through onAction or the
//    resource's needsAction/resume and an 'action' event). All retries are bounded with backoff; nothing
//    reconnects after close() or a denial, and there is no background process: the loop lives only while
//    the app holds the resource.
//  * The proof stays current: while a route is published the engine asks for a fresh status on its own
//    handle before the proof's validUntil, and a route that stays unproven for `reconnect.attempts` fresh
//    checks is re-established like a lost one.
//
// The managed route (forward.start, docs/library-ux.md): the same run, returned at once, read through one
// plain-JSON snapshot. Status is derived here from proof, never from an app input: 'on' only with a current
// verified address whose validUntil is in the future and whose check and reach serve a public HTTPS route.
// Every step offered to the person is persisted (id stable across restarts, revision over its content)
// before it is offered, and an answer must name the current step id, revision and run generation. A stepped
// setup journals each effect before the SDK call, so a restart resumes the operation instead of cancelling
// it, and an effect whose outcome cannot be read back becomes a 'wait' step that blocks any retry.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { networkInterfaces as osInterfaces } from 'node:os';
import { isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import { adoptRouteLease } from './attached-route.mjs';
import { observeRouteView, refreshInventory, savedRouteMark } from './ingress-registry.mjs';
import { awakeClock, currentBoot } from './lease-clock.mjs';
import { canonicalHome, canonicalAuthority, challengePath, readChallenge } from './service-state.mjs';
import { managedDurableStatus, managedResumeOperation, managedTargetCheck } from './route-api.mjs';
import { acquireProcessLock, processLockHeld } from './process-lock.mjs';
import { openForwardState, forwardManagerLock, forwardManagerPath } from './forward-state.mjs';
import { checkValue } from './route-setup.mjs';
import { selectForwardCandidate, forwardNeeds, forwardWays, parseWay, wayId } from './forward-policy.mjs';
import { consentReview, safeSetupAction } from './consent-facts.mjs';
import { actedOnFacts, approvedAction } from './setup-approval.mjs';
import { portListening } from './target-check.mjs';
import { gozarError, normalizeError, instructionAction, OTHER_ACCOUNT_LAST_RESORT, OTHER_ACCOUNT_REMOVAL } from './error-normalizer.mjs';
import { inconclusive } from './proof-patience.mjs';
import { canPass, networkFailure, networkMissing } from './faults.mjs';
import { resolverUnavailable } from './public-relay.mjs';
import { proofAdvice } from './proof-failure.mjs';

// The boot this computer is in: the lease clock's boot identity, else unknown.
async function systemBoot() {
  try { return (await currentBoot()) ?? null; } catch { return null; }
}

const APP = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SESSION_LIFETIME_MS = 4 * 60 * 60 * 1000;
const STEP_BUDGET = 16;
const CAS_ATTEMPTS = 8;
const SETUP_POLL_MS = 200;
const SETUP_POLL_CAP_MS = 30_000;
const TOKEN_GRACE_MS = 30_000;
const RECONNECT = Object.freeze({ attempts: 5, baseMs: 1000, capMs: 60_000 });
// Consecutive failed re-proofs of a route whose provider still holds it before the route counts as lost and is
// re-established. A relay can drop an address while the provider's process stays up; the check through the
// address is the only signal, so waiting longer only lengthens the outage.
const REPROOF_FAILURES = 2;
// Who an address reaches, as a route step and a way say it (Reach in route-contract.d.ts); anything else is 'unknown'.
const REACHES = new Set(['internet', 'tailnet', 'lan', 'this-device', 'unknown']);
const DEFAULT_NEEDS = Object.freeze({ reach: 'internet', transport: 'https', addressMayChange: true });
const REQUIREMENTS = Object.freeze({ reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'none', protocols: [] });
const CONSENT_REFUSALS = ['consent_mismatch', 'consent_unknown', 'consent_expired', 'consent_required', 'candidate_stale'];
// The ordinary watch treats a terminal state or cleanup debt as a loss.
const GONE_STATES = new Set(['released', 'lost']);

// A managed lasting address can also finish a pause or an interrupted write.
// Settle means close by exact handle with keepIfEnded, never allocate directly.
// A failed read can carry old debt. Only a current mismatch can identify an edit.
export function lastingAction({ state, reason, cleanupReason }) {
  switch (state) {
    case 'usable': case 'unverified': return 'check';
    case 'creating': case 'suspending': return 'resume';
    case 'suspended': return reason === 'ended-outside' ? 'settle' : 'resume';
    case 'lost': case 'released': case 'releasing': case 'address_changed': return 'settle';
    case 'uncertain': return cleanupReason === 'rule-changed' ? 'settle' : 'inspect';
    case 'handing-back': return 'handover';
    case 'unknown': default: return 'retry';
  }
}

// Setup steps that the person does somewhere else, in a browser or on this computer. Answering one runs nothing: Gozar looks
// whether it is done.
const DONE_ELSEWHERE = new Set(['open-url', 'instructions']);
const LOOK_AGAIN_MS = 2000;
const GONE = Symbol('the step went on without an answer');
const SETUP_DONE = new Set(['complete', 'cancelled', 'expired', 'denied']);
const APP_NOT_LISTENING = 'Not reachable right now: the app behind this address is not listening on its port. The address stays; it works again as soon as the app listens there.';
const NOT_CONNECTED = 'Not reachable right now: the service that carries this address is not connected on this computer. Start it and check that you are signed in; Gozar then brings the address back.';
const OTHER_ACCOUNT = `Not reachable right now: the service that carries this address is signed in to another account on this computer. Switch back to the account that the address was made with; Gozar then brings the address back. ${OTHER_ACCOUNT_LAST_RESORT}`;
/**
 * What an address that is down says of a fault that only a person can end, or null. A helper process that is `busy` try after
 * try is one too: it does not end by itself.
 */
const personWords = (fault, attempt = 0) => !fault || (canPass(fault) && !(fault.code === 'busy' && attempt >= 2)) ? null
  : `Not reachable right now: ${fault.message.replace(/[.\s]+$/, '')}. Gozar keeps trying.`;
const checkUnavailable = failure => networkMissing(failure) || resolverUnavailable(failure);
// A configuration or secret can still belong to a previous run while its release finishes.
const canResume = error => canPass(error) || ['configuration_in_use', 'secret_in_use'].includes(error.code);
const NO_RETRY = new Set(['stopped_by_user', 'cleanup_debt']);
// The monitor's cadence, and how far the wall clock may drift from the monotonic clock between two ticks
// before Gozar treats it as a sleep or a clock change and proves the route again.
const MONITOR_MS = 5000;
const CLOCK_JUMP_MS = 3000;
const EVENTS = ['change', 'down', 'back', 'action', 'halted'];
const MANAGED_EVENTS = [...EVENTS, 'snapshot'];
const PROTECTIONS = ['sign-in-required', 'open', 'unknown'];
const OWNER = /^[\x21-\x7e]{1,256}$/;
// The app's name as a person knows it: 1..64 characters that are letters, marks, digits, punctuation, symbols, spaces,
// or the zero-width joiner and non-joiner that join emoji and some scripts. Line breaks, tabs, other control and
// format characters (direction marks among them) are refused.
const APP_NAME = /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\u200C\u200D]{1,64}$/u;
// A name holds at least one character a person can see, so a confirmation never names an app with blanks or joiners alone.
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;
const DEFAULT_APP_NAME = 'This app';
const WAIT_POLL_MS = 1000;
const SETTLE_DEADLINE_MS = 60_000;    // settle's default time limit: one removal, with the SDK's own lock and controller waits
const SETTLE_MARGIN_MS = 1_000;       // after its deadline, settle answers within this, whether or not the owed cleanup was saved
const REFRESH_FLOOR_MS = 250;
const SILENT_LISTENER_MS = 5 * 60_000;
const CHECK_RULE = 'Check the forwarding rule with the provider. Gozar cannot tell who put it there. If it is no longer needed, remove it there. Gozar will check again.';
const OTHER_LISTENER = 'Closed for now. Another program is listening on the app’s port.';
const SILENT_LISTENER = 'Closed for now. The app did not answer. Check whether another program is listening on its port.';
// While the network is missing the looks get rarer, up to this.
const NETWORK_LOOK_MS = 10_000;
const EXPOSURE_RANK = { none: 0, applying: 1, published: 2, unknown: 3 };
const SECRET_STORE_DOWN = new Set(['secret_backend_locked', 'secret_backend_unavailable']);
const digest24 = value => sha256(JSON.stringify(value)).slice(0, 24);
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const CONTENT_FIELDS = ['run', 'approval', 'origin', 'downSince', 'cleanup', 'step', 'owner', 'journal', 'bootId'];
// A run in either phase is ended: no late result, request or write revives it.
const STOPPING = new Set(['stopping', 'stopped']);
const keepStop = (phase, next) => STOPPING.has(phase) ? phase : next;
/** A run stopped with every removal confirmed and no setup operation left: it owes nothing. */
const settledStop = content => content.run.phase === 'stopped' && content.cleanup.certainty === 'settled' && !content.run.setup;
/** Does this way reach the app through Gozar's gate? A durable route and an address the person runs themselves do not. */
const throughGate = (kind, candidate) => kind !== 'durable' && candidate.ownership !== 'external-owned';
const handleKey = handle => JSON.stringify([handle.kind, handle.id]);

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** The kinds a lifetime policy may consider, in tier order. */
const kindsFor = lifetime => lifetime === 'lasting' ? ['durable'] : lifetime === 'session' ? ['session', 'attached'] : ['durable', 'session', 'attached'];

/** The SDK usage the engine requests for one forward kind. A durable route keeps a stable per-app id. */
const usageFor = (kind, run) => kind === 'durable' ? { kind: 'durable', routeId: run.routeId ?? `forward-${run.app}` }
  : kind === 'session' ? { kind: 'session', lifetimeMs: SESSION_LIFETIME_MS } : { kind: 'attached' };

/** The catalog requirements for the app's needs; the default needs ask exactly the 0.5 requirements. */
const requirementsFor = needs => ({ ...REQUIREMENTS, reach: needs.reach, transport: needs.transport === 'http' ? 'any' : 'https',
  address: needs.addressMayChange ? 'any' : 'stable' });
const queryFor = (kind, run) => ({ schemaVersion: 1, owner: run.owner, target: run.target, home: run.home,
  usage: usageFor(kind, run), requirements: requirementsFor(run.needs) });

/**
 * The approval identity of a catalog candidate: a sha256 fingerprint over the exact public consent
 * canonicalization (scope — which carries the requested target —, typed disclosures, facts), plus the
 * identities the private record persists. No bearer, no token: this is what saved user assent is bound to
 * and compared against, so a changed port, policy kind, disclosure or fact is a different assent.
 */
function approvalIdentity(candidate, protection = 'unknown') {
  const consent = candidate.consent;
  if (!consent || typeof consent.consentFactsDigest !== 'string' || !consent.consentFactsDigest ||
      !consent.scope || !consent.disclosures || !Array.isArray(consent.facts))
    throw gozarError('internal_error', 'The selected candidate carries no consent receipt to approve');
  const review = consentReview({ scope: consent.scope, typedDisclosures: consent.disclosures, facts: consent.facts });
  // The same canonical review with the registry id left out: what is acted on, apart from which library offers it.
  const content = consentReview({ scope: { ...consent.scope, registryId: null }, typedDisclosures: consent.disclosures, facts: consent.facts });
  return { fingerprint: `sha256:${sha256(review.canonicalJson)}`, provider: candidate.providerId,
    disclosureRevision: candidate.disclosure.revision, factsDigest: consent.consentFactsDigest,
    registryId: typeof consent.scope.registryId === 'string' ? consent.scope.registryId : null,
    content: `sha256:${sha256(content.canonicalJson)}`, protection };
}

/**
 * Saved assent applies only while every identity of the CURRENT candidate still matches it, including the
 * protection the app stated (a 0.5 approval stated none: 'unknown'), and never once the provider ended it.
 */
const assentMatches = (saved, identity) => !!saved && !saved.endedAt && saved.provider === identity.provider &&
  saved.factsDigest === identity.factsDigest && saved.disclosureRevision === identity.disclosureRevision &&
  saved.fingerprint === identity.fingerprint && (saved.protection ?? 'unknown') === (identity.protection ?? 'unknown');

/** Why an approval is asked for again: the typed cause a renderer can explain. */
function approvalReason(saved, identity) {
  if (!saved) return 'first-time';
  if (saved.endedAt) return 'approval-ended';
  if (saved.provider !== identity.provider || (saved.protection ?? 'unknown') !== identity.protection) return 'changed';
  if (!saved.content || saved.registryId === undefined) return 'unknown';  // saved by 0.5: the cause cannot be told
  if (saved.content === identity.content && saved.registryId !== identity.registryId) return 'library-updated';
  return 'changed';
}

/** The saved approval: identities only, persisted before any effect relies on it. */
const savedApproval = identity => ({ fingerprint: identity.fingerprint, provider: identity.provider,
  disclosureRevision: identity.disclosureRevision, factsDigest: identity.factsDigest, registryId: identity.registryId,
  content: identity.content, protection: identity.protection });

// --- Status from proof --------------------------------------------------------------------------------

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// The special-use loopback name and its subdomains (RFC 6761). Spelled in two parts because the core's
// provider census reads the whole word as a provider name.
const LOOPBACK_NAME = 'local' + 'host';

/** Where an IPv4 address can be reached from: loopback and unspecified are this device; private, shared and link-local are a local network. */
function ipv4Reach([a, b, c, d]) {
  if (a === 127 || [a, b, c, d].every(part => part === 0)) return 'this-device';
  if (a === 0 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)) return 'lan';
  return 'internet';
}

/** The eight 16-bit groups of an IPv6 address (with or without a trailing dotted IPv4), or null. */
function ipv6Groups(host) {
  let text = host, tail = [];
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const v4 = dotted[2].split('.').map(Number);
    if (v4.some(part => part > 255)) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    text = dotted[1].endsWith('::') ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = part => part === '' ? [] : part.split(':').map(group => /^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN);
  const head = parse(halves[0]), rest = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...rest].some(Number.isNaN)) return null;
  const width = 8 - tail.length;
  if (halves.length === 1 ? head.length !== width : head.length + rest.length >= width) return null;
  return [...head, ...new Array(width - head.length - rest.length).fill(0), ...rest, ...tail];
}

/** Where an IPv6 address can be reached from. An address that carries an IPv4 address is judged by that IPv4 address. */
function ipv6Reach(groups) {
  const zero = (from, to) => groups.slice(from, to).every(group => group === 0);
  const embedded = () => ipv4Reach([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  if (zero(0, 8)) return 'this-device';                                       // ::
  if (zero(0, 7) && groups[7] === 1) return 'this-device';                    // ::1
  if (zero(0, 5) && groups[5] === 0xffff) return embedded();                  // ::ffff:a.b.c.d, IPv4-mapped
  if (zero(0, 6)) return embedded();                                          // ::a.b.c.d, IPv4-compatible
  if (groups[0] === 0x64 && groups[1] === 0xff9b && zero(2, 6)) return embedded(); // 64:ff9b::/96, NAT64
  if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xffc0) === 0xfec0) return 'lan'; // link-local, site-local
  if ((groups[0] & 0xfe00) === 0xfc00) return 'lan';                          // fc00::/7, unique local
  if ((groups[0] & 0xff00) === 0xff00) return 'lan';                          // multicast is never a public address
  return 'internet';
}

/** Where an address can be reached from, judged from its host alone: 'this-device', 'lan' or 'internet'. */
function hostReach(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host || host === LOOPBACK_NAME || host.endsWith(`.${LOOPBACK_NAME}`)) return 'this-device';
  const v4 = IPV4.exec(host)?.slice(1).map(Number);
  if (v4) return v4.some(part => part > 255) ? 'lan' : ipv4Reach(v4);
  if (host.includes(':')) {
    const groups = ipv6Groups(host.replace(/%.*$/, ''));
    return groups ? ipv6Reach(groups) : 'lan';
  }
  if (!host.includes('.') || /\.(local|lan|internal|intranet|home|corp|home\.arpa)$/.test(host)) return 'lan';
  return 'internet';
}

/** The proof a verified view carries, or null. Only a published, verified view is proof of anything. */
function proofOf(view) {
  const verification = view?.verification;
  if (!verification || verification.status !== 'verified' || typeof view.published !== 'string' || !view.published) return null;
  const until = typeof verification.validUntil === 'string' ? verification.validUntil
    : verification.validUntil?.known === true && typeof verification.validUntil.value === 'string' ? verification.validUntil.value : null;
  // When the route itself ends (a session's lifetime), when its view says so; a lasting route, or one that does not say, has none.
  const ends = typeof view.expiresAt === 'string' ? view.expiresAt : view.expiresAt?.known === true ? view.expiresAt.value : null;
  return { url: view.published, verifiedAt: verification.observedAt ?? verification.checkedAt ?? null, validUntil: until,
    expiresAt: typeof ends === 'string' && Number.isFinite(Date.parse(ends)) ? new Date(Date.parse(ends)).toISOString() : null,
    vantage: typeof verification.vantage === 'string' ? verification.vantage : 'none',
    streaming: Array.isArray(verification.checks) && verification.checks.includes('sse') };
}

/** What `promise` resolves with, or `otherwise` once `ms` pass first. */
async function within(promise, ms, otherwise) {
  let timer;
  const limit = new Promise(resolve => { timer = setTimeout(() => resolve(otherwise), ms); timer.unref?.(); });
  try { return await Promise.race([promise, limit]); } finally { clearTimeout(timer); }
}

/** Until when an address may be offered: its proof's validity, or the end of its route when that comes first. NaN when unknown. */
function offeredUntil(proof) {
  const valid = Date.parse(proof?.validUntil ?? ''), ends = Date.parse(proof?.expiresAt ?? '');
  return Number.isFinite(ends) ? Math.min(valid, ends) : valid;
}

/**
 * Can this address, checked from this vantage, give the reach the app needs? Never an address only this
 * computer can open. Internet: public HTTPS checked from the public side or through the public address from
 * this device. Tailnet: HTTPS. Local network: a private host, over HTTPS or, when the app asked for it, HTTP.
 */
function addressFits(url, vantage, providerReach, needs) {
  if (providerReach !== needs.reach || typeof url !== 'string') return false;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  const host = hostReach(parsed.hostname);
  if (host === 'this-device') return false;
  if (needs.reach === 'internet') return ['public', 'this-device'].includes(vantage) && parsed.protocol === 'https:' && host === 'internet';
  if (vantage === 'none') return false;
  if (needs.reach === 'tailnet') return parsed.protocol === 'https:';
  return host === 'lan' && (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && needs.transport === 'http'));
}

/**
 * The address a person may be given now, or null. A public HTTPS route is 'on' only with a verified proof
 * still inside its validity, checked from a vantage that went through the public address (the public relay,
 * or this device fetching the public HTTPS origin), for a provider that declares internet reach, at an
 * https address whose host is not this computer's or a local network's.
 */
function currentAddress(proof, { url, providerReach, canChange, needs = DEFAULT_NEEDS }, at) {
  if (!proof || proof.url !== url || typeof url !== 'string') return null;
  const until = offeredUntil(proof), verified = Date.parse(proof.verifiedAt ?? '');
  if (!Number.isFinite(until) || until <= at || !Number.isFinite(verified)) return null;
  if (!addressFits(url, proof.vantage, providerReach, needs)) return null;
  return { url, reach: needs.reach, canChange, verifiedAt: proof.verifiedAt, validUntil: proof.validUntil, expiresAt: proof.expiresAt ?? null,
    check: { vantage: proof.vantage, streaming: proof.streaming } };
}

/**
 * May any route of this app be reachable now, from the persisted record alone: 'none' only with no route,
 * no allocation in flight and no cleanup debt; 'applying' from the write-ahead record of an allocation;
 * 'published' while a live manager holds a route; 'unknown' for debt, or a route or allocation whose
 * manager is gone (a crash or a release) until a manager reconciles it.
 */
export function exposureOf(record, live) {
  if (!record) return 'none';
  // An earlier route whose removal is unconfirmed may still exist somewhere: nothing proves it is gone.
  if (record.cleanup.certainty !== 'settled') return 'unknown';
  if (record.run.phase === 'stopped') return 'none';
  // A stop in progress still has its route or its request on the wire until the stop confirms removal.
  if (record.run.handle) return live ? 'published' : 'unknown';
  if (record.run.operationId) return live ? 'applying' : 'unknown';
  return 'none';
}

/**
 * The check at the instant of a provider call, on the record read just before it: the record is still this run
 * and not stopping or stopped; it still names the allocation or setup operation the call is for; and a route
 * request also needs the saved approval it is made under, not ended and for the same fingerprint. null passes;
 * otherwise the code to refuse with.
 */
export function sendRefusal(record, { run, operationId = null, setupId = null, fingerprint = null } = {}) {
  if (!record || !run || record.run.id !== run.id || record.run.generation !== run.generation || STOPPING.has(record.run.phase))
    return 'stopped_by_user';
  if (operationId !== null && (record.run.operationId !== operationId || record.run.handle)) return 'candidate_stale';
  if (setupId !== null && record.run.setup?.operationId !== setupId) return 'candidate_stale';
  if (fingerprint !== null && (!record.approval || record.approval.endedAt || record.approval.fingerprint !== fingerprint))
    return 'consent_required';
  return null;
}

/** The one local-admission pairing: a request that came through no route, while nothing of this app is exposed. */
export function mayTreatAsLocal({ ingress, exposure } = {}) {
  const through = typeof ingress === 'string' ? ingress : ingress?.through;
  return through === 'not-a-route' && exposure === 'none';
}

/** How exposed the routes an owner holds in the SDK's own records are, by the same scale. */
function listedExposure(rows) {
  let worst = 'none';
  for (const row of rows ?? []) {
    const cleanup = row?.cleanup?.state ?? 'none';
    const level = cleanup === 'unconfirmed' ? 'unknown'
      : row?.state === 'released' || cleanup === 'confirmed' ? 'none'
      : row?.state === 'usable' && row.published ? 'published' : 'unknown';
    if (EXPOSURE_RANK[level] > EXPOSURE_RANK[worst]) worst = level;
  }
  return worst;
}

/**
 * gozar.exposure({ app, owner? }): read with no live manager. The app's forward record, plus every route the
 * owner (the record's owner, else forward:<app>) holds in the SDK's records; the worst answer wins, and an
 * unreadable record is 'unknown'.
 */
export async function readExposure(api, { home, app, owner } = {}) {
  if (typeof app !== 'string' || !APP.test(app)) throw gozarError('invalid_input', 'exposure needs app: 1..64 lowercase letters, digits or hyphens');
  if (owner !== undefined && (typeof owner !== 'string' || !OWNER.test(owner))) throw gozarError('invalid_input', 'owner must be a printable id of 1..256 characters');
  let record, live;
  try {
    record = await openForwardState({ home, app }).read();
    live = record ? await processLockHeld(await forwardManagerPath({ home, app })) : false;
  } catch { return 'unknown'; }
  if (live === null) return 'unknown';
  let level = exposureOf(record, live);
  if (typeof api?.listRoutes === 'function') {
    try {
      const listed = await api.listRoutes({ home, owner: owner ?? record?.owner ?? `forward:${app}` });
      const other = listedExposure((listed?.routes ?? []).filter(row => !record?.run.handle || !row?.handle ||
        handleKey(row.handle) !== handleKey(record.run.handle) || row.handle.generation !== record.run.handle.generation));
      if (EXPOSURE_RANK[other] > EXPOSURE_RANK[level]) level = other;
    } catch { return 'unknown'; }
  }
  // The same read brings `ingress(req)` up to date: the home's saved routes, every owner's, are read again.
  try { await refreshInventory(await canonicalHome(home, false)); } catch { /* ingress stays 'unknown' until a read succeeds */ }
  return level;
}

/** A candidate is a current usable grant only with an issued token that has not expired. */
function usableNow(candidate, at) {
  if (typeof candidate?.candidateToken !== 'string' || !candidate.candidateToken) return false;
  const expiresAt = Date.parse(candidate.expiresAt ?? '');
  return Number.isFinite(expiresAt) && expiresAt > at + TOKEN_GRACE_MS;
}

/** The content fields of a stored record, or null. */
const contentOf = record => record ? Object.fromEntries(CONTENT_FIELDS.map(field => [field, record[field]])) : null;

const CHECKED_FORMATS = ['https-origin', 'domain', 'text'];
const REACH_WORDS = { internet: 'a public HTTPS address', tailnet: 'a tailnet address', lan: 'a local network address' };
const REACH_CLIENTS = { internet: 'public internet clients', tailnet: 'devices on your tailnet', lan: 'devices on your local network' };
const STAGE_WORDS = Object.freeze({ checking: 'Checking the ways this app can be reached', opening: 'Opening the address',
  proving: 'Checking that the address reaches this app' });

/** What a failed start shows: the typed code, its message, and the per-provider rows of a requirements error. */
const publicFailure = error => ({ code: error.code, message: error.message,
  ...(error.nextAction && { nextAction: structuredClone(error.nextAction) }),
  ...(Array.isArray(error.unmet) ? { unmet: structuredClone(error.unmet) } : {}) });

function reconnectPolicy(reconnect) {
  const policy = { ...RECONNECT, ...(reconnect ?? {}) };
  const ok = (value, min) => Number.isInteger(value) && value >= min;
  if (!ok(policy.attempts, 1) || !ok(policy.baseMs, 0) || !ok(policy.capMs, 0))
    throw gozarError('invalid_input', 'reconnect needs integer attempts >= 1 and baseMs/capMs >= 0');
  return Object.freeze(policy);
}

export function createForward(api, { home, now = Date.now, reconnect, monotonicNow = () => performance.now(),
    networkInterfaces = osInterfaces, pollMs = MONITOR_MS, bootId = systemBoot, openState = openForwardState } = {}) {
  if (!api || typeof api !== 'object' || typeof api.catalogRoutes !== 'function')
    throw gozarError('invalid_input', 'createForward needs the configured Gozar route api');
  if (typeof home !== 'string' || !isAbsolute(home))
    throw gozarError('invalid_input', 'createForward needs an absolute managed home');
  const retry = reconnectPolicy(reconnect);
  if (typeof monotonicNow !== 'function' || typeof networkInterfaces !== 'function' || typeof bootId !== 'function' || typeof openState !== 'function' ||
      !Number.isInteger(pollMs) || pollMs < 10)
    throw gozarError('invalid_input', 'createForward needs monotonicNow, networkInterfaces, bootId and openState functions and an integer pollMs >= 10');

  /**
   * forward({ app, port, policy, onAction }) resolves to ONE managed resource:
   *   { url, kind, lifetime, provider, downSince, needsAction, resume(answer), on(type, listener), close() }
   * Published: needsAction is null and url is the current verified origin (null while down). Pending:
   * needsAction is the one descriptor to render and resume(answer) continues. The same object stays current
   * for later steps. It rejects with the frozen Gozar codes (requirements_unsatisfied carries `unmet` rows,
   * cleanup_debt retains the exact persisted recovery refs, stopped_by_user after a denial or close).
   */
  /** The request both entry points take, validated synchronously. Unknown fields are refused. */
  function admit(request, managed) {
    if (request === undefined || request === null || typeof request !== 'object' || Array.isArray(request))
      throw gozarError('invalid_input', 'forward needs app: 1..64 lowercase letters, digits or hyphens');
    const { app, port, policy = {}, onAction, owner, adopt, routeId, protection = 'unknown', needs, way, appName = DEFAULT_APP_NAME, ...rest } = request;
    if (typeof app !== 'string' || !APP.test(app))
      throw gozarError('invalid_input', 'forward needs app: 1..64 lowercase letters, digits or hyphens');
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw gozarError('invalid_input', 'forward needs a loopback listener port (1..65535)');
    if (managed && Object.keys(rest).length) throw gozarError('invalid_input', `forward does not take ${Object.keys(rest).sort().join(', ')}`);
    if (managed && onAction !== undefined) throw gozarError('invalid_input', 'forward.start takes no onAction: render route.snapshot().step and call route.answer');
    if (onAction !== undefined && typeof onAction !== 'function')
      throw gozarError('invalid_input', 'onAction must be a function(descriptor) returning the UI answer');
    if (owner !== undefined && (typeof owner !== 'string' || !OWNER.test(owner)))
      throw gozarError('invalid_input', 'owner must be a printable id of 1..256 characters');
    if (adopt !== undefined && (typeof adopt !== 'object' || adopt === null || !['session', 'attached', 'durable'].includes(adopt.kind) ||
        typeof adopt.id !== 'string' || !adopt.id || !Number.isSafeInteger(adopt.generation) || adopt.generation < 1))
      throw gozarError('invalid_input', 'adopt must be an exact route handle { kind, id, generation }');
    if (!PROTECTIONS.includes(protection)) throw gozarError('invalid_input', 'protection must be sign-in-required, open or unknown');
    if (typeof appName !== 'string' || !APP_NAME.test(appName) || !VISIBLE.test(appName))
      throw gozarError('invalid_input', 'appName must be the name of the app as a person knows it: 1..64 printable characters');
    if (routeId !== undefined && (typeof routeId !== 'string' || !OWNER.test(routeId)))
      throw gozarError('invalid_input', 'routeId must be a printable id of 1..256 characters');
    if (!managed && (needs !== undefined || way !== undefined)) throw gozarError('invalid_input', 'needs and way are forward.start options');
    // One policy implementation validates and interprets the request: the selector's closed vocabulary.
    selectForwardCandidate({ candidates: [], policy });
    // A managed route shows the person every step before it does anything, so a way that still needs one is offered.
    const activePolicy = managed ? { accounts: 'allow-setup', ...policy } : policy;
    const admittedNeeds = forwardNeeds(needs);
    if (way !== undefined) parseWay(way);
    return { app, appName, port, policy: activePolicy, onAction, owner: owner ?? `forward:${app}`, ownerGiven: owner !== undefined, needs: admittedNeeds, way: way ?? null,
      adopt: adopt ? { kind: adopt.kind, id: adopt.id, generation: adopt.generation } : null, protection,
      // A durable route keeps one id: an adopted durable route keeps its own; the default is forward-<app>.
      routeId: adopt?.kind === 'durable' ? adopt.id : routeId ?? null };
  }

  /** The host owns its listener; a port where nothing listens is refused before any provider effect. */
  async function acquire({ app, port }) {
    if (!await portListening(port)) throw gozarError('invalid_input', `Nothing is listening on 127.0.0.1:${port}; start the app listener first`);
    const leasePath = await forwardManagerLock({ home, app });
    try { return { leasePath, release: await acquireProcessLock(leasePath, { waitMs: 0 }) }; }
    catch (cause) {
      throw gozarError('busy', `Another live process owns the managed forward lifecycle for app ${app}`, null, cause);
    }
  }

  const runFor = (admitted, lease, managed) => new ManagedRun({ api, home, app: admitted.app, appName: admitted.appName, owner: admitted.owner, needs: admitted.needs, way: admitted.way,
    ownerGiven: admitted.ownerGiven, adopt: admitted.adopt, protection: admitted.protection, routeId: admitted.routeId, target: `127.0.0.1:${admitted.port}`,
    policy: admitted.policy, onAction: admitted.onAction, state: openState({ home, app: admitted.app }),
    release: lease?.release ?? null, leasePath: lease?.leasePath ?? null, now, retry, managed, monotonicNow, networkInterfaces, pollMs, bootId });

  async function forward(request) {
    if (arguments.length === 0) throw gozarError('invalid_input', 'forward needs app: 1..64 lowercase letters, digits or hyphens');
    const admitted = admit(request, false);
    const lease = await acquire(admitted);
    return runFor(admitted, lease, false).begin();
  }

  /**
   * forward.start(request) returns the managed route at once; the run starts behind it. Its snapshot says
   * 'starting' until the first observation, and a start that fails is a snapshot with status 'off' and the
   * typed `error`. Invalid input throws here.
   */
  forward.start = function start(request) {
    const admitted = admit(request, true);
    const run = runFor(admitted, null, true);
    run.boot(() => acquire(admitted));
    return run.route;
  };

  /**
   * plan({ app, port, needs, protection, owner, policy }): the ways this app can be reached now, recommended
   * first, from fresh catalog reads. Read-only: it starts, writes and asks nothing. plan.diagnostics(request)
   * gives each absent way with the observed facts that keep it out.
   */
  async function survey(request) {
    if (request === null || typeof request !== 'object' || Array.isArray(request))
      throw gozarError('invalid_input', 'plan needs { app, port } and optionally needs, protection, owner, policy and appName');
    const extra = Object.keys(request).filter(key => !['app', 'port', 'needs', 'protection', 'owner', 'policy', 'appName'].includes(key));
    if (extra.length) throw gozarError('invalid_input', `plan does not take ${extra.sort().join(', ')}`);
    const admitted = admit(request, true);
    const scope = { owner: admitted.owner, target: `127.0.0.1:${admitted.port}`, home, app: admitted.app, routeId: null, needs: admitted.needs };
    // Together: a program that answers slowly is waited for once, not once for each kind.
    const candidates = (await Promise.all(kindsFor(admitted.policy.lifetime ?? 'prefer-lasting').map(async kind =>
      ((await api.catalogRoutes(queryFor(kind, scope)))?.candidates ?? []).map(candidate => ({ kind, candidate }))))).flat();
    return { admitted, ...forwardWays({ candidates, policy: admitted.policy, needs: admitted.needs }) };
  }
  /**
   * settle({ app, owner?, intent?, deadlineMs? }): finish what a stopped or interrupted run of this app still owes,
   * with no route started: a stop cut short is finished, unconfirmed removals and setup operations are retried.
   * Without `intent` it never removes a route the app still wants. `intent: 'off'` is the person turning the route
   * off while no process manages it: the stop is saved first, then everything the run owns is removed and confirmed,
   * exactly as route.stop() does. It resolves with the snapshot within `deadlineMs` (default 60 s) plus SETTLE_MARGIN_MS,
   * which covers its lease, its reads of the record and the provider calls: whatever has not answered by then leaves
   * the stop saved as unconfirmed cleanup for the next settle or start to retry, or, when even that save does not
   * answer, a snapshot that says the cleanup is owed and the stop was not saved.
   * Refused with busy while a live process manages the app (its own stop settles it).
   */
  forward.settle = async function settle(request) {
    if (request === null || typeof request !== 'object' || Array.isArray(request))
      throw gozarError('invalid_input', "settle needs { app } and optionally owner and intent: 'off'");
    const { app, owner, intent, deadlineMs = SETTLE_DEADLINE_MS, ...rest } = request;
    if (Object.keys(rest).length) throw gozarError('invalid_input', `settle does not take ${Object.keys(rest).sort().join(', ')}`);
    if (typeof app !== 'string' || !APP.test(app)) throw gozarError('invalid_input', 'settle needs app: 1..64 lowercase letters, digits or hyphens');
    if (owner !== undefined && (typeof owner !== 'string' || !OWNER.test(owner)))
      throw gozarError('invalid_input', 'owner must be a printable id of 1..256 characters');
    // Settling never starts a route, so 'off' is the only intent it can carry out.
    if (intent !== undefined && intent !== 'off') throw gozarError('invalid_input', "settle takes intent: 'off' only; start a route with forward.start");
    if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 600_000)
      throw gozarError('invalid_input', 'settle deadlineMs must be an integer from 1 to 600000');
    // The lease, the owner read from the record and the work all run inside the deadline (settleNow).
    const run = new ManagedRun({ api, home, app, owner: owner ?? `forward:${app}`, ownerGiven: owner !== undefined, target: null, policy: {},
      state: openState({ home, app }), release: null, leasePath: null, now, retry, managed: true, monotonicNow, networkInterfaces, pollMs, bootId });
    return run.settleNow({ off: intent === 'off', deadlineMs, owner });
  };

  forward.plan = async function plan(request) {
    const { admitted, ways } = await survey(request);
    let saved = null;
    try { saved = (await openForwardState({ home, app: admitted.app }).read())?.approval ?? null; } catch { saved = null; }
    // Each provider is listed once. The ways are already sorted recommended-first, so the first way of a provider is the one to keep.
    const listed = new Set();
    return ways.filter(way => !listed.has(way.candidate.providerId) && listed.add(way.candidate.providerId))
      .map(way => publicWay(way, saved, admitted.protection, admitted.appName));
  };
  forward.plan.diagnostics = async function diagnostics(request) {
    const { absent } = await survey(request);
    return absent.map(row => ({ way: row.provider ? wayId(row.provider, row.kind) : null, ...row }));
  };
  return forward;
}

/** What one listed way asks of the person, by the kind of answer each step takes. */
const askOf = action => action.kind === 'provide-value' ? (action.step?.options?.length ? 'choice' : 'value')
  : action.kind === 'provide-secret' ? 'secret' : action.kind === 'open-url' ? 'open' : 'approve';

/**
 * What a route approval discloses, typed for an app to show: read from the candidate's consent snapshot, the same values
 * its approval digest covers, and nothing else. Null when the candidate carries no consent snapshot.
 */
export function approvalDisclosures(disclosures) {
  if (!disclosures || typeof disclosures !== 'object' || !disclosures.traffic || !disclosures.address || !disclosures.cost) return null;
  const { reach, transport, traffic, address, cost } = structuredClone(disclosures);
  return { reach, transport, tlsEndsAt: traffic.tlsTermination,
    readers: { provider: traffic.providerCanReadPayload, others: traffic.readers, metadata: traffic.metadataVisibleTo },
    cost, address: { canChange: address.stability !== 'stable', stability: address.stability, scope: address.scope,
      conditions: address.conditions, ports: address.ports ?? null } };
}

/** A way's name in the words its definition gives a person; the label when it gives none. */
const wayWords = candidate => ({ name: candidate.display?.person?.title ?? candidate.display?.label ?? candidate.providerId });

/** The app's name where a sentence says `{app}`. A function replaces, so `$&` and the like in a name show as typed. */
const withAppName = (text, appName) => text.replaceAll('{app}', () => appName);

const STORE_LOCKED = 'The secret store is locked or unavailable. Unlock it, then enter the value again; nothing was saved.';
const GOES_ON = 'When it is done, the next step comes by itself.';

/** A setup step in the words its way gives somebody who does not know the provider; the technical text is for support. */
function setupWords({ person, label, help, instructions, disclosure, answer }, { blocked, goesOn }) {
  return { title: person.title, body: person.obtainHelp ?? null, help: blocked ? STORE_LOCKED : goesOn ? GOES_ON : null,
    support: [label, instructions, help, disclosure?.text].filter(Boolean).join('\n'),
    ...(person.fieldLabel ?? answer?.label ? { field: person.fieldLabel ?? answer.label } : {}) };
}

const factValue = value => typeof value === 'string' ? value : JSON.stringify(value);
const joined = (names, none) => Array.isArray(names) && names.length ? names.join(', ') : none;

/** What a person copies for support when something is wrong with a way: one technical fact per line. */
function waySupport(way, candidate) {
  const p = candidate.properties ?? {};
  const traffic = p.traffic;
  return [
    `${candidate.display?.label ?? candidate.providerId} (${wayId(candidate.providerId, way.kind)})`,
    candidate.display?.needs && `Needs: ${candidate.display.needs}`,
    p.cost?.summary && `Cost: ${p.cost.summary}`,
    p.address?.stability && `Address stability: ${p.address.stability}`,
    p.address?.scope && `Address scope: ${p.address.scope}`,
    traffic && `The provider can read the traffic: ${typeof traffic.providerCanReadPayload === 'boolean' ? (traffic.providerCanReadPayload ? 'yes' : 'no') : 'not known'}`,
    traffic && `Others who can read the traffic: ${joined(traffic.readers, 'none listed')}`,
    traffic && `Who sees the connection details: ${joined(traffic.metadataVisibleTo, 'none listed')}`,
    candidate.disclosure?.text && `Disclosure: ${candidate.disclosure.text}`,
  ].filter(Boolean).join('\n');
}

/** The words a way is listed with: its four sentences, the first turn-on confirmation and the technical text for support. */
function publicWords(way, appName) {
  const candidate = way.candidate, person = candidate.display?.person ?? null;
  return { ...wayWords(candidate),
    address: person?.address ?? null, cost: person?.cost ?? null, needs: person?.needs ?? null, readers: person?.readers ?? null,
    confirm: person ? { title: person.confirm.title, body: withAppName(person.confirm.body, appName) } : null,
    support: waySupport(way, candidate) };
}

/** One way as plan() lists it: words and facts to show, how many steps it takes and what they ask. */
function publicWay(way, saved, protection, appName) {
  const candidate = way.candidate, properties = candidate.properties ?? {};
  let approved = false;
  try { approved = way.ready && assentMatches(saved, approvalIdentity(candidate, protection)); } catch { approved = false; }
  const actions = way.ready ? [] : candidate.setup.actions;
  return {
    id: wayId(candidate.providerId, way.kind), kind: way.kind, lifetime: way.kind === 'durable' ? 'lasting' : 'session',
    words: publicWords(way, appName),
    facts: [
      { id: 'cost', label: 'Cost', value: properties.cost?.summary ?? null },
      { id: 'provider-can-read', label: 'The provider can read the traffic', value: properties.traffic?.providerCanReadPayload ?? null },
      { id: 'needs-account', label: 'Needs an account', value: properties.needsAccount ?? null },
      { id: 'transport', label: 'Transport', value: properties.transport ?? null },
      { id: 'proof', label: 'How the address is checked', value: properties.proof?.vantage ?? null },
    ],
    steps: actions.length + (approved ? 0 : 1),
    asks: [...new Set([...actions.map(askOf), ...(approved ? [] : ['approve'])])],
    reach: properties.reach ?? null,
    addressMayChange: properties.address?.stability !== 'stable',
    disclosures: approvalDisclosures(candidate.consent?.disclosures),
  };
}

/** @internal Manage one route; exported here for inert state-machine tests, not from the package API. */
export class ManagedRun {
  constructor({ api, home, app, appName = DEFAULT_APP_NAME, owner, needs = DEFAULT_NEEDS, way = null, ownerGiven = false, adopt = null, protection = 'unknown', routeId = null, target, policy, onAction, state, release, leasePath, now, retry, managed = false,
    monotonicNow = () => performance.now(), networkInterfaces = osInterfaces, pollMs = MONITOR_MS, bootId = systemBoot }) {
    this.monotonicNow = monotonicNow;
    this.bootId = bootId;
    this.bootRead = null;        // the boot this process runs in, read once
    this.removing = false;       // a lost route's removal is being retried; nothing new opens beside it
    this.networkInterfaces = networkInterfaces;
    this.pollMs = pollMs;
    this.wake = null;            // ends the refresh loop's current pause: check now
    this.causeHint = null;       // why the next outage happens, when the monitor saw it coming ('network')
    this.routeLease = null;      // an adopted owner lease of a reattached session route, when available
    this.mark = null;            // this route's ingress mark, in memory only (never persisted or shown)
    // needs: what the app needs from an address; way: a way the app or person chose (provider:kind), or null.
    Object.assign(this, { api, home, app, appName, owner, needs, way, ownerGiven, adopt, protection, routeId, target, policy, onAction, state, now, retry, managed });
    this.leasePath = leasePath;
    this.releaseManager = release;
    this.runIdentity = null;
    this.releaseLease = async () => {
      const release = this.releaseManager;
      this.releaseManager = null;
      if (release) await release();
      this.touch?.();
    };
    this.closing = false;        // set at close() entry: the fence for late UI, proof, watch, resume and retry
    this.stopped = false;        // set once the persisted run is committed stopped
    this.inflight = new Set();   // effectful sections (allocation + custody, removal, setup step) close() waits out
    this.allocationFlight = null; // write-ahead reservation, provider result, and custody must pass to the next manager together
    this.operation = null;       // the live setup operation reference while its offers are polled
    this.handle = null;          // the current SDK handle once a route is adopted
    this.pub = null;             // the current publication: { kind, provider, words, reach }
    this.currentUrl = null;      // the CURRENT verified publication, never a remembered origin; null while down
    this.lastOrigin = null;      // the last announced verified origin (seeded from the record's origin)
    this.downSince = null;       // the current outage observation
    this.downCause = null;       // why it is down, for the snapshot: 'provider' when the address failed its check
    this.removalWords = null;    // why the last removal is still owed, when the person can help
    this.waitWords = null;       // what a start that waits for its approved address tells the person, when they can help
    this.halted = null;
    this.backEvent = null;       // the latest recovery observation, for first 'back' replay
    this.changes = [];           // ordered replay buffer for the first 'change' subscriber
    this.listeners = Object.fromEntries(MANAGED_EVENTS.map(type => [type, new Set()]));
    this.replayed = Object.fromEntries(MANAGED_EVENTS.map(type => [type, false]));
    this.pending = null;         // the one descriptor awaiting an answer
    this.parked = null;          // { descriptor, latch } while no onAction hook can answer it
    this.turn = null;            // what the current caller of forward()/resume() awaits
    this.watcher = null;
    this.closeGate = deferred(); // resolves at close(): wakes every backoff sleep
    this.closeDone = null;
    this.closeInFlight = null;
    // The managed route's view, all derived: the last committed record, the current proof, the offered step.
    this.record = null;          // the last record this manager read or committed
    this.proof = null;           // the current publication's proof: { url, verifiedAt, validUntil, vantage, streaming }
    this.step = null;            // the public step offered now (snapshot.step), or null
    this.stage = null;           // 'checking' | 'opening' | 'proving' while the run works without a step
    this.failure = null;         // the typed error that ended a start: { code, message }
    this.released = false;       // release(): the app shut down, the intent and the route stay
    this.rebuilding = false;     // one re-establishment at a time, whoever noticed the loss
    this.unserved = false;       // a request to open a route was sent, and no route it opened is served yet
    this.endedOutside = false;   // the library said that somebody ended the route being removed, and that is not saved yet
    this.targetGone = null;      // since when nothing listens on the app's own port, while the route itself stands
    this.replacing = false;      // this start gives up the route that an earlier run left, or found none
    this.resumes = false;        // this start brings back an approved address that an earlier run had
    this.unproven = 0;           // consecutive fresh checks that did not prove the current route
    this.revision = 0;
    this.lastJson = null;
    this.offIntent = false;      // the person turned the route off (close, stop or a declined step)
    this.abandoned = false;      // settle ran out of time: this run makes no further provider call or write
    this.settleExpired = false;  // ...and its snapshot says how the removal is retried
    this.unsavedDebt = false;    // ...and the owed cleanup it could not save is still shown as owed
    this.answered = false;       // ...and once settle has answered, none of its writes commit
    this.forcedReason = null;    // the reason the next approval is asked with, whatever the saved approval says
    this.booting = null;         // forward.start: the lease acquisition the run waits for
    this.expiryTimer = null;
    this.resource = this.makeResource();
    this.route = this.makeRoute();
  }

  at() { return this.now(); }
  iso() { return new Date(this.now()).toISOString(); }

  // --- The persisted record (CAS after every held await; never locked across a provider call) -------

  /** Read-modify-commit with a revision fence. Only this manager writes, so contention is bounded. */
  async save(mutate, { late = false } = {}) {
    for (let attempt = 0; ; attempt++) {
      if (!late) this.checkAbandoned();
      const record = await this.readRecord();
      if (this.runIdentity && !this.owns(record)) throw this.stoppedByUser('A successor owns this managed service');
      const next = mutate(record ? structuredClone(contentOf(record)) : null, record);
      if (!next) return record;
      // settle may have run out of time while the record was read: only its own late write commits after that,
      // and only until settle answers.
      if (!late) this.checkAbandoned();
      if (this.answered) throw gozarError('provider_unavailable', 'settle has answered; the next settle or start saves this');
      try {
        const committed = await this.state.commit({ ...next, owner: this.owner === `forward:${this.app}` ? null : this.owner },
          { expectedRevision: record ? record.revision : 0 });
        this.runIdentity = { id: committed.run.id, generation: committed.run.generation };
        this.record = committed;
        this.touch();
        return committed;
      } catch (error) {
        if (error.code === 'candidate_stale' && attempt < CAS_ATTEMPTS) continue;
        throw error;
      }
    }
  }

  async readRecord() {
    const record = await this.state.read();
    this.record = record;
    return record;
  }

  owns(record) {
    return record && this.runIdentity && record.run.id === this.runIdentity.id &&
      record.run.generation === this.runIdentity.generation;
  }

  /** Check and register work synchronously; check again before the callback can start an effect. */
  effect(call) {
    this.checkFenced();
    return this.track(Promise.resolve().then(() => { this.checkFenced(); return call(); }));
  }

  /**
   * Commit the run stopped with unconfirmed cleanup owned by the run it names; return the debt error. The late write of a
   * settle that ran out of time never reopens a stop its removal confirmed meanwhile: then it writes nothing and returns null.
   */
  async persistDebt(message, { late = false } = {}) {
    let confirmed = false;
    const debt = await this.save(content => {
      confirmed = late && !!content && settledStop(content);
      if (confirmed) return null;
      if (!content) throw gozarError('cleanup_debt', 'The managed recovery record is missing; owned cleanup cannot be confirmed');
      return { run: { ...content.run, phase: 'stopped' }, journal: content.journal, owner: content.owner, step: null,
        approval: content.approval, origin: content.origin, downSince: content.downSince, bootId: content.bootId ?? null,
        cleanup: { certainty: 'unconfirmed', debt: { runId: content.run.id, generation: content.run.generation, since: this.iso() } } };
    }, { late });
    this.stopped = true;
    this.currentUrl = null;
    this.touch();
    return confirmed ? null : this.debtError(debt, message);
  }

  /**
   * What a removal without confirmation throws. Debt ends the run. But while Gozar brings back an address that the app had, a
   * removal that only got no answer (`refused` is not set) can still go through: the record keeps the exact route, and the next
   * try removes it before it opens another one. Once the address was on in this process, a refusal is tried again too.
   */
  async removalError(message, removed) {
    return this.managed && (this.resumes ? !removed?.refused : this.rebuilding) ? gozarError('provider_unavailable', message) : this.persistDebt(message);
  }

  debtError(record, message) {
    return gozarError('cleanup_debt', `${message}. Retry close on the managed resource, or call forward again for this app; `
      + `Gozar retries the removal with the retained handle of run ${record.run.id} (generation ${record.run.generation}).`,
      instructionAction('retry-managed-cleanup', 'Retry the owned cleanup',
        'The stopped run keeps its exact recovery references in Gozar private state; retrying performs the removal again.'));
  }

  /** Record the exact handle (and provider) the SDK returned, before anything removes or relies on it. */
  async recordHandle(handle, provider, phase) {
    // A session route lives only as long as its controller, which a reboot ends: its boot is recorded with it.
    const bootId = handle.kind === 'durable' ? null : await this.thisBoot();
    await this.save(content => {
      const run = content.run;
      const same = run.handle && handleKey(run.handle) === handleKey(handle) && run.handle.generation === handle.generation;
      // A route that lands while the run is stopping is recorded under the stop, which then removes it.
      const nextPhase = keepStop(run.phase, phase ?? run.phase);
      if (same && run.provider === (provider ?? run.provider) && run.phase === nextPhase && (content.bootId ?? null) === bootId) return null;
      return { ...content, bootId, step: nextPhase === 'active' ? null : content.step, run: { ...run, handle, provider: provider ?? run.provider, phase: nextPhase } };
    });
    this.handle = handle;
  }

  /**
   * Re-read the record right before a provider call and refuse the call unless it is still this run's to make
   * (sendRefusal); then the in-process fence. Nothing is awaited between this and the call.
   */
  async guardSend(scope = {}) {
    const refusal = sendRefusal(await this.readRecord(), { run: this.runIdentity, ...scope });
    if (refusal === 'stopped_by_user') throw this.stoppedByUser('This run was stopped before the provider call');
    if (refusal) throw gozarError(refusal, refusal === 'consent_required' ? 'The approval this request was made under is no longer current'
      : 'The run moved on from the operation this call was for');
    this.checkFenced();
  }

  /** The boot this process runs in, or null when it cannot be read. */
  async thisBoot() {
    this.bootRead ??= Promise.resolve().then(() => this.bootId()).then(value => typeof value === 'string' && value ? value : null, () => null);
    return this.bootRead;
  }

  /**
   * A session route recorded in another boot of this computer: its controller and the processes it ran ended with that
   * boot. That is all the boot shows: it is never waited on or reattached, but its cleanup is still the library's to confirm.
   */
  async fromOtherBoot(record) {
    const handle = record?.run.handle;
    if (!handle || handle.kind === 'durable' || !record.bootId) return false;
    const now = await this.thisBoot();
    return !!now && now !== record.bootId;
  }

  /**
   * Whether a removal leaves cleanup owed. Only the library's answer settles it. An answer that the cleanup is unconfirmed
   * (the address, or the release of the configuration the route held) stays owed whatever the boot: a restart ends
   * processes, it releases nothing. Only when the library holds no record of a route from another boot is nothing left
   * to retry.
   */
  async removalOwed(removed, record) {
    if (removed?.cleanup?.state === 'confirmed') return false;
    return !(removed?.unknownRoute && await this.fromOtherBoot(record));
  }

  /** The stop is persisted before anything is waited on or removed; a stop cut short is finished, never undone. */
  async writeTombstone() {
    const record = await this.readRecord();
    if (!this.owns(record) || STOPPING.has(record.run.phase)) return;  // nothing of this run, or already stopping
    await this.save(content => content && !STOPPING.has(content.run.phase) ? { ...content, run: { ...content.run, phase: 'stopping' } } : null);
  }

  /**
   * forward.settle: finish what this app's record still owes, start nothing, then give the snapshot. With `off`
   * a run the app left on is stopped in place (the stop is saved before anything is removed), so the next
   * forward.start begins a fresh run instead of reattaching it.
   */
  async settleNow({ off = false, deadlineMs = SETTLE_DEADLINE_MS, owner } = {}) {
    if (off) this.offIntent = true;
    const lease = this.takeSettleLease();  // both the work and the expiry write only under this lease
    const work = (async () => {
      await lease;
      const record = await this.readRecord();
      if (this.abandoned) return;  // settle has answered without this read: the expiry speaks for it
      if (!record) { this.stopped = true; return; }
      this.adoptRecordOwner(record, owner);
      this.runIdentity = { id: record.run.id, generation: record.run.generation };
      if (!off && !STOPPING.has(record.run.phase)) { this.released = true; return; }  // the app still wants this route
      this.offIntent = true;
      try { await this.settleOwned('Cleanup of the stopped route is unconfirmed'); }
      catch (error) {
        if (this.abandoned) return;
        if (!this.record || !STOPPING.has(this.record.run.phase)) { this.owedUnsaved(); return; }
        if (this.record.cleanup?.certainty === 'unconfirmed') { this.failure = publicFailure(normalizeError(error)); return; }
        // The stop is saved but its cleanup failed: save the cleanup as owed, so no answer says nothing is owed.
        let debt;
        try { debt = await this.persistDebt('Cleanup of the stopped route failed'); }
        catch { if (!this.abandoned) this.owedUnsaved(); return; }
        if (!this.abandoned && debt) this.failure = publicFailure(debt);
      }
    })();
    const expired = await within(work.then(() => false, () => false), deadlineMs, true);
    if (!expired) {
      try { await work; }
      catch (error) {
        await within(this.releaseLease().catch(() => {}), SETTLE_MARGIN_MS, undefined);
        const failure = normalizeError(error);
        // A refusal (busy, another owner) changed nothing; any other failure before the stop was saved says so.
        if (!off || failure.code === 'busy' || failure.code === 'route_conflict') throw failure;
        throw gozarError(failure.code, `The stop was not saved: ${failure.message}`, failure.nextAction, error);
      }
      await within(this.releaseLease().catch(() => {}), SETTLE_MARGIN_MS, undefined);
      return this.snapshot();
    }
    // The deadline passed. The expiry gets one fixed margin of its own; settle answers when it ends, finished or not.
    const late = (async () => { await lease; try { await this.expireSettle(off, owner); } finally { await this.releaseLease(); } })();
    const outcome = await within(late.then(() => 'done', error => error), SETTLE_MARGIN_MS, 'open');
    this.answered = true;  // no write of this settle commits after its answer
    if (outcome instanceof Error) throw normalizeError(outcome);  // busy, or another owner: a refusal that changed nothing
    if (outcome === 'open') {
      lease.then(() => this.releaseLease(), () => {}).catch(() => {});  // the app is free again, now or once the lease is taken
      if (this.offIntent) this.owedUnsaved();
      else this.failure ??= publicFailure(gozarError('provider_unavailable', 'settle ran out of time before the saved state of the route answered; settle again'));
    }
    return this.snapshot();
  }

  /** settle's manager lease, taken inside its deadline: refused with busy while a live process manages the app. */
  async takeSettleLease() {
    const leasePath = await forwardManagerLock({ home: this.home, app: this.app });
    let release;
    try { release = await acquireProcessLock(leasePath, { waitMs: 0 }); }
    catch (cause) { throw gozarError('busy', `A live process manages the route of app ${this.app}; its own stop settles it`, null, cause); }
    this.leasePath = leasePath;
    this.releaseManager = release;
  }

  /** The run is settled for the owner it was started with: read from its record when not given, refused when another is given. */
  adoptRecordOwner(record, owner) {
    const recorded = record.owner ?? `forward:${this.app}`;
    if (owner !== undefined && owner !== recorded)
      throw gozarError('route_conflict', `The route of app ${this.app} was started for another owner; settle it without owner, or with that owner`);
    this.owner = recorded;
    this.ownerGiven = recorded !== `forward:${this.app}`;
  }

  /** settle with off answers without the stop saved: the cleanup is still owed, and nothing says the route is gone. */
  owedUnsaved() {
    this.unsavedDebt = true;
    this.failure = publicFailure(gozarError('cleanup_debt', 'The stop could not be saved. Settle again to retry the removal.'));
  }

  /**
   * settle ran out of time: its lease, its read of the record, or a provider call it made, has not answered. That work
   * is left to finish on its own; it makes no further call and no further write (abandoned). The run settle was asked to
   * stop is the one recorded now, whether or not that read finished: with `off`, or a stop already saved, it is saved
   * stopped with unconfirmed cleanup and the exact retained references, so the next settle or forward.start retries the
   * removal. When the record cannot be read or written within the margin, the snapshot still says the cleanup is owed.
   */
  async expireSettle(off, owner) {
    this.abandoned = true;
    this.settleExpired = true;
    if (off) this.offIntent = true;
    try {
      const record = await this.readRecord();
      if (this.answered) return;
      if (!record) { if (off) this.stopped = true; return; }  // nothing recorded, nothing owed
      this.adoptRecordOwner(record, owner);
      this.runIdentity ??= { id: record.run.id, generation: record.run.generation };
      if (!this.owns(record)) return;
      if (settledStop(record)) { this.offIntent = true; this.stopped = true; return; }  // already off, nothing owed
      if (!(off || STOPPING.has(record.run.phase))) return;  // the app still wants this route
      this.offIntent = true;
      const debt = await this.persistDebt('The provider did not answer in time while settling this route', { late: true });
      if (debt) this.failure = publicFailure(debt);
    } catch (error) {
      if (this.answered) return;
      if (error.code === 'route_conflict') throw error;  // settle refuses another owner, before or after its deadline
      if (!this.offIntent) { this.failure = publicFailure(normalizeError(error)); return; }
      this.owedUnsaved();
    }
  }

  /** Before each provider call of a settlement: a settle that ran out of time starts nothing more. */
  checkAbandoned() {
    if (this.abandoned) throw gozarError('provider_unavailable', 'settle ran out of time; the next settle or start retries this cleanup');
  }

  /** Run one effectful section under the close fence: close() waits every tracked section out. */
  track(promise) {
    const tracked = promise.then(() => {}, () => {});
    this.inflight.add(tracked);
    tracked.then(() => this.inflight.delete(tracked));
    return promise;
  }

  // --- Owned effects: removal, operation journal, setup operations ------------------------------------

  /** The provider side ended what the person approved: saved before anything else, so the next opening asks. */
  endApproval() {
    return this.save(content => content.approval && !content.approval.endedAt
      ? { ...content, approval: { ...content.approval, endedAt: this.iso() } } : null);
  }

  /**
   * Remove one owned route honestly: a confirmed receipt, an unconfirmed view, or a typed refusal. Every removal of this run goes
   * through here. When somebody else ended a lasting address, the engine keeps the route until the approval saved here has ended
   * too; a removal without that would forget who closed it.
   */
  async removeRoute(handle) {
    const removed = await this.sendRemoval(handle);
    const cleanup = removed?.cleanup;
    this.removalWords = cleanup?.message === OTHER_ACCOUNT_REMOVAL ? OTHER_ACCOUNT_REMOVAL
      : handle.kind === 'durable' && cleanup?.state === 'unconfirmed' && cleanup.message === 'rule-changed' ? CHECK_RULE : null;
    return removed;
  }

  sendRemoval(handle) {
    return this.track((async () => {
      const remove = extra => this.api.closeRoute({ home: this.home, handle, mode: 'remove', ...extra });
      try {
        if (handle.kind !== 'durable') {
          const removed = await remove();
          // The library may say this only once: when saving it fails, the retry of this removal still has to.
          if (removed?.reason === 'ended-outside') this.endedOutside = true;
          if (this.endedOutside) { await this.endApproval(); this.endedOutside = false; }
          return removed;
        }
        try { return await remove({ keepIfEnded: true }); }
        catch (error) {
          if (error?.reason !== 'ended-outside') throw error;
          await this.endApproval();
          return await remove();
        }
      } catch (error) {
        const normalized = normalizeError(error);
        // The library's own answer that cleanup is owed: it stays owed, whatever else is known about the route.
        if (normalized.code === 'cleanup_debt') return { ...normalized.route, cleanup: { ...normalized.route?.cleanup, state: 'unconfirmed' }, refused: true, fault: normalized };
        // A missing or unreadable record is never confirmed cleanup: the debt path retains the handle.
        // A lasting route's provider that is stopped or signed out (`setup_required`) removed nothing either: its rule may still stand.
        if (['route_not_found', 'provider_unavailable', 'busy', 'route_conflict'].includes(normalized.code) ||
            (handle.kind === 'durable' && normalized.code === 'setup_required'))
          return { cleanup: { state: 'unconfirmed' }, unknownRoute: normalized.code === 'route_not_found', refused: normalized.code === 'route_not_found' || !canPass(normalized), fault: normalized };
        throw normalized;
      }
    })());
  }

  /**
   * What the SDK's own operation journal says an operation id created: the exact handle that may still owe
   * cleanup, or null when the journal proves nothing was created or everything was confirmed removed. A
   * journal that cannot be read throws, and the caller keeps the operation reference and blocks replacement.
   */
  async journaledRoute(operationId) {
    const listed = await this.api.listRoutes({ home: this.home, owner: this.owner });
    const rows = (listed?.routes ?? []).filter(row => row?.operationId === operationId && row.handle);
    const byRoute = new Map();
    for (const row of rows) {
      const key = handleKey(row.handle);
      const known = byRoute.get(key);
      if (!known || row.handle.generation > known.handle.generation) byRoute.set(key, row);
    }
    if (byRoute.size > 1) throw gozarError('ambiguous_route', 'The operation journal names more than one route for this managed operation');
    const [row] = byRoute.values();
    if (!row || row.cleanup?.state === 'confirmed') return null;
    return row.handle;
  }

  async recoverOperation(operationId) {
    try { return await this.journaledRoute(operationId); }
    catch (error) {
      const fault = normalizeError(error);
      if (!this.managed || (this.rebuilding && !this.resumes)) throw fault;
      throw await this.removalError('The earlier opening left an unresolved operation', { refused: !canPass(fault) });
    }
  }

  /** Settle one reserved setup operation by its exact reference: terminal already, or cancelled and read back. */
  async settleSetup({ operationId, provider }, { reportFault = false } = {}) {
    const reference = { home: this.home, owner: this.owner, providerId: provider, operationId };
    try {
      let view;
      try { view = await this.api.readSetupOperation(reference); }
      catch (error) {
        // An operation the SDK never recorded has nothing to cancel.
        if (normalizeError(error).code === 'route_not_found') return 'settled';
        throw error;
      }
      if (!SETUP_DONE.has(view?.state)) { this.checkAbandoned(); view = await this.api.cancelSetupOperation(reference); }
      return SETUP_DONE.has(view?.state) ? 'settled' : 'unconfirmed';
    } catch (error) {
      const fault = normalizeError(error);
      if (reportFault) throw fault;
      return canPass(fault) ? 'unconfirmed' : 'refused';
    }
  }

  /**
   * Settle every effect this run may own — a live setup operation, an allocation whose result was never
   * recorded, a route — then persist the stop. Resolves only on confirmed cleanup; otherwise the debt is
   * persisted (with every retained reference) and thrown. A settled stopped run owes nothing.
   */
  async settleOwned(message) {
    let record = await this.readRecord();
    if (!record && this.runIdentity) throw gozarError('cleanup_debt', 'The managed recovery record is missing; owned cleanup cannot be confirmed', instructionAction('restore-managed-state', 'Restore the managed recovery record', 'Keep the saved route references until cleanup is confirmed.'));
    if (!record || !this.owns(record)) return;
    if (settledStop(record)) { this.stopped = true; return; }
    await this.writeTombstone();
    record = this.record;
    let unconfirmed = false;
    if (record.run.setup) {
      this.checkAbandoned();
      if (await this.settleSetup(record.run.setup) === 'settled') record = await this.save(content => ({ ...content, run: { ...content.run, setup: null }, journal: null }));
      else unconfirmed = true;
    }
    if (record.run.operationId && !record.run.handle) {
      this.checkAbandoned();
      try {
        const handle = await this.journaledRoute(record.run.operationId);
        record = await this.save(content => handle ? { ...content, run: { ...content.run, handle } }
          : { ...content, run: { ...content.run, operationId: null } });
      } catch { unconfirmed = true; }
    }
    if (record.run.handle) {
      this.checkAbandoned();
      if (await this.removalOwed(await this.removeRoute(record.run.handle), record)) unconfirmed = true;
    }
    if (unconfirmed) throw await this.persistDebt(message);
    await this.save(content => ({ ...content, run: { ...content.run, phase: 'stopped', setup: null }, journal: null, step: null, downSince: null,
      cleanup: { certainty: 'settled', debt: null } }));
    this.stopped = true;
    this.currentUrl = null;
    this.touch();
  }

  /** A setup operation left behind by a failed step is settled (cancelled), not forgotten. With `retry` the caller asks again. */
  async releaseSetup({ retry = false } = {}) {
    const record = await this.readRecord();
    if (!record?.run.setup || STOPPING.has(record.run.phase)) return;
    const setup = await this.settleSetup(record.run.setup, { reportFault: retry && this.managed && !this.resumes });
    if (setup !== 'settled') {
      if (retry && !(this.resumes && setup === 'refused')) throw gozarError('provider_unavailable', 'A setup operation of this run is still unconfirmed');
      throw await this.persistDebt('A setup operation of this run is still unconfirmed');
    }
    await this.save(content => ({ ...content, run: { ...content.run, setup: null }, journal: null }));
    this.operation = null;
  }

  // --- The flow driver: one coroutine; descriptors parked for the host, answers fed back -------------

  newTurn() {
    const turn = deferred();
    turn.promise.catch(() => {});  // a rejection nobody is awaiting (background re-establishment) is not unhandled
    return turn;
  }

  begin() {
    this.turn = this.newTurn();
    const promise = this.turn.promise;
    this.coroutine = this.start();
    return promise;
  }

  async start() {
    try {
      const found = await this.startup();
      this.checkFenced();
      await this.adoptPublication(found);
      this.checkFenced();
      this.turn.resolve(this.resource);
    } catch (error) {
      // The saved state was busy before anything was decided about the retained route: it stands, and waiting would replace it.
      const stands = this.record?.run.handle && !this.replacing && normalizeError(error).code === 'busy';
      if (this.resumes && !stands && !this.closing && !this.stopped && canResume(normalizeError(error))) {
        // The app had this address and still wants it: a start that can't bring it back yet is an outage, not an end.
        // A fault that only a person can end is told, as at a first start.
        const waiting = this.turn;
        if (networkFailure(error) || checkUnavailable(error.route?.verification?.failure)) this.causeHint = 'network';
        const rebuilt = this.reestablish();
        this.turn.promise.then(waiting.resolve, waiting.reject);
        return rebuilt;
      }
      const failure = await this.fail(error);
      if (this.managed && !this.closing) { this.failure = publicFailure(failure); this.touch(); }
      this.turn.reject(failure);
    }
  }

  /** forward.start: take the manager lease and begin, behind the route already returned. */
  boot(acquire) {
    this.turn = this.newTurn();
    this.booting = (async () => {
      let lease;
      try { lease = await acquire(); }
      catch (error) { this.failure = publicFailure(normalizeError(error)); this.touch(); return false; }
      this.leasePath = lease.leasePath;
      this.releaseManager = lease.release;
      return true;
    })();
    this.coroutine = this.booting.then(acquired => acquired && !this.closing ? this.start() : this.releaseLease());
  }

  /** A rejected flow settles what it still owns and releases the lease (unless a close owns the settlement). */
  async fail(error, { background = false } = {}) {
    let failure = normalizeError(error), opened = this.unserved;
    if (this.closing) return failure;
    if (!this.stopped) {
      try {
        const run = this.unserved ? (await this.readRecord())?.run : null;
        // A route this run opened and never served would stay open with nobody to end it.
        opened = !!(run?.handle || run?.operationId);
        if (opened) await this.settleOwned('The route that was just opened could not be removed');
        else await this.releaseSetup();
      } catch (debt) {
        failure = normalizeError(debt);
        // Neither removed nor saved as owed: it may still be open, and that is shown.
        if (opened && failure.code !== 'cleanup_debt') this.unsavedDebt = true;
      }
    }
    if (!background || this.stopped) await this.releaseLease();
    return failure;
  }

  /**
   * The one question for the host: through onAction, or parked until resume(answer) / answer(step) (and an
   * 'action' event). The step is persisted before it is shown, so a restart offers it again under the same id.
   * `moved(signal)` resolves when the step is over without an answer; ask then resolves with GONE, and an answer that
   * comes later is for a step that is gone. resume() names no step, so its answer could reach the next one: there a step
   * ends only with an answer.
   */
  async ask(descriptor, meta = {}, moved = null) {
    const goesOn = !!moved && (this.managed || !!this.onAction);
    await this.offer(descriptor, { ...meta, goesOn });
    this.pending = descriptor;
    this.touch();
    const over = new AbortController();
    const first = answer => (goesOn
      ? Promise.race([answer, moved(over.signal).then(() => GONE)]) : answer);
    try { return await this.awaitAnswer(descriptor, first, over.signal); }
    finally { over.abort(); }
  }

  async awaitAnswer(descriptor, first, signal) {
    if (this.onAction) {
      let answer;
      try { answer = await first((async () => this.onAction(structuredClone(descriptor), { signal }))()); }
      catch {
        // The handler's own message can carry anything the UI knew; the public error never echoes it.
        this.clearStep();
        this.checkFenced();
        return this.stopRun('The action handler failed');
      }
      this.clearStep();
      this.checkFenced();
      return answer === GONE ? answer : this.checkAnswer(descriptor, answer);
    }
    const parked = { descriptor, latch: deferred() };
    this.parked = parked;
    this.emit('action', descriptor);
    this.turn.resolve(this.resource);
    try { return await first(parked.latch.promise); }
    finally { if (this.parked === parked) this.parked = null; this.clearStep(); }
  }

  clearStep() { this.pending = null; this.step = null; this.touch(); }

  /** Persist the step the person is about to see; only then is it shown. */
  async offer(descriptor, meta) {
    const record = this.record ?? await this.readRecord();
    const step = this.publicStep(descriptor, meta, record);
    await this.save(content => ({ ...content, step: { id: step.id, revision: step.revision, purpose: meta.purpose ?? 'setup',
      provider: meta.provider, actionId: meta.actionId ?? null, reason: step.reason, offeredAt: this.iso() } }));
    this.checkFenced();
    this.step = step;
  }

  /**
   * The public step: an id stable across restarts (app, purpose, provider, setup operation, action) and a
   * revision over everything shown and the digest of what is acted on, so any change is a new revision.
   */
  publicStep(descriptor, meta, record) {
    const answer = descriptor.answer ?? {};
    const kind = meta.purpose === 'wait' ? 'wait' : descriptor.kind === 'consent' ? 'approve'
      : answer.type === 'secret' ? 'secret' : answer.type === 'value' ? (answer.options?.length ? 'choice' : 'value')
      : descriptor.kind === 'open-url' ? 'open' : 'approve';
    const id = `step_${digest24([this.app, meta.purpose ?? 'setup', meta.provider ?? null, meta.operationId ?? null, meta.actionId ?? descriptor.step])}`;
    let reason = meta.reason ?? null;
    // A first-time ask after a restart keeps the cause the person was first shown (an adoption, for one).
    if (reason === 'first-time' && record?.step?.id === id && record.step.reason) reason = record.step.reason;
    const consent = descriptor.kind === 'consent';
    const body = {
      kind, reason,
      words: meta.purpose === 'setup' && descriptor.person ? setupWords(descriptor, meta) : { title: meta.words?.title ?? descriptor.label ?? null,
        body: meta.words?.body ?? (consent ? descriptor.disclosure?.text ?? null : descriptor.instructions ?? descriptor.disclosure?.text ?? null),
        help: meta.blocked ? STORE_LOCKED
          : meta.words ? meta.words.help : descriptor.help ?? null,
        ...(meta.words ? { support: meta.words.support } : {}),
        ...(answer.label ? { field: answer.label } : {}) },
      facts: descriptor.facts ?? [],
      ...(kind === 'choice' ? { options: answer.options } : {}),
      ...(kind === 'value' ? { format: answer.format ?? 'text' } : {}),
      ...(descriptor.href || descriptor.obtainUrl ? { link: descriptor.href ?? descriptor.obtainUrl } : {}),
      ...(meta.blocked ? { blocked: meta.blocked } : {}),
      ...(meta.outcome ? { outcome: meta.outcome } : {}),
      ...(consent ? { target: descriptor.target, disclosures: descriptor.disclosures ?? null } : {}),
      ...(consent && meta.reach ? { reach: REACHES.has(meta.reach) ? meta.reach : 'unknown', check: { vantage: meta.vantage } } : {}),
    };
    return { id, revision: `rev_${digest24([body, meta.digest ?? null])}`, generation: record?.run.generation ?? null, ...body };
  }

  stepChanged(current) {
    const error = gozarError('step_changed', 'The step changed; render the current step and answer it');
    error.step = current ? structuredClone(current) : null;
    return error;
  }

  /**
   * route.answer(step, answer) and route.answer({ stepId, stepRevision, generation, ...answer }) share
   * the same current-step checks. Resolves with the snapshot once the answer is handed to the run.
   */
  answer(input, answer) {
    if (this.closing || this.stopped) return Promise.reject(this.stoppedByUser());
    if (arguments.length > 1) {
      if (arguments.length !== 2 || !input || typeof input !== 'object' || Array.isArray(input) ||
          !answer || typeof answer !== 'object' || Array.isArray(answer) ||
          ['stepId', 'stepRevision', 'generation'].some(key => Object.hasOwn(answer, key)))
        return Promise.reject(gozarError('invalid_input', 'answer(step, answer) needs the displayed step and just its answer'));
      input = { ...answer, stepId: input.id, stepRevision: input.revision, generation: input.generation };
    }
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return Promise.reject(gozarError('invalid_input', 'answer needs { stepId, stepRevision, generation } and the answer'));
    const current = this.step;
    const { stepId, stepRevision, generation, ...given } = input;
    if (!current || stepId !== current.id || stepRevision !== current.revision || generation !== current.generation)
      return Promise.reject(this.stepChanged(current));
    const keys = Object.keys(given);
    const only = name => keys.length === 1 && keys[0] === name;
    if (only('approve') && given.approve === false) {
      if (current.kind === 'wait') return this.close().then(() => this.snapshot());
    } else if (current.kind === 'wait') {
      return Promise.reject(gozarError('invalid_input', 'A wait step resolves by itself; only { approve: false } answers it, and that stops the route'));
    }
    let mapped = null;
    if (only('approve') && given.approve === false) mapped = { approve: false };
    else if (current.kind === 'approve' || current.kind === 'open') mapped = only('approve') && given.approve === true ? { approve: true } : null;
    else if (current.kind === 'value' && only('value') && typeof given.value === 'string') {
      // A format Gozar knows is checked here, before anything acts; the step stays as it is.
      const value = CHECKED_FORMATS.includes(current.format) ? checkValue(current.format, given.value) : given.value;
      if (value === null) return Promise.reject(gozarError('invalid_input', `The value is not a valid ${current.format}; nothing was done`));
      mapped = { approve: true, value };
    }
    else if (current.kind === 'choice') mapped = only('choice') && current.options.some(option => option.value === given.choice) ? { approve: true, value: given.choice } : null;
    else if (current.kind === 'secret') mapped = only('secret') && typeof given.secret === 'string' && given.secret ? { approve: true, secret: given.secret } : null;
    if (!mapped) return Promise.reject(gozarError('invalid_input', `A ${current.kind} step takes ${({ approve: '{ approve: true }', open: '{ approve: true }',
      value: '{ value }', choice: '{ choice } from its options', secret: '{ secret }' })[current.kind]} or { approve: false }`));
    const parked = this.parked;
    if (!parked) return Promise.reject(this.stepChanged(current));
    try { this.checkAnswer(parked.descriptor, mapped); } catch (error) { return Promise.reject(error); }
    this.parked = null;
    this.turn = this.newTurn();
    parked.latch.resolve(mapped);
    this.clearStep();
    return Promise.resolve(this.snapshot());
  }

  resume(answer) {
    if (this.closing || this.stopped) return Promise.reject(this.stoppedByUser());
    const parked = this.parked;
    if (!parked) return Promise.reject(gozarError('invalid_input', 'There is no pending step to resume'));
    let checked;
    try { checked = this.checkAnswer(parked.descriptor, answer); } catch (error) { return Promise.reject(error); }
    this.parked = null;
    this.turn = this.newTurn();
    const promise = this.turn.promise;
    parked.latch.resolve(checked);
    this.clearStep();
    return promise;
  }

  checkAnswer(descriptor, answer) {
    const bad = why => { throw gozarError('invalid_input', `The answer for step ${descriptor.step} is invalid: ${why}`); };
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) bad('an answer object is required');
    if (answer.approve !== true && answer.approve !== false) bad('answer.approve must be true or false');
    if (answer.approve === false) return answer;
    const type = descriptor.answer?.type;
    if (type === 'value' && typeof answer.value !== 'string') bad('answer.value must be a string');
    if (type === 'secret' && (typeof answer.secret !== 'string' || !answer.secret)) bad('answer.secret must be a non-empty string');
    if (type === 'decision' && ('value' in answer || 'secret' in answer)) bad('this step takes only the approve decision');
    return answer;
  }

  checkFenced() {
    if (this.closing) throw this.stoppedByUser();
  }

  stoppedByUser(reason) {
    return gozarError('stopped_by_user', reason ?? `The managed forward run for app ${this.app} was closed`);
  }

  /** A denial or a failed handler stops this run: settle everything it owns, persist the stop, then reject. */
  async stopRun(reason) {
    this.offIntent = true;
    await this.settleOwned('Stopping this step left owned cleanup unconfirmed');
    throw this.stoppedByUser(reason);
  }

  backoff(index) { return Math.min(this.retry.capMs, this.retry.baseMs * 2 ** index); }

  /** A sleep that close() wakes at once, and `signal` too. */
  async nap(ms, signal) {
    let wake;
    const rest = new Promise(resolve => { wake = resolve; });
    const timer = setTimeout(wake, ms);
    signal?.addEventListener('abort', wake, { once: true });
    await Promise.race([rest, this.closeGate.promise]);
    clearTimeout(timer);
    signal?.removeEventListener('abort', wake);
    this.checkFenced();
  }

  // --- Reconcile, then observe/select/act/publish -------------------------------------------------

  /**
   * Startup order is fixed: (1) a setup operation a dead manager reserved is settled by its exact reference;
   * (2) an allocation whose handle was never recorded is resolved through the SDK journal; (3) debt is
   * retried with the retained handle; (4) a retained route is recovered only on current facts, or settled
   * before a fresh allocation. Any unconfirmed step is debt and blocks replacement.
   */
  async startup() {
    let record = await this.readRecord();
    // The first setup or consent question can survive a restart. Every
    // allocation saves approval before calling the provider. Cleanup keeps
    // that approval even when it clears the handle and the URL.
    const beforeApproval = ['starting', 'awaiting'].includes(record?.run.phase) && !record.approval && !record.origin &&
      !record.run.handle && !record.run.operationId && !record.downSince &&
      (record.step?.purpose === 'setup' || record.step?.reason === 'first-time');
    this.firstOpening = !this.adopt && (!record || beforeApproval);
    if (record) this.runIdentity = { id: record.run.id, generation: record.run.generation };
    // An active route, or an outage that was still being retried: a run that never had its address has neither. Known before
    // anything is asked of a provider, so that whatever fails below is an outage of an address that the app had.
    this.resumes = this.managed && !!record?.approval && !record.approval.endedAt &&
      record.run.phase !== 'stopping' && record.cleanup.certainty === 'settled' &&
      (record.run.phase === 'active' || !!record.downSince);
    if (record) record = await this.reconcile(record);
    // A stop cut short (the app died while stopping) is finished before anything starts.
    if (record?.run.phase === 'stopping') {
      await this.settleOwned('The interrupted stop of the previous run left cleanup unconfirmed');
      this.stopped = false;  // that run is stopped; this one starts fresh below
      record = await this.readRecord();
    }
    this.lastOrigin = record?.origin?.url ?? null;
    if (!this.routeId && record?.run.handle?.kind === 'durable') this.routeId = record.run.handle.id;
    if (this.adopt && (!record || record.run.phase === 'stopped')) {
      const adopted = await this.adoptRoute(record);
      if (adopted) return { ...adopted, reattached: true };
      record = await this.readRecord();
    }
    let seed;
    if (!record) seed = { id: randomUUID(), generation: 1 };
    else if (record.run.phase === 'stopped') seed = { id: randomUUID(), generation: record.run.generation + 1 };
    else {
      seed = { id: record.run.id, generation: record.run.generation };
      if (record.run.handle) {
        // A session route from another boot ended with its controller: it is removed and replaced, never reattached or waited for.
        const canWait = this.managed && record.run.phase === 'active' && record.run.handle.kind === 'durable' &&
          record.cleanup.certainty === 'settled' && record.approval &&
          record.run.provider === record.approval.provider && !record.run.setup && !record.journal;
        let recovered = null;
        if (!await this.fromOtherBoot(record)) {
          for (let attempt = 0; ; attempt++) {
            this.checkFenced();
            try { recovered = await this.qualifiedRecovery(record, { retryUnavailable: canWait }); break; }
            catch (error) {
              if (!canWait || normalizeError(error).code !== 'provider_unavailable') throw error;
              // Unknown provider state is neither a new approval nor proof that the owned rule is gone.
              // Preserve the exact handle while waiting; stop wakes this same backoff.
              this.waitWords = error.waitWords ?? null;
              await this.markDown('provider');
              await this.nap(this.backoff(Math.min(attempt, 30)));
            }
          }
          this.waitWords = null;
        }
        if (recovered) return { ...recovered, reattached: true };
        // The retained route no longer qualifies: settle its owned cleanup before a fresh allocation.
        this.replacing = true;
        const removed = await this.removeRoute(record.run.handle);
        if (await this.removalOwed(removed, record)) throw await this.removalError('The retained route of the previous run could not be removed', removed);
        // A crash between retiring this run and seeding its replacement must still leave an outage.
        await this.save(content => ({ ...content, run: { ...content.run, phase: 'stopped', setup: null }, journal: null, step: null,
          downSince: this.resumes && !content.approval?.endedAt ? content.downSince ?? this.iso() : null,
          cleanup: { certainty: 'settled', debt: null } }));
        seed = { id: randomUUID(), generation: record.run.generation + 1 };
      }
    }
    this.replacing = true;
    // Persist the run identity before any provider effect, with the exact transition the store enforces.
    await this.save((content, current) => {
      const seedContent = { run: { id: seed.id, generation: seed.generation, operationId: null, handle: null, provider: null, phase: 'starting', setup: null },
        approval: current ? current.approval : null, origin: current ? current.origin : null,
        downSince: this.resumes ? current.downSince : null, cleanup: { certainty: 'settled', debt: null } };
      if (!current) return seedContent;
      // An in-flight run without a handle keeps its identity; a stopped run is replaced by the fresh seed.
      if (current.run.id === seed.id && current.run.phase !== 'stopped')
        return { ...content, run: { ...content.run, phase: 'starting' }, cleanup: { certainty: 'settled', debt: null } };
      return seedContent;
    });
    // A setup the same run journalled continues where the person left it.
    const seeded = await this.readRecord();
    if (seeded?.run.setup && seeded.journal) await this.resumeSetup(seeded);
    return this.establish();
  }

  /**
   * Adopt a route the app already holds, by exact handle, into this managed record: only when it is usable,
   * verified and published for this target now, and the current exact candidate of its provider (a fresh
   * catalog read) still satisfies the policy under the same consent digest the route was approved with. Then
   * that approval is saved and the route is recovered as-is. Otherwise the handle is retained, removed with
   * confirmed cleanup (or kept as debt), and the run starts fresh, asking approval once ('library-updated').
   */
  async adoptRoute(record) {
    const handle = this.adopt;
    const kind = handle.kind;
    let view = null;
    try { view = await this.api.routeStatus({ home: this.home, handle }); }
    catch (error) {
      const code = normalizeError(error).code;
      if (code !== 'route_not_found' && !['ambiguous_route', 'provider_unavailable', 'verification_failed', 'busy'].includes(code)) throw normalizeError(error);
    }
    const seed = { id: randomUUID(), generation: record ? record.run.generation + 1 : 1 };
    const seedRun = phase => ({ id: seed.id, generation: seed.generation, operationId: view?.operationId ?? null, handle, provider: null, phase, setup: null });
    let current = null;
    if (view && this.viewQualifies(view) && typeof view.consentFactsDigest === 'string') {
      try {
        const listed = await this.catalog(kind);
        current = listed.find(candidate => candidate.consent?.consentFactsDigest === view.consentFactsDigest) ?? null;
      } catch { current = null; }
      if (current) {
        const outcome = selectForwardCandidate({ candidates: [{ kind, candidate: current }], policy: this.policy, needs: this.needs, way: this.way });
        if (outcome.outcome !== 'selected' || outcome.candidate !== current) current = null;
      }
    }
    if (current) {
      const identity = approvalIdentity(current, this.protection);
      await this.save(content => ({ run: { ...seedRun('active'), provider: current.providerId }, approval: savedApproval(identity),
        origin: content?.origin ?? null, downSince: null, cleanup: { certainty: 'settled', debt: null }, step: null, journal: null }));
      return { view, kind, candidate: current };
    }
    this.forcedReason = 'library-updated';
    if (!view) return null;  // the SDK holds no record of that handle: nothing to adopt or remove
    // Retain the exact handle before removing it, so an unconfirmed removal is debt this record carries.
    await this.save(content => ({ run: seedRun('starting'), approval: content?.approval ?? null, origin: content?.origin ?? null,
      downSince: null, cleanup: { certainty: 'settled', debt: null }, step: null, journal: null }));
    const removed = await this.removeRoute(handle);
    if (removed?.cleanup?.state !== 'confirmed') throw await this.persistDebt('The route to adopt did not qualify and its removal is unconfirmed');
    await this.save(content => ({ ...content, run: { ...content.run, phase: 'stopped' }, downSince: null,
      cleanup: { certainty: 'settled', debt: null } }));
    return null;
  }

  /** Steps 1-3 of startup: everything a previous manager may have left owing cleanup, settled exactly or retained. */
  async reconcile(record) {
    let owed = false, setup = null;
    if (record.run.setup && !(record.journal && !STOPPING.has(record.run.phase) && record.cleanup.certainty === 'settled')) {
      setup = await this.settleSetup(record.run.setup);
      if (setup === 'settled') record = await this.save(content => ({ ...content, run: { ...content.run, setup: null }, journal: null }));
      else owed = true;
    }
    if (record.run.operationId && !record.run.handle) {
      // An unreadable journal leaves the operation in custody until a later try can account for it.
      const handle = await this.recoverOperation(record.run.operationId);
      record = await this.save(content => handle ? { ...content, run: { ...content.run, handle } }
        : { ...content, run: { ...content.run, operationId: null } });
    }
    if (record.cleanup.certainty === 'unconfirmed') {
      if (record.run.handle) {
        if (await this.removalOwed(await this.removeRoute(record.run.handle), record)) owed = true;
      }
      if (owed) throw await this.persistDebt('The previous managed run still has unconfirmed cleanup');
      return this.save(content => ({ ...content, cleanup: { certainty: 'settled', debt: null } }));
    }
    if (owed) throw await this.removalError('A setup operation of the previous run is still unconfirmed', { refused: setup === 'refused' });
    return record;
  }

  /** The shared observe -> setup/consent -> publish loop of the first start and every re-establishment. */
  async establish() {
    for (let step = 0; step < STEP_BUDGET; step++) {
      this.checkFenced();
      this.refusal = null;
      const selection = await this.observe();
      if (selection.outcome === 'requirements_unsatisfied') {
        const error = gozarError('requirements_unsatisfied', selection.message, null);
        error.unmet = selection.unmet;
        // The approved service could not be read just now, so nothing says yet that it can't be used.
        if (selection.unread.includes(this.record?.approval?.provider)) error.unread = true;
        throw error;
      }
      if (selection.outcome === 'action') { if (await this.setupSteps(selection) === GONE) step--; continue; }
      const published = await this.publishFlow(selection);
      if (published) return published;
      // The world moved under a held decision or the grant was not current: observe again.
    }
    throw this.refusal ?? gozarError('provider_unavailable', `The managed forward for app ${this.app} did not settle within ${STEP_BUDGET} observed steps`);
  }

  /** The current observation: catalog the policy's kinds, then the one selection over typed envelopes. */
  async observe() {
    this.setStage('checking');
    try { return await this.observeKinds(); } finally { this.setStage(null); }
  }

  async observeKinds() {
    if (this.way) {
      // The chosen way only: its own kind and provider, never a substitute the person did not choose.
      const { kind, providerId } = parseWay(this.way);
      const candidates = (await this.api.catalogRoutes({ ...queryFor(kind, this), providerId }))?.candidates ?? [];
      return selectForwardCandidate({ candidates: candidates.map(candidate => ({ kind, candidate })), policy: this.policy, needs: this.needs, way: this.way });
    }
    const kinds = kindsFor(this.policy.lifetime ?? 'prefer-lasting');
    const catalogs = {};
    const envelopes = kind => (catalogs[kind] ?? []).map(candidate => ({ kind, candidate }));
    // A ready durable route answers without anonymous-session probes; any other outcome needs the rest.
    if (kinds.includes('durable')) {
      catalogs.durable = await this.catalog('durable');
      const lasting = selectForwardCandidate({ candidates: envelopes('durable'), policy: this.policy, needs: this.needs });
      if (lasting.outcome === 'selected') return lasting;
    }
    for (const kind of kinds) if (!catalogs[kind]) catalogs[kind] = await this.catalog(kind);
    const all = [];
    for (const kind of kinds) all.push(...envelopes(kind));
    return selectForwardCandidate({ candidates: all, policy: this.policy, needs: this.needs });
  }

  async catalog(kind) {
    const catalog = await this.api.catalogRoutes(queryFor(kind, this));
    return catalog?.candidates ?? [];
  }

  /** The current candidate of one provider and kind, after a held await. Never a remembered one. */
  async pinnedCandidate(kind, providerId) {
    const catalog = await this.api.catalogRoutes({ ...queryFor(kind, this), providerId });
    return (catalog?.candidates ?? []).find(candidate => candidate.providerId === providerId) ?? null;
  }

  // --- Recovery: revalidate the retained route against CURRENT facts and SDK authority ---------------

  // A managed lasting address can be closed temporarily. Only a confirmed loss, a move
  // the person approved or a stop can give up its slot. Never infer ownership from a URL.
  keepsLasting(record = this.record) {
    return this.managed && this.api[managedDurableStatus] && record?.run.handle?.kind === 'durable' &&
      record.run.provider === record.approval?.provider && !record.approval?.endedAt &&
      record.cleanup.certainty === 'settled' && !record.run.setup && !record.journal;
  }

  async readLasting(signal) {
    const { handle, provider } = this.record.run;
    let view;
    try {
      view = await this.api[managedDurableStatus]({ home: this.home, owner: this.owner, handle, providerId: provider });
      return view;
    } finally {
      // A failed reading cannot confirm a previous pause. An answer cancels
      // the question's pending reading and starts its own.
      if (!signal?.aborted) {
        const paused = !view || view.state === 'unknown' ? null : view.state === 'suspended';
        if (paused !== this.paused) { this.paused = paused; this.touch(); }
      }
    }
  }

  // A failure at the gateway says nothing about the local listener. Confirm a wrong
  // service identity locally: during startup this app can also refuse a request or reply 503.
  async listener(view) {
    // Status cannot say whose reply it could not check. Every other answer stands as it is.
    if (['app answering', 'nothing listening', 'no answer in time'].includes(view.targetCheck)) return view.targetCheck;
    const nonce = randomBytes(32).toString('hex');
    const authority = canonicalAuthority(new URL(view.origin).host);
    const port = Number(view.target.split(':').at(-1));
    try {
      await readChallenge(new URL(`http://${view.target}${challengePath}?nonce=${nonce}`), authority, port, nonce, AbortSignal.timeout(3000));
      return 'app answering';
    } catch (error) {
      return error.proofReason === 'WRONG_IDENTITY' ? 'another program is listening' : 'no answer in time';
    }
  }

  async pauseLasting(words) {
    const handle = this.record.run.handle;
    const view = await this.effect(() => this.api.suspendRoute({ home: this.home, handle }));
    this.checkFenced();
    if (view.state !== 'suspended') throw gozarError('provider_unavailable', 'The service has not confirmed the pause');
    this.paused = true;
    this.waitWords = words;
    this.touch();
    return view.reason !== 'ended-outside';
  }

  // No allocation grant or reconsent: a resume cannot take over a foreign rule,
  // move the address or clear a stop. The operation identifies its current generation.
  async resumeLasting(identity) {
    return this.effect(async () => {
      await this.guardSend({ fingerprint: identity.fingerprint });
      const { handle, provider } = this.record.run;
      const operationId = this.record.run.operationId ?? await this.api[managedResumeOperation]({
        home: this.home, owner: this.owner, providerId: provider, handle });
      await this.save(content => ({ ...content, run: { ...content.run, operationId, handle: null } }));
      await this.guardSend({ operationId, fingerprint: identity.fingerprint });
      this.paused = false;
      this.touch();
      try {
        const view = await this.api.ensureRoute({ ...queryFor('durable', this), providerId: identity.provider, [managedTargetCheck]: true });
        await this.recordHandle(view.handle, identity.provider, 'active');
        return view;
      } catch (error) {
        const retained = await this.journaledRoute(operationId);
        if (retained) await this.recordHandle(retained, identity.provider, 'active');
        throw error;
      }
    });
  }

  async renewLasting(identity) {
    const ref = { home: this.home, handle: this.record.run.handle };
    const review = await this.api.reviewRouteConsent(ref);
    const { reviewHandle, handleGeneration, ...scope } = review.scope;
    const shown = consentReview({ scope, typedDisclosures: review.disclosures, facts: review.facts });
    if (reviewHandle !== ref.handle.id || handleGeneration !== ref.handle.generation || shown.consentFactsDigest !== identity.factsDigest)
      throw gozarError('consent_mismatch', 'The current review differs from the approved offer');
    await this.guardSend({ fingerprint: identity.fingerprint });
    return this.effect(() => this.api.approveRouteConsent({ ...ref, approvalToken: review.approvalToken, consentFactsDigest: review.consentFactsDigest }));
  }

  // The guard only observes. An answer aborts it and starts a fresh check.
  // Confirm a change immediately, including an unreadable provider. Two different
  // problems are not confirmation of each other.
  async checkLastingQuestion(action, listener, paused, signal) {
    let previous = null;
    for (;;) {
      if (signal && !previous) await this.nap(1000, signal);
      if (signal?.aborted) return;
      this.checkFenced();
      let view, change = null;
      try {
        view = await this.readLasting(signal);
        if (signal?.aborted) return;
        if (paused) {
          if (!this.paused || lastingAction(view) === 'settle') change = view.state;
        } else if (lastingAction(view) !== action || view.state === 'suspended') change = view.state;
        else {
          const current = await this.listener(view);
          if (current === 'another program is listening' || (!signal && current !== listener)) change = current;
        }
      } catch (error) {
        change = error.code === 'route_not_found' ? 'missing' : error.code === 'stopped_by_user' ? 'stopped' : 'unknown';
        if (change === previous && !signal) throw error;
      }
      if (signal?.aborted) return;
      if (!change && !signal) return { view, changed: false };
      if (change && change === previous) return { view, changed: true };
      if (previous && change) await this.nap(REFRESH_FLOOR_MS, signal);
      previous = change;
    }
  }

  /** Keep a lasting rule in custody throughout a restart, a pause or a failed proof.
   * A null result is permission to settle the old rule before allocating another. */
  async keepLasting({ refresh = false } = {}) {
    const watched = this.handle;
    let silentSince = null;
    for (let attempt = 0; ; attempt++) {
      this.checkFenced();
      // Proof can itself take longer than the previous proof has left. Count silence
      // from the start of the local check, independently of a wake or expiry notice.
      const began = this.at();
      let wait = null, cause = 'provider';
      try {
        // A save or inventory read after a reopen can itself fail. Keep
        // watching through the operation until the current handle is saved.
        if (!this.record.run.handle) {
          const retained = await this.journaledRoute(this.record.run.operationId);
          if (!retained) throw gozarError('route_conflict', 'The service cannot confirm ownership of this address');
          await this.recordHandle(retained, this.record.run.provider, 'active');
        }
        let view = await this.readLasting();
        this.checkFenced();
        const action = lastingAction(view);
        if (action === 'settle') return null;
        const saved = this.record.approval;
        if (action === 'inspect' || action === 'handover' || action === 'retry') {
          this.waitWords = action === 'inspect'
            ? CHECK_RULE
            : action === 'handover' ? 'Confirm or cancel the hand-back of this address before using it again.'
            : this.notReadyYet(view, saved)?.waitWords ?? 'Check that the provider is running and allows Gozar to read its forwarding rules. Gozar will check again.';
          await this.markDown('provider');
          await this.nap(Math.min(5000, Math.max(REFRESH_FLOOR_MS, this.backoff(Math.min(attempt, 30)))));
          continue;
        }
        // A change of audience or an explicit switch of way cannot be met
        // by retrying the old provider. Close it before seeking a new offer.
        if ((view.properties.reach !== 'unknown' && view.properties.reach !== this.needs.reach) ||
            (this.way && this.way !== wayId(saved.provider, 'durable')) || this.policy.lifetime === 'session') return null;
        // Durable checks use the system resolver. ENOTFOUND is a negative
        // lookup, distinct from EAI_AGAIN or a missing network path.
        if (networkMissing(view.verification?.failure)) cause = 'network';
        const samePort = view.target === this.target;
        const protectionChanged = (saved.protection ?? 'unknown') !== this.protection;
        const listener = await this.listener(view);
        this.checkFenced();
        const wrong = listener === 'another program is listening';
        const silent = listener === 'no answer in time';
        silentSince = silent ? silentSince ?? began : null;
        const unanswered = silent && this.at() - silentSince >= SILENT_LISTENER_MS;
        const warning = wrong ? OTHER_LISTENER : unanswered ? SILENT_LISTENER : null;
        if (!this.paused && (warning || protectionChanged)) {
          this.waitWords = 'The address may still be open. Gozar is trying to pause it.';
          // An outage write must not prevent closing a rule that leads to another program.
          await this.markDown().catch(() => {});
          if (!await this.pauseLasting(warning ?? 'Closed while you decide.')) return null;
        }
        if (refresh && watched === this.handle && !this.paused && !view.consentChange && !view.verification?.failure &&
            view.consentFactsDigest === saved.factsDigest && listener === 'app answering' && this.viewQualifies(view))
          return { view };
        if (samePort && listener !== 'app answering') {
          const changed = this.paused && this.lastOrigin && view.origin !== this.lastOrigin;
          this.waitWords = (changed ? 'The address changed. ' : '') + (warning ?? (listener === 'nothing listening'
            ? 'The app is not listening on its port yet.' : 'The app does not answer its check yet.'));
          await this.markDown('provider');
          await this.nap(Math.min(5000, Math.max(REFRESH_FLOOR_MS, this.pollMs)));
          continue;
        }
        const candidate = await this.pinnedCandidate('durable', saved.provider);
        if (!candidate || !usableNow(candidate, this.at())) throw gozarError('provider_unavailable', 'The approved service is not ready');
        const selected = selectForwardCandidate({ candidates: [{ kind: 'durable', candidate }], policy: this.policy, needs: this.needs, way: this.way });
        if (selected.outcome !== 'selected') throw gozarError('requirements_unsatisfied', 'The approved service no longer meets the requested requirements');
        const identity = approvalIdentity(candidate, this.protection);
        if (!assentMatches(saved, identity)) {
          const help = !this.paused ? 'Your current address stays open while you decide.'
            : wrong ? 'The address is closed because another program is listening on the old port.' : 'The address is closed while you decide.';
          const paused = this.paused;
          const fresh = await this.askApproval('durable', candidate, identity, approvalReason(saved, identity),
            { help, moved: signal => this.checkLastingQuestion(action, listener, paused, signal) });
          if (!fresh) continue;
          // A stop at the provider during the question wins, even if the yes arrived first.
          const checked = await this.checkLastingQuestion(action, listener, paused);
          view = checked.view;
          if (checked.changed) {
            if (lastingAction(view) === 'settle') return null;
            continue;
          }
          this.checkFenced();
          await this.save(content => ({ ...content, approval: savedApproval(identity), step: null }));
        }
        if (!samePort) return null; // This move has now been approved.
        if (this.paused && (view.consentChange || view.consentFactsDigest !== identity.factsDigest))
          view = await this.renewLasting(identity);
        if (this.paused || action === 'resume') view = await this.resumeLasting(identity);
        if (view.consentChange || view.consentFactsDigest !== identity.factsDigest) view = await this.renewLasting(identity);
        if (view.consentFactsDigest === identity.factsDigest && !view.verification?.failure && this.viewQualifies(view)) {
          this.waitWords = null;
          if (this.record.run.phase !== 'active' || this.record.step)
            await this.save(content => ({ ...content, step: null, run: { ...content.run, phase: 'active' } }));
          return { view, kind: 'durable', candidate, reattached: true };
        }
        wait = 'The address is reserved. Gozar is checking whether visitors can reach the app.';
      } catch (error) {
        this.checkFenced();
        silentSince = null;
        const fault = normalizeError(error);
        if (this.stopped || fault.code === 'stopped_by_user') {
          if (!this.stopped) {
            this.paused = null;
            await this.endApproval();
            // A stop may still need the manager's provider to finish removal.
            if (this.record.run.handle) await this.settleLost();
            this.paused = false;
          }
          throw fault;
        }
        if (fault.code === 'route_not_found') return null;
        if (!this.record.run.handle && !this.record.run.operationId) throw fault;
        if (networkFailure(error)) cause = 'network';
        wait = error.waitWords ?? personWords(fault, attempt) ?? this.waitWords;
      }
      this.waitWords = wait;
      // The next observation retries the original timestamp. Losing that
      // write must never lose the watch over a potentially open rule.
      await this.markDown(cause).catch(() => {});
      await this.nap(Math.min(5000, Math.max(REFRESH_FLOOR_MS, this.backoff(Math.min(attempt, 30)))));
    }
  }

  /**
   * Reattach only when every current fact agrees: the route is usable, verified and published now, for the
   * requested target, under the consent digest the user saved; the current exact candidate of that provider
   * (a fresh catalog read, never an invented token) still satisfies the policy through the one selector;
   * and the saved assent still matches that candidate's exact scope, disclosure and facts. Anything else
   * returns null and the retained route is settled before anything new starts. Never re-exposes.
   */
  async qualifiedRecovery(record, { retryUnavailable = false } = {}) {
    if (this.keepsLasting(record)) return this.keepLasting();
    const handle = record.run.handle;
    const saved = record.approval;
    const kind = handle.kind === 'durable' ? 'durable' : handle.kind === 'session' ? 'session' : handle.kind === 'attached' ? 'attached' : null;
    if (!kind || !saved || (record.run.provider ?? saved.provider) !== saved.provider) return null;
    let view;
    try { view = await this.api.routeStatus({ home: this.home, handle }); }
    catch (error) {
      const normalized = normalizeError(error);
      if (retryUnavailable && normalized.code !== 'route_not_found' && canResume(normalized))
        throw gozarError('provider_unavailable', 'The retained route could not be read yet', null, normalized);
      if (['route_not_found', 'ambiguous_route', 'provider_unavailable', 'verification_failed', 'busy'].includes(normalized.code)) return null;
      throw normalized;
    }
    if (retryUnavailable) {
      const wait = this.notReadyYet(view, saved);
      if (wait) throw wait;
    }
    if (!this.viewQualifies(view) || view.consentFactsDigest !== saved.factsDigest) return null;
    let current;
    try { current = await this.pinnedCandidate(kind, saved.provider); }
    catch (error) {
      const normalized = normalizeError(error);
      if (retryUnavailable && normalized.code !== 'route_not_found' && canResume(normalized))
        throw gozarError('provider_unavailable', 'The approved service could not be read yet', null, normalized);
      return null;  // no current SDK authority is read: conservative, the route is settled instead
    }
    if (!current) return null;
    const outcome = selectForwardCandidate({ candidates: [{ kind, candidate: current }], policy: this.policy, needs: this.needs, way: this.way });
    if (outcome.outcome !== 'selected' || outcome.candidate !== current) return null;
    if (!assentMatches(saved, approvalIdentity(current, this.protection))) return null;
    await this.save(content => ({ ...content, run: { ...content.run, phase: 'active', provider: saved.provider } }));
    return { view, kind, candidate: current };
  }

  /**
   * Why a start waits for its approved lasting address, or null when waiting proves nothing. The provider does not answer or is not
   * connected yet (listed as `unknown`, with the reason), or the exact approved rule stands and only the check through the address
   * got no answer. A rule that is gone, changed or renamed has another state, and a wrong answer is an answer: neither is waited for.
   */
  notReadyYet(view, saved) {
    const failure = view?.verification?.failure;
    if (view?.state === 'unknown' && failure?.reason === 'PROVIDER_UNAVAILABLE')
      return gozarError('provider_unavailable', 'The provider of the retained route does not answer');
    // Starting, stopped and signed out look the same here. Only the person can end the last two, so the wait says what to do.
    if (view?.state === 'unknown' && failure?.reason === 'PROVIDER_NOT_RUNNING')
      return Object.assign(gozarError('provider_unavailable', 'The provider of the retained route is not connected'), { waitWords: NOT_CONNECTED });
    if (view?.state === 'unknown' && failure?.reason === 'PROVIDER_OTHER_ACCOUNT')
      return Object.assign(gozarError('provider_unavailable', 'The provider of the retained route is signed in to another account'), { waitWords: OTHER_ACCOUNT });
    if (view?.state === 'unverified' && inconclusive(failure) && view.cleanup?.state === 'none' &&
        view.consentFactsDigest === saved.factsDigest && this.servesTarget(view))
      return gozarError('provider_unavailable', 'The retained address does not answer yet');
    return null;
  }

  viewQualifies(view) {
    if (view?.state !== 'usable' || view.verification?.status !== 'verified' || typeof view.published !== 'string' ||
        !view.published || view.cleanup?.state !== 'none') return false;
    return this.servesTarget(view);
  }

  /** The route still forwards to the app's target, under the consent the person gave. */
  servesTarget(view) {
    if (view.consentChange && view.consentChange.oldDigest !== view.consentChange.newDigest) return false;
    const target = view.hostConfiguration?.target;
    return target?.known === true && target.value === this.target;
  }

  // --- Setup steps: one current offer at a time, executed by the real SDK machinery -----------------

  async setupSteps({ kind, candidate, action }) {
    await this.save(content => ({ ...content, run: { ...content.run, provider: candidate.providerId, phase: 'awaiting' } }));
    const base = { home: this.home, owner: this.owner, providerId: candidate.providerId };
    if (!action.step) {
      let blocked = null;
      for (;;) {
        const answer = await this.ask(this.setupDescriptor(action), { purpose: 'setup', provider: candidate.providerId,
          actionId: action.id, digest: action.consent?.consentFactsDigest ?? action.digest ?? null, reason: null, blocked },
        DONE_ELSEWHERE.has(action.kind) ? signal => this.actionGone(kind, candidate.providerId, action, signal) : null);
        if (answer === GONE) return GONE;
        if (answer.approve !== true) return this.stopRun('The user declined this forward step');
        this.checkFenced();
        // A click is never observed provider readiness: re-observe the action before running anything.
        const fresh = await this.pinnedCandidate(kind, candidate.providerId);
        this.checkFenced();
        const current = this.locateAction(fresh, action);
        if (!current) return;
        const request = { ...base, expectedConfigurationRevision: fresh.configuration?.revision,
          actionId: current.id, approval: this.setupApproval(current) };
        if (current.kind === 'provide-value') request.value = answer.value;
        if (current.kind === 'provide-secret') {
          // Stored against the configuration the step was shown from: a change since then refuses it as stale.
          request.secretHandle = await this.storeSecret(candidate, current, answer, fresh.configuration, candidate.configuration?.revision);
          if (request.secretHandle === null) { blocked = 'secret-store-unavailable'; continue; }
        }
        await this.save(content => ({ ...content, step: null }));
        await this.guardSend();
        await this.effect(() => this.api.runSetupAction(request));
        return;
      }
    }
    // A stepped setup operation: persist its exact reference and journal BEFORE it reserves anything, then walk
    // its live offers, each re-approved as offered. A step that does not complete leaves the reference: a stop
    // settles it by cancel, a restart of the same run resumes it.
    const operationId = randomUUID();
    this.operation = { ...base, operationId };
    const configurationRevision = typeof candidate.configuration?.revision === 'string' ? candidate.configuration.revision : null;
    await this.save(content => ({ ...content, run: { ...content.run, setup: { operationId, provider: candidate.providerId } },
      journal: { operationId, owner: this.owner, configurationRevision,
        effect: { actionId: action.id, actionDigest: typeof action.digest === 'string' ? action.digest : null, setupRevision: 0 } } }));
    await this.guardSend({ setupId: operationId });
    const view = await this.effect(() => this.api.runSetupAction({ ...base, expectedConfigurationRevision: candidate.configuration?.revision,
      operationId, actionId: action.id, expectedSetupRevision: 0 }));
    await this.setupResult(operationId);
    await this.journalEffect(null);
    this.checkFenced();
    await this.walkOperation({ base, operationId, view, configurationRevision: candidate.configuration?.revision, candidate });
  }

  /** The time between two looks at a shown step. */
  lookAgainMs() { return Math.min(LOOK_AGAIN_MS, this.pollMs); }

  /** Look at an offered action that has no setup operation until its provider no longer offers it, or `signal` ends the wait. */
  async actionGone(kind, providerId, action, signal) {
    while (!signal.aborted) {
      await this.nap(this.lookAgainMs(), signal);
      if (signal.aborted) return;
      let fresh;
      try { fresh = await this.pinnedCandidate(kind, providerId); } catch { continue; }
      this.checkFenced();
      if (!this.locateAction(fresh, action)) return;
    }
  }

  /**
   * A setup result is taken only while this run's record still names that operation and the run is not
   * stopping: a completion that arrives after a stop, or for an operation the run left, never revives it.
   */
  async setupResult(operationId) {
    const record = await this.readRecord();
    if (!this.owns(record) || STOPPING.has(record.run.phase) || record.run.setup?.operationId !== operationId) throw this.lateSetup();
  }

  lateSetup() { return this.stoppedByUser('A setup result arrived for an operation this run no longer runs'); }

  /** Write (before an SDK setup call) or clear (after it returned) the one effect that may be in flight. */
  async journalEffect(effect) {
    await this.save(content => content.journal ? { ...content, step: effect ? null : content.step, journal: { ...content.journal, effect } } : null);
  }

  /**
   * Walk a live setup operation to its end: each offer is persisted as a step, approved, journalled, then run.
   * A step that is done elsewhere is looked at while it is shown, and the walk goes on by itself when it is done; also
   * when the provider is blocked until then.
   * A complete view ends the walk even when it still names an action: a person is never left on a step that
   * a completed setup would not run.
   */
  async walkOperation({ base, operationId, view, configurationRevision, candidate }) {
    let offers = 0, blocked = null;
    const provider = base.providerId;
    const isReauthorization = observed => ['expired', 'denied'].includes(observed?.state) &&
      ['provide-secret', 'gozar-runs'].includes(observed.nextAction?.kind) && observed.nextAction.step?.purpose === 'authorize';
    const scopeCandidate = candidate ?? { providerId: provider, configuration: { scopeId: view?.scope?.scopeId, revision: configurationRevision } };
    while (view) {
      // A sign-in link is given only to a reader that asks for it, and is never saved.
      if (view.nextAction?.kind === 'open-url' && !view.nextAction.href) view = await this.look() ?? view;
      const elsewhere = DONE_ELSEWHERE.has(view.nextAction?.kind) && ['authorization-required', 'pending', 'blocked'].includes(view.state);
      const offer = view.nextAction, shown = view;
      let next = null;
      // An expired or denied setup can explicitly offer a fresh authorization, never a retry of the old approval.
      if (['complete', 'cancelled', 'expired', 'denied', 'blocked'].includes(view.state) && !elsewhere && !isReauthorization(view)) break;
      if (!offer) { view = await this.pollOperation(); await this.setupResult(operationId); continue; }
      if (++offers > STEP_BUDGET) throw gozarError('provider_unavailable', 'The setup operation did not settle within its offer budget');
      // A check only reads, so nobody is asked. One that declares effects is no check.
      const checks = offer.kind === 'gozar-runs' && offer.step?.purpose === 'check' && !offer.effects;
      const answer = checks ? { approve: true } : await this.ask(this.setupDescriptor(offer), { purpose: 'setup', provider, operationId, actionId: offer.id,
        digest: offer.consent?.consentFactsDigest ?? offer.digest ?? null, reason: null, blocked },
        elsewhere ? async signal => { next = await this.movedOn(shown, signal); } : null);
      // A step that went on by itself costs no offer: a page may stay open for hours, and the looks set the pace.
      if (answer === GONE) { offers--; view = next; await this.setupResult(operationId); continue; }
      if (answer.approve !== true) return this.stopRun('The user declined this forward step');
      this.checkFenced();
      const request = { ...base, expectedConfigurationRevision: view.scope?.configurationRevision ?? configurationRevision,
        operationId, actionId: offer.id, expectedSetupRevision: view.revision, approval: this.setupApproval(offer) };
      if (offer.kind === 'provide-value') request.value = answer.value;
      if (offer.kind === 'provide-secret') {
        request.secretHandle = await this.storeSecret(scopeCandidate, offer, answer, view.scope, request.expectedConfigurationRevision);
        // Nothing was stored and nothing ran: the same step is offered again, marked blocked.
        if (request.secretHandle === null) { blocked = 'secret-store-unavailable'; offers--; continue; }
      }
      blocked = null;
      await this.journalEffect({ actionId: offer.id, actionDigest: typeof offer.digest === 'string' ? offer.digest : null, setupRevision: view.revision });
      await this.guardSend({ setupId: operationId });
      try {
        view = await this.effect(() => this.api.runSetupAction(request));
      } catch (error) {
        if (normalizeError(error).code !== 'consent_mismatch') throw error;
        // The SDK re-observes the offer before admitting an answer. A credential can expire while the app
        // is showing a value step, so that answer is refused before the walk receives the new offer.
        await this.setupResult(operationId);
        const fresh = await this.effect(() => this.api.readSetupOperation({ ...base, operationId })).catch(() => null);
        if (!(elsewhere ? fresh : isReauthorization(fresh)) || fresh.operationId !== operationId ||
            fresh.scope?.scopeId !== view.scope?.scopeId || fresh.scope?.providerId !== provider ||
            fresh.scope?.registryId !== view.scope?.registryId || fresh.revision === view.revision) throw error;
        // Nothing from the refused answer is replayed; the new offer obtains its own answer and approval.
        view = fresh;
      }
      await this.setupResult(operationId);
      await this.journalEffect(null);
      this.checkFenced();
      // The person says it is done, and the provider does not show it yet. A shown step simply stays. A
      // handler is asked again after a while, not at once.
      if (elsewhere && view?.revision === shown.revision && view.nextAction?.id === offer.id && view.state !== 'complete') {
        if (this.onAction) view = await this.movedOn(shown, AbortSignal.timeout(SETUP_POLL_CAP_MS)) ?? view;
        else offers--;
      }
    }
    if (view?.state !== 'complete')
      throw gozarError('setup_required', `The setup operation ended as ${view?.state ?? 'unknown'}`);
    // Completed: nothing remains to cancel, so the private reference is cleared — in the same write that checks
    // this operation is still the run's current one and the run is not stopping.
    this.operation = null;
    await this.save(content => {
      if (STOPPING.has(content.run.phase) || content.run.setup?.operationId !== operationId) throw this.lateSetup();
      return { ...content, run: { ...content.run, setup: null }, journal: null, step: null };
    });
  }

  /**
   * At restart, a journalled setup of a run still in flight is resumed, never cancelled: re-read it, and
   * continue with its next offer under the same step id. If the journal names an effect that was in flight,
   * the operation's revision says whether the SDK admitted it (the SDK journals admission before the effect):
   * unchanged revision with the same offer means it never ran and the step is offered again; a completed or
   * moved-on operation means it ran. Anything else cannot be read back: a 'wait' step is shown and nothing is
   * retried until the operation shows its outcome (or the person stops the route).
   */
  async resumeSetup(record) {
    const setup = record.run.setup, journal = record.journal;
    const base = { home: this.home, owner: journal.owner, providerId: setup.provider };
    const ref = { ...base, operationId: setup.operationId };
    this.operation = ref;
    let view;
    try { view = await this.api.readSetupOperation(ref); }
    catch (error) {
      if (normalizeError(error).code !== 'route_not_found') throw error;
      // The SDK never recorded it: nothing was reserved, nothing ran.
      this.operation = null;
      await this.save(content => ({ ...content, run: { ...content.run, setup: null }, journal: null }));
      return;
    }
    this.checkFenced();
    const effect = journal.effect;
    if (effect) {
      view = await this.settleUncertainEffect(ref, effect, view);
      await this.journalEffect(null);
    }
    if (['cancelled', 'expired', 'denied'].includes(view.state)) {
      // The operation ended without completing: nothing to continue. The run observes again.
      this.operation = null;
      await this.save(content => ({ ...content, run: { ...content.run, setup: null }, journal: null }));
      return;
    }
    await this.walkOperation({ base, operationId: setup.operationId, view, configurationRevision: journal.configurationRevision ?? view.scope?.configurationRevision });
  }

  /** Read the operation until the journalled effect is known to have run or not; shows 'wait' meanwhile. */
  async settleUncertainEffect(ref, effect, view) {
    const known = current => current.state === 'complete' || ['cancelled', 'expired', 'denied'].includes(current.state) ||
      (current.revision === effect.setupRevision && current.nextAction?.id === effect.actionId) ||
      (current.nextAction && current.nextAction.id !== effect.actionId && !['reconciling', 'blocked'].includes(current.state));
    if (known(view)) return view;
    const descriptor = { step: effect.actionId, kind: 'wait', label: 'Checking whether the last setup step finished',
      help: null, instructions: 'The last approved setup step may or may not have taken effect. Gozar will not run it again; it waits until the provider shows the result.',
      href: null, obtainUrl: null, disclosure: null, facts: [], answer: { type: 'wait' } };
    await this.offer(descriptor, { purpose: 'wait', provider: ref.providerId, operationId: ref.operationId, actionId: effect.actionId,
      outcome: 'unknown', digest: effect.actionDigest });
    this.touch();
    try {
      for (;;) {
        await this.nap(WAIT_POLL_MS);
        view = await this.api.readSetupOperation(ref);
        if (known(view)) return view;
      }
    } finally { this.step = null; this.touch(); }
  }

  locateAction(candidate, action) {
    if (candidate?.setup?.state !== 'action-required' || !Array.isArray(candidate.setup.actions)) return null;
    const current = candidate.setup.actions.find(item => item.id === action.id);
    if (!current) return null;
    if (current.digest !== action.digest || current.disclosure?.revision !== action.disclosure?.revision) return null;
    return current;
  }

  setupApproval(action) {
    if (!action.consent?.consentFactsDigest)
      throw gozarError('consent_required', 'The offered action carries no consent receipt; ask the catalog again');
    return { kind: 'setup', consentFactsDigest: action.consent.consentFactsDigest,
      digest: action.digest, disclosureRevision: action.disclosure.revision };
  }

  /**
   * The host supplies the secret value; only its SDK-side private handle crosses into setup. It is stored only while
   * the configuration is still at `configurationRevision`, the one the step was shown from.
   */
  async storeSecret(candidate, action, answer, scope, configurationRevision) {
    const inputId = action.inputId ?? scope?.inputRequirements?.find?.(row => row.actionId === action.id)?.id ?? action.id;
    const scopeId = scope?.scopeId ?? candidate.configuration?.scopeId;
    if (!scopeId) throw gozarError('setup_required', 'The offered secret step has no configuration scope');
    let stored;
    await this.guardSend();
    try {
      stored = await this.effect(() => this.api.storeSecret({ home: this.home, owner: this.owner, providerId: candidate.providerId,
        inputId, scopeId, expectedConfigurationRevision: configurationRevision, bytes: new TextEncoder().encode(answer.secret) }));
    } catch (error) {
      if (SECRET_STORE_DOWN.has(normalizeError(error).code)) return null;
      throw error;
    }
    return stored.handle;
  }

  /** The setup as it is now, with a transient sign-in link, or null when it cannot be read at this moment. */
  async look() {
    try { return await this.api.readSetupOperation({ ...this.operation, includeBrowserHandoff: true }) ?? null; }
    catch { return null; }
  }

  /** Look at a shown setup until it offers something else or is over, or `signal` ends the wait (then null). */
  async movedOn(shown, signal) {
    for (;;) {
      await this.nap(this.lookAgainMs(), signal);
      if (signal.aborted) return null;
      const view = await this.look();
      this.checkFenced();
      if (signal.aborted) return null;
      if (view && (view.revision !== shown.revision || view.nextAction?.id !== shown.nextAction.id ||
          view.nextAction.href !== shown.nextAction.href || view.state === 'complete')) return view;
    }
  }

  async pollOperation() {
    const deadline = this.at() + SETUP_POLL_CAP_MS;
    for (;;) {
      this.checkFenced();
      if (this.at() >= deadline) throw gozarError('provider_unavailable', 'The setup operation did not settle in time');
      await this.nap(SETUP_POLL_MS);
      const view = await this.api.readSetupOperation(this.operation);
      if (view.nextAction || !['pending', 'reconciling', 'authorization-required'].includes(view.state)) return view;
    }
  }

  // --- Publication: current assent, current grant, verified-only output ---------------------------

  /** An answer applies only to the offer the person actually saw. */
  async askApproval(kind, candidate, identity, reason, { help, moved } = {}) {
    const descriptor = this.consentDescriptor(kind, candidate);
    const words = this.consentWords(descriptor, candidate);
    const answer = await this.ask(descriptor, { purpose: 'consent', provider: candidate.providerId,
      words: help ? { ...words, help: [words.help, help].filter(Boolean).join(' ') } : words,
      actionId: `approve-route:${kind}`, digest: identity.fingerprint, reason,
      reach: candidate.properties?.reach ?? null, vantage: candidate.properties?.proof?.vantage ?? null }, moved);
    if (answer === GONE) return null;
    if (answer.approve !== true) return this.stopRun('The user declined this forward step');
    this.checkFenced();
    // A single unreadable offer cannot withdraw an answer. A fresh,
    // usable offer must still match everything the person approved.
    for (let attempt = 0; ; attempt++) {
      let fresh;
      try { fresh = await this.pinnedCandidate(kind, candidate.providerId); }
      catch (error) {
        if (attempt || kind !== 'durable' || !this.managed) throw error;
      }
      this.checkFenced();
      if (fresh && usableNow(fresh, this.at()))
        return assentMatches(identity, approvalIdentity(fresh, this.protection)) ? fresh : null;
      if (attempt || kind !== 'durable' || !this.managed) return null;
    }
  }

  async publishFlow({ kind, candidate }) {
    const identity = approvalIdentity(candidate, this.protection);
    if (!usableNow(candidate, this.at())) return null;
    const saved = (await this.readRecord())?.approval ?? null;
    // Approval does not end from time alone: a saved approval whose provider, canonical facts, grant and
    // protection match this fresh catalog read is reused with the fresh token, without asking.
    if (!assentMatches(saved, identity) || this.forcedReason) {
      const reason = this.forcedReason ?? approvalReason(saved, identity);
      const fresh = await this.askApproval(kind, candidate, identity, reason);
      if (!fresh) return null;
      candidate = fresh;
    }
    // Saved user assent bound to the CURRENT exact candidate — identities only, persisted before effects.
    await this.save(content => ({ ...content, step: null, approval: savedApproval(identity) }));
    this.forcedReason = null;
    const view = await this.allocate(kind, candidate, identity);
    if (view?.state === 'suspended') {
      // The engine kept the slot without writing a rule for a different app.
      const retained = await this.keepLasting();
      if (!retained) await this.settleLost();
      return retained;
    }
    return view ? { view, kind, candidate } : null;
  }

  /**
   * One fresh operation ID per allocation; the retained handle of an old operation is never re-exposed. The
   * exact intent (operation id + provider) is durable BEFORE the provider call, and the call plus the
   * custody of its result is ONE tracked flight, so close() cannot resolve while either is pending.
   */
  async allocate(kind, candidate, identity) {
    if (this.allocationFlight) throw gozarError('busy', 'An allocation for this run is still being recorded');
    const operationId = randomUUID();
    const flight = this.effect(async () => {
      await this.save(content => {
        if (content.run.handle) throw gozarError('busy', 'Settle the retained route before opening another address');
        return { ...content, run: { ...content.run, operationId, provider: candidate.providerId, phase: 'starting' } };
      });
      this.checkFenced();
      this.setStage('opening');
      try { return await this.performAllocation(kind, candidate, identity, operationId); }
      finally { this.setStage(null); }
    });
    this.allocationFlight = flight;
    try {
      const view = await flight;
      this.checkFenced();  // a close that began mid-proof fences here; its cleanup uses the recorded handle
      return view;
    } finally { this.allocationFlight = null; }
  }

  async performAllocation(kind, candidate, identity, operationId) {
    const request = { ...queryFor(kind, this), providerId: candidate.providerId, operationId,
      approval: { kind: 'route', consentFactsDigest: identity.factsDigest, candidateToken: candidate.candidateToken,
        disclosureRevision: identity.disclosureRevision } };
    // A managed route through Gozar's gate gets a fresh ingress mark per allocation, and its session is tied to this app's
    // lease. A durable route and an address the person runs themselves reach the app without the gate: no mark, no lease.
    const gated = this.managed && throughGate(kind, candidate);
    const mark = gated ? randomBytes(32).toString('base64url') : null;
    if (kind === 'durable' && this.managed && this.api[managedDurableStatus])
      request[managedTargetCheck] = this.firstOpening ? 'first' : true;
    this.firstOpening = false;
    if (mark) request.ingress = { mark };
    if (gated) request.ownerLease = true;
    this.pendingMark = mark;
    try { await this.guardSend({ operationId, fingerprint: identity.fingerprint }); }
    catch (error) {
      if (error.code === 'stopped_by_user') throw error;
      // The approval ended or the run moved on after the decision: nothing is sent; observe and ask again.
      await this.save(content => content.run.operationId === operationId && !content.run.handle
        ? { ...content, run: { ...content.run, operationId: null } } : null);
      return null;
    }
    let view;
    this.paused = false; // The earlier pause says nothing about this allocation.
    this.touch();
    this.unserved = true;
    try { view = await (kind === 'durable' ? this.api.ensureRoute(request) : this.api.expose({ ...request, wait: 'verified' })); }
    catch (error) {
      const normalized = normalizeError(error);
      if (normalized.code === 'verification_failed') normalized.message += ' ' + proofAdvice(normalized.route?.verification?.failure);
      if (CONSENT_REFUSALS.includes(normalized.code)) {
        // The current SDK authority refused the grant before any effect: observe and ask again. A refusal that stays is told.
        this.refusal = normalized;
        await this.save(content => content.run.operationId === operationId && !content.run.handle
          ? { ...content, run: { ...content.run, operationId: null } } : null);
        return null;
      }
      const removed = await this.retainFailedAllocation(normalized, operationId);
      // Without a route to remove, only this error says it: the approval of the ended address ends here.
      if (normalized.reason === 'ended-outside') await this.endApproval();
      // Somebody ended this address, before this start or during its first check. It is settled now, so ask again.
      if ([normalized.reason, removed?.reason].includes('ended-outside')) return null;
      throw normalized;
    }
    if (request[managedTargetCheck] && view?.state === 'suspended') {
      await this.recordHandle(view.handle, candidate.providerId, 'active');
      return view;
    }
    if (!(view && view.verification?.status === 'verified' && typeof view.published === 'string' && view.published)) {
      const refused = gozarError('provider_unavailable', 'The route was allocated but its publication was not verified. ' + proofAdvice(view?.verification?.failure));
      if (view) refused.route = view;
      await this.retainFailedAllocation(refused, operationId);
      throw refused;
    }
    // A managed route takes only an address that can give the reach the app needs; another is removed at once.
    if (this.managed && !addressFits(view.published, proofOf(view)?.vantage, candidate.properties?.reach ?? null, this.needs)) {
      const refused = gozarError('provider_unavailable', `The provider published an address that does not give the ${this.needs.reach} reach this app needs`);
      refused.route = view;
      await this.retainFailedAllocation(refused, operationId);
      throw refused;
    }
    // Record the created route before anything else, so a close racing this proof settles exactly it.
    await this.recordHandle(view.handle, candidate.providerId, 'active');
    return view;
  }

  /** An allocation that failed may still have created owned effects: settle them or retain the exact debt. */
  async retainFailedAllocation(error, operationId) {
    let handle = error.route?.handle ?? null;
    if (handle) await this.recordHandle(handle, undefined, undefined);  // the exact handle is retained BEFORE removal
    else {
      // No handle came back, and that is not proof of no effects: ask the SDK's own journal.
      try { handle = await this.journaledRoute(operationId); }
      catch (fault) { const debt = await this.removalError('The failed allocation left an unresolved operation', { refused: !canPass(normalizeError(fault)) }); debt.cause = error; throw debt; }
      if (handle) await this.recordHandle(handle, undefined, undefined);
    }
    if (!handle) {
      await this.save(content => content.run.operationId === operationId && !content.run.handle
        ? { ...content, run: { ...content.run, operationId: null } } : null);
      return;
    }
    const removed = await this.removeRoute(handle);
    if (removed?.cleanup?.state === 'confirmed') {
      await this.save(content => ({ ...content, run: { ...content.run, handle: null, operationId: null, phase: keepStop(content.run.phase, 'starting') },
        cleanup: { certainty: 'settled', debt: null } }));
      this.handle = null;
      return removed;
    }
    const debt = await this.removalError('The failed allocation left unconfirmed owned cleanup', removed);
    debt.cause = error;
    throw debt;
  }

  async adoptPublication({ view, kind, candidate, reattached = false, mark = reattached ? null : this.pendingMark ?? null }) {
    this.pendingMark = null;
    this.handle = view.handle;
    this.paused = false;
    this.forgetMark();
    if (reattached && kind !== 'durable' && this.managed) {
      // The session route stays tied to this app across the restart; the route's mark is the one its controller holds.
      // Beats start only while this manager is open, and never over those of a manager that took the route back after it.
      try { this.routeLease = await adoptRouteLease({ home: this.home, handle: view.handle }, { current: () => !this.closing }); }
      catch { this.routeLease = null; }
      mark = this.routeLease?.mark ?? await this.savedMark(view.handle);
      // A stop or release that came while the lease was taken back has already ended the beats it knew of: end these too.
      if (this.closing) await this.endRouteLease();
    }
    await this.registerMark(view, mark);
    this.pub = { kind, provider: this.providerFacts(candidate), words: wayWords(candidate), reach: candidate.properties?.reach ?? null, gated: throughGate(kind, candidate) };
    if (this.closing) return;
    this.unproven = 0;
    const outage = this.downSince ?? this.record?.downSince ?? null;
    if (view.verification?.failure && outage) {
      // In doubt: only a good check ends an outage.
      this.downSince = outage;
      await this.markDown('provider');
    } else {
      this.setProof(proofOf(view));
      await this.observeVerified(view.published, { force: true });
    }
    this.unserved = this.resumes = false;
    this.startWatch();
  }

  /**
   * Records the published route for `ingress(req)`, the same way the route API records it: with its mark, or without one when
   * it reaches the app without the gate. The record is forgotten only when the route's removal is confirmed (the route API's
   * close or status says so), never when this manager stops watching: a released or replaced route may still be reachable.
   */
  async registerMark(view, mark) {
    const home = await this.canonicalHome();
    if (home) await observeRouteView(home, view, typeof mark === 'string' && mark ? { mark } : {}).catch(() => {});
    this.mark = typeof mark === 'string' && mark ? { handle: view.handle } : null;
  }

  forgetMark() { this.mark = null; }

  async canonicalHome() {
    try { return await canonicalHome(this.home, false); } catch { return null; }
  }

  async savedMark(handle) {
    const home = await this.canonicalHome();
    return home ? (await savedRouteMark(home, handle)) ?? null : null;
  }

  async endRouteLease() {
    const lease = this.routeLease;
    this.routeLease = null;
    try { await lease?.stop(); } catch { /* the controller's own lease expiry ends it */ }
  }

  /** The current proof; the snapshot is re-derived when it lapses, so 'on' ends at validUntil, or the route's end, exactly. */
  setProof(proof) {
    this.proof = proof;
    clearTimeout(this.expiryTimer);
    const until = offeredUntil(proof);
    if (Number.isFinite(until)) {
      this.expiryTimer = setTimeout(() => this.touch(), Math.min(2_147_483_647, Math.max(0, until - this.at()) + 1));
      this.expiryTimer.unref?.();
    }
    this.touch();
  }

  setStage(stage) { this.stage = stage; this.touch(); }

  providerFacts(candidate) {
    const properties = candidate.properties ?? {};
    const traffic = properties.traffic ?? {};
    return { id: candidate.providerId, label: candidate.display?.label ?? null, ownership: candidate.ownership ?? null,
      needsAccount: properties.needsAccount ?? null,
      traffic: { tlsTermination: traffic.tlsTermination ?? 'unknown', providerCanReadPayload: traffic.providerCanReadPayload ?? null },
      address: { stability: properties.address?.stability ?? 'unknown' },
      cost: properties.cost ?? { kind: 'unknown', summary: 'The current cost facts are unknown.' } };
  }

  // --- The published resource ----------------------------------------------------------------------

  makeResource() {
    const run = this;
    return {
      get url() { return run.currentUrl; },
      get kind() { return run.pub?.kind ?? null; },
      get lifetime() { return run.pub ? (run.pub.kind === 'durable' ? 'lasting' : 'session') : null; },
      get provider() { return run.pub?.provider ?? null; },
      get downSince() { return run.downSince; },
      get needsAction() { return run.pending ? structuredClone(run.pending) : null; },
      resume: answer => run.resume(answer),
      on: (type, listener) => run.on(type, listener),
      close: () => run.close(),
    };
  }

  on(type, listener) {
    if (!(this.managed ? MANAGED_EVENTS : EVENTS).includes(type))
      throw gozarError('invalid_input', `on() subscribes to 'change', 'down', 'back', 'action'${this.managed ? ", 'halted' or 'snapshot'" : " or 'halted'"}`);
    if (typeof listener !== 'function') throw gozarError('invalid_input', 'on() needs a listener function');
    if (type === 'snapshot') {
      // The one change event: the current snapshot at once, then every new revision, through the final one.
      this.listeners.snapshot.add(listener);
      this.deliverSnapshot(listener, this.snapshot());
      return () => { this.listeners.snapshot.delete(listener); };
    }
    if (this.closing || (this.stopped && type !== 'halted')) throw this.stoppedByUser();
    this.listeners[type].add(listener);
    const unbind = () => { this.listeners[type].delete(listener); };
    // The replay owns the subscription gap. Change: startup change + every change since publication, in
    // order. Down/back/action: the current outage or pending step, so no state is lost before subscribing.
    if (!this.replayed[type]) {
      this.replayed[type] = true;
      if (type === 'change') { for (const event of this.changes.splice(0)) this.deliver(listener, event); }
      const downSince = this.downSince ?? this.targetGone;
      if (type === 'down' && downSince) this.deliver(listener, { downSince });
      if (type === 'back' && !downSince && this.backEvent) this.deliver(listener, this.backEvent);
      if (type === 'action' && this.pending) this.deliver(listener, this.pending);
      if (type === 'halted' && this.halted) this.deliver(listener, this.halted);
    }
    return unbind;
  }

  deliver(listener, event) {
    const warn = () => process.emitWarning('A Gozar forward listener threw; route management continues', { type: 'GozarForwardListenerWarning' });
    queueMicrotask(() => {
      if (this.closing) return;
      try { Promise.resolve(listener(structuredClone(event))).catch(warn); }
      catch { warn(); }
    });
  }

  deliverSnapshot(listener, snapshot) {
    queueMicrotask(() => {
      try { Promise.resolve(listener(structuredClone(snapshot))).catch(() => process.emitWarning('A Gozar route snapshot listener threw; route management continues', { type: 'GozarForwardListenerWarning' })); }
      catch { process.emitWarning('A Gozar route snapshot listener threw; route management continues', { type: 'GozarForwardListenerWarning' }); }
    });
  }

  /** Re-derive the snapshot; a new revision goes to every snapshot listener. */
  touch() {
    if (!this.listeners) return;
    const before = this.revision;
    const snapshot = this.snapshot();
    if (snapshot.revision !== before) for (const listener of this.listeners.snapshot) this.deliverSnapshot(listener, snapshot);
  }

  /**
   * route.snapshot(): plain JSON, derived on every read. `revision` increases on every change. Status comes
   * from proof alone: 'on' exactly when `address` is non-null, which needs a verified proof inside its
   * validity for a public HTTPS address (currentAddress). No input from the app sets it.
   */
  /** The address its own proof stands for now, whether or not the app behind it listens. */
  provenAddress(at = this.at()) {
    return currentAddress(this.proof, { url: this.currentUrl, providerReach: this.pub?.reach ?? null,
      canChange: this.pub ? this.pub.provider.address.stability !== 'stable' : true, needs: this.needs }, at);
  }

  snapshot() {
    const at = this.at(), record = this.record;
    const fenced = this.stopped || (this.closing && !this.released);
    const address = fenced || this.targetGone ? null : this.provenAddress(at);
    // The cause that came first is shown, as for any outage.
    const targetGone = this.targetGone && !(this.downSince && this.downSince < this.targetGone) ? this.targetGone : null;
    const debt = record?.cleanup?.certainty === 'unconfirmed' || this.unsavedDebt;
    const status = address ? 'on'
      : debt ? 'cleanup-unconfirmed'
      : this.closing && !this.released && !this.stopped ? 'stopping'
      : this.stopped || this.failure || this.released ? 'off'
      : this.step && this.step.kind !== 'wait' ? 'needs-you'
      // Down means a route that was on (or an observed outage); a publication not yet committed is still starting.
      : this.halted || this.downSince || (this.pub && this.currentUrl) ? 'down'
      : 'starting';
    const stage = status === 'starting' || status === 'down' ? this.stage ?? (status === 'down' && this.rebuilding ? 'checking' : null) : null;
    const view = {
      intent: this.offIntent ? 'off' : 'on',
      status,
      exposure: debt || this.removing || this.paused === null ? 'unknown'
        : this.paused && !this.released ? 'none' : exposureOf(record, !!this.releaseManager && !this.released),
      address,
      way: this.pub ? { id: wayId(this.pub.provider.id, this.pub.kind), kind: this.pub.kind, lifetime: this.pub.kind === 'durable' ? 'lasting' : 'session',
        words: this.pub.words, provider: this.pub.provider } : null,
      step: fenced ? null : this.step,
      progress: stage ? { stage, words: STAGE_WORDS[stage] } : null,
      down: status === 'down' ? { since: targetGone ?? this.downSince ?? this.halted?.downSince ?? this.proof?.validUntil ?? null, cause: targetGone ? 'app-not-listening' : this.downCause ?? 'unknown',
        retrying: !this.halted, words: this.halted ? 'Not reachable. Gozar stopped retrying; turn it off and on again.' : targetGone ? APP_NOT_LISTENING : this.waitWords ?? 'Not reachable right now. Gozar keeps trying.' } : null,
      cleanup: this.removing && !debt && !fenced
        ? { state: 'unconfirmed', next: { retrying: true,
          words: this.removalWords ?? 'Removal of the earlier address is not confirmed yet. Gozar keeps trying, and opens a new address only once it is.' } }
        : { state: debt ? 'unconfirmed' : this.stopped && this.offIntent && record?.cleanup?.certainty === 'settled' ? 'confirmed' : 'none',
          next: debt && (this.settleExpired || this.unsavedDebt || this.removalWords) ? { retrying: false,
            words: this.removalWords && !this.unsavedDebt ? this.removalWords : this.unsavedDebt ? 'The stop could not be saved. Settle again to retry the removal.'
              : 'The provider did not answer in time, so removal of the route is not confirmed. Settle again, or start the route, to retry it.' } : null },
      protection: this.protection,
      operationId: record?.run.operationId ?? null,
      error: this.failure,
    };
    const json = JSON.stringify(view);
    if (json !== this.lastJson) { this.revision++; this.lastJson = json; }
    return structuredClone({ version: 1, app: this.app, revision: this.revision, ...view });
  }

  makeRoute() {
    const run = this;
    return Object.freeze({
      snapshot: () => run.snapshot(),
      on: (type, listener) => run.on(type, listener),
      answer: (...args) => run.answer(...args),
      stop: () => run.stop(),
      release: options => run.release(options),
    });
  }

  /** The person turned the route off: remove it, roll back uncommitted setup, forget the intent. */
  async stop() {
    await this.close();
    return this.snapshot();
  }

  /**
   * The app is shutting down: stop managing, keep the intent, the route and any pending step, and hand the
   * app scope to the next manager. The caller waits at most `deadlineMs` for effects already in flight.
   * If an allocation is still recording its result, the manager lock stays held until that work settles.
   */
  async release({ deadlineMs = 5000 } = {}) {
    if (!Number.isInteger(deadlineMs) || deadlineMs < 0 || deadlineMs > 600_000)
      throw gozarError('invalid_input', 'release deadlineMs must be an integer from 0 to 600000');
    await this.booting;
    if (this.closing || this.stopped) return this.snapshot();
    this.released = true;
    this.closing = true;
    this.closeGate.resolve();
    this.watcher?.controller.abort();
    if (this.parked) this.parked.latch.reject(this.stoppedByUser('The app released this route'));
    let timer;
    const settled = (async () => { while (this.inflight.size) await Promise.all([...this.inflight]); })();
    await Promise.race([settled, new Promise(resolve => { timer = setTimeout(resolve, deadlineMs); timer.unref?.(); })]);
    clearTimeout(timer);
    const handoff = async () => {
      if (this.closeInFlight) return; // an explicit stop now owns cleanup and the manager lease
      this.forgetMark();
      await this.endRouteLease();
      if (!this.closeInFlight) await this.releaseLease();
    };
    const allocation = this.allocationFlight;
    if (allocation) allocation.then(handoff, handoff).catch(() => {});
    else await handoff();
    this.touch();
    return this.snapshot();
  }

  emit(type, event) {
    if (this.closing || (this.stopped && type !== 'halted')) return;  // only the terminal notice survives a background stop
    for (const listener of this.listeners[type]) this.deliver(listener, event);
  }

  // --- The watch: status observed in order; loss re-establishes through a fresh scoped operation ----

  startWatch() {
    if (this.closing || this.stopped) return;
    const controller = new AbortController();
    // One reader owns the status, pause and resume decisions for a lasting rule.
    // A second watch could otherwise race a pause with a terminal observation.
    const lasting = this.keepsLasting();
    this.watcher = { controller, done: lasting ? Promise.resolve() : this.watchLoop(this.handle, controller) };
    // A proof with a validity is kept current; one without (it never expires by time) has nothing to renew. A route taken back in
    // doubt has no proof, and the watch may report nothing when only the doubt ends: look until a check says yes or no.
    if (lasting || this.downSince || Number.isFinite(Date.parse(this.proof?.validUntil ?? ''))) this.refresher = this.refreshLoop(this.handle, controller);
    if (this.managed) this.monitor = this.monitorLoop(this.handle, controller);
  }

  /** Non-internal interface addresses, as one comparable key; null when they cannot be read. */
  interfacesKey() {
    try {
      return Object.entries(this.networkInterfaces() ?? {}).flatMap(([name, list]) => (list ?? []).filter(item => !item.internal)
        .map(item => `${name}/${item.family}/${item.address}`)).sort().join(',');
    } catch { return null; }
  }

  /** No usable network interface at all: nothing can be proven or opened until one is back. */
  offline() { return this.managed && this.interfacesKey() === ''; }

  /** While offline the route is down for the network: nothing is torn down or opened until it is back. */
  async waitOnline() {
    while (this.offline()) {
      try { await this.markDown('network'); } catch { /* recorded by the next observation */ }
      await this.nap(this.pollMs);
    }
  }

  /**
   * While the route is held: a resume (the computer slept, or its clock was set) ends the proof taken before it, and
   * the route is proven again at once; a change of this computer's network interfaces proves it again at once too.
   * A resume is the owner lease's rule (lease-clock.mjs): the wall and monotonic clocks moved apart (a Linux suspend,
   * a clock set), or a tick came far later than asked (a macOS sleep, where the monotonic clock keeps counting).
   */
  async monitorLoop(handle, controller) {
    const { signal } = controller;
    const clock = awakeClock({ now: () => this.at(), monotonicNow: () => this.monotonicNow(), tickMs: this.pollMs, jumpMs: CLOCK_JUMP_MS });
    let interfaces = this.interfacesKey();
    const live = () => !signal.aborted && !this.closing && !this.stopped && this.handle === handle;
    while (live()) {
      if (this.pub?.gated) await this.checkTarget(live);
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, this.pollMs);
        timer.unref?.();
        signal.addEventListener('abort', done, { once: true });
      });
      if (!live()) return;
      const jumped = clock.sample().resumed, nowInterfaces = this.interfacesKey();
      const moved = interfaces !== null && nowInterfaces !== null && nowInterfaces !== interfaces;
      if (nowInterfaces !== null) interfaces = nowInterfaces;
      if (jumped) {
        // A proof taken before the jump says nothing about now.
        try { await this.markDown('sleep'); } catch { /* the outage is recorded by the next observation */ }
      } else if (moved) this.causeHint = 'network';
      if (jumped || moved) await this.checkNow(handle, controller);
    }
  }

  /** Prove the route now: wake the refresh loop, or ask for one fresh status when no loop runs. */
  async checkNow(handle, controller) {
    if (this.wake) return this.wake();
    if (this.keepsLasting()) return; // A fresh read is already in flight.
    try {
      const view = await this.api.routeStatus({ home: this.home, handle });
      if (controller.signal.aborted || this.handle !== handle) return;
      if (await this.observeView(view, 'snapshot') === 'lost') { controller.abort(); await this.reestablish(); }
    } catch { /* the watch and the next tick observe again */ }
  }

  /**
   * Keep the proof current: before validUntil, ask for a fresh status of this exact handle (the route API's
   * explicit proof, which also runs a host's origin acknowledgment). A verified answer renews the proof; any
   * other answer withdraws the url like the watch does. A route still unproven after `reconnect.attempts`
   * consecutive fresh checks, or gone, is re-established like a lost route.
   */
  async refreshLoop(handle, controller) {
    const { signal } = controller;
    const pause = ms => new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); if (this.wake === done) this.wake = null; resolve(); };
      const timer = setTimeout(done, ms);
      this.wake = done;
      signal.addEventListener('abort', done, { once: true });
    });
    const live = () => !signal.aborted && !this.closing && !this.stopped && this.handle === handle;
    let away = 0;   // looks in a row that never got out of this computer
    let waits = 0;  // looks in a row that found another account: they get rarer, and never count against the route
    while (live()) {
      const until = Date.parse(this.proof?.validUntil ?? '');
      await pause(Number.isFinite(until) ? Math.max(REFRESH_FLOOR_MS, Math.floor((until - this.at()) / 2))
        : Math.max(REFRESH_FLOOR_MS, away ? Math.min(NETWORK_LOOK_MS, this.backoff(away - 1)) : this.backoff(Math.max(0, this.unproven - 1, waits - 1))));
      if (!live()) return;
      // Offline (no usable interface, or the check failed on the network): down for the network, and the route
      // is neither counted unproven nor replaced; a returning interface wakes this loop to prove it again.
      if (this.offline()) { try { await this.markDown('network'); } catch { /* retried next tick */ } continue; }
      if (this.keepsLasting()) {
        try {
          const held = await this.keepLasting({ refresh: true });
          if (signal.aborted || this.closing) return;
          if (!held) { controller.abort(); return this.reestablish(); }
          if (held.candidate) { controller.abort(); return await this.adoptPublication(held); }
          await this.observeView(held.view, 'snapshot');
        } catch (error) {
          if (this.closing) return;
          controller.abort();
          const failure = await this.fail(error);
          this.failure = publicFailure(failure);
          this.touch();
          return;
        }
        continue;
      }
      let view = null, lost = false, network = false, seen = null;
      try { view = await this.api.routeStatus({ home: this.home, handle }); }
      catch (error) { lost = normalizeError(error).code === 'route_not_found'; network = this.managed && networkFailure(error); }
      if (!live()) return;
      if (network) { away++; try { await this.markDown('network'); } catch { /* retried next tick */ } continue; }
      try { if (view) seen = await this.observeView(view, 'snapshot'); }
      catch { /* the observation is retried by the next check */ }
      if (seen === 'lost') lost = true;
      if (!live()) return;
      waits = this.waitWords ? waits + 1 : 0;
      away = seen === 'no-network' ? away + 1 : 0;
      if (seen === 'doubt' || away) continue;
      if (!lost && this.proof) { this.unproven = 0; continue; }
      if (!lost && !view) { try { await this.markDown(); } catch { /* retried by the next check */ } }
      if (!lost && this.managed && handle.kind === 'durable') continue;
      if (lost || ++this.unproven >= Math.min(REPROOF_FAILURES, this.retry.attempts)) { controller.abort(); return this.reestablish(); }
    }
  }

  async watchLoop(handle, controller) {
    const { signal } = controller;
    let failures = 0;
    while (!signal.aborted && !this.closing) {
      let network = false;
      try {
        for await (const event of this.api.watchRoutes({ home: this.home, handle, signal })) {
          if (signal.aborted || this.closing) return;
          failures = 0;
          if (await this.observeView(event.route, event.type) === 'lost') { controller.abort(); return this.reestablish(); }
        }
      } catch (error) { network = this.managed && networkFailure(error); /* a broken watch is not an observation: it is withdrawn and restarted below */ }
      if (signal.aborted || this.closing) return;
      // The stream ended or broke without a verdict. Nothing proves the route is still published, so the
      // url is withdrawn; the watch restarts a bounded number of times, then the route counts as lost.
      // A watch that broke because the network is missing says nothing about the route, so it is not counted.
      try { await this.markDown(network ? 'network' : 'unknown'); } catch { /* the outage observation is retried by the next observation */ }
      if (network || (this.managed && handle.kind === 'durable')) failures = 1;
      else if (++failures > this.retry.attempts) { controller.abort(); return this.reestablish(); }
      try { await this.nap(this.backoff(failures - 1)); } catch { return; }
    }
  }

  /** One observed view becomes at most one ordered fact, persisted before it is notified. */
  async observeView(view, type) {
    if (this.closing) return 'closed';
    const consentMoved = view?.consentChange && view.consentChange.oldDigest !== view.consentChange.newDigest;
    if (type === 'consent_changed' || consentMoved) {
      // The provider side withdrew the consent this route ran under: that approval is ended, persisted first.
      await this.endApproval();
      return 'lost';
    }
    if (type === 'terminal' || GONE_STATES.has(view?.state) ||
        (view?.cleanup?.state && view.cleanup.state !== 'none')) return 'lost';
    const verified = view?.state === 'usable' && view.verification?.status === 'verified' &&
      typeof view.published === 'string' && view.published ? view.published : null;
    this.waitWords = !verified && view?.verification?.failure?.reason === 'PROVIDER_OTHER_ACCOUNT' ? OTHER_ACCOUNT : null;
    if (verified) {
      if (view.verification.failure) {
        // In doubt: the last check failed, and the route stands on an older proof. That keeps an address
        // which is up, but it never brings one back, even when its validity was extended meanwhile.
        const until = offeredUntil(this.proof);
        if (this.downSince || this.currentUrl !== verified ||
            (Number.isFinite(until) && until <= this.at()) ||
            (this.managed && !this.provenAddress())) {
          const network = this.managed && checkUnavailable(view.verification.failure);
          await this.markDown(network ? 'network' : 'provider');
          if (network) return 'no-network';
          // The route's own controller still looks, for a bounded time: until its proof ends, the route is not replaced.
          return offeredUntil(proofOf(view)) > this.at() ? 'doubt' : 'ok';
        }
      }
      const proof = proofOf(view);
      // A view without a validity (it does not expire by time) keeps the validity of the proof it confirms.
      this.setProof(proof && !proof.validUntil && this.proof?.url === proof.url ? { ...proof, validUntil: this.proof.validUntil } : proof);
      if (!view.verification.failure) await this.observeVerified(verified);
    } else {
      // The route is still held but its address failed the check through it: the provider side dropped it.
      this.setProof(null);
      // Unless the check never got out of this computer: that says nothing about the address, so it never counts against the route.
      const network = this.managed && checkUnavailable(view?.verification?.failure);
      await this.markDown(network ? 'network' : view?.state === 'unverified' ? 'provider' : 'unknown');
      if (network) return 'no-network';
      // In another account nothing is known about the route. It stands, and it is back with its account.
      if (this.waitWords) return 'doubt';
    }
    return 'ok';
  }

  /** A verified origin: persisted first, then the change (against the last announced origin) and recovery. */
  async observeVerified(url, { force = false } = {}) {
    const at = this.iso();
    const changed = this.lastOrigin !== null && this.lastOrigin !== url;
    const outage = this.downSince;
    if (!force && !changed && !outage && this.currentUrl === url) return;
    try {
      await this.save(content => ({ ...content, origin: !force && content.origin?.url === url ? content.origin : { url, observedAt: at }, downSince: null }));
    } catch (error) {
      // Keep an existing lasting rule under observation until the return can
      // be saved. A first publication still has to settle its failed start.
      if (!this.keepsLasting() || this.unserved || this.closing || error.code === 'stopped_by_user') throw error;
      await this.markDown().catch(() => {});
      return;
    }
    if (this.closing || this.stopped) return;
    const oldOrigin = this.lastOrigin;
    this.currentUrl = url;
    this.lastOrigin = url;
    this.downSince = null;
    this.downCause = null;
    this.causeHint = null;
    this.touch();
    if (changed) {
      const event = { oldOrigin, newOrigin: url, at };
      if (!this.replayed.change) this.changes.push(event);
      this.emit('change', event);
    }
    if (outage && !this.targetGone) this.sayBack(outage, at);
  }

  sayBack(downSince, at) {
    const event = { downSince, at };
    this.backEvent = event;
    this.emit('back', event);
  }

  /**
   * Gozar's gate answers the check of the address itself, so a proof does not say that the app behind it listens. A refused
   * connection on the app's port is shown as down. Only shown: the proof is kept, and the route is neither counted nor removed.
   */
  async checkTarget(live) {
    const listening = await portListening(Number(this.target.slice(this.target.lastIndexOf(':') + 1)));
    if (!live() || listening === !this.targetGone) return;
    const since = this.targetGone, at = this.iso();
    this.targetGone = listening ? null : at;
    this.touch();
    if (this.downSince) return;  // an outage of the route itself is already told, and its end is told once the route is back
    if (listening) this.sayBack(since, at); else this.emit('down', { downSince: at });
  }

  /** Withdraw the address and announce the outage immediately, even if saving has to wait. */
  async markDown(cause = 'unknown') {
    this.currentUrl = null;
    const fresh = !(this.closing || this.stopped || this.downSince);
    const at = fresh ? this.iso() : null;
    if (fresh) { this.downSince = at; this.downCause = this.causeHint && cause !== 'sleep' ? this.causeHint : cause; }
    this.causeHint = null;
    if (this.proof) this.setProof(null); else this.touch();
    if (fresh && !this.targetGone) this.emit('down', { downSince: at });
    // Retry a failed write on the next observation without announcing a second outage.
    if (!this.closing && !this.stopped && this.downSince && this.record?.downSince !== this.downSince)
      await this.save(content => this.downSince ? { ...content, downSince: this.downSince } : null);
  }

  // --- Re-establishment: confirmed old cleanup, then a fresh scoped operation, bounded -------------

  async reestablish() {
    if (this.closing || this.rebuilding) return;
    this.rebuilding = true;
    this.watcher?.controller.abort();
    this.turn = this.newTurn();
    this.coroutine = (async () => {
      try {
        const settle = async () => {
          await this.markDown();
          if (this.managed) await this.waitOnline();
          this.forgetMark();
          await this.endRouteLease();
          await this.releaseSetup({ retry: this.managed });
          await this.settleLost();
        };
        for (let attempt = 0; ; attempt++) {
          this.checkFenced();
          try {
            // A fault while the lost route is removed is retried like one while its replacement is opened. A try that failed
            // after it opened a route leaves that one to settle in the same way.
            await settle();
            const found = await this.establish();
            this.checkFenced();
            this.waitWords = null;
            await this.adoptPublication(found);
            this.checkFenced();
            this.turn.resolve(this.resource);
            return;
          } catch (error) {
            const normalized = normalizeError(error);
            // A managed route the app still wants is retried until it is back; only the person's own stop ends it. A start that has
            // not brought the route back yet is told a fault that does not pass by itself, as a first start is.
            const exhausted = this.managed ? normalized.code === 'stopped_by_user' || (this.resumes && !canResume(normalized)) : NO_RETRY.has(normalized.code) || attempt + 1 >= this.retry.attempts;
            if (this.closing || exhausted) throw normalized;
            this.waitWords = personWords(normalized, attempt);
            this.touch();
            // A failed attempt settles its own setup operation before the next one, which asks again when this fails.
            try { await this.releaseSetup({ retry: this.managed }); } catch (owed) { if (!this.managed || (this.resumes && owed.code === 'cleanup_debt')) throw owed; }
            await this.nap(this.backoff(Math.min(attempt, 30)));
          }
        }
      } catch (error) {
        // Told as at a first start, which also leaves the app free to start again.
        const told = this.managed && !this.closing && normalizeError(error).code !== 'stopped_by_user';
        const failure = await this.fail(error, { background: !told });
        if (told && !this.closing) this.failure = publicFailure(failure);
        this.halted = { code: failure.code, downSince: this.downSince, retrying: false };
        this.emit('halted', this.halted);
        this.touch();
        this.turn.reject(failure);
      } finally { this.rebuilding = false; }
    })();
    return this.coroutine;
  }

  /**
   * The lost route's exact cleanup is confirmed before anything replaces it: a route that may still be live never
   * has a second one opened beside it. A managed route keeps retrying (shown as cleanup not yet confirmed); the
   * 0.5 forward keeps it as debt after bounded retries. A session route from another boot is not waited for; only the
   * library's answer confirms its cleanup.
   */
  async settleLost() {
    let record = await this.readRecord();
    if (record?.run.operationId && !record.run.handle && !this.handle) {
      // A try whose result was never saved may have opened a route: the library's journal names it.
      const opened = await this.recoverOperation(record.run.operationId);
      if (opened) { await this.recordHandle(opened, undefined, undefined); record = this.record; }
    }
    const handle = record?.run.handle ?? this.handle;
    if (handle) {
      try {
        for (let attempt = 0; ; attempt++) {
          this.checkFenced();
          const removed = await this.removeRoute(handle);
          this.waitWords = this.removalWords ?? personWords(removed?.fault, attempt);
          if (!await this.removalOwed(removed, record)) break;
          if (this.managed ? this.resumes && removed.refused : attempt + 1 >= this.retry.attempts) throw await this.persistDebt('The lost route could not be removed');
          if (!this.removing) this.removing = true;
          this.touch();
          await this.nap(this.backoff(Math.min(attempt, 30)));
        }
      } finally { if (this.removing) { this.removing = false; this.touch(); } }
    }
    await this.save(content => ({ ...content, run: { ...content.run, handle: null, operationId: null, phase: keepStop(content.run.phase, 'starting') },
      cleanup: { certainty: 'settled', debt: null } }));
    this.handle = null;
  }

  // --- UI descriptors: answer shape and disclosure facts, no bearer/digest plumbing ----------------

  consentDescriptor(kind, candidate) {
    return {
      step: 'approve-route',
      kind: 'consent',
      label: `Publish ${this.app} at ${REACH_WORDS[this.needs.reach]} through ${candidate.display?.label ?? 'the selected provider'}`,
      help: `The route reaches ${REACH_CLIENTS[this.needs.reach]} over ${candidate.properties?.transport === 'http' ? 'plain HTTP, which anyone on the path can read,' : 'HTTPS'} and lasts ${kind === 'durable' ? 'as a persistent provider rule' : 'for this managed session'}.`,
      disclosure: { revision: candidate.disclosure.revision, text: candidate.disclosure.text, links: candidate.disclosure.links },
      facts: candidate.consent?.facts ?? [],
      disclosures: approvalDisclosures(candidate.consent?.disclosures),
      target: this.target,
      answer: { type: 'decision', approve: 'boolean' },
    };
  }

  /**
   * What the person reads at an approval. With the way's own words: its confirmation, the app named, and no help line.
   * Without them: the technical title, body and help as before. Either way `support` holds the technical text. Words only:
   * nothing here is part of what an approval covers.
   */
  consentWords(descriptor, candidate) {
    const support = [descriptor.label, descriptor.help, descriptor.disclosure?.text,
      ...descriptor.facts.map(fact => `${fact.label}: ${factValue(fact.value)}`), `Sends to: ${descriptor.target}`].filter(Boolean).join('\n');
    const confirm = candidate.display?.person?.confirm;
    return confirm
      ? { title: confirm.title, body: withAppName(confirm.body, this.appName), help: null, support }
      : { title: descriptor.label, body: descriptor.disclosure?.text ?? null, help: descriptor.help ?? null, support };
  }

  setupDescriptor(action) {
    const answer = action.kind === 'provide-value'
      ? { type: 'value', format: action.valueFormat ?? 'text', label: action.valueLabel ?? null, options: action.step?.options ?? null }
      : action.kind === 'provide-secret' ? { type: 'secret', label: action.secretLabel ?? null }
      : { type: 'decision', approve: 'boolean' };
    return {
      step: action.id,
      kind: action.kind,
      label: action.label,
      help: action.help ?? null,
      instructions: action.instructions ?? null,
      href: action.href ?? null,
      obtainUrl: action.obtainUrl ?? null,
      ...(action.person && { person: action.person }),
      disclosure: action.disclosure ? { revision: action.disclosure.revision, text: action.disclosure.text, links: action.disclosure.links } : null,
      // The provider's facts, then every value the step acts on, from the part its approval covers: the person sees exactly
      // what runs before approving it.
      facts: [...(action.consent?.facts ?? []), ...actedOnFacts(action.consent?.disclosures?.action ?? approvedAction(safeSetupAction(action)))],
      answer,
    };
  }

  // --- close: fence, settle, persist, then notify ---------------------------------------------------

  close() {
    this.offIntent = true;
    // Idempotent once resolved; one attempt at a time; a rejected attempt (cleanup_debt above all)
    // leaves the run fenced and the debt persisted, and a later close() retries the settlement.
    if (this.closeDone) return this.closeDone;
    if (this.closeInFlight) return this.closeInFlight;
    const attempt = this.doClose().then(value => { this.closeDone = attempt; return value; },
      error => { if (this.closeInFlight === attempt) this.closeInFlight = null; throw error; });
    this.closeInFlight = attempt;
    return attempt;
  }

  async doClose() {
    if (this.booting) await this.booting;
    this.released = false;
    if (!this.releaseManager) {
      const record = await this.readRecord();
      if (record && !this.owns(record)) return;
      try { this.releaseManager = await acquireProcessLock(this.leasePath, { waitMs: 0 }); }
      catch (cause) { throw gozarError('busy', 'Another manager owns this managed service; retry its cleanup later', null, cause); }
    }
    // 1. Fence first: no further UI acceptance, proof adoption, watch callback, retry or resume.
    this.closing = true;
    this.closeGate.resolve();
    this.watcher?.controller.abort();
    if (this.parked) this.parked.latch.reject(this.stoppedByUser());
    // 2. Persist the stop (the tombstone) before waiting on anything: a request still on the wire is recorded
    //    under it and removed below, a late setup result is refused, and a crash from here is finished by the
    //    next start or settle. Then wait out every in-flight effect (allocation and its custody write,
    //    removals, a setup step), so the settlement below sees, and cleans up, exactly what they created.
    try { await this.writeTombstone(); }
    catch (error) { this.owedUnsaved(); await this.releaseLease(); throw error; }
    while (this.inflight.size) await Promise.all([...this.inflight]);
    // 3. Settle everything the run owns — setup operation, unrecorded allocation, route — and persist the
    //    outcome; only then (and only on confirmed cleanup) resolve. Otherwise the debt is persisted with its
    //    exact recovery refs and thrown. The lease is released either way: a close retry, or a later forward
    //    for this app, must be able to settle debt without this manager alive.
    this.touch();
    this.forgetMark();
    await this.endRouteLease();
    try {
      await this.settleOwned('Cleanup of this managed run is unconfirmed');
      this.unsavedDebt = false;
      this.failure = null;
    } catch (error) {
      if (this.record?.cleanup?.certainty !== 'unconfirmed') this.owedUnsaved();
      else { this.unsavedDebt = false; this.failure = publicFailure(normalizeError(error)); }
      throw error;
    }
    finally { clearTimeout(this.expiryTimer); await this.releaseLease(); this.touch(); }
  }
}
