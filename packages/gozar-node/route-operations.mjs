// Durable host intent identity precedes allocation. A retained reservation is never a retry command.
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {canonicalHome,trustedDirectory,privateDirectory,readRecord,withExclusiveLock} from './service-state.mjs';
import {isProcessLockName} from './process-lock.mjs';
import {processEnded,processIdentity} from './process-identity.mjs';
import {atomicWrite} from './journal.mjs';
import {batches,historyRecords,inventoryReader} from './history-reader.mjs';
import {canonicalDigest,peekConsentGrant} from './consent-token.mjs';
import {unknownProperties,projectSession,projectDurable,projectExternal,recoveryHistory,releasedView,propertiesFor} from './route-view.mjs';
import {ownershipFor} from './adapter-runtime.mjs';
import {enrichRoute} from './embedding-state.mjs';
import {releaseRecordedConfigurationUse} from './runtime-configuration-use.mjs';
import {gozarError,instructionAction,normalizeError,errorTargets} from './error-normalizer.mjs';
import {cleanupRecovery} from './embedding-projections.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
const optionalRead=async path=>{try{return await readRecord(path);}catch(error){if(error.code==='ENOENT')return null;throw error;}};
async function directory(home,create){const path=join(await canonicalHome(home,create),'operations');await trustedDirectory(path,create);await privateDirectory(path);return path;}
const checkRecord=record=>{
 if(record?.schemaVersion!==1||typeof record.owner!=='string'||typeof record.operationId!=='string'||typeof record.intentDigest!=='string'||!record.view?.handle)throw gozarError('provider_unavailable','The operation recovery record is unreadable');
 return record;
};
export function startingRoute(handle,target,operationId){
 return {...enrichRoute({handle,origin:null,published:null,state:'creating',ownership:handle.kind==='external'?'external-owned':'gozar-owned',properties:unknownProperties(),ingress:null,
  verification:{status:'unverified',checkedAt:null,vantage:'none',checks:[]},limits:{recommendedPollIntervalMs:1000,idleTimeoutMs:null},cleanup:{state:'none'}},{target}),operationId};
}
function newHandle(request){
 if(request.usage.kind==='attached')return {kind:'attached',id:`att_${randomBytes(8).toString('hex')}`,generation:1};
 if(request.usage.kind==='session'){const port=request.target.split(':').at(-1);return {kind:'session',id:`port-${port}:${randomUUID()}`,generation:1};}
 // A starting or refused request has no claim on a future allocation. Live generations start above zero.
 return {kind:'durable',id:request.usage.routeId,generation:0};
}
// Fresh proofs this incarnation may attempt for a route with no controller before the replay settles as recovery.
const REPROOF_ATTEMPTS=3;
export async function withRouteOperation(request,{registryId,embeddingServices,adapters,run,status,progress,prevalidate,startTimeoutMs=120_000,replayWait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}){
 if(request.operationId===undefined)return run(null);
 if(typeof request.operationId!=='string'||!request.operationId||request.operationId.length>256||typeof request.owner!=='string'||!request.owner)throw gozarError('invalid_input','A route operation needs a non-empty operationId and owner');
 const home=await canonicalHome(request.home,true),dir=await directory(home,true),path=join(dir,hash(JSON.stringify([request.owner,request.operationId]))+'.json');
 let winner=false;
 const record=await withExclusiveLock(join(dir,'.reservation-lock'),async()=>{
  const prior=await optionalRead(path);if(prior)checkRecord(prior);
  const grant=await peekConsentGrant({home,token:request.approval?.candidateToken});
  const providerId=request.providerId??grant?.adapterId??prior?.intent.providerId;
  if(!providerId)throw gozarError('consent_required','The operation needs a current exact provider approval');
  const external=ownershipFor(adapters?.find(a=>a.id===providerId)?.definition)==='external-owned';
  if(!prior&&prevalidate)await prevalidate({external});
  const configuration=await embeddingServices.readConfiguration({home,owner:request.owner,providerId});
  const intent={registryId,providerId,configurationRevision:configuration.revision,scopeId:configuration.scopeId,usage:request.usage,
    owner:request.owner,target:request.target,origin:request.origin??null,requirements:request.requirements,route:request.route??null,intent:request.intent??'create',
    consentFactsDigest:request.approval?.consentFactsDigest??grant?.consentFactsDigest??prior?.intent.consentFactsDigest??null,
    // A marked start is a different intent from an unmarked one or one with another mark, so a replay cannot swap the mark a
    // route's gate writes. Only a digest of the mark is kept here; the mark itself stays in the controller's bootstrap.
    ...(request.ingress!==undefined?{ingress:hash('gozar-route-mark:'+String(request.ingress?.mark))}:{})};
  const intentDigest=canonicalDigest(intent);
  if(prior){if(prior.intentDigest!==intentDigest)throw gozarError('operation_conflict','This operationId already names a different route intent');return prior;}
  const origin=request.origin??grant?.origin??(prior?.view.handle.kind==='external'?prior.view.handle.id:null);
  if(external&&!origin)throw gozarError('consent_required','An owner route needs the approved exact origin');
  const handle=external?{kind:'external',id:origin,generation:1}:newHandle(request);
  if(handle.kind==='durable'){const existing=await optionalRead(join(home,'routes',hash(handle.id)+'.json'));if(existing?.owner===request.owner)handle.generation=existing.generation;}
  const value={schemaVersion:1,owner:request.owner,operationId:request.operationId,intent,intentDigest,phase:'starting',view:startingRoute(handle,request.target,request.operationId)};
  await atomicWrite(path,value);winner=true;return value;
 },{waitSeconds:30});
 // Allocation completion and Stop persist under the same reservation lock.
 const persist=async value=>withExclusiveLock(join(dir,'.reservation-lock'),async()=>{
  const current=checkRecord(await readRecord(path));
  if(current.referenceCleanup)return pendingReferenceView(current,home);
  if(current.view.cleanup.state==='confirmed')return structuredClone(current.view);
  await atomicWrite(path,value);return structuredClone(value.view);
 },{waitSeconds:30});
 if(!winner){
  let currentRecord=record;
  // All replay decisions linearize at a current locked read, including immediate replies.
  // This observer never writes the stale status over the operation journal.
  const observe=async view=>withExclusiveLock(join(dir,'.reservation-lock'),async()=>{
   const current=checkRecord(await readRecord(path));
   if(current.owner!==record.owner||current.operationId!==record.operationId||current.intentDigest!==record.intentDigest||
      canonicalDigest(current.intent)!==current.intentDigest||current.view.handle.kind!==record.view.handle.kind||current.view.handle.id!==record.view.handle.id)
    throw gozarError('operation_conflict','The operation recovery identity changed');
   currentRecord=structuredClone(current);
   if(current.referenceCleanup)return pendingReferenceView(current,home);
   if(current.view.cleanup.state==='confirmed')return structuredClone(current.view);
   if(view&&view.handle?.kind==='durable'&&current.view.handle.kind==='durable'&&view.handle.id===current.view.handle.id&&
      Number.isSafeInteger(view.handle.generation)&&Number.isSafeInteger(current.view.handle.generation)&&
      current.view.handle.generation>view.handle.generation)return structuredClone(current.view);
   return view;
  },{waitSeconds:30});
  const immediate=await observe(null);
  if(immediate)return immediate;
  const waits=request.wait==='verified'||request.wait==='allocated';
  const timeout=Number.isFinite(startTimeoutMs)&&startTimeoutMs>=0?startTimeoutMs:120_000;
  const deadline=Date.now()+timeout;
  // Delays and readiness observations share this budget. Journal observations acquire
  // the independent reservation lock (up to 30s each); no lock spans status IO.
  const bounded=async action=>{
   if(!waits)return {value:await action()};
   const remaining=deadline-Date.now();if(remaining<=0)return {expired:true};
   let timer;
   try{
    const result=await Promise.race([
     Promise.resolve().then(action).then(value=>({value})),
     new Promise(resolve=>{timer=setTimeout(()=>resolve({expired:true}),remaining);}),
    ]);
    // A late IO completion cannot turn an elapsed deadline into success.
    return Date.now()>=deadline?{expired:true}:result;
   }catch(error){if(waits&&Date.now()>=deadline)return {expired:true};throw error;}
   finally{clearTimeout(timer);}
  };
  const recovery=()=>({...structuredClone(currentRecord.view),state:'uncertain',routeState:'cleanup-unconfirmed',published:null,ingress:null,
   verification:{...currentRecord.view.verification,status:'unverified'},cleanup:{state:'unconfirmed',nextAction:null}});
  const atDeadline=async()=>{
   const terminal=await observe(null);if(terminal)return terminal;
   // Historical settled failure is not a fresh readiness promise.
   if(currentRecord.phase==='recovery'&&(currentRecord.view.cleanup?.state!=='none'||currentRecord.view.verification?.status==='failed'))return structuredClone(currentRecord.view);
   const error=gozarError('provider_unavailable','The original route operation did not finish in time');
   // Never decorate an arbitrary (possibly frozen) provider error.
   error.route=currentRecord.phase==='starting'?recovery():structuredClone(currentRecord.view);
   throw error;
  };
  // True only when the route's own authority says another read cannot become verified.
  let stale=0,booted;
  const cannotProgress=async view=>{
   if(view.consentChange?.reason==='host-resolver-unavailable')return true;
   const asked=progress?await bounded(()=>progress({home,owner:record.owner,handle:view.handle})).catch(()=>({})):{};
   if(asked.value)return asked.value.viable===false;
   // No controller to ask: this incarnation's own fresh proofs are the evidence, and they must repeat.
   if(booted===undefined){
    const identity=await bounded(()=>embeddingServices.resolveIdentity({home})).catch(()=>({}));
    booted=identity.value??null;
   }
   const subject=view.verification?.subject;
   stale=booted&&subject&&subject.instanceId===booted.instanceId&&subject.bootId===booted.bootId?stale+1:0;
   return stale>=REPROOF_ATTEMPTS;
  };
  const readStatus=async handle=>{
   const view=await status({home,handle});
   if(!sameHandle(view?.handle,handle))throw gozarError('operation_conflict','The operation status identity changed');
   return {...view,operationId:request.operationId};
  };
  // Status may refresh proof; never call it while the winner owns startup.
  while(waits&&currentRecord.phase==='starting'){
   let delayed;
   try{delayed=await bounded(()=>replayWait(Math.min(150,Math.max(0,deadline-Date.now()))));}
   catch(error){
    const terminal=await observe(null);if(terminal)return terminal;
    if(currentRecord.phase!=='starting')break;
    const refusal=gozarError('provider_unavailable','The original route operation did not finish in time',undefined,error);
    refusal.route=recovery();throw refusal;
   }
   const terminal=await observe(null);if(terminal)return terminal;
   if(delayed.expired)return atDeadline();
  }
  for(;;){
   let refreshed;
   try{
    refreshed=await bounded(async()=>{
     try{return await readStatus(currentRecord.view.handle);}
     catch(error){
      if(error.code==='route_conflict'&&(!waits||Date.now()<deadline)){
       const reference=await operationReferenceForRoute({home,handle:currentRecord.view.handle});
       if(reference?.owner===record.owner&&reference.operationId===record.operationId&&(!waits||Date.now()<deadline))
        return readStatus(reference.handle);
      }
      throw error;
     }
    });
   }catch(error){
    const terminal=await observe(null);if(terminal)return terminal;
    if(!['route_not_found','provider_unavailable',...(currentRecord.phase==='starting'?['route_conflict']:[])].includes(error.code))throw error;
    // Creator loss remains a recovery read, including a stronger verified call.
    return observe(recovery());
   }
   if(refreshed.expired)return atDeadline();
   const view=await observe(refreshed.value);
   const live=view.cleanup?.state==='none'&&view.verification?.status!=='failed'&&
    !['released','failed','blocked'].includes(view.state);
   if(request.wait!=='verified'||!live||
      view.verification?.status==='verified'&&typeof view.published==='string'&&view.published.length>0)return view;
   // Creator loss: settle with the retained recovery view only on authority evidence, never on a bare unverified read.
   if(await cannotProgress(view))return observe(recoveryHistory(structuredClone(view),'The route creator is gone and its proof cannot progress; retry close with the retained handle.'));
   // Allocated is not verified: wait only for current live readiness, never
   // reallocate or demand publication from retained historical cleanup debt.
   let delayed;
   try{delayed=await bounded(()=>replayWait(Math.min(150,Math.max(0,deadline-Date.now()))));}
   catch(error){
    const terminal=await observe(null);if(terminal)return terminal;
    const refusal=gozarError('provider_unavailable','The original route operation did not finish in time',undefined,error);
    refusal.route=structuredClone(currentRecord.view);throw refusal;
   }
   const terminal=await observe(null);if(terminal)return terminal;
   if(delayed.expired)return atDeadline();
  }
 }
 try{
  const view=await run(record.view.handle);
  // ensure may have returned an existing durable rule. Its own operation receives the close receipt.
  if(view.handle?.kind==='durable' && view.operationId && view.operationId!==request.operationId)
   record.durableOperationId=view.operationId;
  record.view={...view,operationId:request.operationId};record.phase='allocated';return await persist(record);
 }
 catch(error){
  record.phase='recovery';let recovered=error.route;
  if(!recovered)try{recovered=await status({home,handle:record.view.handle});}catch(statusError){
   if(statusError.code==='route_conflict'){
    // Follow a committed restoration only for the exact operation and owner.
    try{
     const reference=await operationReferenceForRoute({home,handle:record.view.handle});
     if(reference?.owner===record.owner&&reference.operationId===record.operationId)
      recovered=await status({home,handle:reference.handle});
    }catch{}
   }
  }
  // A missing approval refuses a new address before allocation. Generation zero alone is not proof:
  // a failed replacement can still have a provider rule to account for.
  if(!recovered&&record.view.handle.kind==='durable'&&record.view.handle.generation===0&&!request.approval&&error.code==='consent_required'){
   recovered=releasedView(record.view,record.view.handle);
   recovered.cleanup.message='Nothing was opened.';
  }
  record.view=recovered?{...recovered,operationId:request.operationId}:{...record.view,state:'uncertain',routeState:'cleanup-unconfirmed',cleanup:{state:'unconfirmed',nextAction:null},published:null};
  // A failure whose own view confirms cleanup (a refusal before any resource existed) is settled, not retained as recovery debt.
  if(recovered&&record.view.cleanup?.state==='confirmed')record.phase='terminal';
  // Mapping e.g. port_occupied to route_conflict creates a new error. Attach the recovery handle
  // to that error so a caller need not reconstruct this request from an earlier route's receipt.
  if(record.view.handle.kind==='durable'&&Object.hasOwn(errorTargets,error.code))error=normalizeError(error);
  error.route=await persist(record);throw error;
 }
}

