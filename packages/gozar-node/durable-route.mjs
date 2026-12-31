// Durable owned routes: a bounded host transaction outside the session driver.
// The record is authoritative. Intent is written and fsynced before the provider write, and a
// receipt (exact listener + readback) before publication. A fresh process can observe, verify
// and remove the route from the record alone: no controller, gate or timer.
//
// A provider's durable rules change only through its adapter's `durable` facet (adapter-runtime.mjs): the facet
// observes a snapshot with an opaque version and writes with compare-and-set. Core never writes without the version
// of a read, and on a `conflict` it re-reads and re-decides. This file owns the state and the decisions; the facet
// owns provider I/O and the arithmetic of its slots.
import { mkdir, readdir, readFile, unlink, open } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { historyRecords } from './history-reader.mjs';
import { durableStatusPatience } from './durable-status-patience.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { portListening } from './target-check.mjs';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite, processIdentity } from './journal.mjs';
import { trustedDirectory, canonicalHome, privateDirectory, readRecord, withExclusiveLock, verification, readChallenge,
  challengePath, canonicalAuthority } from './service-state.mjs';
import { durableCapability, admitRouteEffect, routeAuthority } from './plan.mjs';
import { loadAdapters, ownershipFor } from './adapter-runtime.mjs';
import { issueConsentToken,redeemConsentToken, consentBinding, canonicalDigest } from './consent-token.mjs';
import { statusCommand } from './cli-command.mjs';
import { defaultHome } from './default-home.mjs';
import { adoptDisclosureRevision, consentDisclosureRevision } from './adopt-disclosure.mjs';
import {currentRouteReview} from './route-consent.mjs';
import {consentReview,consentSnapshot} from './consent-facts.mjs';
import {instructionAction,OTHER_ACCOUNT_LAST_RESORT,OTHER_ACCOUNT_REMOVAL} from './error-normalizer.mjs';
import {capabilityPrerequisites} from './embedding-prerequisites.mjs';
import {releaseRecordedConfigurationUse} from './runtime-configuration-use.mjs';

const refuse = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const hash = routeId => createHash('sha256').update(routeId).digest('hex');
const routeDirectory = home => join(home, 'routes');
// Compare-and-set: at most this many read-decide-write rounds, with a short jittered pause between rounds.
export const casAttempts = 3;
export const casBackoffMs = 25;
// A leased rule is renewed from status when it expires within this long.
const renewLeadMs = 60_000;
const reservationWaitSeconds = 30;

// The challenge verifier. Tests replace it with a fake; production never does.
const verifier = { run: verification };
/** Test seam: replace the challenge verifier. Returns a restore function. */
export function setVerifierForTest(replacement) {
  const saved = verifier.run;
  verifier.run = replacement;
  return () => { verifier.run = saved; };
}
// A verifier that holds for one call and the work it starts, so concurrent callers do not share it (used by a route API
// built with a `verify` option). Without one, the replaceable global above answers.
const scopedVerifier = new AsyncLocalStorage();
const scopedRuntime = new AsyncLocalStorage();
const heldReservation=new AsyncLocalStorage();
export const withRuntimeContext=(runtime,action)=>scopedRuntime.run(runtime,action);
const runVerifier = check => (scopedVerifier.getStore() ?? verifier.run)(check);
/** Runs `action` with `verify({ origin, target })` as the challenge verifier. */
export const withVerifier = (verify, action) => scopedVerifier.run(verify, action);

async function boundProof(record,checked){
  const runtime=scopedRuntime.getStore();
  if(!runtime?.embeddingServices)return checked;
  const identity=await runtime.embeddingServices.resolveIdentity({home:runtime.home});
  return {...checked,observedAt:checked.checkedAt??null,subject:{origin:record.origin??record.intent.origin,target:record.target,...identity,handleGeneration:record.generation}};
}
const unprovenResult=()=>({status:'unverified',checkedAt:null,observedAt:null,subject:null,checks:[]});
// Every durable proof (publish, reconcile, adopt, renewal) passes the awaited exact-origin host boundary
// first: with a declared acknowledgment handler no challenge runs until the host bound THIS origin.
// `fence` is the unlocked status path's way to prove only while the route is still live (current generation, not
// releasing or stopped). It runs AFTER the acknowledgment and holds the reservation lock across the recheck and the
// whole proof (see `whileEligible`): every cancelling mutation (release, stop, suspend, hand-back, allow) takes that same
// exclusive lock, so none can commit between the recheck and the start of the challenge. The acknowledgment itself is
// held outside the lock, so a slow host callback never blocks a cancellation. Callers that already hold the reservation
// lock pass no fence.
const verifyRecord=async(record,fence)=>{
 const ticket=++proofTickets;
 if(!await acknowledgePinnedOrigin(record))return rememberProof(record,unprovenResult(),ticket);
 const prove=async()=>{
  const started=Date.now(),checked=await runVerifier({origin:record.origin??record.intent.origin,target:record.target,verifyCmd:null}),observed=Date.parse(checked.checkedAt);
  if(!Number.isFinite(observed)||observed<started||observed>Date.now()||Date.now()>started+5000)return rememberProof(record,{...checked,status:'unverified',observedAt:null,subject:null},ticket);
  return rememberProof(record,await boundProof(record,{...checked,validUntil:new Date(observed+15000).toISOString()}),ticket);
 };
 if(!fence)return prove();
 return await fence(prove)??rememberProof(record,unprovenResult(),ticket);
};
// A watch observes; it does not prove. Under a declared `acknowledgeOrigin` every proof needs the host to bind its exact
// origin and attempt inside a call the host itself opened, so only an explicit start, check or adoption may prove. A poll
// that proved on its own would ask outside every host call (refused, and reported as a failure) or take the attempt
// of an explicit check that overlaps it. What the watch reports instead is the latest proof this process obtained for this
// exact home, route and generation, while that proof's own validity window lasts; after it, the route reads unverified until an
// explicit check renews it. Held only when a handler is declared, never read as authority.
// Every proof attempt takes a ticket when it starts. An attempt that ends (verified or not, by refusal, failure or an
// ended route) replaces what is held for its key unless a later-started attempt already has: the newest start wins.
const lastProofs=new Map();
const statusPatience=durableStatusPatience();
let proofTickets=0;
const proofKey=record=>{const runtime=scopedRuntime.getStore();return typeof runtime?.acknowledgeOrigin==='function'?JSON.stringify([runtime.home,record.routeId,record.generation]):null;};
function rememberProof(record,proof,ticket){
 const key=proofKey(record);if(!key)return proof;
 const now=Date.now();
 for(const[held,value]of lastProofs)if(!(value.until>now))lastProofs.delete(held);
 if(lastProofs.get(key)?.ticket>ticket)return proof;
 const verified=proof.status==='verified';
 lastProofs.set(key,{ticket,proof:verified?proof:null,until:verified?Date.parse(proof.validUntil):now+60_000});
 return proof;
}
function observedProof(record){
 const proof=lastProofs.get(proofKey(record)??'')?.proof;
 const origin=record.origin??record.intent.origin;
 if(proof&&Date.parse(proof.validUntil)>Date.now()&&(!proof.subject||(proof.subject.origin===origin&&proof.subject.target===record.target&&proof.subject.handleGeneration===record.generation)))return proof;
 return unprovenResult();
}
// Ending a route forgets that home's proof for it (one generation when the call names one), never another home's.
const forgetProofs=(routeId,generation)=>{
 const home=scopedRuntime.getStore()?.home;if(typeof home!=='string')return;
 for(const key of [...lastProofs.keys()]){const[heldHome,heldRoute,heldGeneration]=JSON.parse(key);if(heldHome===home&&heldRoute===routeId&&(generation===undefined||heldGeneration===generation))lastProofs.delete(key);}
};
async function currentConsent(record){
  const runtime=scopedRuntime.getStore();if(!runtime?.embeddingServices||!record.reviewQuery)return null;
  const adapter=runtime.adapters.find(item=>item.id===record.adapterId);if(!adapter)throw refuse('provider_unavailable','The recorded adapter is unavailable');
  const facts=await adapter.runtimeFacts(durableContext(runtime.home,record.owner),{schemaVersion:1,adapterId:adapter.id,resourceKey:record.providerResource,generation:record.generation,identity:null,origin:record.origin??record.intent?.origin,readback:{kind:'durable',target:record.target}});
  return currentRouteReview(record.reviewQuery,adapter,runtime,{runtimeFacts:facts});
}
async function consentCurrent(record){
  const current=await currentConsent(record);if(!current){if(scopedRuntime.getStore()?.embeddingServices){record.consentChange={reason:'legacy-consent-scope-unknown',nextAction:instructionAction('close-legacy-route','Close and review this legacy route','Close this retained handle, then request a fresh exact catalog and approval before starting again.')};return false;}return true;}
  if(current.review.consentFactsDigest!==record.consentReview?.consentFactsDigest){
    const change={oldDigest:record.consentReview?.consentFactsDigest??'',newDigest:current.review.consentFactsDigest,nextAction:reviewAction(),reason:'consent-changed'};
    const runtime=scopedRuntime.getStore();
    const withdraw=async dir=>{const fresh=await load(dir,record.routeId);if(!fresh||fresh.generation!==record.generation||['releasing','handing-back','suspending','suspended'].includes(fresh.state))return;Object.assign(record,{state:'unverified',consentChange:change,pendingFacts:current.facts});await save(dir,record);};
    if(heldReservation.getStore())await withdraw(heldReservation.getStore());else await reserved(runtime.home,withdraw);
    return false;
  }
  return !record.consentChange;
}
async function authorizeRecord(record,request,adapter,grant){
  const runtime=scopedRuntime.getStore();if(!runtime?.embeddingServices)return record;
  if(ownershipFor(adapter.definition)!=='gozar-owned')throw refuse('candidate_stale','The durable plan no longer matches its reviewed ownership');
  const denied=capabilityPrerequisites(adapter.definition,runtime.hostCapabilities??{}).find(p=>p.state!=='present');if(denied)throw refuse(denied.state==='denied'?'host_policy_denied':'unsupported','The host has not authorized a required capability');
  const current=await currentRouteReview(request,adapter,runtime);
  if(request.approval?.kind!=='route'||request.approval.consentFactsDigest!==current.review.consentFactsDigest||grant.consentFactsDigest!==current.review.consentFactsDigest)throw refuse('consent_mismatch','Route consent changed before provider effects');
  await runtime.embeddingServices.registerConfigurationUse({home:request.home,owner:request.owner,providerId:adapter.id,revision:current.configuration.revision,handle:{kind:'durable',id:record.routeId,generation:1}});
  const {approval,...query}=request;
  return {...record,operationId:request.operationId??null,reviewQuery:query,consentReview:current.review,configurationRevision:current.configuration.revision};
}

function reviewBinding(record,current,handle){
 if(current.review.canonicalInput.typedDisclosures.ownership!==record.ownership)throw refuse('consent_mismatch','The provider no longer offers the recorded ownership');
 const review=consentReview({scope:{...current.review.canonicalInput.scope,reviewHandle:handle.id,handleGeneration:handle.generation},typedDisclosures:current.review.canonicalInput.typedDisclosures,facts:current.review.canonicalInput.facts});
 return {review,binding:{...consentBinding(record.reviewQuery,record.reviewQuery.home,`runtime-review:${review.consentFactsDigest}`,review.consentFactsDigest),handle,subject:record.verification?.subject??null}};
}
const reviewAction=()=>instructionAction('review-route-consent','Review changed route consent','Call reviewRouteConsent for this handle and show its current snapshot before approval.');
// A confirmed pause has no receipt. Its exact intent still identifies the
// approved slot. Reviewing it must neither claim a rule nor clear a stop.
async function reviewableConsent(record) {
  const current = await currentConsent(record);
  if (!current || !(record.receipt || (record.state === 'suspended' && record.intent && !record.cleanupDebt)))
    throw refuse('unsupported', 'This route has no current consent authority');
  return current;
}
export async function reviewDurableConsent({home,handle}){
 return reserved(home,async dir=>{
  const record=await load(dir,handle.id);if(!record||record.generation!==handle.generation)throw refuse('route_conflict','This route handle is stale');
  const current=await reviewableConsent(record);
  if (record.state !== 'suspended') record.state = 'unverified';
  record.consentChange??={reason:'review-requested',nextAction:reviewAction(),oldDigest:record.consentReview.consentFactsDigest,newDigest:current.review.consentFactsDigest};await save(dir,record);
  const {review,binding}=reviewBinding(record,current,handle);
  const issued=await issueConsentToken({home,binding,grant:{adapterId:record.adapterId,planDigest:canonicalDigest(binding),observedResource:record.providerResource}});
  return {...consentSnapshot(review),subject:record.verification?.subject??null,approvalToken:issued.token,expiresAt:issued.expiresAt};
 });
}
export async function approveDurableConsent({home,handle,approvalToken,consentFactsDigest}){
 return reserved(home,async dir=>{
  let record=await load(dir,handle.id);if(!record||record.generation!==handle.generation)throw refuse('route_conflict','This route handle is stale');
  const current=await reviewableConsent(record);
  const {review,binding}=reviewBinding(record,current,handle);
  if(consentFactsDigest!==review.consentFactsDigest)throw refuse('consent_mismatch','Runtime consent changed; request a new review');
  await redeemConsentToken({home,token:approvalToken,binding,providerId:record.adapterId});
  if (record.state === 'suspended') {
    // Configuration is held again by ensureRoute, after checking consent
    // again and before the provider write. Only that call can publish.
    record = { ...record, consentReview: current.review, configurationRevision: current.configuration.revision };
    delete record.consentChange;
    await save(dir, record);
    return view({ ...record, verification: null });
  }
  const runtime=scopedRuntime.getStore(),entry=durableEntry(await durableAdapters({adapters:runtime.adapters}),record.adapterId);
  const previousRegistry=record.consentReview.canonicalInput.scope.registryId,use={home,owner:record.owner,providerId:record.adapterId,handle:{kind:'durable',id:record.routeId,generation:1}};
  await runtime.embeddingServices.registerConfigurationUse({...use,revision:current.configuration.revision});
  record={...record,consentReview:current.review,configurationRevision:current.configuration.revision,state:'unverified'};delete record.consentChange;await save(dir,record);
  if(previousRegistry!==runtime.registryId)await releaseRecordedConfigurationUse({...use,registryId:previousRegistry},runtime);
  const observed=await lookFor(record,entry.facet,durableContext(home,record.owner));
  const checked=await reconcile(record,entry.facet,observed);
  if(checked.state!=='usable'){record.state='unverified';record.consentChange={reason:'fresh-proof-failed',nextAction:reviewAction()};await save(dir,record);throw refuse('verification_failed','The existing route did not pass fresh proof');}
  const published=await publish(dir,record,checked.verification);return view(published.record,{verification:published.verification});
 });
}

