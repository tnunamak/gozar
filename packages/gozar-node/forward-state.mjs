// Durable per-app state for the managed forward contract (docs/library-ux.md): one small private
// store that owns app/service continuity between forward() calls. Internal module: not a package
// export. It reuses the service-state filesystem trust helpers and journal.mjs atomic writes; it
// adds run/stop/debt transition validation, not another persistence framework.
//
// openForwardState({ home, app }) -> { read(), commit(nextRecord, { expectedRevision }) }
//
// read() -> ForwardRecord | null. null means no state exists yet, and the caller must pass
// expectedRevision 0 to create one. A malformed, insecure, oversize or foreign record (wrong kind,
// wrong app, unknown fields) is never null and never overwritten: read throws. Insecure ancestry
// surfaces as the service-state 'unsafe_state_path' error; a record that is a symlink, weakened,
// oversize, unparseable or of the wrong shape fails as internal_error 'not a valid record' with the
// original error kept on `cause`.
//
// commit(nextRecord, { expectedRevision }) -> ForwardRecord. nextRecord carries the five content
// fields { run, approval, origin, downSince, cleanup } and, optionally, { step, owner } (absent means
// null, so a 0.5 caller's five-field commit stays valid); the store owns schemaVersion,
// kind, app and revision, so no caller input can forge them. The next record is validated before
// any filesystem effect, then one exclusive process lock is taken, the current record is re-read
// and compared: a stale expectedRevision rejects (candidate_stale) without writing. The transition
// rules below are enforced under the same lock and the record is written atomically (0600 file,
// fsync, rename, synced directory). The returned record has revision = current + 1, so stale or
// competing commits can never overwrite.
//
// ForwardRecord = {
//   schemaVersion: 2, kind: 'gozar-forward-state', app, revision,
//   run: { id: uuid, generation: positive integer, operationId: uuid|null, handle: Handle|null,
//          provider: provider id|null, phase: 'starting'|'awaiting'|'active'|'stopping'|'stopped',
//          ('stopping' is written before a stop removes anything: a stop cut short is finished, never undone)
//          setup?: null | { operationId: uuid, provider } },     // a live SDK setup operation this run owns
//   (operationId with a null handle is an allocation whose result was never recorded: its effects are
//    uncertain and are resolved through the SDK operation journal, never assumed absent.)
//   approval: null | { fingerprint: 'sha256:<64 hex>', provider, disclosureRevision,
//                      factsDigest: 'consent-v1:<64 hex>',      // saved identities, never authority bearers
//                      registryId?, content?: 'sha256:<64 hex>', protection?, endedAt? },
//   origin: null | { url: https origin (or a local network http origin), observedAt: UTC ISO-8601 },  // last verified origin
//   downSince: null | UTC ISO-8601,                                  // retained outage start
//   cleanup: { certainty: 'settled'|'unconfirmed',
//              debt: null | { runId: uuid, generation, since: UTC ISO-8601 } },
//   step: null | { id, revision, purpose: 'consent'|'setup'|'wait', provider, actionId|null,
//                  reason|null, offeredAt },                  // the step offered to the person, persisted first
//   owner: null | string,                                      // the configuration owner; null is forward:<app>
//   journal: null | { operationId, owner, configurationRevision|null,
//                     effect: null | { actionId, actionDigest|null, setupRevision } },
//   bootId?: null | string,                                   // the boot a session route's controller ran in
// }
// `journal` belongs to run.setup (same operationId) and is cleared with it. A setup with a journal is resumed
// by the next manager of a run still in flight; a setup without one (written by 0.5) is settled by cancel.
// `approval.content` is the fingerprint with the registry id left out, so a changed library and a changed
// acted-on value are told apart; `endedAt` marks an approval the provider withdrew, which never matches again.
// The journal's `effect` is written before the SDK call it names and cleared after it returns, so a
// restart knows which action may have run. No field holds a secret value: a secret answer is stored by the
// configured secret backend and only its SDK reference crosses into setup.
//
// Reading: a schemaVersion 1 record (written by 0.5) is read as version 2 with step and owner null. Every
// write is version 2, so a 0.5 library refuses a record this version wrote (fail closed, never rewritten).
//
// Transition invariants, enforced under the lock with existing typed error codes:
//  * a run becomes stopped only in place: an initial or replacement record cannot arrive stopped
//  * a stopped run cannot become active again (stopped_by_user); a later forward() is a NEW run
//  * a fresh run needs a different id and generation exactly current + 1 (invalid_input)
//  * a run still in flight must be stopped first (route_conflict)
//  * unconfirmed owned cleanup (debt) blocks replacement until a retry settles it (cleanup_debt);
//    the stopped run and its debt survive process exit in this record
//  * unconfirmed cleanup requires its debt to name the stopped run it belongs to
// The store never persists candidate tokens, consent bearers, raw credentials, provider output or
// arbitrary request payloads: every field above is explicit and shape-checked, and any unknown
// field is refused. Preserving the last origin, outage and approval across run turnover is the
// engine's restatement of those fields; stopping a run does not itself revoke a saved approval,
// and explicitly revoking one stays allowed.
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { atomicWrite } from './journal.mjs';
import { canonicalHome, trustedDirectory, privateDirectory, readRecord, uuid, withExclusiveLock } from './service-state.mjs';
import { gozarError } from './error-normalizer.mjs';