export async function operationReferenceForRoute({home,handle}={}){
 if(typeof home!=='string'||!handle)return null;
 let record,owner,operationId,currentHandle=handle;
 if(handle.kind==='durable'){record=await optionalRead(join(home,'routes',hash(handle.id)+'.json'));owner=record?.owner;operationId=record?.operationId;if(record)currentHandle={...handle,generation:record.generation};}
 else if(handle.kind==='attached'){
  if(!/^att_[a-f0-9]{16}$/.test(handle.id))return null;
  record=await optionalRead(join(home,'attached',handle.id,'bootstrap.json'));
  if(record?.id!==handle.id||
     !sameHandle(record.handle??{kind:record.kind??'attached',id:record.id,generation:record.generation??1},handle))return null;
  owner=record.owner;operationId=record.operationId;
 }
 else if(handle.kind==='session'){
  const name=handle.id.split(':')[0];if(!/^port-[0-9]+$/.test(name))return null;
  const root=join(home,name);
  record=await optionalRead(join(root,'bootstrap.json'));
  if(!record)return null;
  if(record.execution==='generic-session-v1'){
   if(record.id!==handle.id||!sameHandle(record.handle,handle))return null;
  }else if(record.handle||record.embedding?.handle){
   if(!sameHandle(record.handle??record.embedding.handle,handle))return null;
  }else{
   const journal=await optionalRead(join(root,'session.json'));
   const id=journal?.snapshot?.sessionId;
   if(typeof id!=='string'||!id||!sameHandle({kind:'session',id:name+':'+id,generation:1},handle))return null;
  }
  owner=record.owner;operationId=record.operationId;
 }
 else if(handle.kind==='external'){record=await optionalRead(join(home,'services',hash(handle.id)+'.json'));owner=record?.embedding?.request.owner;operationId=record?.embedding?.operationId;}
 return typeof owner==='string'&&typeof operationId==='string'?{owner,operationId,handle:currentHandle}:null;
}
/** Find the already scoped route demand without copying a view or creating an association. */
export async function routeGuidanceScope({ home, owner, handle }, view, registryId, beforeClose = null) {
  if (!view.operationId || !sameHandle(view.handle, handle)) return null;
  const reference = await operationReferenceForRoute({ home, handle }) ??
    (view.cleanup.state === 'confirmed' ? beforeClose : null);
  if (!reference || reference.operationId !== view.operationId || !sameHandle(reference.handle, handle)) return null;
  if (owner !== undefined && owner !== reference.owner) return null;
  let dir;
  try { dir = await directory(home, false); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const record = await optionalRead(join(dir, hash(JSON.stringify([reference.owner, reference.operationId])) + '.json'));
  if (!record || record.owner !== reference.owner || record.operationId !== reference.operationId ||
      !sameHandle(record.view.handle, handle) || record.intent?.registryId !== registryId ||
      record.intent.owner !== reference.owner || canonicalDigest(record.intent) !== record.intentDigest) return null;
  if (record.view.cleanup.state === 'confirmed' && view.cleanup.state !== 'confirmed') return null;
  return record.intent;
}

export async function recordOperationView({home,view,reference}){
 if(!reference)return view;
 let dir;try{dir=await directory(home,false);}catch(error){if(error.code==='ENOENT')return view;throw error;}
 return withExclusiveLock(join(dir,'.reservation-lock'),async()=>{
  const path=join(dir,hash(JSON.stringify([reference.owner,reference.operationId]))+'.json'),record=await optionalRead(path);if(!record)return view;checkRecord(record);
  if(record.view.handle.kind!==view.handle.kind||record.view.handle.id!==view.handle.id)return view;
  if(record.owner!==reference.owner||record.operationId!==reference.operationId||
     (reference.handle!==undefined&&!sameHandle(reference.handle,view.handle)))return view;
  if(record.view.handle.generation!==view.handle.generation){
   // A committed durable restoration may precede its operation-journal update.
   // The facade obtained this exact reference before generation-fenced close.
   if(!sameHandle(reference.handle,view.handle)||view.handle.kind!=='durable'||record.view.handle.generation>=view.handle.generation||
      !Number.isSafeInteger(view.handle.generation)||record.phase==='terminal')return view;
   // A replacement committed during close dominates this older reply.
   const current=await operationReferenceForRoute({home,handle:view.handle});
   if(current&&(!sameHandle(current.handle,view.handle)||current.owner!==reference.owner||
      current.operationId!==reference.operationId))return view;
   if(!current&&(view.state!=='released'||view.cleanup?.state!=='confirmed'))return view;
  }
  if(record.referenceCleanup)return pendingReferenceView(record,await canonicalHome(home,false));
  record.view={...view,operationId:record.operationId};record.phase=view.cleanup.state==='confirmed'?'terminal':'recovery';await atomicWrite(path,record);return record.view;
 },{waitSeconds:30});
}


const sameHandle=(a,b)=>a?.kind===b?.kind&&a?.id===b?.id&&a?.generation===b?.generation;
export function referenceCleanupDebt(view){
 return {...view,state:'uncertain',routeState:'cleanup-unconfirmed',published:null,ingress:null,
  verification:{...view.verification,status:'unverified',results:(view.verification?.results??[]).map(row=>({...row,status:'unknown'}))},
  cleanup:{state:'unconfirmed',nextAction:instructionAction('retry-reference-release','Retry configuration reference release',
   'Call closeRoute with this exact retained handle and mode remove; resource removal is already recorded.')}};
}
function validReferenceRecord(record){
 checkRecord(record);
 if(record.intent?.owner!==record.owner||canonicalDigest(record.intent)!==record.intentDigest||
    typeof record.intent.registryId!=='string'||!record.intent.registryId||
    typeof record.intent.providerId!=='string'||!record.intent.providerId||
    !['attached','session'].includes(record.view.handle.kind))
  throw gozarError('cleanup_debt','The recorded configuration reference scope cannot be verified');
 return record;
}
// Ordinary writers may observe debt but only exact metadata retry may finish it.
function pendingReferenceView(record,home){
 validReferenceRecord(record);
 const pending=record.referenceCleanup,handle=record.view.handle;
 const expected={registryId:record.intent.registryId,home,owner:record.owner,providerId:record.intent.providerId,handle};
 if(!pending||pending.intentDigest!==record.intentDigest||!sameHandle(pending.handle,handle)||
    canonicalDigest(pending.scope)!==canonicalDigest(expected)||!sameHandle(pending.resourceView?.handle,handle)||
    pending.resourceView?.cleanup?.state!=='confirmed'||pending.resourceView.operationId!==record.operationId)
  throw gozarError('cleanup_debt','Recorded resource-removal evidence does not match this reference');
 return referenceCleanupDebt(structuredClone(pending.resourceView));
}
/** Called only after confirmed provider absence from viewClose or validated controller removal evidence. */
export async function recordPendingReferenceCleanup({home,view,reference,scope}){
 if(!reference)return referenceCleanupDebt(view);
 home=await canonicalHome(home,false);
 const dir=await directory(home,false),path=join(dir,hash(JSON.stringify([reference.owner,reference.operationId]))+'.json');
 return withExclusiveLock(join(dir,'.reservation-lock'),async()=>{
  const record=validReferenceRecord(await readRecord(path));
  if(record.owner!==reference.owner||record.operationId!==reference.operationId||
     !sameHandle(record.view.handle,view.handle)||view.cleanup?.state!=='confirmed')
   throw gozarError('route_conflict','Reference cleanup does not match the recorded operation');
  const expectedScope={registryId:record.intent.registryId,home,owner:record.owner,
   providerId:record.intent.providerId,handle:record.view.handle};
  if(scope!==undefined&&(canonicalDigest(scope)!==canonicalDigest(expectedScope)||
     !sameHandle(reference.handle,view.handle)))
   throw gozarError('route_conflict','Removal evidence scope does not match the operation intent');
  if(record.referenceCleanup)return pendingReferenceView(record,home);
  if(record.phase==='terminal'&&record.view.cleanup.state==='confirmed')return structuredClone(record.view);
  const resourceView={...view,published:null,ingress:null,verification:{...view.verification,status:'unverified'},operationId:record.operationId};
  record.referenceCleanup={intentDigest:record.intentDigest,handle:structuredClone(view.handle),
   scope:{registryId:record.intent.registryId,home,owner:record.owner,providerId:record.intent.providerId,handle:structuredClone(view.handle)},
   resourceView};
  record.view=referenceCleanupDebt(resourceView);record.phase='recovery';
  await atomicWrite(path,record);return record.view;
 },{waitSeconds:30});
}
const addressKey=handle=>JSON.stringify([handle.kind,handle.id]);
// Unresolved records always participate, including siblings without a cleanup milestone.
function terminalAddress(record){
 const {handle,state,cleanup}=record.view;
 if(record.phase==='terminal'&&!record.referenceCleanup&&state==='released'&&cleanup?.state==='confirmed'&&
    typeof handle.kind==='string'&&typeof handle.id==='string')return addressKey(handle);
}
function operations(dir,entries,{handle,retained=false}={}){
 const names=entries.filter(entry=>entry.isFile()&&/^[a-f0-9]{64}\.json$/.test(entry.name)).map(entry=>entry.name);
 return historyRecords(dir,names,(value,name)=>{
  const record=checkRecord(value);
  if(name!==hash(JSON.stringify([record.owner,record.operationId]))+'.json'){
   if(retained)throw gozarError('provider_unavailable','The operation recovery filename does not match its identity');
   throw gozarError('cleanup_debt','Operation filename mismatch');
  }
  return record;
 },{address:handle&&addressKey(handle),keyOf:terminalAddress});
}

/** A private library-written milestone, never caller flags, authorizes metadata-only recovery. */
export async function retryRecordedReferenceCleanup({home,handle,owner}={},runtime={}){
 if(!['attached','session'].includes(handle?.kind))return null;
 try{home=await canonicalHome(home,false);}catch(error){if(error.code==='ENOENT')return null;throw error;}
 let dir;try{dir=await directory(home,false);}catch(error){if(error.code==='ENOENT')return null;throw error;}
 return withExclusiveLock(join(dir,'.reservation-lock'),async()=>{
  const matches=[];
  for await(const record of operations(dir,await readdir(dir,{withFileTypes:true}),{handle})){
   if(!sameHandle(record.view.handle,handle)||(owner!==undefined&&owner!==record.owner))continue;
   const path=join(dir,hash(JSON.stringify([record.owner,record.operationId]))+'.json');
   matches.push({path,record});
  }
  if(!matches.length)return null;
  // A settled sibling has no remaining authority to release configuration use.
  // Every unresolved sibling still participates, even without a cleanup milestone.
  const unresolved=matches.filter(({record})=>record.referenceCleanup||record.phase!=='terminal'||
   record.view.state!=='released'||record.view.cleanup?.state!=='confirmed');
  if(unresolved.length>1)throw gozarError('cleanup_debt','Ambiguous reference cleanup ownership');
  const {path,record}=unresolved[0]??matches[0],pending=record.referenceCleanup;
  if(!pending)return record.phase==='terminal'&&record.view.cleanup?.state==='confirmed'?structuredClone(record.view):null;
  validReferenceRecord(record);
  const expected={registryId:record.intent.registryId,home,owner:record.owner,providerId:record.intent.providerId,handle:record.view.handle};
  if(pending.intentDigest!==record.intentDigest||!sameHandle(pending.handle,handle)||
     canonicalDigest(pending.scope)!==canonicalDigest(expected)||!sameHandle(pending.resourceView?.handle,handle)||
     pending.resourceView?.cleanup?.state!=='confirmed'||pending.resourceView.operationId!==record.operationId)
   throw gozarError('cleanup_debt','Recorded resource-removal evidence does not match this reference');
  try{
   if(pending.metadataReleased!==true){
    await releaseRecordedConfigurationUse(pending.scope,runtime);
    pending.metadataReleased=true;
    await atomicWrite(path,record);
   }
   await runtime.afterReferenceRelease?.();
   const {finalizeRecoveredRemoval}=await import('./attached-route.mjs');
   await finalizeRecoveredRemoval(pending.scope);
  }
  catch(cause){
   record.view=referenceCleanupDebt(pending.resourceView);record.phase='recovery';await atomicWrite(path,record);
   const error=gozarError('cleanup_debt','Resource removal is confirmed but configuration reference release failed',record.view.cleanup.nextAction,cause);
   error.route=structuredClone(record.view);throw error;
  }
  record.view={...pending.resourceView,state:'released',routeState:'inactive',cleanup:cleanupRecovery({state:'confirmed'},pending.resourceView?.handle)};
  record.phase='terminal';delete record.referenceCleanup;await atomicWrite(path,record);
  return structuredClone(record.view);
 },{waitSeconds:30});
}

/** A missing route file alone proves nothing. Check the matching operations. */
export async function retainedOperationView({home,handle,owner}={}){
 if(!['durable','attached','session'].includes(handle?.kind))return null;
 let dir;
 try{dir=await directory(home,false);}catch(error){if(error.code==='ENOENT')return null;throw error;}
 const matches=[];
 for await(const record of operations(dir,await readdir(dir,{withFileTypes:true}),{handle,retained:true})){
  const ref=record.view.handle;
  if(ref.kind!==handle.kind||ref.id!==handle.id||ref.generation!==handle.generation||
    (owner!==undefined&&record.owner!==owner))continue;
  matches.push(record);
 }
 if(!matches.length)return null;
 // Older releases reused generations. Only an explicit link from a successful ensure to the exact
 // operation that owned this rule lets two requests share a confirmed removal.
 const terminal=record=>record.phase==='terminal'&&record.view.state==='released'&&record.view.cleanup?.state==='confirmed';
 const receipts=matches.filter(terminal);
 const debt=matches.find(record=>!terminal(record)&&!(
  handle.kind==='durable'&&record.phase==='allocated'&&record.view.cleanup?.state==='none'&&
  receipts.some(receipt=>receipt.owner===record.owner&&receipt.operationId===record.durableOperationId)));
 if(debt)return recoveryHistory(structuredClone(debt.view),'Retained operation has no confirmed provider absence; retry cleanup with the original provider available.');
 // The bare handle cannot tell us which of several old operations the caller meant.
 if(handle.kind==='durable'&&matches.length>1){
  const closed=releasedView(null,handle);
  if(handle.generation===0)closed.cleanup.message='Nothing was opened.';
  return closed;
 }
 return structuredClone(receipts[0].view);
}

/**
 * Whether `view` is the confirmed end of an earlier opening of a durable address that has a record again.
 * Legacy records restarted at generation 1, so compare operation IDs when both are known.
 */
function endedBefore(view,standing){
 if(!standing||view.state!=='released'||view.cleanup?.state!=='confirmed')return false;
 return view.operationId&&standing.operationId?view.operationId!==standing.operationId:view.handle.generation!==standing.handle.generation;
}

/** Read current cached controller evidence only; never refresh proof or invoke providers. */
export async function listRecordedRoutes({home,owner}={},deps={},retained){
 if(owner!==undefined&&(typeof owner!=='string'||!owner))throw gozarError('invalid_input','owner must be a non-empty string');
 home=await canonicalHome(home,false);
 const routes=new Map(),priorities=new Map(),current=new Map(),standing=new Map();
 const routeKey=addressKey;
 const read=inventoryReader();
 const optional=path=>{try{return read(path);}catch(error){if(error.code==='ENOENT')return null;throw error;}};
 const history=view=>view.state==='released'&&view.cleanup?.state==='confirmed'?view:
  recoveryHistory(view,'Current cached authority unavailable; retained evidence only.');
 const put=(view,priority=0)=>{
  const key=routeKey(view.handle),previous=routes.get(key);
  if(endedBefore(view,standing.get(key)))return;
  if(previous&&(previous.handle.generation>view.handle.generation||
   previous.handle.generation===view.handle.generation&&(priorities.get(key)??0)>priority))return;
  routes.set(key,{...view,operationId:view.operationId??null});priorities.set(key,priority);
 };
 const names=async dir=>{try{await trustedDirectory(dir,false);return await readdir(dir,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return [];throw error;}};
 const lifecycle=async final=>{
  const dir=join(home,'operations');
  for await(const record of operations(dir,await names(dir))){
   if(owner!==undefined&&record.owner!==owner)continue;
   if(record.referenceCleanup)put(pendingReferenceView(record,home),50);
   else if(record.phase==='terminal'&&record.view.state==='released'&&record.view.cleanup?.state==='confirmed')put(record.view,40);
   // A terminal receipt belongs to one operation. It cannot settle a sibling's debt.
   else put(history(record.view),record.view.cleanup?.state==='unconfirmed'?50:0);
  }
  for(const record of await cleanupRecords(home)){
   if(owner!==undefined&&record.scope.owner!==owner)continue;
   if(final)retained?.push(record);
   put(record.view,record.phase==='terminal'?40:record.phase==='resource-removed'?30:-1);
  }
 };
  const boundContext=bootstrap=>typeof deps.registryId==='string'&&deps.registryId.length>0&&bootstrap?.registryId===deps.registryId&&
   Array.isArray(deps.adapters)&&deps.adapters.some(adapter=>adapter.id===bootstrap.adapterId);
 // The generic controller authenticates the live incarnation. A subsequent disk
 // binding check prevents a replacement during the await from acquiring its reply.
 const observe=async(root,bootstrap,handle,fallback,savedRelease)=>{
  if(!boundContext(bootstrap))return history(fallback);
  try{
   const {observeAttachedRoute}=await import('./attached-route.mjs');
   const view=await observeAttachedRoute({home,owner:bootstrap.owner,handle});
   const expiresAtMs=bootstrap.expiresAtMs??null;
   const after=await optionalRead(join(root,'bootstrap.json'));
   if(!after||canonicalDigest(after)!==canonicalDigest(bootstrap)||!sameHandle(view.handle,handle))
    throw gozarError('route_conflict','Controller binding changed during enumeration');
   current.set(routeKey(handle),{view,expiresAtMs,root,bootstrap,savedRelease});
   return view;
  }catch(error){
   if(error.code==='route_conflict')throw error;
   return history(fallback);
  }
 };
 // A reused PID cannot speak for this address. When its control record or its process
 // can't be read, the controller is asked, and its silence leaves the saved record.
 const controllerAlive=async root=>{
  try{
   const control=optional(join(root,'control.json'));
   if(!Number.isSafeInteger(control?.pid)||control.pid<1||!control.startIdentity)return false;
   return !await processEnded(control.pid)&&await processIdentity(control.pid)===control.startIdentity;
  }catch{return true;}
 };
 // A saved release stands unless a controller is left that could still take it back.
 const cached=async(root,bootstrap,handle,record)=>{
  if(record.resourceRemoval)return referenceCleanupDebt(record.lastView);
  const released=record.phase==='released'||record.lastView.cleanup?.state==='confirmed';
  if(released&&(!boundContext(bootstrap)||!await controllerAlive(root)))return record.lastView;
  return observe(root,bootstrap,handle,record.lastView,released?record:undefined);
 };
 await lifecycle(false);
 for await(const entry of batches(await names(join(home,'attached')))){
  if(!entry.isDirectory()||!/^att_[a-f0-9]{16}$/.test(entry.name))continue;
  const root=join(home,'attached',entry.name),bootstrap=read(join(root,'bootstrap.json'));
  if(owner!==undefined&&bootstrap.owner!==owner)continue;
  const record=optional(join(root,'state.json')),handle={kind:'attached',id:entry.name,generation:1};
  if(!record?.lastView?.handle||!sameHandle(record.handle,handle)||!sameHandle(record.lastView.handle,handle)||
     bootstrap.id!==entry.name||bootstrap.home!==home||typeof bootstrap.owner!=='string')
   throw gozarError('provider_unavailable','The attached recovery binding is unreadable');
  const view=await cached(root,bootstrap,handle,record);
  put({...view,operationId:bootstrap.operationId??view.operationId??null},record.resourceRemoval?30:view.cleanup?.state==='confirmed'?40:10);
 }
 for(const entry of await names(join(home,'routes'))){
  if(!entry.isFile()||!/^[a-f0-9]{64}\.json$/.test(entry.name))continue;
  const record=await readRecord(join(home,'routes',entry.name));
  if(record?.schemaVersion!==1||typeof record.routeId!=='string'||!record.routeId||record.ownership!=='gozar-owned'||typeof record.owner!=='string'||!record.owner||!Number.isSafeInteger(record.generation)||record.generation<1||entry.name!==hash(record.routeId)+'.json')throw gozarError('provider_unavailable','The durable route record is unreadable');
  if(owner!==undefined&&record.owner!==owner)continue;
  const handle={kind:'durable',id:record.routeId,generation:record.generation};
  const tombstone=record.state==='suspended'?await optionalRead(join(home,'routes',hash(record.routeId)+'.stopped')):null;
  const reason=tombstone?.routeId===record.routeId&&tombstone.reason==='ended-outside'?'ended-outside':undefined;
  // A confirmed pause reserves the slot. It has neither a live proof nor an
  // outstanding removal. Other records are history until the next observation.
  const paused=record.state==='suspended'&&record.intent&&!record.receipt&&!record.cleanupDebt;
  const saved=projectDurable({...record,reason,...(paused?{verification:null}:{})},{handle,properties:unknownProperties()});
  const view=paused?saved:history(saved);
  const key=routeKey(handle);standing.set(key,view);
  if(routes.has(key)&&endedBefore(routes.get(key),view))routes.delete(key);
  put(view,10);
 }
 for await(const entry of batches(await names(home))){
  if(!entry.isDirectory()||!/^port-[0-9]+$/.test(entry.name))continue;
  const root=join(home,entry.name),bootstrap=optional(join(root,'bootstrap.json'));
  if(!bootstrap||(owner!==undefined&&bootstrap.owner!==owner))continue;
  if(bootstrap.execution==='generic-session-v1'){
   const handle=bootstrap.handle,record=optional(join(root,'state.json'));
   if(handle?.kind!=='session'||typeof handle.id!=='string'||!handle.id.startsWith(entry.name+':')||handle.generation!==1||
      bootstrap.home!==home||!record?.lastView||!sameHandle(record.handle,handle)||!sameHandle(record.lastView.handle,handle))
    throw gozarError('provider_unavailable','The generic session recovery binding is unreadable');
   const view=await cached(root,bootstrap,handle,record);
   put({...view,operationId:bootstrap.operationId??view.operationId??null},record.resourceRemoval?30:view.cleanup?.state==='confirmed'?40:10);
   continue;
  }
  // A session recorded by an earlier version: history only. Its controller is never run or asked, and a record that cannot
  // be read is an error, never a sign that the provider resource is gone.
  const journal=optional(join(root,'session.json'));
  if(!journal?.snapshot)throw gozarError('provider_unavailable','The earlier-version session recovery snapshot is unreadable');
  const handle={kind:'session',id:entry.name+':'+journal.snapshot.sessionId,generation:1};
  const fallback=projectSession(journal.embeddingView??{snapshot:journal.snapshot},{handle,properties:unknownProperties()});
  put({...history(fallback),operationId:bootstrap.operationId??fallback.operationId??null},10);
 }
 for(const entry of await names(join(home,'services'))){
  if(!entry.isFile()||!/^[a-f0-9]{64}\.json$/.test(entry.name))continue;
  const record=await readRecord(join(home,'services',entry.name));
  if(record.ownership!=='external-owned'||typeof record.origin!=='string')throw gozarError('provider_unavailable','The owner-route recovery record is unreadable');
  if(owner!==undefined&&record.embedding?.request.owner!==owner)continue;
  put(history(projectExternal(record,{handle:{kind:'external',id:record.origin,generation:record.generation??0}})),10);
 }
 // Re-read lifecycle after every controller await has completed. Exact removal
 // and terminal records dominate cached views; prepared remains fallback only.
 for(const [key,observed] of current){
  const after=await optionalRead(join(observed.root,'bootstrap.json'));
  if(!after||canonicalDigest(after)!==canonicalDigest(observed.bootstrap)){
   put(history(observed.view),20);continue;
  }
  const record=await optionalRead(join(observed.root,'state.json'));
  if(!record){put(history(observed.view),20);continue;}
  if(!sameHandle(record.handle,observed.view.handle))throw gozarError('route_conflict','Controller generation changed');
  if(record.resourceRemoval)put(referenceCleanupDebt(record.lastView),30);
  // Only a new release can supersede the controller that answered after
  // this exact saved release. Later removal receipts still take precedence.
  else if(observed.savedRelease&&canonicalDigest(record)===canonicalDigest(observed.savedRelease))continue;
  else if(record.phase==='released'||record.lastView?.cleanup?.state==='confirmed')put(record.lastView,40);
  else if(record.phase==='failed'||record.phase==='blocked')put(history(observed.view),20);
 }
 await lifecycle(true);
 const now=Date.now();
 return {routes:[...routes.values()].map(view=>{
  const observed=current.get(routeKey(view.handle));
  if(!observed||!sameHandle(observed.view.handle,view.handle)||(priorities.get(routeKey(view.handle))??0)>=30)return view;
  // A controller that answered and is still allocating has published nothing and holds no proof to expire.
  // The exception is attached only: a creating session keeps ordinary session semantics, and a missing
  // session expiry never proves an attached kind.
  if(view.handle.kind==='attached'&&view.state==='creating'&&view.cleanup?.state==='none'&&view.published===null&&view.origin===null&&
    (observed.expiresAtMs===null||Number.isFinite(observed.expiresAtMs)&&observed.expiresAtMs>now))return view;
  const until=view.verification?.validUntil;
  if(view.state!=='usable'||view.cleanup?.state!=='none'||view.verification?.status!=='verified'||view.consentChange||
    until?.known!==true||!Number.isFinite(Date.parse(until.value))||Date.parse(until.value)<=now||
    observed.expiresAtMs!==null&&(!Number.isFinite(observed.expiresAtMs)||observed.expiresAtMs<=now))return history(view);
  return view;
 })};
}


// Cleanup-only authority is separate from optional allocation operation intents.
async function cleanupDirectory(home,create=false){
 const dir=join(await canonicalHome(home,create),'reference-cleanup');
 await trustedDirectory(dir,create);await privateDirectory(dir);return dir;
}
const cleanupKey=handle=>hash(JSON.stringify([handle.kind,handle.id,handle.generation]));
function checkCleanupRecord(record,home,name){
 const scope=record?.scope,handle=scope?.handle;
 if(record?.schemaVersion!==1||record.kind!=='configuration-reference-cleanup'||
    !['prepared','resource-removed','terminal'].includes(record.phase)||
    !['attached','session'].includes(handle?.kind)||typeof handle.id!=='string'||!handle.id||
    !Number.isSafeInteger(handle.generation)||handle.generation<1||
    typeof scope.owner!=='string'||!scope.owner||typeof scope.providerId!=='string'||!scope.providerId||
    typeof scope.registryId!=='string'||!scope.registryId||scope.home!==home||
    record.scopeDigest!==canonicalDigest(scope)||name!==cleanupKey(handle)+'.json'||
    !sameHandle(record.view?.handle,handle))
  throw gozarError('cleanup_debt','The private cleanup reference cannot be verified');
 if(record.phase!=='prepared'&&(!sameHandle(record.resourceView?.handle,handle)||record.resourceView?.cleanup?.state!=='confirmed'))
  throw gozarError('cleanup_debt','The resource-removal receipt cannot be verified');
 if(record.phase==='terminal'&&(record.view.state!=='released'||record.view.cleanup?.state!=='confirmed'))
  throw gozarError('cleanup_debt','Terminal cleanup evidence cannot be verified');
 return record;
}
async function cleanupRecords(home,{handle}={}){
 let dir;try{dir=await cleanupDirectory(home);}catch(error){if(error.code==='ENOENT')return [];throw error;}
 const rows=[],names=[];
 for(const entry of await readdir(dir,{withFileTypes:true})){
  // The lock keeps its own files here, while a stop runs and after one was killed. They carry no cleanup authority.
  if(entry.isFile()&&isProcessLockName('.cleanup-lock',entry.name))continue;
  // journal.atomicWrite creates only regular <record>.UUIDv4.tmp siblings.
  // Never read them as authority; symlinks and malformed authoritative records still fail closed.
  if(entry.isFile()&&/^[a-f0-9]{64}\.json\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/.test(entry.name))continue;
  if(!entry.isFile()||!/^[a-f0-9]{64}\.json$/.test(entry.name))throw gozarError('cleanup_debt','Unexpected cleanup reference entry');
  names.push(entry.name);
 }
 for await(const row of historyRecords(dir,names,(record,name)=>checkCleanupRecord(record,home,name),
   {address:handle&&addressKey(handle),keyOf:terminalAddress}))rows.push(row);
 return rows;
}
export async function cleanupReferenceRecord({home,owner,handle}={},runtime={}){
 if(!['attached','session'].includes(handle?.kind))return null;
 try{home=await canonicalHome(home,false);}catch(error){if(error.code==='ENOENT')return null;throw error;}
 const rows=(await cleanupRecords(home,{handle})).filter(row=>row.scope.handle.kind===handle.kind&&row.scope.handle.id===handle.id);
 if(!rows.length)return null;
 const row=rows.find(row=>sameHandle(row.scope.handle,handle));
 if(!row||owner!==undefined&&row.scope.owner!==owner)throw gozarError('route_conflict','Cleanup reference belongs to another handle or owner');
 return admitCleanupReference(row,runtime);
}
// Confirmation can replace a pending record while the listing holds the old
// descriptor. Reopen just that name, without rescanning the cleanup directory.
export async function currentCleanupReference(row,runtime){
 if(row.phase!=='terminal'){
  const {home,handle}=row.scope,name=cleanupKey(handle)+'.json';
  const current=checkCleanupRecord(await readRecord(join(await cleanupDirectory(home),name)),home,name);
  if(current.scopeDigest!==row.scopeDigest)throw gozarError('route_conflict','Cleanup scope changed');
  row=current;
 }
 return admitCleanupReference(row,runtime);
}
async function admitCleanupReference(row,runtime){
 const {cleanupAdmitted}=await import('./registry-lineage.mjs');
 // Once this library released the recorded use, that release is the record of its admission: the held use it proved is gone.
 // The release follows a recorded address removal, so a record still prepared is admitted like any other.
 const released=row.metadataReleased===true&&row.phase!=='prepared';
 if(runtime.registryId!==undefined&&!released&&!await cleanupAdmitted(row.scope.registryId,row.scope,runtime))
  throw gozarError('cleanup_debt','Cleanup registry no longer matches');
 return row;
}
export async function prepareCleanupReference(scope){
 const home=await canonicalHome(scope.home,false),dir=await cleanupDirectory(home,true),name=cleanupKey(scope.handle)+'.json';
 return withExclusiveLock(join(dir,'.cleanup-lock'),async()=>{
  const prior=await optionalRead(join(dir,name));
  if(prior){checkCleanupRecord(prior,home,name);if(canonicalDigest(scope)!==prior.scopeDigest)throw gozarError('route_conflict','Cleanup scope changed');return prior;}
  const record={schemaVersion:1,kind:'configuration-reference-cleanup',scope:structuredClone(scope),scopeDigest:canonicalDigest(scope),
   phase:'prepared',view:recoveryHistory(startingRoute(scope.handle,null),'Resource removal is not confirmed; retry close with the exact retained handle.')};
  checkCleanupRecord(record,home,name);await atomicWrite(join(dir,name),record);return record;
 },{waitSeconds:30});
}
export async function recordCleanupRemoval(scope,view){
 const home=await canonicalHome(scope.home,false),dir=await cleanupDirectory(home),name=cleanupKey(scope.handle)+'.json';
 return withExclusiveLock(join(dir,'.cleanup-lock'),async()=>{
  const record=checkCleanupRecord(await readRecord(join(dir,name)),home,name);
  if(record.scopeDigest!==canonicalDigest(scope)||!sameHandle(view.handle,scope.handle)||view.cleanup?.state!=='confirmed')
   throw gozarError('cleanup_debt','Cleanup removal receipt does not match');
  if(record.phase==='terminal')return record;
  record.resourceView={...view,published:null,ingress:null,verification:{...view.verification,status:'unverified'}};
  record.view=referenceCleanupDebt(record.resourceView);record.phase='resource-removed';
  await atomicWrite(join(dir,name),record);return record;
 },{waitSeconds:30});
}
export async function retryCleanupReference(request,runtime){
 const found=await cleanupReferenceRecord(request,runtime);
 if(!found||found.phase==='prepared')return null;
 const home=found.scope.home,dir=await cleanupDirectory(home),name=cleanupKey(found.scope.handle)+'.json';
 return withExclusiveLock(join(dir,'.cleanup-lock'),async()=>{
  const record=checkCleanupRecord(await readRecord(join(dir,name)),home,name);
  if(record.scopeDigest!==found.scopeDigest)throw gozarError('cleanup_debt','Cleanup scope changed during retry');
  if(record.phase==='terminal')return structuredClone(record.view);
  if(record.phase!=='resource-removed')return null;
  try{
   if(record.metadataReleased!==true){
    await releaseRecordedConfigurationUse(record.scope,runtime);
    record.metadataReleased=true;
    await atomicWrite(join(dir,name),record);
   }
   await runtime.afterReferenceRelease?.();
   const {finalizeRecoveredRemoval}=await import('./attached-route.mjs');
   await finalizeRecoveredRemoval(record.scope);
  }
  catch(cause){const error=gozarError('cleanup_debt','Resource removed but exact configuration reference remains',record.view.cleanup.nextAction,cause);error.route=structuredClone(record.view);throw error;}
  record.view={...record.resourceView,state:'released',routeState:'inactive',cleanup:cleanupRecovery({state:'confirmed'},record.resourceView?.handle)};
  record.phase='terminal';await atomicWrite(join(dir,name),record);return structuredClone(record.view);
 },{waitSeconds:30});
}
