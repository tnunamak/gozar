// Bounded operation-journal tests. Effects are observed by a separate ledger;
// these do not claim provider integration, real publication or consent testing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir,readFile,mkdir,lstat,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {withRouteOperation,recordOperationView,startingRoute,recordPendingReferenceCleanup,retryRecordedReferenceCleanup,listRecordedRoutes} from '../../packages/gozar-node/route-operations.mjs';

const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const missing=()=>Object.assign(new Error('Creator unavailable'),{code:'provider_unavailable'});
async function fixture(t){
 const parent=join(homedir(),'.tmp0700');
 try{await mkdir(parent,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
 const parentInfo=await lstat(parent);
 assert.ok(parentInfo.isDirectory()&&!parentInfo.isSymbolicLink());
 assert.equal(parentInfo.uid,process.getuid());assert.equal(parentInfo.mode&0o777,0o700);
 const home=await mkdtemp(join(parent,'op-')),original=await lstat(home);
 t.after(async()=>{
  const current=await lstat(home);
  assert.ok(current.isDirectory()&&!current.isSymbolicLink());
  assert.equal(current.uid,original.uid);assert.equal(current.mode&0o777,0o700);
  assert.equal(current.dev,original.dev);assert.equal(current.ino,original.ino);
  await rm(home,{recursive:true});
 });
 const request={home,owner:'operation-test-owner',operationId:randomUUID(),providerId:'ledger-fixture',
  target:'127.0.0.1:41237',usage:{kind:'attached'},requirements:{reach:'internet',transport:'https',protocols:['http']},approval:{}};
 const configuration={revision:1,scopeId:'fixture-scope'};
 const ledger=new Map(),allocations=[],removals=[],publications=[];
 const options={registryId:'fixture-registry',embeddingServices:{readConfiguration:async()=>({...configuration})}};
 const published=handle=>({...startingRoute(handle,request.target,request.operationId),state:'usable',routeState:'usable',
  origin:'https://operation.invalid',published:'https://operation.invalid',verification:{status:'verified',checkedAt:'2026-11-14T00:00:00.000Z',vantage:'fixture',checks:[]},cleanup:{state:'none'}});
 async function allocate(handle){
  // Observe the journal at the effect boundary, not merely the returned view.
  const entries=(await readdir(join(home,'operations'))).filter(n=>n.endsWith('.json'));
  assert.equal(entries.length,1);
  const durable=JSON.parse(await readFile(join(home,'operations',entries[0]),'utf8'));
  assert.deepEqual(durable.view.handle,handle);assert.equal(durable.phase,'starting');
  assert.equal(ledger.has(handle.id),false);allocations.push(structuredClone(handle));
  const view=published(handle);ledger.set(handle.id,view);publications.push(handle.id);return structuredClone(view);
 }
 const status=async({handle})=>{if(!ledger.has(handle.id))throw missing();return structuredClone(ledger.get(handle.id));};
 const invoke=(changes={},overrides={})=>withRouteOperation({...request,...changes},{...options,run:allocate,status,...overrides});
 async function stop(handle){
  assert.equal(ledger.has(handle.id),true);const old=ledger.get(handle.id);
  ledger.delete(handle.id);removals.push(handle.id);
  const view={...old,state:'released',routeState:'released',published:null,ingress:null,cleanup:{state:'confirmed'}};
  return recordOperationView({home,view,reference:{owner:request.owner,operationId:request.operationId}});
 }
 return {home,request,configuration,ledger,allocations,removals,publications,options,invoke,allocate,status,stop};
}

test('same canonical operation replays original handle; conflicting scope never allocates',async t=>{
 const f=await fixture(t),first=await f.invoke();
 const replay=await f.invoke({requirements:{protocols:['http'],transport:'https',reach:'internet'}});
 assert.deepEqual(replay.handle,first.handle);assert.equal(f.allocations.length,1);
 for(const changes of [
  {target:'127.0.0.1:41238'},{origin:'https://different.invalid'},
  {usage:{kind:'session',lifetimeMs:60000}},{requirements:{reach:'internet',transport:'https',protocols:['http','sse']}}
 ])await assert.rejects(f.invoke(changes),{code:'operation_conflict'});
 f.configuration.revision=2;
 await assert.rejects(f.invoke(),{code:'operation_conflict'});
 f.configuration.revision=1;f.configuration.scopeId='other-scope';
 await assert.rejects(f.invoke(),{code:'operation_conflict'});
 assert.equal(f.allocations.length,1);assert.equal(f.publications.length,1);
 assert.equal(f.removals.length,0);assert.equal(f.ledger.size,1);
});

test('overlapping opens and a fresh caller after allocation never allocate twice',async t=>{
 const f=await fixture(t),entered=deferred(),finish=deferred();
 const first=f.invoke({}, {run:async handle=>{const view=await f.allocate(handle);entered.resolve(view);await finish.promise;return view;}});
 const allocated=await Promise.race([entered.promise,first.then(()=>assert.fail('allocation barrier was not reached'))]);
 try{
  const overlaps=await Promise.all(Array.from({length:8},()=>f.invoke()));
  for(const replay of overlaps)assert.deepEqual(replay.handle,allocated.handle);
  // New dependency closures over the same durable home model a restarted caller.
  const replay=await withRouteOperation({...f.request},{...f.options,
   run:async()=>{assert.fail('restart must not allocate');},status:async()=>{throw missing();}});
  assert.deepEqual(replay.handle,allocated.handle);assert.equal(replay.state,'uncertain');
  assert.equal(replay.published,null);assert.equal(replay.cleanup.state,'unconfirmed');
  assert.equal(f.allocations.length,1);assert.equal(f.ledger.size,1);assert.equal(f.removals.length,0);
 }finally{finish.resolve();await first;}
});

test('completed allocation with missing creator retains uncertainty, not historical publication',async t=>{
 const f=await fixture(t),first=await f.invoke();
 const replay=await f.invoke({}, {status:async()=>{throw missing();}});
 assert.deepEqual(replay.handle,first.handle);assert.equal(replay.published,null);
 assert.equal(replay.state,'uncertain');assert.equal(replay.verification.status,'unverified');
 assert.equal(replay.cleanup.state,'unconfirmed');assert.equal(f.ledger.size,1);
 assert.equal(f.allocations.length,1);assert.equal(f.publications.length,1);assert.equal(f.removals.length,0);
});

test('terminal stop survives late allocating result and replay without consulting dead creator',async t=>{
 const f=await fixture(t),entered=deferred(),finish=deferred();
 const pending=f.invoke({}, {run:async handle=>{const view=await f.allocate(handle);entered.resolve(view);await finish.promise;return view;}});
 const allocated=await Promise.race([entered.promise,pending.then(()=>assert.fail('allocation barrier was not reached'))]);
 let terminal;
 try{terminal=await f.stop(allocated.handle);}finally{finish.resolve();}
 const late=await pending;
 assert.equal(late.state,'released');assert.equal(late.cleanup.state,'confirmed');assert.equal(late.published,null);
 const replay=await f.invoke({}, {status:async()=>assert.fail('terminal operation must not probe creator')});
 assert.deepEqual(replay,terminal);assert.equal(f.ledger.size,0);
 assert.equal(f.allocations.length,1);assert.equal(f.publications.length,1);
 assert.deepEqual(f.removals,[allocated.handle.id]);
});

test('error after allocation retains the original recovery handle and cannot be retried into a second effect',async t=>{
 const f=await fixture(t);let handle;
 await assert.rejects(f.invoke({}, {run:async reserved=>{handle=reserved;await f.allocate(reserved);throw missing();},status:async()=>{throw missing();}}),
  error=>error.code==='provider_unavailable'&&error.route.handle.id===handle.id&&error.route.cleanup.state==='unconfirmed');
 const replay=await f.invoke({}, {status:async()=>{throw missing();}});
 assert.deepEqual(replay.handle,handle);assert.equal(replay.published,null);
 assert.equal(replay.cleanup.state,'unconfirmed');assert.equal(f.allocations.length,1);
 assert.equal(f.publications.length,1);assert.equal(f.ledger.size,1);assert.equal(f.removals.length,0);
});

test('confirmed stop survives an error from the allocating caller',async t=>{
 const f=await fixture(t),entered=deferred(),finish=deferred();
 const pending=f.invoke({}, {run:async handle=>{
  const view=await f.allocate(handle);entered.resolve(view);await finish.promise;throw missing();
 }});
 // Attach a rejection observer before releasing the controlled error.
 const result=pending.then(view=>({view}),error=>({error}));
 const allocated=await entered.promise;
 let terminal;
 try{terminal=await f.stop(allocated.handle);}finally{finish.resolve();}
 const {error}=await result;
 assert.equal(error.code,'provider_unavailable');
 assert.deepEqual(error.route,terminal);
 const replay=await f.invoke({}, {status:async()=>assert.fail('confirmed Stop needs no creator')});
 assert.deepEqual(replay,terminal);
 assert.equal(f.allocations.length,1);assert.equal(f.ledger.size,0);
});

test('supplied wrong reference handle cannot mutate an exact same-generation operation',async t=>{
 const f=await fixture(t),first=await f.invoke();
 const entry=(await readdir(join(f.home,'operations'))).find(name=>name.endsWith('.json'));
 const path=join(f.home,'operations',entry),before=await readFile(path,'utf8');
 const terminal={...first,state:'released',routeState:'released',published:null,ingress:null,cleanup:{state:'confirmed'}};
 for(const handle of [
  {...first.handle,id:first.handle.id+'-other'},
  {...first.handle,generation:first.handle.generation+1},
  {...first.handle,kind:'session'},
 ]){
  await recordOperationView({home:f.home,view:terminal,
   reference:{owner:f.request.owner,operationId:f.request.operationId,handle}});
  assert.equal(await readFile(path,'utf8'),before,'mismatching supplied handle must leave journal unchanged');
 }
 assert.equal(f.ledger.size,1);assert.equal(f.removals.length,0);
 const stopped=await f.stop(first.handle);
 assert.equal(stopped.cleanup.state,'confirmed');
 const replay=await f.invoke({}, {status:async()=>assert.fail('terminal replay must not probe creator')});
 assert.deepEqual(replay,stopped);assert.equal(f.allocations.length,1);
});

for(const lateFailure of [false,true])test('pending reference debt dominates ordinary writes and late allocation '+(lateFailure?'error':'result'),{timeout:10000},async t=>{
 const f=await fixture(t),entered=deferred(),finish=deferred();
 const pending=f.invoke({}, {run:async handle=>{
  const view=await f.allocate(handle);entered.resolve(view);await finish.promise;
  if(lateFailure)throw missing();return view;
 }});
 const settled=pending.then(view=>({view}),error=>({error}));
 const replayEntered=deferred(),replayFinish=deferred();let replaySettled;
 try{
 const allocated=await Promise.race([entered.promise,settled.then(()=>assert.fail('allocation barrier not reached'))]);
 const replay=f.invoke({}, {status:async()=>{
  replayEntered.resolve();await replayFinish.promise;return allocated;
 }});
 replaySettled=replay.then(view=>({view}),error=>({error}));
 await Promise.race([replayEntered.promise,replaySettled.then(()=>assert.fail('replay barrier not reached'))]);
 // This fixture ledger owns the removal observation; no real-provider claim.
 assert.equal(f.ledger.delete(allocated.handle.id),true);f.removals.push(allocated.handle.id);
 const removed={...allocated,state:'released',routeState:'released',published:null,ingress:null,cleanup:{state:'confirmed'}};
 const reference={owner:f.request.owner,operationId:f.request.operationId,handle:allocated.handle};
 const debt=await recordPendingReferenceCleanup({home:f.home,view:removed,reference});
 const assertDebt=view=>{
  assert.deepEqual(view.handle,allocated.handle);assert.equal(view.operationId,f.request.operationId);
  assert.equal(view.published,null);assert.equal(view.verification.status,'unverified');
  assert.equal(view.cleanup.state,'unconfirmed');assert.equal(view.cleanup.nextAction.kind,'instructions');
  assert.equal(view.cleanup.nextAction.id,'retry-reference-release');assert.equal(view.state,'uncertain');
 };
 assertDebt(debt);
 const entry=(await readdir(join(f.home,'operations'))).find(name=>name.endsWith('.json'));
 const journal=async()=>JSON.parse(await readFile(join(f.home,'operations',entry),'utf8'));
 const milestone=(await journal()).referenceCleanup;assert.ok(milestone);
 for(const supplied of [reference,{owner:reference.owner,operationId:reference.operationId}]){
  assertDebt(await recordOperationView({home:f.home,view:removed,reference:supplied}));
  assert.deepEqual((await journal()).referenceCleanup,milestone);
  assert.equal((await journal()).phase,'recovery');
 }
 assertDebt(await f.invoke({}, {status:async()=>allocated}));
 replayFinish.resolve();
 const replayResult=await replaySettled;assert.equal(replayResult.error,undefined);
 assertDebt(replayResult.view);
 finish.resolve();
 const result=await settled;
 if(lateFailure){assert.equal(result.error.code,'provider_unavailable');assertDebt(result.error.route);}
 else assertDebt(result.view);
 assert.deepEqual((await journal()).referenceCleanup,milestone);
 assertDebt((await listRecordedRoutes({home:f.home,owner:f.request.owner})).routes[0]);
 let fail=true,releases=0;
 const runtime={registryId:f.options.registryId,embeddingServices:{releaseConfigurationUse:async scope=>{
  assert.deepEqual(scope,{home:f.home,owner:f.request.owner,providerId:f.request.providerId,handle:allocated.handle});
  releases++;if(fail)throw new Error('controlled metadata outage');
 }}};
 await assert.rejects(retryRecordedReferenceCleanup({home:f.home,handle:allocated.handle},runtime),error=>{
  assert.equal(error.code,'cleanup_debt');assertDebt(error.route);return true;
 });
 assert.deepEqual((await journal()).referenceCleanup,milestone);
 fail=false;
 const stopped=await retryRecordedReferenceCleanup({home:f.home,handle:allocated.handle},runtime);
 assert.equal(stopped.cleanup.state,'confirmed');assert.equal(stopped.state,'released');
 assert.equal(Object.hasOwn(await journal(),'referenceCleanup'),false);
 assert.equal((await journal()).phase,'terminal');assert.equal(releases,2);
 assert.deepEqual(await f.invoke({}, {status:async()=>assert.fail('terminal replay must not probe')}),stopped);
 assert.equal(f.allocations.length,1);assert.equal(f.publications.length,1);
 assert.equal(f.ledger.size,0);assert.deepEqual(f.removals,[allocated.handle.id]);
 }finally{replayFinish.resolve();finish.resolve();await settled;if(replaySettled)await replaySettled;}
});

test('cleanup retries controller finalization without repeating a recorded reference release',async t=>{
 const f=await fixture(t),allocated=await f.invoke();
 const view={...allocated,state:'released',published:null,ingress:null,cleanup:{state:'confirmed'}};
 await recordPendingReferenceCleanup({home:f.home,view,
  reference:{owner:f.request.owner,operationId:f.request.operationId,handle:allocated.handle}});
 const reference={home:f.home,handle:allocated.handle};
 let releases=0,finalizations=0;
 const runtime={registryId:f.options.registryId,embeddingServices:{releaseConfigurationUse:async()=>{releases++;}},
  afterReferenceRelease:async()=>{finalizations++;if(finalizations===1)throw new Error('fixture finalization failed');}};
 await assert.rejects(retryRecordedReferenceCleanup(reference,runtime),{code:'cleanup_debt'});
 const done=await retryRecordedReferenceCleanup(reference,runtime);
 assert.equal(done.cleanup.state,'confirmed');
 assert.equal(finalizations,2);
 assert.equal(releases,1);
});

test('matching supplied reference records actual fixture removal and terminal replay',async t=>{
 const f=await fixture(t),first=await f.invoke();
 assert.equal(f.ledger.delete(first.handle.id),true);f.removals.push(first.handle.id);
 const removed={...first,state:'released',routeState:'released',published:null,ingress:null,cleanup:{state:'confirmed'}};
 const stopped=await recordOperationView({home:f.home,view:removed,
  reference:{owner:f.request.owner,operationId:f.request.operationId,handle:first.handle}});
 const entry=(await readdir(join(f.home,'operations'))).find(name=>name.endsWith('.json'));
 const journal=JSON.parse(await readFile(join(f.home,'operations',entry),'utf8'));
 assert.equal(journal.phase,'terminal');assert.deepEqual(journal.view,stopped);
 assert.deepEqual(await f.invoke({}, {status:async()=>assert.fail('supplied-handle terminal must not probe')}),stopped);
 assert.equal(f.ledger.size,0);assert.deepEqual(f.removals,[first.handle.id]);
 assert.equal(f.allocations.length,1);assert.equal(f.publications.length,1);
});

test('committed durable generation dominates older awaited status', {timeout:10000},async t=>{
 const f=await fixture(t);
 const changes={usage:{kind:'durable',routeId:'durable-owned'}};
 const first=await f.invoke(changes),entered=deferred(),finish=deferred();
 const replay=f.invoke(changes,{status:async({handle})=>{
  assert.deepEqual(handle,first.handle);entered.resolve();await finish.promise;return first;
 }});
 const settled=replay.then(view=>({view}),error=>({error}));
 try{
  await Promise.race([entered.promise,settled.then(()=>assert.fail('status barrier not reached'))]);
  const restored={...first,handle:{...first.handle,generation:2},
   origin:'https://restored.invalid',published:'https://restored.invalid',
   verification:{...first.verification,checkedAt:'2026-11-15T00:00:00.000Z'}};
  // Trusted library recorder models an already committed restoration. This is
  // a journal boundary, not a real durable-provider qualification.
  await mkdir(join(f.home,'routes'),{mode:0o700});
  await writeFile(join(f.home,'routes',createHash('sha256').update(restored.handle.id).digest('hex')+'.json'),
   JSON.stringify({owner:f.request.owner,operationId:f.request.operationId,generation:restored.handle.generation}),{mode:0o600});
  f.ledger.set(restored.handle.id,structuredClone(restored));
  await recordOperationView({home:f.home,view:restored,
   reference:{owner:f.request.owner,operationId:f.request.operationId,handle:restored.handle}});
  finish.resolve();const result=await settled;assert.equal(result.error,undefined);
  assert.deepEqual(result.view,restored);
  assert.equal(f.allocations.length,1);assert.equal(f.publications.length,1);
  assert.equal(f.removals.length,0);
 }finally{finish.resolve();await settled;}
});

test('a newer durable view without a committed route does not advance the operation journal',async t=>{
 const f=await fixture(t),first=await f.invoke({usage:{kind:'durable',routeId:'durable-owned'}});
 const paths=await readdir(join(f.home,'operations'));
 const journal=join(f.home,'operations',paths.find(name=>name.endsWith('.json')));
 const before=await readFile(journal,'utf8');
 const view={...first,handle:{...first.handle,generation:first.handle.generation+1}};
 await recordOperationView({home:f.home,view,reference:{owner:f.request.owner,operationId:f.request.operationId,handle:view.handle}});
 assert.equal(await readFile(journal,'utf8'),before);
});

test('verified replay refuses a status reply for a different operation handle',async t=>{
 const f=await fixture(t),first=await f.invoke();
 const foreign={...first,handle:{...first.handle,id:'other-fixture'},state:'creating',published:null,
  verification:{...first.verification,status:'unverified'},cleanup:{state:'unconfirmed'}};
 await assert.rejects(f.invoke({wait:'verified'},{status:async()=>foreign}),{code:'operation_conflict'});
 assert.equal(f.allocations.length,1);
});

test('the verified replay deadline covers a stalled host identity read',{timeout:5000},async t=>{
 const f=await fixture(t),first=await f.invoke(),identity=deferred(),entered=deferred();
 const replay=f.invoke({wait:'verified'},{startTimeoutMs:120,embeddingServices:{
  ...f.options.embeddingServices,resolveIdentity:()=>{entered.resolve();return identity.promise;},
 },status:async()=>({...first,state:'unverified',published:null,verification:{...first.verification,status:'unverified'}})});
 const observed=replay.then(()=>null,error=>error);
 try{
  await Promise.race([entered.promise,observed.then(()=>assert.fail('identity read was skipped'))]);
  const signal=AbortSignal.timeout(1500);
  const error=await Promise.race([observed,new Promise(resolve=>signal.addEventListener('abort',()=>resolve(null),{once:true}))]);
  assert.equal(error?.code,'provider_unavailable');
  assert.match(error?.message,/did not finish in time/);
 }finally{identity.resolve(null);await observed;}
});

for(const initial of ['missing','creating'])test('verified replay awaits initial allocation and proof: '+initial,{timeout:10000},async t=>{
 const f=await fixture(t),entered=deferred(),release=deferred(),waiting=deferred(),resume=deferred();
 let handle,statusCalls=0,settled=false;
 const first=f.invoke({wait:'verified'},{run:async reserved=>{
  handle=reserved;if(initial==='creating')f.ledger.set(handle.id,startingRoute(handle,f.request.target,f.request.operationId));
  entered.resolve();await release.promise;f.ledger.delete(handle.id);return f.allocate(handle);
 }});
 const firstResult=first.then(view=>({view}),error=>({error}));
 await entered.promise;
 const replay=f.invoke({wait:'verified'},{replayWait:async()=>{waiting.resolve();await resume.promise;},
  status:async query=>{statusCalls++;return f.status(query);}});
 const result=replay.then(view=>{settled=true;return {view};},error=>{settled=true;return {error};});
 try{
  await Promise.race([waiting.promise,result.then(()=>assert.fail('replay settled before wait barrier'))]);
  assert.equal(settled,false);assert.equal(statusCalls,0,'no status proof while creator owns startup');
  assert.equal(f.allocations.length,0);
  release.resolve();const winner=await firstResult;assert.ifError(winner.error);
  resume.resolve();const replayed=await result;assert.ifError(replayed.error);
  assert.deepEqual(replayed.view.handle,handle);assert.deepEqual(replayed.view.handle,winner.view.handle);
  assert.equal(replayed.view.published,winner.view.published);assert.equal(replayed.view.verification.status,'verified');
  assert.equal(f.allocations.length,1);
 }finally{release.resolve();resume.resolve();await firstResult;await result;}
});

test('stop dominates a verified replay held on startup',{timeout:10000},async t=>{
 const f=await fixture(t),entered=deferred(),release=deferred(),waiting=deferred(),resume=deferred();
 const first=f.invoke({wait:'verified'},{run:async handle=>{
  const view=await f.allocate(handle);entered.resolve(view);await release.promise;return view;
 }});
 const winner=first.then(view=>({view}),error=>({error}));
 const view=await entered.promise;
 const replay=f.invoke({wait:'verified'},{replayWait:async()=>{waiting.resolve();await resume.promise;},
  status:async()=>assert.fail('stopped startup must not probe')});
 const result=replay.then(view=>({view}),error=>({error}));
 try{
  await Promise.race([waiting.promise,result.then(()=>assert.fail('missing wait barrier'))]);
  const terminal=await f.stop(view.handle);resume.resolve();
  const observed=await result;assert.ifError(observed.error);assert.deepEqual(observed.view,terminal);
  release.resolve();assert.deepEqual((await winner).view,terminal);
  assert.equal(f.allocations.length,1);
 }finally{release.resolve();resume.resolve();await winner;await result;}
});

test('verified replay timeout retains exact startup handle without another allocation',{timeout:10000},async t=>{
 const f=await fixture(t),entered=deferred(),release=deferred();let handle;
 const first=f.invoke({wait:'verified'},{run:async reserved=>{handle=reserved;entered.resolve();await release.promise;return f.allocate(reserved);}});
 const winner=first.then(view=>({view}),error=>({error}));
 await entered.promise;
 try{
  await assert.rejects(f.invoke({wait:'verified'},{startTimeoutMs:0,status:async()=>assert.fail('startup status forbidden')}),
   error=>{assert.equal(error.code,'provider_unavailable');assert.deepEqual(error.route.handle,handle);
    assert.equal(error.route.published,null);assert.equal(error.route.cleanup.state,'unconfirmed');return true;});
  assert.equal(f.allocations.length,0);
 }finally{release.resolve();await winner;}
});

test('verified replay of settled failure preserves failed evidence, not a new readiness error',async t=>{
 const f=await fixture(t);let failed;
 await assert.rejects(f.invoke({wait:'verified'},{run:async handle=>{
  const allocated=await f.allocate(handle);
  failed={...allocated,state:'uncertain',published:null,verification:{...allocated.verification,status:'failed'},
   cleanup:{state:'unconfirmed'}};
  f.ledger.set(handle.id,failed);
  throw Object.assign(new Error('original proof failed'),{code:'verification_failed',route:failed});
 }}),{code:'verification_failed'});
 const replay=await f.invoke({wait:'verified'});
 assert.deepEqual(replay,{...failed,operationId:f.request.operationId});
 assert.equal(f.allocations.length,1);
});

test('verified historical replay remains a recovery read after creator loss',async t=>{
 const f=await fixture(t),first=await f.invoke({wait:'verified'});
 const replay=await f.invoke({wait:'verified'},{status:async()=>{throw missing();}});
 assert.deepEqual(replay.handle,first.handle);assert.equal(replay.published,null);
 assert.equal(replay.state,'uncertain');assert.equal(f.allocations.length,1);
});

test('creator failure releases a waiting replay into exact recovery debt',{timeout:10000},async t=>{
 const f=await fixture(t),entered=deferred(),release=deferred(),waiting=deferred(),resume=deferred();let failed;
 const first=f.invoke({wait:'verified'},{run:async handle=>{
  const view=await f.allocate(handle);
  failed={...view,state:'uncertain',published:null,verification:{...view.verification,status:'failed'},cleanup:{state:'unconfirmed'}};
  entered.resolve();await release.promise;f.ledger.set(handle.id,failed);
  throw Object.assign(new Error('proof failed'),{code:'verification_failed',route:failed});
 }});
 const winner=first.then(view=>({view}),error=>({error}));await entered.promise;
 const replay=f.invoke({wait:'verified'},{replayWait:async()=>{waiting.resolve();await resume.promise;}});
 const result=replay.then(view=>({view}),error=>({error}));
 try{
  await Promise.race([waiting.promise,result.then(()=>assert.fail('missing startup wait'))]);
  release.resolve();assert.equal((await winner).error.code,'verification_failed');resume.resolve();
  const observed=await result;assert.ifError(observed.error);
  assert.deepEqual(observed.view,{...failed,operationId:f.request.operationId});
  assert.equal(f.allocations.length,1);
 }finally{release.resolve();resume.resolve();await winner;await result;}
});

test('allocated live winner waits for stronger verified replay without reallocating',{timeout:10000},async t=>{
 const f=await fixture(t),waiting=deferred(),resume=deferred();let ready,settled=false,calls=0;
 const first=await f.invoke({wait:'allocated'},{run:async handle=>{
  ready=await f.allocate(handle);
  const live={...ready,state:'creating',published:null,verification:{...ready.verification,status:'unverified'}};
  f.ledger.set(handle.id,live);return live;
 }});
 const replay=f.invoke({wait:'verified'},{status:async q=>{calls++;return f.status(q);},
  replayWait:async()=>{waiting.resolve();await resume.promise;}});
 const result=replay.then(view=>{settled=true;return {view};},error=>{settled=true;return {error};});
 try{
  await Promise.race([waiting.promise,result.then(()=>assert.fail('live unverified replay returned success'))]);
  assert.equal(settled,false);assert.equal(calls,1);assert.equal(f.allocations.length,1);
  f.ledger.set(first.handle.id,ready);resume.resolve();
  const observed=await result;assert.ifError(observed.error);
  assert.deepEqual(observed.view.handle,first.handle);assert.equal(observed.view.verification.status,'verified');
  assert.equal(observed.view.published,ready.published);assert.equal(f.allocations.length,1);
 }finally{resume.resolve();await result;}
});

test('verified live replay bounds never-settling status and ignores late readiness',{timeout:10000},async t=>{
 const f=await fixture(t),late=deferred();let ready;
 const first=await f.invoke({wait:'allocated'},{run:async handle=>{
  ready=await f.allocate(handle);return {...ready,state:'creating',published:null,verification:{...ready.verification,status:'unverified'}};
 }});
 await assert.rejects(f.invoke({wait:'verified'},{startTimeoutMs:30,status:()=>late.promise}),error=>{
  assert.equal(error.code,'provider_unavailable');assert.deepEqual(error.route,first);return true;
 });
 late.resolve(ready);
 const entry=(await readdir(join(f.home,'operations'))).find(n=>n.endsWith('.json'));
 assert.deepEqual(JSON.parse(await readFile(join(f.home,'operations',entry),'utf8')).view,first);
 assert.equal(f.allocations.length,1);
});

for(const ending of ['stop','debt'])test('deadline status wait observes current '+ending,{timeout:10000},async t=>{
 const f=await fixture(t),entered=deferred();
 const first=await f.invoke({wait:'allocated'});
 const pending=f.invoke({wait:'verified'},{startTimeoutMs:500,
  status:async()=>{entered.resolve();return new Promise(()=>{});}});
 const result=pending.then(view=>({view}),error=>({error}));
 await entered.promise;
 let expected;
 if(ending==='stop')expected=await f.stop(first.handle);
 else{
  assert.equal(f.ledger.delete(first.handle.id),true);f.removals.push(first.handle.id);
  expected=await recordPendingReferenceCleanup({home:f.home,
   view:{...first,state:'released',published:null,ingress:null,cleanup:{state:'confirmed'}},
   reference:{owner:f.request.owner,operationId:f.request.operationId,handle:first.handle}});
 }
 const observed=await result;assert.ifError(observed.error);assert.deepEqual(observed.view,expected);
 assert.equal(f.allocations.length,1);assert.equal(f.ledger.size,0);
});

test('verified replay preserves historical unconfirmed status even after allocated success',async t=>{
 const f=await fixture(t),first=await f.invoke({wait:'allocated'});
 const history={...first,state:'uncertain',routeState:'cleanup-unconfirmed',published:null,
  verification:{...first.verification,status:'unverified'},cleanup:{state:'unconfirmed'}};
 const replay=await f.invoke({wait:'verified'},{status:async()=>history,replayWait:async()=>assert.fail('history must not wait')});
 assert.deepEqual(replay,history);assert.equal(f.allocations.length,1);
});

test('live replay delay failure uses typed refusal even for frozen errors',async t=>{
 const f=await fixture(t);
 const first=await f.invoke({wait:'allocated'},{run:async handle=>{
  const ready=await f.allocate(handle);
  const live={...ready,state:'creating',published:null,verification:{...ready.verification,status:'unverified'}};
  f.ledger.set(handle.id,live);return live;
 }});
 await assert.rejects(f.invoke({wait:'verified'},{replayWait:async()=>{
  throw Object.freeze(Object.assign(new Error('controlled wait failure'),{code:'provider_unavailable'}));
 }}),error=>{
  assert.equal(error.code,'provider_unavailable');assert.deepEqual(error.route,first);return true;
 });
 for(const changes of [{},{wait:'allocated'}]){
  const replay=await f.invoke(changes,{replayWait:async()=>assert.fail('no stronger readiness requested')});
  assert.deepEqual(replay,first);
 }
 assert.equal(f.allocations.length,1);
});

test('live readiness delay is bounded by the same remaining deadline',{timeout:10000},async t=>{
 const f=await fixture(t);let calls=0,delays=0;
 const first=await f.invoke({wait:'allocated'},{run:async handle=>{
  const ready=await f.allocate(handle);
  const live={...ready,state:'creating',published:null,verification:{...ready.verification,status:'unverified'}};
  f.ledger.set(handle.id,live);return live;
 }});
 const startTimeoutMs=3000; // long enough that a loaded machine still reaches the first status read before the deadline
 await assert.rejects(f.invoke({wait:'verified'},{startTimeoutMs,
  status:async q=>{calls++;return f.status(q);},
  replayWait:ms=>{assert.ok(ms>0&&ms<=startTimeoutMs);delays++;return new Promise(()=>{});},
 }),error=>{
  assert.equal(error.code,'provider_unavailable');assert.deepEqual(error.route,first);return true;
 });
 assert.equal(calls,1);assert.equal(delays,1);assert.equal(f.allocations.length,1);
});

// Creator loss: a verified replay settles only on authority evidence, never on a bare unverified read.
const unverifiedLive=(view,extra={})=>({...view,state:'unverified',routeState:'detected',published:null,
 verification:{...view.verification,status:'unverified',subject:{origin:view.origin,target:'127.0.0.1:41237',instanceId:'creator-instance',bootId:'creator-boot',handleGeneration:view.handle.generation}},...extra});

test('authority that cannot progress settles a verified replay with its retained recovery view',{timeout:10000},async t=>{
 const f=await fixture(t),first=await f.invoke({wait:'verified'});let waits=0,calls=0;
 const replay=await f.invoke({wait:'verified'},{status:async q=>{calls++;return unverifiedLive(await f.status(q));},
  progress:async()=>({viable:false}),replayWait:async()=>{waits++;}});
 assert.deepEqual(replay.handle,first.handle);assert.equal(replay.published,null);assert.equal(replay.ingress,null);
 assert.equal(replay.verification.status,'unverified');assert.equal(replay.cleanup.state,'unconfirmed');
 assert.equal(replay.cleanup.nextAction.id,'retry-close');assert.equal(replay.operationId,f.request.operationId);
 assert.equal(waits,0);assert.equal(calls,1);assert.equal(f.allocations.length,1);
 const entry=(await readdir(join(f.home,'operations'))).find(n=>n.endsWith('.json'));
 const journal=JSON.parse(await readFile(join(f.home,'operations',entry),'utf8'));
 assert.deepEqual(journal.view,first,'a replay observation never rewrites the operation journal');
 // The retained handle still closes exactly.
 assert.equal((await f.stop(first.handle)).cleanup.state,'confirmed');
});

test('viable reproof and an initial proof still in flight keep a verified replay waiting',{timeout:10000},async t=>{
 const f=await fixture(t),first=await f.invoke({wait:'verified'});let calls=0;const asked=[];
 const replay=await f.invoke({wait:'verified'},{status:async q=>{calls++;const view=await f.status(q);return calls<4?unverifiedLive(view):view;},
  progress:async q=>{asked.push(q.handle.id);return {viable:true};},replayWait:async()=>{}});
 assert.deepEqual(replay.handle,first.handle);assert.equal(replay.verification.status,'verified');
 assert.equal(replay.published,first.published);assert.equal(calls,4);assert.equal(asked.length,3);assert.equal(f.allocations.length,1);
});

test('a lost host resolver reported by the owning controller settles without asking for more proof',{timeout:10000},async t=>{
 const f=await fixture(t),first=await f.invoke({wait:'verified'});let waits=0;
 const replay=await f.invoke({wait:'verified'},{status:async q=>unverifiedLive(await f.status(q),{consentChange:{reason:'host-resolver-unavailable',nextAction:null}}),
  replayWait:async()=>{waits++;}});
 assert.deepEqual(replay.handle,first.handle);assert.equal(replay.published,null);assert.equal(replay.cleanup.state,'unconfirmed');
 assert.equal(waits,0);assert.equal(f.allocations.length,1);
});

test('without a controller only repeated fresh proofs by this incarnation settle a replay',{timeout:10000},async t=>{
 const identity={instanceId:'replay-instance',bootId:'replay-boot'};
 const mine=async(f,calls)=>q=>f.status(q).then(view=>{calls.n++;return unverifiedLive(view,{verification:{...view.verification,status:'unverified',
  subject:{origin:view.origin,target:view.target??'127.0.0.1:41237',...identity,handleGeneration:view.handle.generation}}});});
 const f=await fixture(t),first=await f.invoke({wait:'verified'});const calls={n:0};
 const options={embeddingServices:{...f.options.embeddingServices,resolveIdentity:async()=>identity}};
 const replay=await withRouteOperation({...f.request,wait:'verified'},{...f.options,...options,run:f.allocate,status:await mine(f,calls),replayWait:async()=>{}});
 assert.deepEqual(replay.handle,first.handle);assert.equal(replay.published,null);assert.equal(replay.cleanup.state,'unconfirmed');
 assert.equal(calls.n,3,'one failed proof is not evidence; three are');assert.equal(f.allocations.length,1);
 // A stale proof from the creator's boot is never counted: the replay keeps waiting until its own deadline.
 const g=await fixture(t);await g.invoke({wait:'verified'});
 await assert.rejects(g.invoke({wait:'verified'},{startTimeoutMs:60,embeddingServices:options.embeddingServices,
  status:async q=>unverifiedLive(await g.status(q)),replayWait:ms=>new Promise(r=>setTimeout(r,Math.min(ms,5)))}),{code:'provider_unavailable'});
 assert.equal(g.allocations.length,1);
});


test('reference cleanup ignores settled siblings but refuses two unresolved owners',async t=>{
 for(const sibling of ['settled','pending','live'])await t.test(sibling,async t=>{
  const f=await fixture(t),allocated=await f.invoke();
  const removed={...allocated,state:'released',published:null,ingress:null,cleanup:{state:'confirmed'}};
  await recordPendingReferenceCleanup({home:f.home,view:removed,
   reference:{owner:f.request.owner,operationId:f.request.operationId,handle:allocated.handle}});
  const dir=join(f.home,'operations');
  const entry=(await readdir(dir)).find(name=>name.endsWith('.json'));
  const original=JSON.parse(await readFile(join(dir,entry),'utf8'));
  const other=structuredClone(original);other.operationId='sibling-operation';
  other.view.operationId=other.operationId;
  if(sibling==='settled'){
   other.phase='terminal';other.view={...removed,operationId:other.operationId};delete other.referenceCleanup;
  }else if(sibling==='pending'){
   other.referenceCleanup.resourceView.operationId=other.operationId;
  }else{delete other.referenceCleanup;other.phase='active';other.view=allocated;}
  const path=join(dir,createHash('sha256').update(JSON.stringify([other.owner,other.operationId])).digest('hex')+'.json');
  await writeFile(path,JSON.stringify(other),{mode:0o600});
  let releases=0;
  const runtime={registryId:f.options.registryId,embeddingServices:{releaseConfigurationUse:async scope=>{
   releases++;assert.deepEqual(scope,{home:f.home,owner:f.request.owner,providerId:f.request.providerId,handle:allocated.handle});
  }}};
  const retry=()=>retryRecordedReferenceCleanup({home:f.home,handle:allocated.handle,owner:f.request.owner},runtime);
  if(sibling==='settled'){
   const result=await retry();assert.equal(result.cleanup.state,'confirmed');assert.equal(releases,1);
   assert.deepEqual(JSON.parse(await readFile(path,'utf8')),other,'settled sibling is untouched');
   assert.equal((await retry()).cleanup.state,'confirmed');assert.equal(releases,1);
  }else{
   await assert.rejects(retry,{code:'cleanup_debt'});assert.equal(releases,0);
   assert.deepEqual(JSON.parse(await readFile(join(dir,entry),'utf8')),original);
  }
 });
});