const KIND = 'gozar-forward-state';
const SCHEMA = 2;
const V1_RECORD_FIELDS = ['schemaVersion', 'kind', 'app', 'revision', 'run', 'approval', 'origin', 'downSince', 'cleanup'];
const RECORD_FIELDS = [...V1_RECORD_FIELDS, 'step', 'owner', 'journal'];
const CONTENT_FIELDS = ['run', 'approval', 'origin', 'downSince', 'cleanup'];
const OPTIONAL_CONTENT = ['step', 'owner', 'journal', 'bootId'];
const BOOT_ID = /^[\x21-\x7e]{1,128}$/;
const RUN_FIELDS = ['id', 'generation', 'operationId', 'handle', 'provider', 'phase'];
const SETUP_FIELDS = ['operationId', 'provider'];
const JOURNAL_FIELDS = ['operationId', 'owner', 'configurationRevision', 'effect'];
const EFFECT_FIELDS = ['actionId', 'actionDigest', 'setupRevision'];
const APPROVAL_FIELDS = ['fingerprint', 'provider', 'disclosureRevision', 'factsDigest'];
const APPROVAL_OPTIONAL = ['registryId', 'content', 'protection', 'endedAt'];
const STEP_FIELDS = ['id', 'revision', 'purpose', 'provider', 'actionId', 'reason', 'offeredAt'];
const PURPOSES = new Set(['consent', 'setup', 'wait']);
const REASONS = new Set(['first-time', 'changed', 'library-updated', 'approval-ended', 'unknown']);
const PROTECTIONS = new Set(['sign-in-required', 'open', 'unknown']);
const STEP_ID = /^[a-z]+_[0-9a-f]{24}$/;
const OWNER = /^[\x21-\x7e]{1,256}$/;
const ORIGIN_FIELDS = ['url', 'observedAt'];
const CLEANUP_FIELDS = ['certainty', 'debt'];
const DEBT_FIELDS = ['runId', 'generation', 'since'];
const PHASES = new Set(['starting', 'awaiting', 'active', 'stopping', 'stopped']);
const APP = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const CONSENT_DIGEST = /^consent-v1:[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OPAQUE = /^[\x21-\x7e]{1,256}$/;
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// The forward scope's directory: canonical home + a private `forward` directory. Shared by the state
// store and the live-manager ownership lease so one app identity maps to exactly one scope.
async function forwardDirectory(home, create) {
  const path = join(await canonicalHome(home, create), 'forward');
  await trustedDirectory(path, create);
  await privateDirectory(path);
  return path;
}

const scopeKeyOf = app => createHash('sha256').update(`${KIND}\0${app}`).digest('hex');

// Under the app's manager lease, remember the first possible provider write.
// A separate file survives retirement of the handle and keeps the forward
// record readable by 0.10.0. At startup its operation ID may be the only
// evidence left. During allocation the current ID is only a reservation
// until the engine is about to send the put.
export async function priorProviderWrite({ home, app, adopt }, record, { sending, previousRoute, routeId, generation } = {}) {
  const operationId = record?.run.operationId;
  const path = join(await forwardDirectory(home, true), scopeKeyOf(app) + '.write');
  let mark;
  try {
    mark = await readRecord(path);
    if (mark.app !== app) throw gozarError('internal_error', 'Invalid forward write history');
    if (mark.notWritten !== true) return { replacement: true };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // A refused write can still leave a retired generation or a cleanup handle.
  const refused = (id, number) => mark && mark.routeId === id && mark.generation === number;
  const handle = record?.run.handle;
  if (adopt || record?.origin || (handle && !refused(handle.id, handle.generation)) ||
      (operationId && operationId !== sending && operationId !== mark?.operationId) ||
      (previousRoute && !refused(previousRoute.routeId, previousRoute.generation))) {
    await atomicWrite(path, { app, operationId: operationId ?? null });
    return { replacement: true };
  }
  if (!sending) return { replacement: false };
  const attempt = { app, operationId: sending, routeId, generation };
  await atomicWrite(path, attempt);
  // Only the call that made this mark can retract it. The manager lease
  // and the route reservation cover both the put and this answer.
  return { replacement: false, notWritten: async () => {
    const current = await readRecord(path);
    if (current.app === app && current.operationId === sending && current.routeId === routeId && current.generation === generation)
      await atomicWrite(path, { ...attempt, notWritten: true });
  } };
}

function validateScope({ home, app } = {}) {
  if (typeof home !== 'string' || !isAbsolute(home))
    throw gozarError('invalid_input', 'a forward scope needs an absolute home directory');
  if (typeof app !== 'string' || !APP.test(app))
    throw gozarError('invalid_input', 'app must be 1..64 lowercase letters, digits or hyphens');
}

/**
 * The live-manager ownership lease path: `<home>/forward/<scope>.manager`, one dedicated process lock
 * per app scope. It is a DIFFERENT lock from the per-commit record lock above: holding it means "this
 * process is the live manager for this app", proven by process identity (process-lock.mjs), never by a
 * state revision. A short CAS commit is not a lifetime claim, and a dead holder's lease is take-over-able.
 */
export async function forwardManagerLock({ home, app } = {}) {
  validateScope({ home, app });
  return join(await forwardDirectory(home, true), `${scopeKeyOf(app)}.manager`);
}

/** The same lease path for a reader: it creates nothing, and a missing scope is ENOENT. */
export async function forwardManagerPath({ home, app } = {}) {
  validateScope({ home, app });
  return join(await forwardDirectory(home, false), `${scopeKeyOf(app)}.manager`);
}

function validateHandle(handle) {
  if (handle === null) return null;
  requireFields(handle, ['kind', 'id', 'generation'], 'run.handle');
  // A refused durable request can leave a generation-zero recovery handle. It names no live address.
  if (!['session', 'attached', 'durable', 'external'].includes(handle.kind) ||
      typeof handle.id !== 'string' || !OPAQUE.test(handle.id) ||
      !Number.isSafeInteger(handle.generation) || handle.generation < (handle.kind === 'durable' ? 0 : 1))
    throw gozarError('invalid_input', 'run.handle must be a structured SDK handle or null');
  return {kind: handle.kind, id: handle.id, generation: handle.generation};
}

function requireFields(value, fields, where) {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw gozarError('invalid_input', `${where} must be an object`);
  for (const name of Object.keys(value))
    if (!fields.includes(name)) throw gozarError('invalid_input', `${where} has an unknown field ${name}`);
  for (const name of fields)
    if (!Object.hasOwn(value, name)) throw gozarError('invalid_input', `${where} is missing the field ${name}`);
}

const isoString = (value, where) => {
  if (typeof value !== 'string' || !ISO.test(value) || Number.isNaN(Date.parse(value)))
    throw gozarError('invalid_input', `${where} must be a UTC ISO-8601 timestamp`);
  return value;
};

// A plain-HTTP origin is a local network route's: a private IPv4 or IPv6 host, or a .local name.
const privateHost = hostname => {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host)?.slice(1).map(Number);
  if (v4) { const [a, b] = v4; return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254); }
  return host.includes(':') ? /^(fe[89ab]|fc|fd)/.test(host) : host.endsWith('.local');
};

