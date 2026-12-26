// The consumer catalog: one candidate per adapter, with the properties an app shows, the closed list of
// unmet requirements, and a one-time consent token only for a candidate that can be used right now.
// Inspection is read-only: it calls detect, properties, setupActions, plan and observe, nothing else.
import { createHash } from 'node:crypto';
import { canonicalHome } from './service-state.mjs';
import { gozarError, normalizeError, instructionAction } from './error-normalizer.mjs';
import { supportedPlatform } from './platform.mjs';
import { availabilityFor, offeredFor, prerequisitesFor, configurationFor, features } from './embedding-state.mjs';
import { readConfiguration } from './adapter-configuration.mjs';
import { bindConfiguration } from './adapter-configuration.mjs';
import { loopbackTarget } from './durable-route.mjs';
import { checksFor, completeProperties, needsFor } from './route-view.mjs';
import { adoptDisclosureRevision, consentDisclosureRevision } from './adopt-disclosure.mjs';
import { routeConsentReview, setupConsentReview,consentSnapshot,safeSetupAction,needsSetupOperation } from './consent-facts.mjs';
import { ownershipFor, planMatchesOwnership } from './adapter-runtime.mjs';
import {catalogFactsFor} from './catalog-facts.mjs';
import {capabilityPrerequisites} from './embedding-prerequisites.mjs';

export { adoptDisclosureRevision } from './adopt-disclosure.mjs';
export { consentDisclosureRevision } from './adopt-disclosure.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
/** Stable opaque handles for an adapter; apps store the preferenceRef and show the label. */
export const preferenceRefFor = adapterId => `pref_${sha(`gozar-preference:${adapterId}`).slice(0, 24)}`;
export const candidateNameFor = adapterId => `cand_${sha(`gozar-candidate:${adapterId}`).slice(0, 24)}`;

const REACH = ['internet', 'tailnet', 'lan', 'this-device'];
const USAGE = ['durable', 'session', 'attached'];
const PROTOCOL_KEY = { sse: 'sse', 'streamable-http': 'streamableHttp', 'oauth-dcr': 'oauthDcr' };
const text = value => typeof value === 'string' && value.length > 0;

/** Structural check of a Query; the schema in runtime/route-catalog.schema.json is the full contract. */
export function validateQuery(query) {
  const bad = why => { throw gozarError('invalid_input', `Invalid route query: ${why}`); };
  if (query?.schemaVersion !== 1) bad('schemaVersion must be 1');
  for (const key of ['owner', 'target', 'home']) if (!text(query[key])) bad(`${key} must be a non-empty string`);
  const usage = query.usage;
  if (!USAGE.includes(usage?.kind)) bad('usage.kind must be durable, session or attached');
  if (usage.kind === 'durable') loopbackTarget(query.target);
  if (usage.kind === 'durable' && !text(usage.routeId)) bad('a durable usage needs routeId');
  if (usage.kind === 'session' && !(Number.isInteger(usage.lifetimeMs) && usage.lifetimeMs > 0)) bad('a session usage needs lifetimeMs');
  const r = query.requirements;
  if (!REACH.includes(r?.reach) || !['https', 'tcp', 'tls', 'any'].includes(r.transport) || !['endpoint-only', 'allow-provider'].includes(r.payloadAccess) ||
      !['stable', 'any'].includes(r.address) || !['none', 'allow'].includes(r.setup) || !Array.isArray(r.protocols) ||
      r.protocols.some(item => !(item in PROTOCOL_KEY))) bad('requirements are incomplete or not in the closed vocabulary');
  if (r.transport === 'any' && !['lan', 'this-device'].includes(r.reach)) bad("transport 'any' is valid only with reach 'lan' or 'this-device'");
  if (query.intent !== undefined && !['create', 'adopt'].includes(query.intent)) bad('intent must be create or adopt');
  for (const key of ['route', 'origin', 'migrationRef', 'providerId']) if (query[key] !== undefined && !text(query[key])) bad(`${key} must be a non-empty string`);
  if (query.providerId !== undefined && query.route !== undefined) bad('providerId and route are two ways to select; send one');
  return query;
}