function routeIdValue(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value)) throw refuse('invalid_input', 'Route ID must be 1..63 lowercase letters, digits or hyphens');
  return value;
}
export function loopbackTarget(value) {
  const match = typeof value === 'string' && /^127\.0\.0\.1:([0-9]{1,5})$/.exec(value);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) throw refuse('invalid_input', 'Durable route target must be 127.0.0.1:PORT');
  return value;
}
const targetPort = target => Number(target.slice(target.lastIndexOf(':') + 1));

// The consent copy a host shows before it passes a durable approval tuple.
export function durableConsentText({ routeId, origin, owner, home = defaultHome() }) {
  return `Route ${routeId} stays reachable at ${origin ?? 'its new address'} whether or not ${owner} is running, ` +
    `until you stop it with \`${statusCommand('stop', routeId, home)}\`.`;
}

// The loaded adapters that have a durable facet describing a stable address. `deps.adapters` replaces loadAdapters().
async function adaptersOf(deps) { return deps?.adapters ?? loadAdapters(); }
export async function durableAdapters(deps) {
  return (await adaptersOf(deps)).filter(adapter => adapter.durable && durableCapability(adapter.durable.definition));
}
// `asFacts`: the catalog asked for facts about an adapter with no durable recipe (the contract's
// `unsupported`); otherwise a route call named an adapter that cannot keep a stable origin.
function durableEntry(adapters, adapterId, asFacts = false) {
  const adapter = adapters.find(item => item.id === adapterId && item.durable);
  const capability = adapter ? durableCapability(adapter.durable.definition) : null;
  if (!capability && asFacts) throw refuse('provider_unsupported', 'This adapter has no durable recipe');
  if (!capability) throw refuse('adapter_not_durable', 'Selected adapter cannot keep a stable origin');
  return { adapterId, adapter, facet: adapter.durable, capability };
}
const durableContext = (home,owner) => {
  const runtime=scopedRuntime.getStore();
  return {home,owner:owner??runtime?.owner,platform:runtime?.platform??process.platform,now:()=>Date.now(),...(runtime?.readContext??{}),
    ...(runtime?.dispatchEffect?{dispatchEffect:runtime.dispatchEffect}:{}),
    ...(runtime?.embeddingServices?{providerConfiguration:providerId=>runtime.embeddingServices.resolveConfiguration({home,owner:owner??runtime.owner,providerId})}:{})};
};
const providerConflict = facet => Object.assign(new Error('Another program keeps changing the provider config: retry later'),
  { code: 'provider_conflict', provider: facet.family ?? null, nextAction: 'retry later' });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// One observation per provider store (adapters that share a providerResource share a store). An entry is what the
// selection and the plan facts read: the adapter, its facet and the snapshot.
export const observeDurableStores = (adapters, home, options) => observeStores(adapters, durableContext(home), options);
async function observeStores(adapters, ctx, { tolerant = false } = {}) {
  const stores = new Map(), entries = [], errors = [];
  for (const adapter of adapters) {
    const key = durableCapability(adapter.durable.definition).providerResource;
    if (!stores.has(key)) stores.set(key, adapter.durable.observe(ctx).then(observed => ({ observed }), error => ({ error })));
    const { observed, error } = await stores.get(key);
    if (error) { errors.push(error); if (!tolerant) throw error; continue; }
    entries.push({ adapterId: adapter.id, adapter, durable: adapter.durable, ...observed });
  }
  return { entries, errors };
}

// --- Plan facts: what a consent token is a receipt for ---
// One function computes them, for the issuer (the catalog, through durablePlanFacts) and for the
// redeemer (ensureRoute and adoptRoute under the reservation lock), so the two cannot disagree.
//
// planDigest covers the adapter's durable recipe, the target and the origin the route would
// publish. observedResource covers the node's DNS name and the state of the ONE candidate
// listener: its port and what the config holds there. An edit to any other port changes neither.

// The slot a first allocation takes: with an origin, only the slot that serves that origin (it must be permitted,
// free and unreserved); without one, the first such slot in the facet's order.
function allocatableSlot(facet, capability, observed, table, { routeId, origin, target }) {
  // An adopt-only slot is for taking over an existing rule; Gozar never writes a new one there.
  const slots = facet.slots(observed.snapshot, { target }).filter(item => !item.adoptOnly);
  const free = item => item.permitted && !facet.occupied(observed.snapshot, item.slot) && !facet.foreign(observed.snapshot, item.slot) &&
    !heldBy(table, { routeId, resource: capability.providerResource, port: item.slot });
  if (origin === null) return { slot: slots.find(free)?.slot };
  const match = slots.find(item => item.origin === origin);
  return match === undefined ? { mismatch: true } : { slot: free(match) ? match.slot : undefined };
}
// The slot the facts are about. With an origin it is the slot that serves it, whatever holds it
// (an adoption observes the rule that is there); without one it is the first allocation.
function candidateOf(facet, capability, observed, table, { routeId, origin, target }) {
  if (origin === null) return allocatableSlot(facet, capability, observed, table, { routeId, origin, target }).slot;
  return facet.slots(observed.snapshot, { target }).find(item => item.origin === origin)?.slot;
}
const originAt = (facet, observed, slot, target) => facet.slots(observed.snapshot, { target }).find(item => item.slot === slot).origin;
const planDigestOf = (adapterId, capability, target, origin) =>
  'sha256:' + canonicalDigest({ adapterId, providerResource: capability.providerResource, recipe: capability.recipe, target, origin });