// An HTTPS origin, the same shape the service route records accept, or a local network route's HTTP origin.
function originValue(value) {
  if (typeof value !== 'string' || value.length > 2048) throw gozarError('invalid_input', 'origin.url must be an HTTPS origin');
  let url;
  try { url = new URL(value); } catch { throw gozarError('invalid_input', 'origin.url must be an HTTPS origin'); }
  const scheme = url.protocol === 'https:' || (url.protocol === 'http:' && privateHost(url.hostname));
  if (!scheme || url.username || url.password || url.search || url.hash ||
      !url.hostname || (value !== url.origin && value !== url.origin + '/'))
    throw gozarError('invalid_input', 'origin.url must be an HTTPS origin');
  return url.origin;
}

const opaqueOrNull = (value, where) => {
  if (value !== null && (typeof value !== 'string' || !OPAQUE.test(value))) throw gozarError('invalid_input', `${where} must be an opaque string or null`);
  return value;
};

// The private setup-operation reference: an SDK setup operation this run reserved and must settle.
function validateSetup(setup) {
  if (setup === undefined || setup === null) return null;
  requireFields(setup, SETUP_FIELDS, 'run.setup');
  if (typeof setup.operationId !== 'string' || !uuid.test(setup.operationId))
    throw gozarError('invalid_input', 'run.setup.operationId must be a UUID');
  if (typeof setup.provider !== 'string' || !PROVIDER.test(setup.provider))
    throw gozarError('invalid_input', 'run.setup.provider must be a provider id');
  return { operationId: setup.operationId, provider: setup.provider };
}