// Inputs can include credentials or signed paths. Only the authority is safe diagnostic data.
function displayAuthority(value) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url?.hostname && !url.username && !url.password ? url : null;
}

export function reviewedOrigin(value, inspection) {
  if (inspection.facts?.invalidOrigin !== undefined) return null;
  const url = displayAuthority(value);
  return url && ['', '/'].includes(url.pathname) && !url.search && !url.hash ? value : null;
}

// --- Runtime pieces that other modules own, loaded lazily so this module stands alone ------------

export async function loadRuntime() {
  try { return await import(new URL('./adapter-runtime.mjs', import.meta.url).href); }
  catch (error) { if (error.code === 'ERR_MODULE_NOT_FOUND') return null; throw error; }
}

/**
 * The read-only context an adapter reads through. A runtime that exports createReadContext supplies the real
 * probe and challenge verifier; without one only the clock and the no-named-route configuration exist, and
 * every probe is a typed `unsupported` (the adapter then reports its state as unknown).
 */
export async function defaultReadContext() {
  const runtime = await loadRuntime();
  if (typeof runtime?.createReadContext === 'function') return runtime.createReadContext();
  const unavailable = what => async () => { throw gozarError('unsupported', `${what} is not wired in this build`); };
  return { now: () => Date.now(), probe: unavailable('The read-only provider probe'), verifyChallenge: unavailable('The challenge verifier'),
    async configuration(ref) { if (ref === null || ref === undefined) return null; throw gozarError('route_not_found', 'Unknown route name'); } };
}

/**
 * The read context for one call: an injected or default base, with the caller's canonical state home and the
 * injected host platform stamped on it (amendment 1). Adapters never read process.platform themselves.
 */
export async function readContextFor(deps, home, platform, owner = deps.owner) {
  return { ...(deps.readContext ?? await defaultReadContext()), home, platform,
    ...(deps.embeddingServices ? {providerConfiguration: providerId => deps.embeddingServices.resolveConfiguration({home,owner,providerId})} : {}),
    ...(deps.runtimeModules ? { runtimeModules: deps.runtimeModules } : {}),
    ...(deps.dispatchEffect ? {dispatchEffect: deps.dispatchEffect,probe:async recipe=>(await loadRuntime()).probeWithEffects(recipe,deps.dispatchEffect)} : {}) };
}

/** `providerId` picks exactly one adapter by the id its definition declares; an unknown id lists every id on offer, in registry order. */
export function selectAdapters(adapters, providerId) {
  if (providerId === undefined) return adapters;
  const chosen = adapters.filter(adapter => adapter.id === providerId);
  if (!chosen.length) throw gozarError('route_not_found', `Unknown route id "${providerId}". Offered: ${adapters.map(adapter => adapter.id).join(', ')}`);
  return chosen;
}


// Closed diagnostic vocabulary: never echo provider messages, raw codes or actions.
function catalogFailure(error, phase = 'detect') {
  const rows = {
    secret_backend_locked: ['secret_backend_locked', 'unknown', 'Unlock the configured secret backend'],
    secret_backend_unavailable: ['secret_backend_unavailable', 'unknown', 'Restore the configured secret backend'],
    ENOENT: ['software_missing', 'missing', 'Install the software declared by this adapter'],
    host_policy_denied: ['host_policy_denied', 'denied', 'Review the host policy for this adapter'],
    provider_unavailable: ['provider_unavailable', 'unknown', 'Retry the read-only provider observation'],
    setup_required: ['setup_required', 'missing', 'Complete the declared provider setup'],
    unsupported: [phase === 'plan' ? 'usage_unsupported' : 'read_operation_unsupported', 'unsupported',
      phase === 'plan' ? 'Choose a supported usage' : 'Supply the declared read-only operation capability']
  };
  const [reason, state, label] = Object.hasOwn(rows, error?.code) ? rows[error.code]
    : ['observation_unavailable', 'unknown', 'Retry the read-only provider observation'];
  return {reason, state, observation: {known: false, reason},
    remedy: instructionAction('catalog-' + reason, label, label + '. Gozar changes nothing.')};
}
const failureFacts = failure => failure ? [{id: 'catalog-observation', label: 'Route availability observation',
  known: false, reason: failure.reason, value: null, group: 'availability', affectsConsent: true,
  source: 'catalog', asOf: null}] : [];