// Pure given one observation. `table` is the reservation table (empty for a read-only view of an
// adoption, which never allocates). The digest preimage keys (`dnsName`, `port`) are frozen: they match what
// earlier builds computed, so a stored planDigest still compares equal. Core treats them as identity and slot.
export function planFactsFromObservation(observed, { adapterId, facet, capability, target, origin, table = [], routeId }) {
  const slot = candidateOf(facet, capability, observed, table, { routeId, origin, target });
  const wouldPublish = slot === undefined ? null : originAt(facet, observed, slot, target);
  const candidate = slot === undefined ? null : { port: slot, rule: facet.read(observed.snapshot, slot), occupied: facet.occupied(observed.snapshot, slot) };
  return { planDigest: planDigestOf(adapterId, capability, target, wouldPublish),
    observedResource: 'sha256:' + canonicalDigest({ provider: capability.providerResource, dnsName: observed.identity, candidate }),
    origin: wouldPublish, port: slot };
}
async function observedReservations(home) {
  let canonical;
  try { canonical = await canonicalHome(home, false); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const dir = routeDirectory(canonical);
  try { await trustedDirectory(dir); await privateDirectory(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return reservationTable(canonical, dir);
}
// Read-only. Throws provider_unsupported (the generic `unsupported`) when the adapter has no durable recipe.
export async function durablePlanFacts({ home = defaultHome(), adapterId, target, origin = null, adapters }) {
  target = loopbackTarget(target);
  if (origin !== null && typeof origin !== 'string') throw refuse('invalid_input', 'origin must be a string or null');
  const { facet, capability } = durableEntry(await adaptersOf({ adapters }), adapterId, true);
  const observed = await facet.observe(durableContext(home));
  const facts = planFactsFromObservation(observed, { adapterId, facet, capability, target, origin, table: await observedReservations(home) });
  return { planDigest: facts.planDigest, observedResource: facts.observedResource, origin: facts.origin,
    creatableOrigin: origin === null || facet.slots(observed.snapshot, { target }).some(item => !item.adoptOnly && item.permitted && item.origin === origin) };
}
// Read-only: the adapter a durable record pins for this route ID, or null. No lock, no provider call.
// The catalog ranks the pin first, so a later preference change never moves a route.
export async function durablePin({ home = defaultHome(), routeId }) {
  routeIdValue(routeId);
  let canonical;
  try { canonical = await canonicalHome(home, false); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const dir = routeDirectory(canonical);
  try { await trustedDirectory(dir); await privateDirectory(dir); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return (await load(dir, routeId))?.adapterId ?? null;
}
// Opaque reference for one existing provider route; adopt checks it when the caller passes one.
export const migrationRefOf = ({ origin, target, observedResource }) => 'mig_' + canonicalDigest({ origin, target, observedResource }).slice(0, 40);

// --- Records, tombstones and the home-wide reservation lock ---

export async function routesDirectory(home, create) {
  const canonical = await canonicalHome(home, create);
  const dir = routeDirectory(canonical);
  let existed = true;
  try { await trustedDirectory(dir, false); } catch (error) { if (error.code !== 'ENOENT' || !create) throw error; existed = false; }
  if (!existed) { await trustedDirectory(dir, true); await syncDirectory(canonical); }
  await privateDirectory(dir);
  return dir;
}
const recordPath = (dir, routeId) => join(dir, hash(routeId) + '.json');
const tombstonePath = (dir, routeId) => join(dir, hash(routeId) + '.stopped');
function checkRecord(record, routeId) {
  if (record.schemaVersion !== 1 || (routeId !== undefined && record.routeId !== routeId) || record.ownership !== 'gozar-owned' ||
      !Number.isSafeInteger(record.generation)) throw new Error('Invalid durable route record');
  return record;
}
async function load(dir, routeId) {
  try { return checkRecord(await readRecord(recordPath(dir, routeId)), routeId); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const save = (dir, record) => atomicWrite(recordPath(dir, record.routeId), record);

// An adopted route can predate operation IDs. Give the forwarder a stable
// reference before it gives up its old generation. A crash between the two
// saves leaves that handle valid and the same reference available on retry.
export async function bindResumeOperation({ home, owner, providerId, handle }) {
  return reserved(home, async dir => {
    const record = await load(dir, handle.id);
    if (!record || record.generation !== handle.generation || record.owner !== owner || record.adapterId !== providerId)
      throw refuse('route_conflict', 'The lasting address now belongs to a different route');
    if (record.operationId) return record.operationId;
    const operationId = randomUUID();
    await save(dir, { ...record, operationId });
    return operationId;
  });
}
export async function syncDirectory(dir) { const fd = await open(dir, 'r'); try { await fd.sync(); } finally { await fd.close(); } }
export async function removeFile(path) { try { await unlink(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
// Under the reservation lock, retire the generation before unlinking its only record.
// Hand-back, dismissal and a failed start retire a number without certifying removal.
const retiredPath = (dir, routeId) => join(dir, hash(routeId) + '.generation');
async function retired(dir, routeId) {
  try {
    const value = await readRecord(retiredPath(dir, routeId));
    if (value?.routeId !== routeId || !Number.isSafeInteger(value.generation) || value.generation < 1 ||
        typeof value.owner !== 'string' || typeof value.confirmed !== 'boolean' ||
        (value.confirmedGeneration !== undefined && (value.confirmed || !Number.isSafeInteger(value.confirmedGeneration) ||
          value.confirmedGeneration < 1 || value.confirmedGeneration >= value.generation))) throw new Error('Invalid retired route generation');
    return value;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const confirmedGeneration = last => last?.confirmed ? last.generation : last?.confirmedGeneration;
async function nextGeneration(dir, routeId, current = 0) {
  const previous = Math.max(current, (await retired(dir, routeId))?.generation ?? 0);
  // Old homes could discard every trace of a closed handle except the permanent lock directory.
  // Leave the low numbers to those handles, including ones that had no operation journal.
  const tracked = (await readdir(join(dir, '.locks'))).includes('generations');
  const next = Math.max(previous, tracked ? 0 : 2 ** 40) + 1;
  if (!Number.isSafeInteger(next)) throw new Error('No more durable route generations');
  return next;
}
async function drop(dir, { routeId, generation, owner }, confirmed = false) {
  const high = Math.max(generation, (await retired(dir, routeId))?.generation ?? 0);
  // A restored older record can be removed without certifying the higher generation.
  await atomicWrite(retiredPath(dir, routeId), { routeId, generation: high, owner, confirmed: confirmed && high === generation,
    ...(confirmed && high !== generation ? { confirmedGeneration: generation } : {}) });
  await unlinkRecord(dir, routeId);
}
async function unlinkRecord(dir, routeId) {
  await removeFile(recordPath(dir, routeId));
  await syncDirectory(dir);
}
// Why this route may not open without a new approval: 'user' (a stop here), 'ended-outside' (somebody ended or changed the
// address with the provider's own tools), or null. Both are the same file, written before anything else.
async function stopReason(dir, routeId) {
  try { return (await readRecord(tombstonePath(dir, routeId))).reason ?? 'user'; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const stopped = async (dir, routeId) => await stopReason(dir, routeId) !== null;
const ineligibleStates = ['releasing', 'handing-back', 'suspending', 'suspended'];
// A status call runs unlocked: the route is still this generation, not ending and not stopped by the user.
async function statusEligible(dir, record) {
  const fresh = await load(dir, record.routeId);
  return !!fresh && fresh.generation === record.generation && !ineligibleStates.includes(fresh.state) && !await stopped(dir, record.routeId);
}
// Run `action` only if the route is still live, holding the reservation lock from the recheck through the action's first
// effect (a challenge, a provider write). A cancel waits for the lock, so it commits before the recheck, which then
// refuses (resolves null), or after the action. A busy lock also resolves null: nothing proves or writes without the fence.
async function whileEligible(home, record, action) {
  const run = async dir => await statusEligible(dir, record) ? action() : null;
  try { const held = heldReservation.getStore(); return held ? await run(held) : await reserved(home, run); }
  catch (error) { if (error.code === 'busy') return null; throw error; }
}
async function refuseStopped(dir, routeId) {
  const reason = await stopReason(dir, routeId);
  if (reason) throw reason === 'ended-outside' ? endedRefusal(routeId, dirname(dir)) : refuse('stopped_by_user', 'The user stopped this route');
}
// A missing record can still have a user-stop tombstone after completed removal.
export async function isUserStopped({ home = defaultHome(), routeId }) {
  routeIdValue(routeId);
  let dir;
  try { dir = await routesDirectory(home, false); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  return stopped(dir, routeId);
}
async function clearStop(dir, routeId) { if (await removeFile(tombstonePath(dir, routeId))) await syncDirectory(dir); }
async function allRecords(dir) {
  let names;
  try { names = await readdir(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const records = [];
  for (const name of names.sort()) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const record = checkRecord(await readRecord(join(dir, name)));
    if (name !== hash(record.routeId) + '.json') throw new Error('Invalid durable route record');
    records.push(record);
  }
  return records;
}

// One home-wide reservation lock serializes sessions, ensure, adopt and release. Acquisition
// blocks for a bounded time, so a release that arrives during a create runs after it.
async function reserved(home, action) {
  const dir = await routesDirectory(home, true);
  const locks = join(dir, '.locks');
  // A fresh catalog can already have written consent. Anything else beside a new lock directory may be copied route history.
  const fresh = await mkdir(locks, { recursive: true, mode: 0o700 });
  await trustedDirectory(locks);
  await privateDirectory(locks);
  if (fresh && (await readdir(dir)).every(name => name === '.locks' || name === 'consent'))
    await atomicWrite(join(locks, 'generations'), 1);
  return withExclusiveLock(join(locks, 'reservation'), () => heldReservation.run(dir,()=>action(dir)), { waitSeconds: reservationWaitSeconds })
    .catch(error => { throw error.code === 'busy' ? refuse('busy', 'Another Gozar route operation held the reservation lock for 30 s; retry') : error; });
}

// The reservation table: every listener target and provider port claimed in this home, by a
// durable record (in any state) or by a live session. Read under the reservation lock.
async function reservationTable(home, dir) {
  const entries = [];
  for (const record of await allRecords(dir)) {
    const pin = record.receipt ?? record.intent;
    entries.push({ owner: { routeId: record.routeId }, listener: record.target,
      provider: pin ? { resource: record.providerResource ?? null, ports: [pin.port] } : null });
  }
  let names = [];
  try { names = await readdir(home); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const name of names) {
    const match = /^port-([0-9]+)$/.exec(name);
    if (!match) continue;
    const session = join(home, name);
    const json = async file => { try { return JSON.parse(await readFile(join(session, file), 'utf8')); } catch { return null; } };
    const reservation = await json('reservation.json');
    const live = async value => Boolean(value?.startIdentity && await processIdentity(value.pid) === value.startIdentity);
    const journal = await json('session.json');
    if (!(await live(reservation) || await live(await json('launch.json')) || await live(await json('control.json')) ||
        Object.keys(journal?.owned ?? {}).length)) continue;
    entries.push({ owner: { sessionPort: Number(match[1]) }, listener: `127.0.0.1:${match[1]}`,
      provider: reservation?.providerResource ? { resource: reservation.providerResource, ports: reservation.providerPorts ?? [] } : null });
  }
  return entries;
}
function heldBy(table, { routeId, listener, resource, port }) {
  return table.find(entry => !(routeId !== undefined && entry.owner.routeId === routeId) && (
    (listener !== undefined && entry.listener === listener) ||
    (port !== undefined && entry.provider?.resource === resource && entry.provider.ports.includes(port))));
}
const reservedError = () => refuse('reserved', 'Another session or route already holds this listener or provider port');

// Session reservation for `gozar expose`: refused if a durable route holds the listener or the
// provider port; otherwise recorded with the caller's process identity. A home that cannot hold
// durable state (an unsafe path) has no durable routes, so the session path stays as it was.
export async function reserveSession({ home = defaultHome(), port, providerResource = null, providerPorts = [] }) {
  try { await routesDirectory(home, true); }
  catch (error) { if (error.code === 'unsafe_state_path') return { reserved: false }; throw error; }
  return reserved(home, async dir => {
    const canonical = await canonicalHome(home, true);
    const table = await reservationTable(canonical, dir);
    const listener = `127.0.0.1:${port}`;
    // A session may take any one of its provider ports, so it is refused only when a durable route holds the listener or every one of them.
    const durable = table.filter(entry => entry.owner.routeId);
    const heldPort = port => providerResource && durable.some(entry => entry.provider?.resource === providerResource && entry.provider.ports.includes(port));
    if (durable.some(entry => entry.listener === listener) || (providerPorts.length && providerPorts.every(heldPort))) throw reservedError();
    await atomicWrite(join(canonical, `port-${port}`, 'reservation.json'),
      { pid: process.pid, startIdentity: await processIdentity(process.pid), providerResource, providerPorts });
    return { reserved: true };
  });
}
/** Once a session has settled on one provider port, its reservation names only that port (it reserved every candidate to start). */
export async function narrowSessionReservation({ home, port, providerPorts }) {
  const file = join(await canonicalHome(home, false), `port-${port}`, 'reservation.json');
  const current = JSON.parse(await readFile(file, 'utf8'));
  await atomicWrite(file, { ...current, providerPorts });
}
// Read-only, for service routes: the route ID of a durable record published at origin, if any.
// home must already be canonical.
export async function durableRouteAt(home, origin, deps) {
  const dir = routeDirectory(home);
  try { await trustedDirectory(dir); await privateDirectory(dir); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return (await allRecords(dir)).find(record => (record.origin ?? record.intent?.origin) === origin)?.routeId ?? null;
}
// Read-only: does a durable record hold this listener? Never creates state.
export async function durableListenerHeld({ home = defaultHome(), port }) {
  let records;
  try { records = await allRecords(await routesDirectory(home, false)); }
  catch (error) { if (['ENOENT', 'unsafe_state_path'].includes(error.code)) return false; throw error; }
  return records.some(record => record.target === `127.0.0.1:${port}`);
}

// Read-only: which Gozar route or live session in this home holds each of these provider ports. A port that no
// Gozar route holds is absent from the answer: whatever holds it is not ours. Never creates state.
export async function portHolders({ home = defaultHome(), providerResource, ports, exceptSessionPort }, deps) {
  let dir, canonical;
  try { dir = await routesDirectory(home, false); canonical = await canonicalHome(home, false); }
  catch (error) { if (['ENOENT', 'unsafe_state_path'].includes(error.code)) return []; throw error; }
  // The asking session's own reservation is not a holder of its own ports.
  const table = (await reservationTable(canonical, dir)).filter(entry => exceptSessionPort === undefined || entry.owner.sessionPort !== exceptSessionPort);
  return ports.flatMap(port => { const entry = heldBy(table, { resource: providerResource, port }); return entry ? [{ port, ...entry.owner }] : []; });
}

// --- Verification and reconciliation ---

// Derive current state from the record plus a fresh observation. Never trusts saved readiness.
// While nothing is published, the pinned intent origin is what verification checks.
// The record's `dnsName` and `port` fields are the provider identity and slot (names kept for stored records).
// `own` is what a route has in its slot. A facet without it gives a route its whole slot. The same for the other two:
// without `sameEntry` only the exact rule is ours, without `placeable` a rule needs an empty slot.
const ownAt = (facet, snapshot, slot, identity) => (facet.own ?? facet.read)(snapshot, slot, identity);
const sameEntry = (facet, current, rule) => (facet.sameEntry ?? isDeepStrictEqual)(current, rule);
const placeable = (facet, snapshot, slot, rule) => facet.placeable ? facet.placeable(snapshot, slot, rule) : !facet.occupied(snapshot, slot) && !facet.foreign(snapshot, slot);
// A write-ahead intent taken on an empty slot attributes this exact rule, and nothing less: with another switch it may be somebody
// else's. Provider-side foreign ownership (for example a foreground Serve rule) still wins.
function matchesEmptyIntent(record, facet, observed, current) {
  const pin = record.receipt ?? record.intent;
  return record.intent?.slotWasEmpty === true && !facet.foreign(observed.snapshot, record.intent.port, pin.dnsName) &&
    isDeepStrictEqual(current, record.intent.rule);
}

// --- Who closed the address? Every entrance asks here ---
//
// In these states our rule may stand: from the note that it is going to be written until it was seen gone. `address_changed` too: the
// computer has another name now, and our rule may stand under the old one. In the other states it does not stand: `suspended` was seen
// gone, `lost` was seen gone or never written, and `handing-back` belongs to its next owner.
const mayStandStates = ['creating', 'usable', 'unverified', 'uncertain', 'suspending', 'releasing', 'address_changed'];
const mayStand = record => mayStandStates.includes(record.state);
// Our rule may stand, a look succeeded, and the rule is not there: then somebody outside ended or changed the address. After a kill
// between a write of ours and its note it may have been us. Nobody can tell, so that counts as outside too and costs one new
// approval. Only the exact rule or a receipt proves that an entry is ours. A private address that is gone was ended by nobody.
// The look is at the name that the rule was written under, whatever the computer's name is now.
function endedOutside(record, facet, observed) {
  const pin = record.receipt ?? record.intent;
  if (!pin || !mayStand(record)) return false;
  const current = ownAt(facet, observed.snapshot, pin.port, pin.dnsName);
  if (isDeepStrictEqual(current, pin.rule)) return false;
  if (current !== null && sameEntry(facet, current, pin.rule)) return Boolean(record.receipt);
  return facet.isPublic?.(pin.rule) === true;
}
// Under another name the address can't come back, whoever closed it. A start and a pause say that. The removal tells who closed it.
const renamed = (record, observed) => (record.receipt ?? record.intent)?.dnsName !== observed.identity;

// --- Whose rules did this look read? ---
// A provider can keep the rules of each signed-in account apart and serve only those of the current one. Then a
// look while another account is signed in says nothing about our rule: it is served again when its own account is back. So it is not
// called closed, nothing is written, and the record stays. An account that the provider no longer has can't come back: then the rules
// that the look found count. When nobody can say which account it is, our exact rule counts and a missing one proves nothing.
// A record from before the account was noted has only the name of the computer. When that is another one now and our rule is not there, the
// computer was renamed or another account is signed in. While the provider has another account, that one may have our rule.
async function elsewhere(record, facet, ctx, observed) {
  const pin = record.receipt ?? record.intent;
  if (!pin || (pin.account ? pin.account === observed.account : !renamed(record, observed))) return false;
  const stands = isDeepStrictEqual(ownAt(facet, observed.snapshot, pin.port, pin.dnsName), pin.rule);
  if (!pin.account) return !stands && await facet.hasOtherAccount?.(ctx, { account: observed.account ?? null }) === true;
  if (!observed.account) return !stands;
  return await facet.hasAccount?.(ctx, pin.account) !== false;
}
const otherAccountRefusal = () => refuse('provider_unavailable', `The service that carries this address is signed in to another account. Nothing was changed. Switch back to the account that the address was made with. ${OTHER_ACCOUNT_LAST_RESORT}`,
  { reason: 'other-account' });
async function lookFor(record, facet, ctx) {
  const observed = await facet.observe(ctx);
  if (await elsewhere(record, facet, ctx, observed)) throw otherAccountRefusal();
  return observed;
}
const inAccount = (pin, observed) => pin && observed.account ? { ...pin, account: observed.account } : pin;
// A record from before this was noted: the account in which its exact rule was just read is its account.
function accountNoted(record, facet, observed) {
  const pin = record.receipt;
  if (!pin || pin.account || !observed.account || renamed(record, observed) || !isDeepStrictEqual(ownAt(facet, observed.snapshot, pin.port), pin.rule)) return record;
  return { ...record, intent: inAccount(record.intent, observed), receipt: inAccount(pin, observed) };
}
// A look can note it too: an app may only ever ask for the status of a route that stands. Without the note this look is as good as before.
async function noteAccount(home, record, facet, observed) {
  if (accountNoted(record, facet, observed) === record) return record;
  const note = async dir => {
    const fresh = await load(dir, record.routeId);
    if (!fresh || fresh.generation !== record.generation || !isDeepStrictEqual(fresh.receipt, record.receipt)) return record;
    await save(dir, accountNoted(fresh, facet, observed));
    return accountNoted(record, facet, observed);
  };
  try { const held = heldReservation.getStore(); return held ? await note(held) : await reserved(home, note); }
  catch { return record; }
}

// An entry like ours stands although our record says that ours is gone. It is not ours, and the address is not closed.
function standsForeign(record, facet, observed) {
  const pin = record.receipt ?? record.intent;
  if (!['suspended', 'lost'].includes(record.state) || !pin || observed.identity !== pin.dnsName) return false;
  const current = ownAt(facet, observed.snapshot, pin.port);
  return current !== null && sameEntry(facet, current, pin.rule);
}
// The stop is written first, then our own entry goes, and the record stays paused: origin, slot and approval are kept for the
// person's next yes. A stop by the user is never replaced by this weaker reason.
async function noteEnded(dir, routeId) {
  if (!await stopped(dir, routeId))
    await atomicWrite(tombstonePath(dir, routeId), { schemaVersion: 1, routeId, stoppedAt: new Date().toISOString(), reason: 'ended-outside' });
}
async function endRoute(dir, record, adapters, ctx) {
  await noteEnded(dir, record.routeId);
  if (mayStand(record)) await removeListener(dir, record, adapters, ctx, { suspend: true, ended: true });
  return load(dir, record.routeId);
}
const endedRefusal = (routeId, home) => refuse('stopped_by_user', 'Somebody ended or changed this address outside Gozar. Show durable consent again, then pass reconsent: true with a fresh approval for the same address, or run `' + statusCommand('allow', routeId, home) + '`',
  { reason: 'ended-outside' });
const dismissRefusal = () => refuse('stopped_by_user', 'Somebody changed this address outside Gozar, and its rule stays where it is. End the approval that your app saved, then dismiss again with keepIfEnded: false',
  { reason: 'ended-outside' });

// `uncertain`, and a pause that could not be confirmed, end by a fresh look, never by themselves:
//   - exactly the receipted rule stands: the route goes on, and nothing was written;
//   - nothing stands, and only the outcome of our own removal was unknown: the pause can be finished;
//   - nothing stands any more where another rule was, and the route is not public: it can be restored;
//   - anything else stays as it is.
async function settled(dir, record, facet, observed) {
  if (!record.receipt || !(record.state === 'uncertain' || (record.state === 'suspending' && record.cleanupDebt))) return record;
  const { dnsName, port, rule } = record.receipt;
  const current = observed.identity === dnsName ? ownAt(facet, observed.snapshot, port) : undefined;
  if (isDeepStrictEqual(current, rule)) {
    record = { ...record, state: 'unverified', cleanupDebt: null };
    await save(dir, record);
    return record;
  }
  if (current === null && record.cleanupDebt?.reason === 'pause-outcome-unconfirmed') return record;
  if (current === null && facet.isPublic?.(rule) === false) return { ...record, state: 'unverified', cleanupDebt: null };
  throw refuse('uncertain', record.state === 'suspending'
    ? 'The last pause could not be confirmed. Retry the pause or remove the route before resuming.' : 'Route is uncertain; release or adopt it first');
}

async function reconcile(record, facet, observed, { verify = true, fence, observe = false } = {}) {
  if (['releasing', 'handing-back', 'address_changed'].includes(record.state)) return { state: record.state };
  const pin = record.receipt ?? record.intent;
  if (observed.identity !== pin.dnsName) return { state: 'address_changed' };
  if (['suspended', 'lost'].includes(record.state))
    return standsForeign(record, facet, observed) ? { state: 'uncertain', cleanupDebt: { reason: 'unattributed-rule', port: pin.port } } : { state: record.state };
  const current = ownAt(facet, observed.snapshot, pin.port);
  // An exact intent match is a recoverable create; publication still requires a receipt and verification.
  if (!record.receipt && matchesEmptyIntent(record, facet, observed, current)) return { state: 'creating' };
  if (!record.receipt) return current === null ? { state: 'lost' } : { state: 'uncertain', cleanupDebt: { reason: 'unattributed-rule', port: pin.port } };
  if (current === null) return { state: 'lost' };
  if (!isDeepStrictEqual(current, record.receipt.rule)) return { state: 'uncertain', cleanupDebt: { reason: 'rule-changed', port: pin.port } };
  const binding={authority:'adapter',target:facet.slots(observed.snapshot,{target:record.target}).some(slot=>String(slot.slot)===String(pin.port)&&slot.forwards===true)?{known:true,value:record.target}:{known:false,reason:'effective-target-not-observed'},remedy:null};
  if (!verify || record.state === 'suspending') return { state: record.state };
  if(!await consentCurrent(record))return {state:'unverified',consentChange:record.consentChange};
  const checked = observe ? observedProof(record) : await verifyRecord(record, fence);
  return { state: checked.status === 'verified' ? 'usable' : 'unverified', verification: checked,binding };
}

// A 200 response with the wrong challenge is evidence that traffic may go elsewhere.
// A reset, a timeout or an HTTP error can just as well come from the app restarting.
const unchecked = "the app's answer could not be checked";
const unexpectedReply = Symbol('unexpected service reply');
async function targetCheck(record) {
  const port = targetPort(record.target);
  if (!await portListening(port)) return 'nothing listening';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const nonce = randomBytes(32).toString('hex');
    const authority = canonicalAuthority(new URL(record.origin ?? record.intent.origin).host);
    await readChallenge(new URL(`http://${record.target}${challengePath}?nonce=${nonce}`), authority, port, nonce, controller.signal);
    return 'app answering';
  // Silence says nothing about who listens: the owner's own app can be busy.
  } catch (error) {
    if (controller.signal.aborted) return 'no answer in time';
    if (error?.code === 'ECONNREFUSED') return 'nothing listening';
    return error?.proofReason === 'WRONG_IDENTITY' ? unexpectedReply : unchecked;
  }
  finally { clearTimeout(timer); controller.abort(); }
}

function view(record, current = {}, extra = {}) {
  const state = current.state ?? record.state;
  // `origin` is published only after a verification and pins the address; `allocatedOrigin` is the address this route was
  // given (receipt) or is being given (intent). An app needs it before verification, to answer the challenge at that address.
  const reply = { routeId: record.routeId, generation: record.generation, owner: record.owner, createdAt: record.createdAt, origin: record.origin ?? null,
    allocatedOrigin: record.origin ?? record.receipt?.origin ?? record.intent?.origin ?? null, target: record.target,
    adapterId: record.adapterId, ownership: record.ownership, provenance: record.provenance ?? 'created', lifetime: record.lifetime,
    exposure: 'owner-run', forwards: state === 'suspended' ? 'suspended; no provider forwarding rule' : `forwards to ${record.target} whether or not ${record.owner} is running`,
    idleTimeoutMs: record.idleTimeoutMs ?? null, state, verification: current.verification ?? record.verification ?? null,operationId:record.operationId??null,
    ...(current.binding?{binding:current.binding}:{}),...(record.consentChange?{consentChange:record.consentChange}:{}),consentFactsDigest:record.consentReview?.consentFactsDigest??null,
    cleanupDebt: current.cleanupDebt ?? record.cleanupDebt ?? null, ...extra };
  if (record.state === 'handing-back') reply.handBack = { transfer: record.handBack.transfer, claim: record.handBack.claim };
  return reply;
}

// --- Compare-and-set against the provider ---

// Read, decide, write with the version of the read; on `conflict` mutate nothing and re-decide from a fresh read.
// decide(observed) returns { write: { op: 'put' | 'delete', slot, rule } } to write, or { result } to stop without a write.
// An error says `outcomeUnknown` when a write was sent and may have been applied. After every other error nothing was written.
async function compareAndSet(facet, ctx, decide) {
  for (let attempt = 0; attempt < casAttempts; attempt++) {
    if (attempt) await pause(casBackoffMs * attempt * (0.5 + Math.random()));
    const observed = await facet.observe(ctx);
    const decision = await decide(observed);
    if (!decision.write) return { observed, decision, written: false };
    const { op, slot, rule, identity } = decision.write;
    let outcome;
    try { outcome = await facet[op === 'put' ? 'put' : 'delete'](ctx, { snapshot: observed.snapshot, slot, rule, identity, version: observed.version }); }
    catch (error) {
      if (error.applied !== false) throw Object.assign(error, { outcomeUnknown: true });
      await decision.notWritten?.();
      throw error;
    }
    if (outcome === 'written') return { observed, decision, written: true };
    if (outcome !== 'conflict') throw refuse('provider_failed', 'The provider returned an unknown write outcome; nothing else was changed', { provider: facet.family ?? null, outcomeUnknown: true });
    await decision.notWritten?.();
  }
  throw providerConflict(facet);
}

function effectFor(record, { capability, facet }, snapshot, operation) {
  const pin = record.intent;
  const effect = { routeId: record.routeId, generation: record.generation, authorityRef: routeAuthority(record.routeId, record.generation),
    adapterId: record.adapterId, operation, listener: pin.rule,
    bindings: { slot: { type: 'slot', value: pin.port }, identity: { type: 'identity', value: pin.dnsName }, target: { type: 'loopback-target', value: record.target } } };
  return admitRouteEffect(effect, { capability, slots: facet.slots(snapshot, { target: record.target }), rule: facet.expand(record.target),
    routeId: record.routeId, generation: record.generation });
}

// A standing address uses its provider's configuration, under a consent that still holds.
async function holdConfiguration(record, ctx) {
  const runtime=scopedRuntime.getStore();
  if(!runtime?.embeddingServices)return;
  if(!await consentCurrent(record))throw refuse('consent_mismatch','Current consent is required before a provider write');
  await runtime.embeddingServices.registerConfigurationUse({home:ctx.home,owner:record.owner,providerId:record.adapterId,revision:record.configurationRevision,handle:{kind:'durable',id:record.routeId,generation:1}});
}

// The host binds the name once per call. The listener can change between puts.
async function replacementReady(record) {
  return await acknowledgePinnedOrigin(record) && await targetCheck(record) === 'app answering';
}

// Create (or restore) the listener the record pins, by compare-and-set, then read back, write the
// receipt, verify the pinned origin and only then publish it.
async function createListener(dir, record, entry, { table, firstAllocation, expectedOrigin, ctx, reopening = false, managed = false, previousRoute }) {
  const { facet, capability } = entry;
  const intendedRule = facet.expand(record.target);
  let saved = null;
  const settle = async ({ dropFirst = true, pause = reopening } = {}) => {
    // A refused reopen never established a rule that somebody could have
    // ended. Retain the new generation and the original paused reservation.
    if (saved && firstAllocation && dropFirst) await drop(dir, record);
    else if (saved) await save(dir, { ...record, state: pause ? 'suspended' : 'lost' });
    const runtime = scopedRuntime.getStore();
    if (((firstAllocation && dropFirst) || (saved && pause)) && runtime?.embeddingServices && record.configurationRevision)
      await releaseRecordedConfigurationUse({ registryId: record.consentReview?.canonicalInput.scope.registryId,
        home: ctx.home, owner: record.owner, providerId: record.adapterId, handle: { kind: 'durable', id: record.routeId, generation: 1 } }, runtime);
  };
  const { written, decision } = await compareAndSet(facet, ctx, async observed => {
    let slot;
    if (firstAllocation) {
      const pick = allocatableSlot(facet, capability, observed, table, { routeId: record.routeId, origin: record.consent.origin, target: record.target });
      if (pick.mismatch) return { result: 'address_changed' };
      slot = pick.slot;
      if (slot === undefined) return { result: 'no-port' };
      const candidate = originAt(facet, observed, slot, record.target);
      // The approval was for the address the token saw. A foreign edit that moves the allocation
      // to another slot during a retry makes that approval stale; it never publishes elsewhere.
      if (expectedOrigin !== undefined && expectedOrigin !== candidate) return { result: 'stale' };
      record = { ...record, planDigest: planDigestOf(record.adapterId, capability, record.target, candidate),
        intent: inAccount({ dnsName: observed.identity, port: slot, mode: capability.mode, origin: candidate, rule: intendedRule, slotWasEmpty: true }, observed) };
    } else {
      if (await elsewhere(record, facet, ctx, observed)) return { result: 'other-account' };
      if (observed.identity !== record.intent.dnsName) return { result: 'address_changed' };
      slot = record.intent.port;
      if (!placeable(facet, observed.snapshot, slot, intendedRule)) return { result: 'occupied' };
      record = { ...record, intent: inAccount({ ...record.intent, slotWasEmpty: true }, observed) };
    }
    const admitted = effectFor(record, entry, observed.snapshot, 'create');
    await holdConfiguration(record, ctx);
    // Intent is durable before the provider write.
    if (!isDeepStrictEqual(saved, record)) { await save(dir, record); saved = record; }
    // A stale offer above never reached the write. Record the attempt now,
    // before sending it, and consult that history again on a CAS retry.
    const { replacement, notWritten } = typeof managed === 'function'
      ? await managed({ routeId: record.routeId, generation: record.generation,
        previousRoute: firstAllocation ? await retired(dir, record.routeId) : previousRoute })
      : { replacement: managed };
    if (replacement && !await replacementReady(record)) return { result: 'pause' };
    return { replacement, notWritten, write: { op: 'put', slot: admitted.slot, rule: admitted.listener } };
  }).catch(async error => {
    // Keep a managed refusal discoverable until its operation can confirm
    // cleanup. Dropping the only record here strands the journal on retry.
    if (error.code === 'provider_conflict') await settle({ dropFirst: !managed });
    // Refused, or never sent: our rule doesn't stand, and nobody closed it. The approval still counts for the next start.
    else if (saved && !error.outcomeUnknown) await settle({ dropFirst: false });
    else if(error.code==='provider_failed'&&saved)await save(dir,{...record,state:'uncertain',cleanupDebt:{reason:'write-outcome-unconfirmed',port:record.intent.port}});
    throw error;
  });
  if (!written) {
    if (decision.result === 'pause') {
      await settle({ dropFirst: false, pause: true });
      return { record: { ...record, state: 'suspended' } };
    }
    await settle();
    if (decision.result === 'other-account') throw otherAccountRefusal();
    if (decision.result === 'address_changed') throw refuse('address_changed', 'Provider would publish a different origin; nothing was changed');
    if (decision.result === 'stale') throw refuse('claim_mismatch', 'The provider changed since the user approved this route; nothing was changed. Ask the user again.');
    throw refuse('port_occupied', firstAllocation ? 'Every candidate HTTPS port is occupied or not permitted; existing rules were left untouched'
      : 'The pinned port is occupied by another rule; it was left untouched');
  }
  const { dnsName, port, rule } = record.intent;
  // Switched between the write and this look: the record keeps saying that the rule may stand.
  const readback = await lookFor(record, facet, ctx);
  if (readback.identity !== dnsName) {
    await save(dir, { ...record, state: 'address_changed' });
    throw refuse('address_changed', 'Provider identity changed during readback; nothing was published');
  }
  const current = ownAt(facet, readback.snapshot, port);
  if (!isDeepStrictEqual(current, rule)) {
    if (current === null) {
      // Our write was confirmed and the rule is gone. For a public address the record keeps saying that it may stand, so the next
      // look finds that somebody closed it.
      if (facet.isPublic?.(rule) !== true) await save(dir, { ...record, state: 'lost' });
      throw refuse('provider_create_failed', 'Provider readback shows no listener; nothing was published');
    }
    // A different listener on the pinned slot cannot be attributed to this call: another
    // program may have replaced it after our write. Leave it in place as cleanup debt.
    await save(dir, { ...record, state: 'uncertain', cleanupDebt: { reason: 'readback-mismatch', port } });
    throw refuse('uncertain', 'Provider readback differs from the intended rule and was left in place; nothing was published');
  }
  return finishListener(dir, record, entry, ctx, readback, { replacement: decision.replacement });
}

// The provider can apply a write and outlive our process. A receipt identifies
// the rule we can withdraw. It says nothing about who answers on the port.
async function finishListener(dir, record, entry, ctx, observed, { replacement }) {
  if (!record.receipt) {
    const pin = inAccount(record.intent, observed);
    record = { ...record, state: 'creating', cleanupDebt: null, intent: pin,
      receipt: { ...inAccount({}, pin), operationId: record.operationId ?? null, dnsName: pin.dnsName, port: pin.port,
        mode: pin.mode, origin: pin.origin, rule: ownAt(entry.facet, observed.snapshot, pin.port), observedAt: new Date().toISOString() } };
    await save(dir, record);
  }
  if (!replacement) return publish(dir, record);
  if (await replacementReady(record)) {
    const result = await publish(dir, record);
    if (result.record.state === 'usable') return result;
    record = result.record;
  }
  await removeListener(dir, record, [entry.adapter], ctx, { suspend: true });
  return { record: await load(dir, record.routeId) };
}

const unfinished = record => record.state === 'creating' ||
  (record.state === 'uncertain' && record.cleanupDebt?.reason === 'write-outcome-unconfirmed') ||
  (['usable', 'unverified'].includes(record.state) && !record.consentChange && record.verification?.status !== 'verified');

// The same awaited exact-origin host boundary for durable starts (0.5.2): when the host's factory declared
// `acknowledgeOrigin`, the pinned origin is acknowledged in-process, scoped to this route and a fresh
// attempt, before publication verification. A missing, refused, malformed, stale or timed-out
// acknowledgment publishes nothing and leaves the record unverified with its retained cleanup debt.
async function acknowledgePinnedOrigin(record) {
  const runtime = scopedRuntime.getStore();
  if (typeof runtime?.acknowledgeOrigin !== 'function') return true;
  const origin = record.origin ?? record.intent?.origin;
  if (typeof origin !== 'string' || !origin) return false;
  // Reuse the exact host decision inside one ensureRoute, never the app's
  // answer. A different origin or generation needs its own attempt.
  const scope = JSON.stringify([record.routeId, record.generation, origin, record.owner, record.adapterId, record.target]);
  const calls = runtime.acknowledgments;
  if (calls?.has(scope)) return calls.get(scope);
  const decision = askOriginHost(runtime, record, origin);
  calls?.set(scope, decision);
  return decision;
}

async function askOriginHost(runtime, record, origin) {
  const request = { owner: record.owner, providerId: record.adapterId,
    handle: { kind: 'durable', id: record.routeId, generation: record.generation },
    operationId: record.operationId ?? null, target: record.target, origin, attemptId: randomUUID() };
  const bounded = new Promise(resolve => { const timer = setTimeout(resolve, runtime.originAckTimeoutMs ?? 10_000, null); timer.unref?.(); });
  let reply;
  try { reply = await Promise.race([runtime.acknowledgeOrigin({ ...request, home: await canonicalHome(runtime.home, false) }), bounded]); }
  catch { return false; }
  return reply?.acknowledged === true && reply.origin === origin && reply.handle?.id === record.routeId &&
    reply.handle?.generation === record.generation && reply.attemptId === request.attemptId;
}

// Verify the pinned origin and durably publish it only after verification succeeds.
// The generation fence runs before the host acknowledgment and the proof, after the proof, and before
// every write (including the negative ones): a concurrent release or hand-back that moved the generation wins.
async function publish(dir, record, checked) {
  const fence = async () => {
    const fresh = await load(dir, record.routeId);
    if (!fresh || fresh.generation !== record.generation || ['releasing', 'handing-back', 'suspending', 'suspended'].includes(fresh.state))
      throw refuse('route_releasing', 'The route was released during this call; it was not published');
  };
  const unverified = async () => {
    await fence();
    record = { ...record, state: 'unverified' };
    await save(dir, record);
    return { record, verification: { status: 'unverified', checkedAt: record.verification?.checkedAt ?? null, observedAt: record.verification?.observedAt ?? null, subject: record.verification?.subject ?? null } };
  };
  await fence();
  if (!await consentCurrent(record)) return unverified();
  checked ??= await verifyRecord(record);
  await fence();
  const state = checked.status === 'verified'&&await consentCurrent(record) ? 'usable' : 'unverified';
  await fence();
  record = { ...record, state,verification:checked,origin: state === 'usable' ? record.origin ?? record.intent.origin : record.origin ?? null };
  await save(dir, record);
  return { record, verification: checked };
}

// --- Public operations ---

// The consent a request carries: redeem its approval token against the binding built from the
// request itself. The token is spent whatever the outcome.
function approvalOf(approval) {
  if (approval === undefined) return undefined;
  if (approval === null || typeof approval !== 'object' || typeof approval.candidateToken !== 'string' || typeof approval.disclosureRevision !== 'string')
    throw refuse('invalid_input', 'approval must be { candidateToken, disclosureRevision }');
  return approval;
}
async function redeem(home, request, intent, approval) {
  const canonical = await canonicalHome(home, true);
  return redeemConsentToken({ home: canonical, token: approval.candidateToken, providerId: request.providerId,
    binding: consentBinding({ ...request, intent }, canonical, approval.disclosureRevision,approval.consentFactsDigest) });
}
const stale = () => refuse('claim_mismatch', 'The provider changed since the user approved this route; nothing was changed. Ask the user again.');
function requestFields(request) {
  if (request === null || typeof request !== 'object') throw refuse('invalid_input', 'Request must be an object');
  const { usage, home = defaultHome() } = request;
  if (typeof request.owner !== 'string' || !request.owner || request.owner.length > 128) throw refuse('invalid_input', 'Durable route requires an owner app name');
  if (usage?.kind === 'session') throw refuse('durable_lifetime_unsupported', 'Durable routes have no finite lifetime; use a session');
  if (usage?.kind !== 'durable') throw refuse('invalid_input', 'A durable route requires usage { kind: "durable", routeId }');
  if (request.origin !== undefined && typeof request.origin !== 'string') throw refuse('invalid_input', 'origin must be a string');
  return { routeId: routeIdValue(usage.routeId), target: loopbackTarget(request.target), home, owner: request.owner,
    origin: request.origin ?? null, approval: approvalOf(request.approval), reconsent: request.reconsent === true };
}

// Create the route, or reuse the one this record owns. Idempotent.
// The app passes a Query, never an adapter. First creation needs `approval`: a single-use token
// Gozar's catalog issued. Its grant names the adapter; the facts it was issued on are recomputed
// here under the reservation lock. An existing record is the pin and needs no token.
export function prevalidateDurableEnsure(request) {
  if (request?.intent !== undefined && request.intent !== 'create') throw refuse('invalid_input', 'ensureRoute creates; use adoptRoute for an existing route');
  return requestFields(request);
}
export async function ensureRoute(request, deps) {
  const { routeId, target, home, owner, origin, approval, reconsent } = prevalidateDurableEnsure(request);
  const adapters = await adaptersOf(deps), ctx = durableContext(home,owner);
  return reserved(home, async dir => {
    // A user stop is a consent revocation until the user approves again.
    let tombstone = await stopReason(dir, routeId);
    if (tombstone) {
      const left = await load(dir, routeId);
      // The weaker note says something about a route. Without its route it says nothing: a new one needs an approval anyway.
      if (!left && tombstone === 'ended-outside') { await clearStop(dir, routeId); tombstone = null; }
      // A kill can come between the note and the removal, so the closing is finished before anything is answered: "stopped" means closed.
      // A removal that already reported what is in its way stays as it is. Another account goes out of the way by itself.
      if (left && mayStand(left) && !(left.state === 'releasing' && left.cleanupDebt && left.cleanupDebt.reason !== 'other-account')) {
        try { await endRoute(dir, left, adapters, ctx); }
        catch (error) { if (tombstone !== 'user' || reconsent) throw error; }
      }
      if (tombstone === 'ended-outside' && !reconsent) throw endedRefusal(routeId, dirname(dir));
    }
    if (tombstone && !reconsent) throw refuse('stopped_by_user', 'The user stopped this route; show durable consent again, then pass reconsent: true with a fresh approval, or run `' + statusCommand('allow', routeId, dirname(dir)) + '`');
    let grant = null;
    const finish = async (record, checked) => {
      if (tombstone || grant) await clearStop(dir, routeId);
      return { schemaVersion: 1, route: view(record, { state: record.state, verification: checked }) };
    };
    let record = await load(dir, routeId);
    // Cheap, certain refusals come before a token is spent.
    if (!record) {
      const table = await reservationTable(await canonicalHome(home), dir);
      if (heldBy(table, { routeId, listener: target })) throw reservedError();
    }
    const spend = async () => {
      const grant = await redeem(home, request, 'create', approval);
      if (approval.disclosureRevision !== consentDisclosureRevision(durableEntry(adapters, grant.adapterId).adapter.definition)) throw stale();
      return grant;
    };
    if (tombstone || !record) {
      // In another account the approval could not be used, and it can be used only once.
      if (record?.intent) await lookFor(record, durableEntry(adapters, record.adapterId).facet, ctx);
      if (!approval) throw refuse('consent_required', tombstone ? 'Clearing a user stop needs a fresh approval from the catalog' : 'A new durable route needs an approval token from the catalog');
      grant = await spend();
    }
    if (record) {
      if(scopedRuntime.getStore()?.embeddingServices&&!record.consentReview)throw refuse('consent_required','Close this legacy route, then obtain a fresh exact 0.4 approval before starting it again');
      // The record is authoritative: its adapter and origin are the pin. A different preference or
      // catalog order never moves it, and an approval for another adapter is not used.
      const pinned = record.origin ?? record.intent?.origin;
      if (origin !== null && origin !== pinned) throw refuse('origin_changed', 'This route is pinned to another origin');
      if (record.target !== target || record.owner !== owner) throw refuse('consent_changed', 'Changed route tuple requires new approval');
      if (record.state === 'handing-back') throw refuse('handing_back', 'This route is being handed back; confirm or cancel the hand-back first');
      if (record.state === 'releasing') throw refuse('route_releasing', 'Route is releasing; release it again or dismiss its cleanup debt');
      if (record.state === 'address_changed') throw refuse(record.state, `Route is ${record.state}; release or adopt it first`);
      const entry = durableEntry(adapters, record.adapterId);
      const { capability } = entry;
      // The new approval is for this address, or for none. It replaces the one that ended.
      const renew = async () => {
        if (grant.adapterId !== record.adapterId || grant.planDigest !== planDigestOf(record.adapterId, capability, record.target, pinned))
          throw refuse('claim_mismatch', 'This approval is not for the saved address; nothing was changed. Ask the catalog again with the route\'s own `origin`, and show that offer.');
        record = await authorizeRecord(record, request, entry.adapter, grant);
        delete record.consentChange;
      };
      if (tombstone && grant) await renew();
      else if (mayStand(record)) {
        const seen = await lookFor(record, entry.facet, ctx);
        if (!renamed(record, seen) && endedOutside(record, entry.facet, seen)) { await endRoute(dir, record, adapters, ctx); throw endedRefusal(routeId, dirname(dir)); }
        if (record.state === 'uncertain' && !record.receipt) {
          // An error response can follow a successful write. Only the exact
          // empty-slot intent can stand in for the missing receipt.
          if (record.cleanupDebt?.reason !== 'write-outcome-unconfirmed' || renamed(record, seen) ||
              !matchesEmptyIntent(record, entry.facet, seen, ownAt(entry.facet, seen.snapshot, record.intent.port)))
            throw refuse(record.state, `Route is ${record.state}; release or adopt it first`);
        }
        record = await settled(dir, record, entry.facet, seen);
      }
      if (record.state === 'suspending') {
        await removeListener(dir, record, adapters, ctx, { suspend: true });
        record = await load(dir, routeId);
      }
      const observed = await lookFor(record, entry.facet, ctx);
      record = accountNoted(record, entry.facet, observed);
      const recovering = deps?.managed && unfinished(record);
      let current = await reconcile(record, entry.facet, observed, { verify: !recovering });
      if (standsForeign(record, entry.facet, observed)) {
        // Somebody put a rule like ours back after ours was gone. Only a new approval for exactly this address takes over exactly this rule.
        const occupied = () => refuse('port_occupied', 'A rule that Gozar did not write stands at this address; it was left untouched. Remove it, or approve this address again.');
        const { port, dnsName, rule } = record.intent;
        if (entry.facet.foreign(observed.snapshot, port, dnsName) || !isDeepStrictEqual(ownAt(entry.facet, observed.snapshot, port), rule)) throw occupied();
        if (!grant) {
          if (!approval || !reconsent) throw occupied();
          grant = await spend();
          await renew();
        }
        await holdConfiguration(record, ctx);
        record = { ...record, generation: await nextGeneration(dir, record.routeId, record.generation), operationId: request.operationId ?? record.operationId ?? null };
        current = { state: 'creating' };
      }
      if (current.state === 'creating' || (recovering && ['usable', 'unverified'].includes(current.state))) {
        const published = await finishListener(dir, record, entry, ctx, observed, { replacement: deps?.managed });
        return finish(published.record, published.verification);
      }
      if (current.state === 'usable' || current.state === 'unverified') {
        const published = await publish(dir, record, current.verification);
        return finish(published.record, published.verification);
      }
      if (!['lost', 'suspended'].includes(current.state)) {
        // A record that says that nothing of ours stands keeps saying so.
        if (mayStand(record)) await save(dir, { ...record, state: current.state, cleanupDebt: current.cleanupDebt ?? null });
        throw refuse(current.state, `Route is ${current.state}; nothing was changed`);
      }
      // From here on the address is opened again: the only place that does it. What the looks above saw doesn't count, for somebody can
      // close the address between any two of them. Without a new approval our own record has to say that Gozar took the rule down.
      if (!grant && (await stopReason(dir, routeId) || (mayStand(record) && entry.facet.isPublic?.((record.receipt ?? record.intent).rule) === true))) {
        await endRoute(dir, record, adapters, ctx);
        throw endedRefusal(routeId, dirname(dir));
      }
      // Lost: restore only at the pinned origin, never re-allocate, and only the listener the
      // user approved: a changed durable recipe would publish a different rule.
      if (record.planDigest && record.planDigest !== planDigestOf(record.adapterId, capability, record.target, pinned))
        throw refuse('adapter_changed', 'The pinned adapter now describes a different listener; release the route and create a new one with new approval');
      if (entry.facet.slots(observed.snapshot, { target: record.target }).find(item => item.slot === record.intent.port)?.adoptOnly)
        throw refuse('address_changed', 'The adopted rule is gone and Gozar does not create rules on this adopt-only port; release the route and create a new one with new approval');
      const table = await reservationTable(await canonicalHome(home), dir);
      if (heldBy(table, { routeId, listener: record.target, resource: capability.providerResource, port: record.intent.port })) throw reservedError();
      // Persist this association with the empty-slot intent before provider writes.
      // An explicit operation takes ownership of this restoration. An omitted
      // operation ID resumes the retained operation; keep its association so a
      // stale operation journal can discover the committed generation.
      const reopening = record.state === 'suspended', previousRoute = record;
      record = { ...record, state: 'creating', receipt: null, verification: null, cleanupDebt: null,
        generation: await nextGeneration(dir, record.routeId, record.generation), operationId: request.operationId ?? record.operationId ?? null };
      const created = await createListener(dir, record, entry, { table, firstAllocation: false, ctx, reopening, previousRoute, managed: deps?.managed });
      return finish(created.record, created.verification);
    }
    // First creation: the grant names the adapter, and what the user approved must still be true.
    const entry = durableEntry(adapters, grant.adapterId);
    const { facet, capability } = entry;
    const table = await reservationTable(await canonicalHome(home), dir);
    const facts = planFactsFromObservation(await facet.observe(ctx), { adapterId: grant.adapterId, facet, capability, target, origin, table, routeId });
    if (facts.planDigest !== grant.planDigest || facts.observedResource !== grant.observedResource) throw stale();
    let fresh = { schemaVersion: 1, routeId, owner, adapterId: grant.adapterId, target, origin: null, createdAt: new Date().toISOString(),
      ownership: 'gozar-owned', provenance: 'created', lifetime: capability.lifetime, idleTimeoutMs: capability.idleTimeoutMs,
      providerResource: capability.providerResource, consent: { adapterId: grant.adapterId, target, origin, durable: true },
      generation: await nextGeneration(dir, routeId), state: 'creating', intent: null, receipt: null, cleanupDebt: null };
    fresh=await authorizeRecord(fresh,request,entry.adapter,grant);
    const created = await createListener(dir, fresh, entry, { table, firstAllocation: true, expectedOrigin: facts.origin, ctx, managed: deps?.managed });
    return finish(created.record, created.verification);
  });
}

// Remove by exact compare-and-set from the receipt or empty-slot intent. A rule Gozar cannot attribute stays in place,
// and the record stays as visible cleanup debt until the rule is gone or the user dismisses it.
// The look is part of the removal: who asks for it (a pause, or `keepIfEnded`) learns here that somebody else ended the address, also when
// that happened a moment ago. `ended` finishes such an ending.
async function removeListener(dir, record, adapters, ctx, { suspend = false, ended = false, keepIfEnded = false } = {}) {
  const stood = mayStand(record) && !record.ruleAlreadyGone;
  const before = record;
  record = { ...record, state: suspend ? 'suspending' : 'releasing' };
  // Keep this through crashes and retries. An old empty-slot intent cannot claim a rule put back by somebody else.
  if (['suspended', 'lost'].includes(before.state)) record.ruleAlreadyGone = true;
  // Withdraw publication durably before touching the provider.
  await save(dir, record);
  const pin = record.receipt ?? record.intent;
  const complete = async providerRemoved => {
    const runtime=scopedRuntime.getStore();if(runtime?.embeddingServices&&record.configurationRevision)await releaseRecordedConfigurationUse({registryId:record.consentReview?.canonicalInput.scope.registryId,home:ctx.home,owner:record.owner,providerId:record.adapterId,handle:{kind:'durable',id:record.routeId,generation:1}},runtime);
    if (suspend) {
      delete record.ruleAlreadyGone;
      await save(dir, { ...record, state: 'suspended', receipt: null, cleanupDebt: null });
    } else await drop(dir, record, true);
    return { removed: true, providerRemoved, cleanupDebt: null };
  };
  const keep = async (reason, providerRemoved = false) => {
    const cleanupDebt = { reason, port: pin?.port ?? null, ...(reason === 'other-account' ? { message: OTHER_ACCOUNT_REMOVAL } : {}) };
    if (reason === 'rule-still-present') cleanupDebt.message = 'A matching rule is still in place. Gozar cannot tell who put it there and left it untouched.';
    await save(dir, { ...record, cleanupDebt });
    if (suspend) throw refuse(reason === 'address_changed' ? reason : 'uncertain', `Could not confirm the pause (${reason}). The route is no longer shown as available.`);
    return { removed: false, providerRemoved, cleanupDebt };
  };
  if (!pin) return keep('missing-ownership-receipt');
  // The adapter that wrote the rule may be gone (removed from the registry in a later version). Without its
  // facet nothing can be read or removed, so the record stays as cleanup debt instead of failing the release.
  const entry = adapters.find(item => item.id === record.adapterId && item.durable);
  if (!entry) return keep('adapter-unavailable');
  const facet = entry.durable;
  let sent = false;
  const { decision, written } = await compareAndSet(facet, ctx, async observed => {
    sent = false;
    if (await elsewhere(record, facet, ctx, observed)) return { result: 'other-account' };
    if (suspend && !ended && observed.identity !== pin.dnsName) return { result: 'address_changed' };
    if ((suspend || keepIfEnded) && !ended && stood && endedOutside(record, facet, observed)) return { result: 'ended' };
    // Read at the identity the rule was written under, not the provider's current one: after a rename the
    // receipted rule may still sit under the old identity, and an equal rule under the new one is not ours.
    const current = ownAt(facet, observed.snapshot, pin.port, pin.dnsName);
    if (current === null) return { result: 'absent' };
    if (record.ruleAlreadyGone) return { result: sameEntry(facet, current, pin.rule) ? 'rule-still-present' : 'absent' };
    const same = suspend && !ended ? isDeepStrictEqual : (now, rule) => sameEntry(facet, now, rule);
    if (!record.receipt && !matchesEmptyIntent(record, facet, observed, current))
      return { result: ended && !sameEntry(facet, current, pin.rule) ? 'absent' : 'unattributed-rule' };
    // A pause forgets the rule and resume writes it again, so it needs the exact rule: else resume would undo what
    // somebody changed around it, for example make an address public again.
    // An address that somebody else ended: another program's rule there means that nothing of ours is left.
    if (!same(current, pin.rule)) return { result: ended ? 'absent' : 'rule-changed' };
    sent = true;
    return { write: { op: 'delete', slot: pin.port, rule: pin.rule, identity: pin.dnsName } };
  }).catch(async error => {
    // The removal was sent and its answer got lost. One look right away can tell that it was applied.
    const after = sent && error.code !== 'provider_conflict' ? await facet.observe(ctx).catch(() => null) : null;
    if (after?.identity === pin.dnsName && ownAt(facet, after.snapshot, pin.port) === null && !await elsewhere(record, facet, ctx, after)) return { written: true };
    throw error;
  });
  if (decision?.result === 'ended') {
    await endRoute(dir, record, adapters, ctx);
    if (keepIfEnded) throw endedRefusal(record.routeId, dirname(dir));
    return { removed: true, providerRemoved: false, cleanupDebt: null };
  }
  if (!written) {
    if (decision.result === 'absent') return complete(false);
    // A pause that could not begin leaves everything as it was. A removal stays owed, and the route stays listed.
    if (suspend && decision.result === 'other-account') { await save(dir, before); throw otherAccountRefusal(); }
    return keep(decision.result);
  }
  const after = await facet.observe(ctx).catch(() => facet.observe(ctx));
  // The write was accepted for exactly the rules that held ours, so ours is gone, whichever account is signed in by now.
  if (ownAt(facet, after.snapshot, pin.port, pin.dnsName) !== null) return keep('post-removal-mismatch', true);
  return complete(true);
}

// Withdraw the provider rule while retaining the origin, consent and slot reservation.
export async function suspendRoute({ routeId, home = defaultHome(), expectedGeneration }, deps) {
  routeId = routeIdValue(routeId);
  forgetProofs(routeId, expectedGeneration);
  const adapters = await adaptersOf(deps), ctx = durableContext(home);
  return reserved(home, async dir => {
    statusPatience.forget(dirname(dir),routeId,expectedGeneration);
    const reason = await stopReason(dir, routeId);
    if (reason === 'user') await refuseStopped(dir, routeId);
    let record = await load(dir, routeId);
    if (!record) throw refuse('not_found', 'No durable route has this ID');
    if (expectedGeneration !== undefined && record.generation !== expectedGeneration) throw refuse('route_conflict', 'The route was replaced; this handle is stale');
    if (record.state === 'suspended') return { schemaVersion: 1, route: view(record, {}, reason === 'ended-outside' ? { reason } : {}) };
    if (record.state === 'handing-back') throw refuse('handing_back', 'Confirm or cancel the hand-back before suspending');
    if (record.state === 'releasing') throw refuse('route_releasing', 'Route is releasing; finish releasing it first');
    const { facet } = durableEntry(adapters, record.adapterId);
    const observed = await lookFor(record, facet, ctx);
    // Ended by somebody else: it is closed as in a pause, and only a new approval opens it again.
    if (mayStand(record) && (reason === 'ended-outside' || (!renamed(record, observed) && endedOutside(record, facet, observed))))
      return { schemaVersion: 1, route: view(await endRoute(dir, record, adapters, ctx), {}, { reason: 'ended-outside' }) };
    if (record.state === 'uncertain') record = await settled(dir, record, facet, observed);
    const current = await reconcile(record, facet, observed, { verify: false });
    if (['uncertain', 'address_changed'].includes(current.state)) throw refuse(current.state, `Route is ${current.state}; nothing was changed`);
    if (facet.slots(observed.snapshot, { target: record.target }).find(item => item.slot === record.intent.port)?.adoptOnly)
      throw refuse('address_changed', 'Cannot suspend an adopt-only port: Gozar cannot restore its rule; leave it running or release it');
    try {
      await removeListener(dir, record, adapters, ctx, { suspend: true });
    } catch (error) {
      const pending = await load(dir, routeId);
      if (pending?.state !== 'suspending' || pending.cleanupDebt) throw error;
      await save(dir, { ...pending, cleanupDebt: { reason: 'pause-outcome-unconfirmed', port: (pending.receipt ?? pending.intent).port } });
      throw refuse('uncertain', "The route is no longer shown as available because Gozar couldn't verify the provider outcome.");
    }
    record = await load(dir, routeId);
    return { schemaVersion: 1, route: view(record) };
  });
}

// mode 'remove': compare-and-set removal. mode 'hand-back': phase 1 of a two-phase hand-back.
// mode 'dismiss': drop a record that only carries cleanup debt, leaving the foreign rule in place. The rule of a public address was
// changed by somebody, and with the record goes the last trace of that. So this mode asks, on every call, until the caller says keepIfEnded: false.
// No mode clears a user stop.
// `keepIfEnded` is for an app that keeps an approval of its own: when somebody else ended the address, nothing is forgotten yet. The
// route is closed and the release is refused with the reason 'ended-outside'. The app ends its approval, then releases without it.
export async function releaseRoute({ routeId, mode = 'remove', home = defaultHome(), expectedGeneration, owner, keepIfEnded = mode === 'dismiss' }, deps) {
  routeId = routeIdValue(routeId);
  forgetProofs(routeId, expectedGeneration);
  if (!['remove', 'hand-back', 'dismiss'].includes(mode)) throw refuse('invalid_input', 'mode must be remove, hand-back or dismiss');
  return reserved(home, async dir => {
    statusPatience.forget(dirname(dir),routeId,expectedGeneration);
    if (mode === 'hand-back' || (mode === 'dismiss' && await stopReason(dir, routeId) !== 'ended-outside')) await refuseStopped(dir, routeId);
    const record = await load(dir, routeId);
    // A handle names one generation of a route; a replaced route is not ended by a stale handle.
    if (expectedGeneration !== undefined && record && record.generation !== expectedGeneration) throw refuse('route_conflict', 'The route was replaced; this handle is stale');
    if (expectedGeneration !== undefined && (!record || record.state === 'releasing')) {
      // A completed stop also proves removal. The stop request alone proves nothing.
      const last = await retired(dir, routeId);
      if (mode === 'remove' && confirmedGeneration(last) === expectedGeneration && (!record || last.owner === record.owner)) {
        if (owner !== undefined && owner !== last.owner) throw refuse('route_conflict', 'The route belongs to a different owner');
        // Our rule is gone for certain, and an equal one now is somebody else's. While its provider can be asked, the removal below looks once
        // more, takes nothing away, and keeps the record when it can't see. Without the provider the saved confirmation is all there is.
        if (record && (await adaptersOf(deps)).some(item => item.id === record.adapterId && item.durable)) record.ruleAlreadyGone = true;
        else {
          if (record) {
            await unlinkRecord(dir, routeId);
            if (await stopReason(dir, routeId) === 'ended-outside') await clearStop(dir, routeId);
          }
          return { schemaVersion: 1, routeId, removed: !!record, providerRemoved: false, cleanupDebt: null };
        }
      }
      if (!record)
        throw refuse('route_not_found', 'No retained ownership record exists for this route handle');
    }
    if (record && owner !== undefined && owner !== record.owner) throw refuse('route_conflict', 'The route belongs to a different owner');
    if (mode === 'hand-back') return handBack(dir, record, routeId);
    if (!record) return { schemaVersion: 1, routeId, removed: false, providerRemoved: false, cleanupDebt: null };
    if (record.state === 'handing-back') throw refuse('handing_back', 'This route is being handed back; confirm or cancel the hand-back first');
    if (mode === 'dismiss') {
      if (record.state !== 'releasing' || !record.cleanupDebt) throw refuse('nothing_to_dismiss', 'Only a released route with cleanup debt can be dismissed');
      const facet = (await adaptersOf(deps)).find(adapter => adapter.id === record.adapterId)?.durable;
      const rule = (record.receipt ?? record.intent)?.rule;
      // In another account nobody can say what became of the rule, so nothing is noted and nothing is forgotten.
      if (keepIfEnded && facet) {
        const ctx = durableContext(home, record.owner), observed = await facet.observe(ctx).catch(() => null);
        if (observed && await elsewhere(record, facet, ctx, observed)) throw otherAccountRefusal();
      }
      // Only a rule that is known to be private asks nobody: a provider that is not loaded can't say it.
      if (keepIfEnded && (rule ? facet?.isPublic?.(rule) : undefined) !== false) { await noteEnded(dir, routeId); throw dismissRefusal(); }
      await drop(dir, record);
      await clearStop(dir, routeId);
      return { schemaVersion: 1, routeId, removed: true, providerRemoved: false, cleanupDebt: record.cleanupDebt };
    }
    const adapters = await adaptersOf(deps), ctx = durableContext(home,record.owner);
    if (keepIfEnded && await stopReason(dir, routeId) === 'ended-outside') { await endRoute(dir, record, adapters, ctx); throw endedRefusal(routeId, dirname(dir)); }
    const done = await removeListener(dir, record, adapters, ctx, { keepIfEnded });
    // The route is over. A new one needs an approval anyway, so only a stop by the user stays.
    if (done.removed && await stopReason(dir, routeId) === 'ended-outside') await clearStop(dir, routeId);
    return { schemaVersion: 1, routeId, ...done };
  });
}

// The user's stop: a consent revocation, written and fsynced before any provider write or
// record deletion, then compare-and-set removal. Works during a hand-back: the user outranks both owners.
export async function stopRoute({ routeId, home = defaultHome() }, deps) {
  routeId = routeIdValue(routeId);
  forgetProofs(routeId);
  return reserved(home, async dir => {
    statusPatience.forget(dirname(dir),routeId);
    await atomicWrite(tombstonePath(dir, routeId), { schemaVersion: 1, routeId, stoppedAt: new Date().toISOString() });
    const record = await load(dir, routeId);
    if (!record) return { schemaVersion: 1, routeId, removed: false, providerRemoved: false, cleanupDebt: null, stopped: true };
    return { schemaVersion: 1, routeId, ...await removeListener(dir, record, await adaptersOf(deps), durableContext(home,record.owner)), stopped: true };
  });
}

// The user's renewed approval (`gozar allow --route ID`). Not part of the app-facing API.
export async function allowRoute({ routeId, home = defaultHome() }) {
  routeId = routeIdValue(routeId);
  return reserved(home, async dir => {
    const wasStopped = await stopped(dir, routeId);
    await clearStop(dir, routeId);
    return { schemaVersion: 1, routeId, allowed: true, wasStopped };
  });
}

// --- Hand-back (two phases) ---

const claimOf = record => ({ dnsName: record.receipt.dnsName, port: record.receipt.port, mode: record.receipt.mode, target: `http://${record.target}` });
async function handBack(dir, record, routeId) {
  if (!record) throw refuse('not_found', 'No durable route has this ID');
  if (record.state === 'handing-back') return { schemaVersion: 1, routeId, claim: record.handBack.claim, transfer: record.handBack.transfer };
  if (!record.receipt) throw refuse('not_owned', 'Gozar holds no receipt for this route, so it has nothing to hand back');
  if (['releasing', 'address_changed', 'uncertain'].includes(record.state)) throw refuse(record.state, `Route is ${record.state}; it cannot be handed back`);
  // Every hand-back has its own transfer token, including on re-adoption.
  const transfer = randomUUID(), claim = claimOf(record);
  await save(dir, { ...record, generation: await nextGeneration(dir, record.routeId, record.generation), state: 'handing-back', handBack: { transfer, claim, previousState: record.state } });
  return { schemaVersion: 1, routeId, claim, transfer };
}
async function handBackStep(home, routeId, transfer, step) {
  routeId = routeIdValue(routeId);
  return reserved(home, async dir => {
    const record = await load(dir, routeId);
    if (!record || record.state !== 'handing-back') throw refuse('not_handing_back', 'This route is not being handed back');
    if (transfer !== record.handBack.transfer) throw refuse('stale_transfer', 'The transfer does not match the current hand-back');
    return step(dir, record);
  });
}
// Phase 2: the previous owner has durably taken the rule back. Delete the record and its reservation.
export function confirmHandBack({ routeId, transfer, home = defaultHome() }) {
  return handBackStep(home, routeId, transfer, async (dir, record) => {
    await drop(dir, record);
    return { schemaVersion: 1, routeId: record.routeId, handedBack: true, claim: record.handBack.claim };
  });
}
// The previous owner never took the rule: return the route to its state before hand-back.
export function cancelHandBack({ routeId, transfer, home = defaultHome() }) {
  return handBackStep(home, routeId, transfer, async (dir, record) => {
    const { handBack: previous, ...rest } = record;
    const restored = { ...rest, generation: await nextGeneration(dir, record.routeId, record.generation), state: previous.previousState };
    await save(dir, restored);
    return { schemaVersion: 1, route: view(restored) };
  });
}

// --- Adoption ---

// Find the one provider rule that is this target's rule at this origin, across every durable
// adapter and slot. `candidates` is [{ adapterId, durable, snapshot }]. No match: claim_mismatch. More than one:
// ambiguous_route. Either way nothing changes. A match needs the exact rule for this target at the exact origin,
// and nothing foreign (such as a foreground session) on that slot.
export function selectAdoptableRule(candidates, { origin, target }) {
  const matches = [];
  for (const { adapterId, durable, snapshot } of candidates) {
    const rule = durable.expand(target);
    for (const item of durable.slots(snapshot, { target })) {
      if (item.origin !== origin) continue;
      if (!isDeepStrictEqual(durable.read(snapshot, item.slot), rule)) continue;
      if (durable.foreign(snapshot, item.slot)) continue;
      matches.push({ adapterId, slot: item.slot, port: item.slot, rule });
    }
  }
  if (matches.length > 1) throw refuse('ambiguous_route', 'More than one provider rule matches this target and origin; nothing was changed');
  if (!matches.length) throw refuse('claim_mismatch', 'No provider rule matches this target and origin exactly; nothing was changed');
  return matches[0];
}

// Take ownership of an existing provider route with no teardown. Gozar finds the rule itself
// (exact match for this target at this origin); the caller supplies a fenced handover and an
// approval token whose grant must name the adapter of the rule Gozar found. Adopt verifies the
// challenge at the target, so the app must be running and serving it.
export async function adoptRoute(request, deps) {
  if (request?.intent !== undefined && request.intent !== 'adopt') throw refuse('invalid_input', 'adoptRoute adopts; use ensureRoute to create');
  const { routeId, target, home, owner, origin, approval, reconsent } = requestFields(request);
  const { handover, migrationRef } = request;
  if (origin === null) throw refuse('invalid_input', 'Adoption requires the origin to adopt');
  if (migrationRef !== undefined && typeof migrationRef !== 'string') throw refuse('invalid_input', 'migrationRef must be a string');
  const adapters = await durableAdapters(deps), ctx = durableContext(home,owner);
  return reserved(home, async dir => {
    const tombstone = await stopReason(dir, routeId);
    if (tombstone === 'ended-outside' && !reconsent) throw endedRefusal(routeId, dirname(dir));
    if (tombstone && !reconsent) throw refuse('stopped_by_user', 'The user stopped this route; it cannot be adopted until the user approves again (reconsent: true with a fresh approval) or runs `' + statusCommand('allow', routeId, dirname(dir)) + '`');
    const existing = await load(dir, routeId);
    if (existing?.state === 'handing-back') throw refuse('handing_back', 'This route is being handed back; confirm or cancel the hand-back first');
    if (existing) throw refuse('route_exists', 'Gozar already owns a route with this ID');
    if (typeof handover?.from !== 'string' || !handover.from || !Number.isSafeInteger(handover.generation) || handover.generation < 1)
      throw refuse('handover_required', 'Adoption requires a fenced handover { from, generation } from the previous owner');
    const table = await reservationTable(await canonicalHome(home), dir);
    if (heldBy(table, { routeId, listener: target })) throw reservedError();
    if (!approval) throw refuse('consent_required', 'Adoption needs an approval token from the catalog');
    const before = (await observeStores(adapters, ctx)).entries;
    const found = selectAdoptableRule(before, { origin, target });
    const { adapterId, slot: port, rule } = found;
    const entry = durableEntry(adapters, adapterId);
    const { facet, capability } = entry;
    if (heldBy(table, { routeId, resource: capability.providerResource, port })) throw reservedError();
    const factsOf = observed => planFactsFromObservation(observed, { adapterId, facet, capability, target, origin });
    const seen = factsOf(before.find(item => item.adapterId === adapterId));
    if (migrationRef !== undefined && migrationRef !== migrationRefOf({ origin, target, observedResource: seen.observedResource })) throw stale();
    if (approval.disclosureRevision !== adoptDisclosureRevision(entry.adapter.definition)) throw stale();
    // The token is spent from here on. Its grant must be for exactly this rule's adapter and state.
    const grant = await redeem(home, request, 'adopt', approval);
    if (grant.adapterId !== adapterId || grant.planDigest !== seen.planDigest || grant.observedResource !== seen.observedResource) throw stale();
    const reservation=await authorizeRecord({routeId,owner,adapterId,target,origin,generation:await nextGeneration(dir, routeId),intent:{origin}},{...request,intent:'adopt'},entry.adapter,grant);
    let committed=false;
    try{
    const checked = await verifyRecord(reservation);
    if (checked.status !== 'verified') throw refuse('verification_failed', 'The route did not pass the challenge; nothing was changed');
    // Re-read: the same match must still hold after verification.
    const afterAll = (await observeStores(adapters, ctx)).entries;
    const again = selectAdoptableRule(afterAll, { origin, target });
    const after = afterAll.find(item => item.adapterId === adapterId);
    if (again.adapterId !== adapterId || again.port !== port || factsOf(after).observedResource !== seen.observedResource)
      throw refuse('claim_mismatch', 'The provider rule changed during verification; nothing was changed');
    const dnsName = after.identity;
    const record = { ...reservation,schemaVersion: 1, routeId, owner, adapterId, target, origin, createdAt: new Date().toISOString(), ownership: 'gozar-owned',
      provenance: 'adopted', handover: { from: handover.from, generation: handover.generation }, lifetime: capability.lifetime,
      idleTimeoutMs: capability.idleTimeoutMs, providerResource: capability.providerResource, planDigest: seen.planDigest,
      consent: { adapterId, target, origin, durable: true }, state: 'usable',
      intent: inAccount({ dnsName, port, mode: capability.mode, origin, rule }, after), cleanupDebt: null,
      receipt: { ...inAccount({}, after), operationId:reservation.operationId??null, dnsName, port, mode: capability.mode, origin, rule, observedAt: new Date().toISOString() },verification:checked };
    effectFor(record, entry, after.snapshot, 'create');
    const runtime=scopedRuntime.getStore();if(runtime?.embeddingServices){const current=await currentRouteReview({...request,intent:'adopt'},entry.adapter,runtime);if(current.review.consentFactsDigest!==record.consentReview.consentFactsDigest)throw refuse('consent_mismatch','Consent changed before the existing rule was claimed');}
    await save(dir, record);
    committed=true;
    if (tombstone) await clearStop(dir, routeId);
    return { schemaVersion: 1, route: view(record, { state: 'usable', verification: checked }) };
    }catch(error){const runtime=scopedRuntime.getStore();if(!committed&&runtime?.embeddingServices)await releaseRecordedConfigurationUse({home,owner,providerId:adapterId,registryId:reservation.consentReview?.canonicalInput.scope.registryId,handle:{kind:'durable',id:routeId,generation:1}},runtime);throw error;}
  });
}

// --- Status ---

// Re-observe and re-verify every durable record. A route verified while nothing is published yet
// is published under the reservation lock. Explicit checks can also renew an expiring lease.
export async function statusRoutes({ routeId, home = defaultHome(), canonical = false } = {}, deps) {
  statusPatience.prune();
  if (routeId !== undefined) routeIdValue(routeId);
  // `deps.observe` is the watch's read: under a declared host boundary it proves nothing (see lastProofs).
  const observing = deps?.observe === true && typeof scopedRuntime.getStore()?.acknowledgeOrigin === 'function';
  let dir;
  try {
    if (canonical) { dir = routeDirectory(home); await trustedDirectory(dir); await privateDirectory(dir); }
    else dir = await routesDirectory(home, false);
  }
  catch (error) { if (error.code === 'ENOENT') return { schemaVersion: 1, routes: [], stoppedRoutes: [] }; throw error; }
  const records = (await allRecords(dir)).filter(record => routeId === undefined || record.routeId === routeId);
  if (deps?.expectedGeneration !== undefined && records.some(record => record.generation !== deps.expectedGeneration))
    throw refuse('route_conflict', 'The route was replaced; this handle is stale');
  if(routeId!==undefined&&!records.length)statusPatience.forget(dirname(dir),routeId);
  const stoppedRoutes = [];
  const notes = (await readdir(dir)).filter(name => /^[0-9a-f]{64}\.stopped$/.test(name)).sort();
  for await (const tombstone of historyRecords(dir, notes, value => value, { address: routeId, keyOf: note => note.routeId })) {
    if (routeId === undefined || tombstone.routeId === routeId) stoppedRoutes.push({ routeId: tombstone.routeId, stoppedAt: tombstone.stoppedAt, ...(tombstone.reason ? { reason: tombstone.reason } : {}), allow: statusCommand('allow', tombstone.routeId, home) });
  }
  if (!records.length) return { schemaVersion: 1, routes: [], stoppedRoutes };
  const adapters = await adaptersOf(deps), ctx = durableContext(home);
  // One observation per provider store for this call; a failure is reported per route, not thrown.
  const observations = new Map();
  const observeFor = (entry,record) => {
    const key = JSON.stringify([entry.capability.providerResource,record.owner]);
    if (!observations.has(key)) observations.set(key, entry.facet.observe(durableContext(home,record.owner)).then(observed => ({ observed }), cause => ({ error: { code: cause.code ?? null, message: cause.message } })));
    return observations.get(key);
  };
  const routes = [];
  for (let record of records) {
    const manager = deps?.managed;
    const managed = manager && manager.handle.generation === record.generation && manager.owner === record.owner &&
      manager.providerId === record.adapterId;
    // A restart may first discover the provider write through status rather
    // than ensureRoute. Finish only this manager's exact, still-live intent.
    if (managed && unfinished(record)) {
      const recovered = await whileEligible(home, record, async () => {
        const fresh = await load(dir, record.routeId);
        if (!isDeepStrictEqual(record, fresh)) return null;
        const entry = durableEntry(adapters, record.adapterId), ctx = durableContext(home, record.owner);
        const observed = await lookFor(record, entry.facet, ctx);
        if (renamed(record, observed) || !matchesEmptyIntent(record, entry.facet, observed,
            ownAt(entry.facet, observed.snapshot, record.intent.port))) return null;
        return finishListener(dir, record, entry, ctx, observed, { replacement: true });
      });
      if (recovered) {
        routes.push(view(recovered.record, { verification: recovered.verification }));
        continue;
      }
    }
    // An observation reads recorded state only and sends no challenge request to the target. Its one write is the defensive consent withdrawal (consentCurrent).
    const check = observing ? null : managed && record.state === 'suspended' && !await acknowledgePinnedOrigin(record)
      ? unchecked : await targetCheck(record);
    const extra = observing ? {} : { targetCheck: check === unexpectedReply ? unchecked : check };
    if (record.state === 'suspended' && stoppedRoutes.some(stop => stop.routeId === record.routeId && stop.reason === 'ended-outside')) extra.reason = 'ended-outside';
    if (check === unexpectedReply && record.state !== 'suspended') Object.assign(extra, {
      warning: `The reply from ${record.target} did not match the app. Traffic to this address may reach another program. If the app is restarting, wait and check again.`,
      nextAction: statusCommand('stop', record.routeId, home) });
    if ((check === unchecked || check === 'no answer in time' || check === 'nothing listening') && record.state !== 'suspended')
      extra.caution = 'The app may be restarting. Wait and check again. If you did not expect this, visitors may reach another program. Check what is listening on this port.';
    let entry = null;
    try { entry = durableEntry(adapters, record.adapterId); } catch (cause) { statusPatience.forget(dirname(dir),record.routeId); routes.push({ ...view(record, { state: 'unknown' }, extra), error: { code: cause.code ?? null, message: cause.message } }); continue; }
    const { observed, error } = await observeFor(entry,record);
    if (!observed) { statusPatience.forget(dirname(dir),record.routeId); routes.push({ ...view(record, { state: 'unknown' }, extra), error }); continue; }
    if (await elsewhere(record, entry.facet, durableContext(home,record.owner), observed)) {
      statusPatience.forget(dirname(dir),record.routeId);
      // Unknown, not lost. What the record knows by itself, that it is paused or being released, holds in every account.
      const hidden = mayStand(record) && !['releasing', 'address_changed'].includes(record.state);
      routes.push({ ...view(record, hidden ? { state: 'unknown' } : {}, extra), ...(hidden ? { error: { code: 'provider_other_account', message: otherAccountRefusal().message } } : {}) });
      continue;
    }
    if (!observing) record = await noteAccount(home, record, entry.facet, observed);
    const current = await reconcile(record, entry.facet, observed, { fence: action => whileEligible(home, record, action), observe: observing });
    const fresh=await load(dir,record.routeId);
    if(!fresh||fresh.generation!==record.generation||(fresh.state!==record.state&&['releasing','handing-back','suspending','suspended'].includes(fresh.state))){
      statusPatience.forget(dirname(dir),record.routeId);
      current.state=fresh?.state??'unknown';if(current.verification)current.verification={...current.verification,status:'unverified'};
      routes.push(view(record,current,extra));continue;
    }
    if (current.state === 'usable' && record.origin === null && !observing && (record.state !== 'creating' || check === 'app answering')) {
      // First successful verification after a crash or a failed check: publish it durably.
      try {
        const published = await reserved(home, async locked => {
          const fresh = await load(locked, record.routeId);
          if (!fresh || fresh.generation !== record.generation || ineligibleStates.includes(fresh.state) ||
              await stopped(locked, record.routeId) || !fresh.receipt) return null;
          if (fresh.origin !== null) return fresh;
          return (await publish(locked, fresh, current.verification)).record;
        });
        if (published) {
          record = published;
          current.state = published.state;
          current.verification = published.verification;
        } else {
          current.state = 'unverified';
          current.verification = { ...current.verification, status: 'unverified' };
          routes.push(view(record, current, extra));
          continue;
        }
      } catch (error) {
        current.state = 'unverified';
        current.verification = { ...current.verification, status: 'unverified' };
        if (error.code !== 'route_releasing') current.cleanupDebt = record.cleanupDebt ??
          { reason: 'publication-write-unconfirmed', message: 'Gozar could not confirm saving the verified address. The provider rule may still be active.' };
        routes.push(view(record, current, extra));
        continue;
      }
    }
    // The lease write is guarded again: a release that committed since the checks above must not be renewed.
    // Lease renewal is a provider write, so it belongs to an explicit check, never to an observation.
    if (!observing && ['usable', 'unverified'].includes(current.state)) await renewIfDue(record, entry.facet, observed, durableContext(home,record.owner), current, action => whileEligible(home, record, action));
    // Only the response may use memory. Never send a kept proof to renewIfDue, publish or reconcile.
    if (typeof scopedRuntime.getStore()?.acknowledgeOrigin === 'function') {
      statusPatience.forget(dirname(dir),record.routeId);
      routes.push(view(record,current,extra));
      continue;
    }
    const answer=!['usable','unverified'].includes(current.state)?null:await whileEligible(home,record,async()=>{
      const present=await load(dir,record.routeId);
      const eligible=present?.state==='usable' && record.origin!==null &&
        present.generation===record.generation && present.origin===record.origin &&
        present.target===record.target && present.owner===record.owner &&
        present.consentReview?.consentFactsDigest===record.consentReview?.consentFactsDigest &&
        isDeepStrictEqual(present.receipt,record.receipt) && !present.consentChange && !present.cleanupDebt &&
        current.binding?.target?.known===true && current.binding.target.value===record.target &&
        check!==unexpectedReply;
      return statusPatience.answer({home:dirname(dir),routeId:record.routeId,generation:record.generation,
        origin:record.origin,target:record.target,owner:record.owner,consentDigest:record.consentReview?.consentFactsDigest},
        current,eligible);
    });
    // No fence (a busy lock, a route that is paused or ending): the strict answer stands, and nothing stays in memory.
    if(!answer)statusPatience.forget(dirname(dir),record.routeId);
    routes.push(view(record,answer??current,extra));
  }
  return { schemaVersion: 1, routes, stoppedRoutes };
}

// A leased rule that expires soon is renewed from status (and from watch, unless the host declared `acknowledgeOrigin`:
// then a watch observes only and the host's own explicit checks renew). A renewal that fails leaves the
// rule in place and reports the route `unverified`: the lease may lapse, and that is never silent.
async function renewIfDue(record, facet, observed, ctx, current, fence) {
  if (!facet.renew || !facet.expiresAt) return;
  const slot = (record.receipt ?? record.intent).port;
  const expiresAt = facet.expiresAt(observed.snapshot, slot);
  if (expiresAt === null || expiresAt === undefined || Date.parse(expiresAt) - Date.now() > renewLeadMs) return;
  try {
    // The provider write runs under the same fence as a proof: a release that committed first is not renewed.
    await fence(async () => {
      const renewed = await facet.renew(ctx, { slot, rule: record.receipt.rule });
      if (!Number.isFinite(Date.parse(renewed?.expiresAt))) throw new Error('no expiry');
    });
  } catch {
    current.state = 'unverified';
    current.verification = { ...(current.verification ?? {}), status: 'failed', error: 'Lease renewal failed' };
  }
}