// The setup journal: the owner and configuration revision the operation runs under, and the one effect that may
// be in flight (written before its SDK call, cleared after the call returns).
function validateJournal(journal, setup) {
  if (journal === undefined || journal === null) return null;
  requireFields(journal, JOURNAL_FIELDS, 'journal');
  if (!setup || journal.operationId !== setup.operationId) throw gozarError('invalid_input', 'journal must belong to the run setup operation');
  if (typeof journal.owner !== 'string' || !OWNER.test(journal.owner)) throw gozarError('invalid_input', 'journal.owner must be an owner id');
  let effect = null;
  if (journal.effect !== null) {
    requireFields(journal.effect, EFFECT_FIELDS, 'journal.effect');
    if (!Number.isSafeInteger(journal.effect.setupRevision) || journal.effect.setupRevision < 0)
      throw gozarError('invalid_input', 'journal.effect.setupRevision must be a non-negative integer');
    if (typeof journal.effect.actionId !== 'string' || !OPAQUE.test(journal.effect.actionId)) throw gozarError('invalid_input', 'journal.effect.actionId is required');
    effect = { actionId: journal.effect.actionId, actionDigest: opaqueOrNull(journal.effect.actionDigest, 'journal.effect.actionDigest'),
      setupRevision: journal.effect.setupRevision };
  }
  return { operationId: journal.operationId, owner: journal.owner,
    configurationRevision: opaqueOrNull(journal.configurationRevision, 'journal.configurationRevision'), effect };
}