// --- One adapter, observed ----------------------------------------------------------------------

/**
 * The live provider observation: one detect with failure capture. This is the part a polling read pays
 * for; the cheap derivation that follows lives in `inspectionOf`, so a cached detection can be rebuilt
 * without ever touching the provider. A failed probe can still explain an adapter's explicit setup requirement.
 */
export async function detectAdapter(adapter, context, platform) {
  if (!supportedPlatform(platform)) return { state: 'unsupported', facts: null, probed: false, failure: null };
  let detected, failure = null;
  const observedContext = { ...context };
  for (const name of ['probe', 'dispatchEffect']) if (typeof context[name] === 'function') {
    observedContext[name] = async (...args) => {
      try { return await context[name](...args); }
      catch (error) { failure ??= catalogFailure(error); throw error; }
    };
  }
  try { detected = await adapter.detect(bindConfiguration(observedContext, adapter.id)); }
  catch (error) { return { state: 'unknown', facts: null, probed: true, failure: failure ?? catalogFailure(error) }; }
  const declaredState = detected?.state;
  const state = declaredState === 'action-required' || (!failure && ['ready', 'unsupported'].includes(declaredState))
    ? declaredState : 'unknown';
  if (state === 'unknown') failure ??= catalogFailure(null);
  return { state, facts: detected?.facts ?? null, probed: true, failure };
}

// This boundary protects both setup eligibility and the later consent/revision projections.
function checkedActions(value) {
  if (!Array.isArray(value) || !Array.from(value).every(action =>
    action !== null && typeof action === 'object' && text(action.id) && text(action.kind) &&
    text(action.digest) && text(action.disclosure?.revision))) throw new Error('Invalid catalog actions');
  return value;
}

/** The cheap derivation of an inspection from a detection: properties and offered actions, no provider I/O. */
export function inspectionOf(adapter, detection, platform) {
  const base = { adapter, properties: adapter.definition.capabilities, actions: [] };
  if (detection.probed === false) return { ...base, state: detection.state, facts: null, probed: false, failure: detection.failure ?? null };
  const { state, facts, failure } = detection;
  if (state === 'unknown' && facts === null && failure)
    return { ...base, state, facts, missingActions: [], probed: true, failure };
  let properties = base.properties;
  try { properties = adapter.properties(facts); } catch { /* keep the declared capabilities */ }
  try {
    const missingActions = checkedActions(adapter.setupActions(facts));
    const displayActions = state === 'unsupported' ? [] : checkedActions(adapter.configurationActions
      ? adapter.configurationActions() : adapter.setupActions({ ...facts, setupNeeded: true }));
    const actions = [...new Map([...displayActions, ...missingActions].map(action => [action.id, action])).values()];
    return { ...base, state, facts, properties, actions, missingActions, probed: true, failure };
  } catch (error) {
    return { ...base, state: 'unknown', facts: null, missingActions: [], probed: true, failure: failure ?? catalogFailure(error) };
  }
}

/**
 * Read-only observation of one adapter. A handled probe failure can preserve `action-required`;
 * other probe failures produce `unknown`. Unsupported platforms skip the probe.
 */
export async function inspectAdapter(adapter, context, platform) {
  if (!supportedPlatform(platform)) return { ...{ adapter, properties: adapter.definition.capabilities, actions: [] }, state: 'unsupported', facts: null, probed: false };
  return inspectionOf(adapter, await detectAdapter(adapter, context, platform), platform);
}

/** One revision for the provider-side state: it changes when a setup state, an action or a property changes. */
export function catalogRevisionOf(inspections, platform) {
  const view = inspections.map(item => ({ id: item.adapter.id, state: item.state, ownership: ownershipFor(item.adapter.definition), properties: item.properties,
    facts: [...catalogFactsFor(item), ...failureFacts(item.failure)], availability: availabilityFor(item.adapter.definition),
    actions: item.actions.map(action => [action.id, action.digest, action.disclosure.revision]), disclosure: item.adapter.definition.disclosure.revision }));
  return `catrev_${sha(JSON.stringify([platform, view])).slice(0, 32)}`;
}

// --- Eligibility --------------------------------------------------------------------------------

function unmetRequirements({ requirements: r, usage, definition, properties: p, setupState }) {
  const unmet = [];
  const add = (requirement, actual, reasonCode = 'not_met') => unmet.push({ requirement, actual, reasonCode });
  if (!definition.supportedKinds.includes(usage.kind)) add('usage', usage.kind);
  if (p.reach === 'unknown') add('reach', 'unknown', 'unknown'); else if (p.reach !== r.reach) add('reach', p.reach);
  if (r.transport !== 'any' && p.transport !== r.transport) add('transport', p.transport);
  if (r.payloadAccess === 'endpoint-only') {
    const t = p.traffic;
    if (t.providerCanReadPayload === true || (t.tlsTermination !== 'unknown' && t.tlsTermination !== 'endpoint')) add('payloadAccess', t.providerCanReadPayload);
    else if (t.providerCanReadPayload === null || t.tlsTermination === 'unknown') add('payloadAccess', t.providerCanReadPayload, 'unknown');
  }
  if (r.address === 'stable') {
    if (p.address.stability === 'unknown') add('address', 'unknown', 'unknown'); else if (p.address.stability !== 'stable') add('address', p.address.stability);
  }
  const missing = r.protocols.filter(name => p.protocols[PROTOCOL_KEY[name]] !== true);
  if (missing.length) add('protocols', p.protocols);
  if (setupState === 'unsupported') add('setup', 'unsupported');
  else if (setupState === 'unknown') add('setup', 'unknown', 'unknown');
  else if (setupState === 'action-required' && r.setup === 'none') add('setup', 'action-required');
  return unmet;
}

/** The words a person sees for this way, when its definition gives every one of them; null otherwise. */
const personWords = definition => {
  const person = definition.person;
  const filled = word => typeof word === 'string' && word.trim() !== '';
  const keys = ['title', 'sentenceName', 'address', 'cost', 'needs', 'readers'];
  return keys.every(key => filled(person?.[key])) && filled(person.confirm?.title) && filled(person.confirm?.body)
    ? { title: person.title, sentenceName: person.sentenceName, address: person.address, cost: person.cost, needs: person.needs,
      readers: person.readers, confirm: { title: person.confirm.title, body: person.confirm.body } } : null;
};

// The cost summary is a sentence and usually ends with its own full stop; the description adds exactly one.
const describe = (definition, p) => `${definition.label}: ${p.reach === 'unknown' ? 'reach not established' : `reaches ${p.reach} clients`}, ${p.address.stability} address, ${p.cost.summary.replace(/[.\s]+$/, '')}.`;

export const adapterRequest = (query, origin = query.origin ?? null) => ({ target: query.target, origin, usage: query.usage, requirements: query.requirements, configurationRef: query.route ?? null });

// --- The catalog --------------------------------------------------------------------------------