function validateStep(step) {
  if (step === undefined || step === null) return null;
  requireFields(step, STEP_FIELDS, 'step');
  if (typeof step.id !== 'string' || !STEP_ID.test(step.id) || typeof step.revision !== 'string' || !STEP_ID.test(step.revision))
    throw gozarError('invalid_input', 'step.id and step.revision must be step digests');
  if (!PURPOSES.has(step.purpose)) throw gozarError('invalid_input', 'step.purpose must be consent, setup or wait');
  if (step.reason !== null && !REASONS.has(step.reason)) throw gozarError('invalid_input', 'step.reason is not a known reason');
  if (typeof step.provider !== 'string' || !PROVIDER.test(step.provider)) throw gozarError('invalid_input', 'step.provider must be a provider id');
  return { id: step.id, revision: step.revision, purpose: step.purpose, provider: step.provider,
    actionId: opaqueOrNull(step.actionId, 'step.actionId'), reason: step.reason, offeredAt: isoString(step.offeredAt, 'step.offeredAt') };
}

function validateRun(run) {
  if (typeof run !== 'object' || run === null || Array.isArray(run)) throw gozarError('invalid_input', 'run must be an object');
  const { setup, ...rest } = run;
  requireFields(rest, RUN_FIELDS, 'run');
  const setupRef = validateSetup(setup);
  if (typeof run.id !== 'string' || !uuid.test(run.id))
    throw gozarError('invalid_input', 'run.id must be a UUID run identity');
  if (!Number.isSafeInteger(run.generation) || run.generation < 1)
    throw gozarError('invalid_input', 'run.generation must be a positive integer');
  if (run.operationId !== null && (typeof run.operationId !== 'string' || !uuid.test(run.operationId)))
    throw gozarError('invalid_input', 'run.operationId must be a UUID or null');
  const handle = validateHandle(run.handle);
  if (run.provider !== null && (typeof run.provider !== 'string' || !PROVIDER.test(run.provider)))
    throw gozarError('invalid_input', 'run.provider must be a provider id or null');
  if (typeof run.phase !== 'string' || !PHASES.has(run.phase))
    throw gozarError('invalid_input', 'run.phase must be starting, awaiting, active, stopping or stopped');
  return { id: run.id, generation: run.generation, operationId: run.operationId,
    handle, provider: run.provider, phase: run.phase, setup: setupRef };
}

function validateApproval(approval) {
  if (approval === null) return null;
  const present = typeof approval === 'object' && approval !== null ? APPROVAL_OPTIONAL.filter(name => Object.hasOwn(approval, name)) : [];
  requireFields(approval, [...APPROVAL_FIELDS, ...present], 'approval');
  if (typeof approval.fingerprint !== 'string' || !DIGEST.test(approval.fingerprint))
    throw gozarError('invalid_input', 'approval.fingerprint must be a sha256 digest of the bound scope, provider, disclosure and facts');
  if (typeof approval.provider !== 'string' || !PROVIDER.test(approval.provider))
    throw gozarError('invalid_input', 'approval.provider must be a provider id');
  if (typeof approval.disclosureRevision !== 'string' || !REVISION.test(approval.disclosureRevision))
    throw gozarError('invalid_input', 'approval.disclosureRevision must be a disclosure revision');
  if (typeof approval.factsDigest !== 'string' || !CONSENT_DIGEST.test(approval.factsDigest))
    throw gozarError('invalid_input', 'approval.factsDigest must be an SDK consent-v1 digest');
  const extra = {};
  if (present.includes('registryId')) extra.registryId = opaqueOrNull(approval.registryId, 'approval.registryId');
  if (present.includes('content')) {
    if (typeof approval.content !== 'string' || !DIGEST.test(approval.content)) throw gozarError('invalid_input', 'approval.content must be a sha256 digest');
    extra.content = approval.content;
  }
  if (present.includes('protection')) {
    if (!PROTECTIONS.has(approval.protection)) throw gozarError('invalid_input', 'approval.protection must be sign-in-required, open or unknown');
    extra.protection = approval.protection;
  }
  if (present.includes('endedAt')) extra.endedAt = isoString(approval.endedAt, 'approval.endedAt');
  return { fingerprint: approval.fingerprint, provider: approval.provider,
    disclosureRevision: approval.disclosureRevision, factsDigest: approval.factsDigest, ...extra };
}