async function collect(query, deps) {
  validateQuery(query);
  const { adapters, issue, durablePlanFacts, platform } = deps;
  const consentBinding = deps.consentBinding ?? (await import('./consent-token.mjs')).consentBinding;
  const home = await canonicalHome(query.home, true);
  // The origin the app named is part of what an adapter reads: an owner-run address is judged by it.
  const context = { ...await readContextFor(deps, home, platform, query.owner), origin: query.origin ?? null };
  // An unknown named route is an error before any provider is asked.
  if (query.route !== undefined && supportedPlatform(platform)) await context.configuration(query.route);
  // The catalog issues single-use consent tokens bound to what Gozar actually observed, so its detection
  // sweep is always live: it is an action read, not a routine poll. The cached surfaces are the provider
  // inventory and offered configuration; redemption re-proves the provider independently.
  const inspections = await Promise.all(selectAdapters(adapters, query.providerId).map(adapter => inspectAdapter(adapter, context, platform)));
  const pinned = deps.pinnedAdapterId ? await deps.pinnedAdapterId(query) : null;

  const candidates = await Promise.all(inspections.map(async inspection => {
    const { adapter, state, actions } = inspection, definition = adapter.definition;
    const ownership = ownershipFor(definition);
    // The ports and needs are those of the usage kind asked for. The proof lists the checks Gozar makes for this request,
    // so the stream check appears only when the request needs SSE.
    const declared = completeProperties(inspection.properties, definition, query.usage.kind);
    const properties = { ...declared, proof: { ...declared.proof, checks: checksFor(declared.proof.checks, { sse: query.requirements.protocols.includes('sse') }) } };
    const hostPrerequisites=capabilityPrerequisites(definition,query.hostCapabilities??deps.hostCapabilities??{});
    const unavailableHost=hostPrerequisites.find(item=>item.state!=='present');
    let setupState = unavailableHost?'unsupported':state, grant = null;
    let failure = inspection.failure;
    const unmet = [];
    if (supportedPlatform(platform)) {
      unmet.push(...unmetRequirements({ requirements: query.requirements, usage: query.usage, definition, properties, setupState }));
      if (ownership === 'external-owned' && query.usage.kind === 'attached') {
        if (!unmet.some(item => item.requirement === 'usage')) unmet.push({ requirement: 'usage', actual: query.usage.kind, reasonCode: 'not_met' });
        setupState = 'unsupported';
      }
      const origin = reviewedOrigin(query.origin, inspection);
      if (inspection.facts?.invalidOrigin !== undefined || (query.origin !== undefined && origin === null)) {
        const authority = displayAuthority(query.origin);
        const actual = { origin: authority?.origin === 'null' ? null : authority?.origin ?? null, reason: 'invalid_origin' };
        const setup = unmet.find(item => item.requirement === 'setup');
        if (setup) setup.actual = actual;
        else unmet.push({ requirement: 'setup', actual, reasonCode: 'not_met' });
        setupState = 'unsupported';
      }
      // A plan exists only for a candidate that could be used now; its digest and resource go into the token.
      if (!unmet.length && setupState === 'ready' && definition.supportedKinds.includes(query.usage.kind)) {
        try {
          // A durable plan comes from the durable engine, except for a route its owner keeps: that adapter plans for itself.
          if (query.usage.kind === 'durable' && ownership === 'gozar-owned') {
            const plan = await durablePlanFacts({ home, adapterId: adapter.id, target: query.target, origin: query.origin ?? null, adapters });
            if (query.intent !== 'adopt' && plan.creatableOrigin === false)
              unmet.push({ requirement: 'address', actual: { origin }, reasonCode: 'not_met' });
            else grant = { adapterId: adapter.id, planDigest: plan.planDigest, observedResource: plan.observedResource };
          } else {
            const request = adapterRequest(query);
            const own = bindConfiguration(context, adapter.id);
            const plan = await adapter.plan(own, request);
            if (!planMatchesOwnership(plan, ownership)) throw gozarError('unsupported', 'The route plan does not match its declared ownership');
            if (ownership === 'external-owned' && origin !== null && plan.origin !== URL.parse(origin).origin)
              throw gozarError('unsupported', 'The owner-kept plan names a different origin');
            const observed = await adapter.observe(own, request);
            grant = { adapterId: adapter.id, planDigest: plan.digest, observedResource: observed.resourceKey,...(plan.origin?{origin:plan.origin}:{}) };
          }
        } catch (error) {
          // No durable recipe or no plan: not usable for this usage. A failing provider read leaves the state unknown.
          if (normalizeError(error).code === 'unsupported') unmet.push({ requirement: 'usage', actual: query.usage.kind, reasonCode: 'not_met' });
          else { setupState = 'unknown'; unmet.push({ requirement: 'setup', actual: 'unknown', reasonCode: 'unknown' }); }
          failure = catalogFailure(error, 'plan');
        }
      }
    } else unmet.push({ requirement: 'platform', actual: platform, reasonCode: 'unsupported_platform' });

    if (failure) {
      const setup = unmet.find(item => item.requirement === 'setup');
      if (setup) setup.actual = {known: false, reason: failure.reason};
      inspection.failure = failure;
    }
    const availability = availabilityFor(definition);
    if(unavailableHost)for(const kind of Object.keys(availability))if(availability[kind].state==='available')availability[kind]={state:'unsupported',reason:`host-capability-${unavailableHost.state}`};
    if (supportedPlatform(platform) && availability[query.usage.kind].state === 'detect-only') setupState = 'detect-only';
    const eligible = unmet.length === 0 && availability[query.usage.kind].state === 'available';
    const observedAt = new Date(context.now()).toISOString();
    const saved = deps.embeddingServices ? await deps.embeddingServices.readConfiguration({home,owner:query.owner,providerId:adapter.id,draftId:query.draftId}) : await readConfiguration({ home, adapterId: adapter.id });
    const offered = [...new Map([...actions, ...(inspection.missingActions ?? [])].map(action => [action.id, action])).values()];
    const decorate = action => {
      if (!deps.registryId || !saved.revision) return action;
      const review = setupConsentReview({registryId:deps.registryId,adapter,providerId:adapter.id,configuration:saved,draftId:query.draftId??null,action,facts:catalogFactsFor(inspection)});
      return {...safeSetupAction(action),consent:consentSnapshot(review),...(!needsSetupOperation(action)&&{review:{canonicalInput:review.canonicalInput}})};
    };
    const decorated = offered.map(decorate);
    const configuration = configurationFor(decorated, saved,definition.inputRequirements);
    const candidate = { providerId: adapter.id, ownership, name: candidateNameFor(adapter.id), preferenceRef: preferenceRefFor(adapter.id), rank: 0, eligible, unmet,
      display: { label: definition.label, description: describe(definition, properties), needs: needsFor(definition, query.usage.kind),
        person: personWords(definition) }, properties,
      availability, offered: offeredFor(definition).value, prerequisites: [...prerequisitesFor(inspection, observedAt).map(item => needsSetupOperation(item.remedy) ? { ...item, remedy: decorate(item.remedy) } : item),...hostPrerequisites,
        ...(failure ? [{id: 'catalog-observation', label: 'Route availability observation', state: failure.state,
          observation: failure.observation, observedAt, version: {known: false, reason: 'not_observed'}, remedy: failure.remedy}] : [])],
      configuration, facts: [...catalogFactsFor(inspection), ...failureFacts(failure)],
      setup: { state: setupState, actions: setupState === 'action-required' ? (inspection.missingActions ?? actions).map(decorate) : [] }, disclosure: { ...definition.disclosure, revision: consentDisclosureRevision(definition) },
      candidateToken: null, expiresAt: null };
    if (query.usage.kind === 'durable' && query.intent === 'adopt') {
      const takeover = 'Gozar takes over the existing rule and removes it when the route is released or stopped.';
      candidate.display.description += ` ${takeover}`;
      candidate.disclosure = { ...definition.disclosure, revision: consentDisclosureRevision(definition, 'adopt'),
        text: `${definition.disclosure.text} ${takeover}` };
    }
    if (deps.registryId && saved.revision) {
      const review=routeConsentReview({registryId:deps.registryId,adapter,providerId:adapter.id,usage:query.usage,configuration:saved,target:query.target,origin:reviewedOrigin(query.origin,inspection),ownership,properties,disclosure:candidate.disclosure,facts:candidate.facts});
      candidate.consentFactsDigest=review.consentFactsDigest;
      candidate.consent=consentSnapshot(review);
      candidate.review={canonicalInput:review.canonicalInput};
      if(grant)grant={...grant,consentFactsDigest:review.consentFactsDigest,configurationRevision:saved.revision,scopeId:saved.scopeId};
    }
    if (eligible && setupState === 'ready' && grant) {
      const issued = await issue({ home, binding: consentBinding(query, home, candidate.disclosure.revision,candidate.consentFactsDigest), grant });
      candidate.candidateToken = issued.token; candidate.expiresAt = issued.expiresAt;
    }
    return candidate;
  }));

  // Hard filters are in `eligible`; ranking only orders. A durable pin outranks the preference list.
  // A preference list holds preferenceRef values or providerIds; the earlier of the two positions counts.
  const order = candidate => {
    const at = [candidate.preferenceRef, candidate.providerId].map(ref => deps.preferences.indexOf(ref)).filter(index => index >= 0);
    return at.length ? Math.min(...at) : -1;
  };
  const keyed = candidates.map((candidate, index) => ({ candidate, index, pinned: pinned !== null && candidate.preferenceRef === preferenceRefFor(pinned),
    preferred: order(candidate) }));
  keyed.sort((a, b) => (b.pinned - a.pinned) || ((a.preferred < 0 ? Infinity : a.preferred) - (b.preferred < 0 ? Infinity : b.preferred)) || a.index - b.index);
  const ranked = keyed.map(({ candidate }, index) => ({ ...candidate, rank: index + 1 }));
  return { candidates: ranked, inspections };
}