function validateContent(value) {
  const present = typeof value === 'object' && value !== null ? OPTIONAL_CONTENT.filter(name => Object.hasOwn(value, name)) : [];
  requireFields(value, [...CONTENT_FIELDS, ...present], 'the next forward record');
  if (value.owner !== undefined && value.owner !== null && (typeof value.owner !== 'string' || !OWNER.test(value.owner)))
    throw gozarError('invalid_input', 'owner must be an owner id or null');
  const origin = value.origin === null ? null : (requireFields(value.origin, ORIGIN_FIELDS, 'origin'),
    { url: originValue(value.origin.url), observedAt: isoString(value.origin.observedAt, 'origin.observedAt') });
  const cleanup = (() => {
    requireFields(value.cleanup, CLEANUP_FIELDS, 'cleanup');
    if (value.cleanup.certainty === 'settled') {
      if (value.cleanup.debt !== null) throw gozarError('invalid_input', 'settled cleanup carries no debt');
      return { certainty: 'settled', debt: null };
    }
    if (value.cleanup.certainty !== 'unconfirmed') throw gozarError('invalid_input', 'cleanup.certainty must be settled or unconfirmed');
    requireFields(value.cleanup.debt, DEBT_FIELDS, 'cleanup.debt');
    if (typeof value.cleanup.debt.runId !== 'string' || !uuid.test(value.cleanup.debt.runId))
      throw gozarError('invalid_input', 'cleanup.debt.runId must be a UUID');
    if (!Number.isSafeInteger(value.cleanup.debt.generation) || value.cleanup.debt.generation < 1)
      throw gozarError('invalid_input', 'cleanup.debt.generation must be a positive integer');
    return { certainty: 'unconfirmed', debt: { runId: value.cleanup.debt.runId,
      generation: value.cleanup.debt.generation, since: isoString(value.cleanup.debt.since, 'cleanup.debt.since') } };
  })();
  const content = { run: validateRun(value.run), approval: validateApproval(value.approval),
    origin, downSince: value.downSince === null ? null : isoString(value.downSince, 'downSince'), cleanup,
    step: validateStep(value.step), owner: value.owner ?? null,
    // The boot of this computer the route's controller ran in: after a reboot that controller is gone.
    bootId: value.bootId === undefined || value.bootId === null ? null
      : typeof value.bootId === 'string' && BOOT_ID.test(value.bootId) ? value.bootId
      : (() => { throw gozarError('invalid_input', 'bootId must be a printable id or null'); })() };
  content.journal = validateJournal(value.journal, content.run.setup);
  // Unconfirmed cleanup is owned by the stopped run it names; the debt cannot describe another run.
  if (content.cleanup.certainty === 'unconfirmed' &&
      (content.run.phase !== 'stopped' || content.cleanup.debt.runId !== content.run.id ||
       content.cleanup.debt.generation !== content.run.generation))
    throw gozarError('invalid_input', 'Unconfirmed cleanup requires the debt to name the stopped run it belongs to');
  return content;
}