/** One candidate per loaded adapter, ranked by the user's preference list and then registry order. */
export async function buildCatalog(query, deps) {
  try { return { candidates: (await collect(query, deps)).candidates }; }
  catch (error) { throw normalizeError(error); }
}

/** The full Catalog. Every dependency can be replaced; by default the real registry, tokens and preferences are used. */
export async function catalogRoutes(query, deps = {}) {
  try {
    validateQuery(query);
    const runtime = deps.adapters ? null : await loadRuntime();
    if (!deps.adapters && !runtime) throw gozarError('internal_error', 'The adapter registry is not available in this build');
    const platform = deps.platform ?? process.platform;
    const preferenceRecord = deps.preferenceRecord ?? await (await import('./route-preferences.mjs')).getRoutePreferences({ profileHome: deps.profileHome });
    const issue = deps.issue ?? (await import('./consent-token.mjs')).issueConsentToken;
    const durablePlanFacts = deps.durablePlanFacts ?? (await import('./durable-route.mjs')).durablePlanFacts;
    if (typeof durablePlanFacts !== 'function' && query.usage.kind === 'durable') throw gozarError('internal_error', 'The durable engine does not provide plan facts in this build');
    const adapters = deps.adapters ?? await runtime.loadAdapters();
    const { candidates, inspections } = await collect(query, { ...deps, adapters, platform, issue, durablePlanFacts, preferences: preferenceRecord.adapterPreference });
    const unmetNames = [...new Set(candidates.flatMap(candidate => candidate.unmet.map(item => item.requirement)))].sort();
    return { schemaVersion: 2, features: [...features], catalogRevision: catalogRevisionOf(inspections, platform), observedAt: new Date((deps.now ?? Date.now)()).toISOString(),
      preferenceRevision: preferenceRecord.revision, candidates,
      noMatch: candidates.some(candidate => candidate.eligible) ? null : { code: 'requirements_unsatisfied', requirements: unmetNames } };
  } catch (error) { throw normalizeError(error); }
}