function checkTransition(current, content) {
  if (!current) {
    // A first record starts a run; it cannot arrive stopped or already owing cleanup.
    if (content.run.phase === 'stopped')
      throw gozarError('invalid_input', 'An initial forward record cannot start stopped');
    if (content.run.generation !== 1)
      throw gozarError('invalid_input', 'A first forward run starts at generation 1');
    return;
  }
  if (content.run.id === current.run.id) {
    if (content.run.generation !== current.run.generation)
      throw gozarError('invalid_input', 'The run generation cannot change within one run');
    if (current.run.phase === 'stopped' && content.run.phase !== 'stopped')
      throw gozarError('stopped_by_user', 'This managed run was stopped; start a fresh run instead of restarting it');
    if (current.run.phase === 'stopping' && !['stopping', 'stopped'].includes(content.run.phase))
      throw gozarError('stopped_by_user', 'This managed run is being stopped; it only finishes stopping');
    return;
  }
  // A fresh run replaces the current one only in the documented order.
  if (current.run.phase !== 'stopped')
    throw gozarError('route_conflict', 'A managed run is still in flight; stop it before starting a fresh run');
  if (current.cleanup.certainty !== 'settled')
    throw gozarError('cleanup_debt', 'The stopped run still has unconfirmed cleanup; settle it before replacing it');
  if (content.run.generation !== current.run.generation + 1)
    throw gozarError('invalid_input', `A fresh run must advance the generation to ${current.run.generation + 1}`);
  if (content.run.phase === 'stopped')
    throw gozarError('invalid_input', 'A fresh run record cannot arrive stopped; a run becomes stopped only in place');
}

// Only the store composes the full record; a stored file must be exactly what the store writes. A version 1
// record (0.5) has no step or owner and reads as version 2 with both null.
function checkStoredRecord(app, value) {
  try {
    const version = value?.schemaVersion;
    if (version !== 1 && version !== SCHEMA) throw new Error('version');
    requireFields(value, version === 1 ? V1_RECORD_FIELDS : [...RECORD_FIELDS, ...(Object.hasOwn(value, 'bootId') ? ['bootId'] : [])], 'the stored forward record');
    if (value.kind !== KIND || value.app !== app ||
        !Number.isSafeInteger(value.revision) || value.revision < 1) throw new Error('envelope');
    const content = validateContent({ run: value.run, approval: value.approval, origin: value.origin,
      downSince: value.downSince, cleanup: value.cleanup, ...(version === 1 ? {} : { step: value.step, owner: value.owner, journal: value.journal, bootId: value.bootId }) });
    return { schemaVersion: SCHEMA, kind: KIND, app, revision: value.revision, ...content };
  } catch (error) {
    throw gozarError('internal_error', `The stored forward state for app ${app} is not a valid record`, null, error);
  }
}

export function openForwardState({ home, app } = {}) {
  validateScope({ home, app });
  // The stored name is the hash of the app identity: no identifier can alias another or escape
  // the forward scope, and the record itself re-verifies the app on every read.
  const key = scopeKeyOf(app);
  const fileName = `${key}.json`, lockName = `${key}.lock`;
  const directory = async create => forwardDirectory(home, create);
  // Missing state is null; anything unreadable or invalid is an error, never an empty success.
  const readCurrent = async () => {
    let dir;
    try { dir = await directory(false); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    let value;
    try { value = await readRecord(join(dir, fileName)); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.code === 'unsafe_state_path') throw error;
      throw gozarError('internal_error', `The stored forward state for app ${app} is not a valid record`, null, error);
    }
    return checkStoredRecord(app, value);
  };
  return {
    read: readCurrent,
    async commit(nextRecord, { expectedRevision } = {}) {
      const content = validateContent(nextRecord);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
        throw gozarError('invalid_input', 'expectedRevision must be a non-negative integer');
      const dir = await directory(true);
      return withExclusiveLock(join(dir, lockName), async () => {
        const current = await readCurrent();
        const revision = current ? current.revision : 0;
        if (expectedRevision !== revision)
          throw gozarError('candidate_stale',
            `The forward state for app ${app} is at revision ${revision}, not ${expectedRevision}; read it again and retry`);
        checkTransition(current, content);
        const record = { schemaVersion: SCHEMA, kind: KIND, app, revision: revision + 1, ...content };
        if (Buffer.byteLength(JSON.stringify(record)) > 65536)
          throw gozarError('invalid_input', 'Forward state record exceeds size limit');
        await atomicWrite(join(dir, fileName), record);
        return record;
      }, { waitSeconds: 10 });
    },
  };
}
