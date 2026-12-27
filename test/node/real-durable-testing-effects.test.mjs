import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {createServiceVerifier} from '@tnunamak/gozar';
import {createTestingGozar} from '@tnunamak/gozar/testing';
import {needCore,scratch,query} from './route-schema-check.mjs';
const expectedReach = {'tailscale-funnel':'internet','tailscale-private':'tailnet'};
export async function exercise(t,{partialWrite=false,adoptExisting=false,resumeJournal=false,terminalInventory=false,transitionEvidence=false,removeWhileSuspended=false,terminalReplay=false,pendingReplay=false,reopened=false,onlyProvider}={}){
 needCore();
 let harness,app;t.after(async()=>{try{await harness?.close();}finally{if(app)await new Promise(resolve=>app.close(resolve));}});
 const home=await scratch(t),owner='durable-effects';
 const verifier=createServiceVerifier();app=http.createServer((req,res)=>{if(!verifier(req,res))res.end('app');});await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
 const foreign={TCP:{'9000':{TCPForward:'127.0.0.1:9001'}}};let config=structuredClone(foreign),version=1,writes=0;
 let postAttempts=0,signalWrite,releaseReply;
 const writeEntered=new Promise(resolve=>{signalWrite=resolve;});
 const writeReply=new Promise(resolve=>{releaseReply=resolve;});
 const bounded=async(promise,label)=>{
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label)),5000);})]);}
  finally{clearTimeout(timer);}
 };
 const node={BackendState:'Running',Self:{DNSName:'fixture.node.invalid.',ID:'fixture-node',CapMap:{https:[],funnel:[],'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000':[]}},CurrentTailnet:{MagicDNSEnabled:true,MagicDNSSuffix:'node.invalid'},CertDomains:['fixture.node.invalid']};
 const effects=[
  {kind:'recipe',operation:'probe',handle:async({recipe})=>({stdout:JSON.stringify(recipe.args[0]==='serve'?config:node),stderr:'',exitCode:0})},
  {kind:'local-api',operation:'request',handle:async request=>{
   if(request.path.includes('status?'))return {status:200,headers:{},body:JSON.stringify(node)};
   assert.equal(request.path,'/localapi/v0/serve-config');
   if(request.method==='GET')return {status:200,headers:{etag:`"${version}"`},body:JSON.stringify(config)};
   assert.equal(request.method,'POST');postAttempts++;
   if(request.headers['If-Match']!==`"${version}"`)return {status:412,headers:{},body:''};
   config=structuredClone(request.body);version++;writes++;
   if(pendingReplay&&writes===1){signalWrite();await bounded(writeReply,'held fixture POST was not released');}
   if(partialWrite&&writes===1)return {status:500,headers:{},body:''};
   return {status:200,headers:{},body:''};
  }},
  {kind:'network',operation:'fetch',handle:async request=>{
   const url=new URL(request.url),port=url.port||'443';
   const proxy=url.protocol==='http:'?`http://${url.host}`:config.Web?.[`${url.hostname}:${port}`]?.Handlers?.['/']?.Proxy;
   assert.ok(proxy,'public proof must traverse the independently stored forwarding rule');
   return new Promise((resolve,reject)=>{const pending=http.get(proxy+url.pathname+url.search,{headers:request.headers},response=>{const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('error',reject);response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,chunks:[{data:Buffer.concat(chunks).toString('base64'),delayMs:0}]}));});pending.on('error',reject);});
  }},
 ];
 harness=await createTestingGozar({effects});const api=harness.gozar;
 const available=(await api.listProviders({home,owner,refresh:true})).providers.filter(p=>p.availability.durable.state==='available');
 assert.equal(available.length,Object.keys(expectedReach).length);
 assert.deepEqual(Object.fromEntries(available.map(p=>[p.providerId,p.reach])),expectedReach);
 const choices=onlyProvider?available.filter(p=>p.providerId===onlyProvider):available;
 const terminalInventoryProviders=new Set(), lifecycleProviders=new Set();
 const lifecycleEvidence=transitionEvidence||removeWhileSuspended||terminalReplay;
 for(const [index,provider]of choices.entries()){
  const q=query({home,owner,providerId:provider.providerId,operationId:`durable-${index}`,target:`127.0.0.1:${app.address().port}`,usage:{kind:'durable',routeId:`fixture-${index}`},requirements:{reach:provider.reach,transport:'https',payloadAccess:'allow-provider',address:'stable',setup:'allow',protocols:[]}});
  if(adoptExisting){config={...config,TCP:{...config.TCP,'443':{HTTPS:true}},Web:{'fixture.node.invalid:443':{Handlers:{'/':{Proxy:`http://${q.target}`}}}},
    ...(provider.reach==='internet'?{AllowFunnel:{'fixture.node.invalid:443':true}}:{})};q.origin='https://fixture.node.invalid';q.intent='adopt';}
  const candidate=(await api.catalogRoutes(q)).candidates[0];assert.equal(candidate.eligible,true);assert.ok(candidate.candidateToken);
  const request={...q,approval:{kind:'route',candidateToken:candidate.candidateToken,disclosureRevision:candidate.disclosure.revision,consentFactsDigest:candidate.consentFactsDigest}};
  if(adoptExisting||partialWrite){
   let handle;
   if(adoptExisting){
    const route=await api.adoptRoute({...request,handover:{from:'fixture-owner',generation:1}});
    assert.equal(route.verification.status,'verified');assert.equal(route.verification.subject.target,q.target);
    assert.equal(route.operationId,q.operationId);
    assert.equal(writes,0,'adoption proves and claims without rewriting the provider rule');
    handle=route.handle;
   }else{
    await assert.rejects(api.ensureRoute(request));
    const listed=await api.listRoutes({home,owner});assert.equal(listed.routes.length,1);
    assert.equal(listed.routes[0].operationId,q.operationId);
    assert.equal(writes,1,'the provider applied the write before returning an error');
    handle=listed.routes[0].handle;
   }
   assert.deepEqual(handle,{kind:'durable',id:q.usage.routeId,generation:1});
   const closed=await api.closeRoute({home,handle,mode:'remove'});
   assert.deepEqual(closed.handle,handle);
   assert.equal(closed.cleanup.state,'confirmed');assert.deepEqual(config,foreign);
   const fresh=await createTestingGozar({effects});
   try{
    const afterClose=writes, {routes}=await fresh.gozar.listRoutes({home,owner});
    if(adoptExisting)assert.ok(routes.every(row=>row.handle.id!==handle.id),'closed adoption leaves no owned inventory row');
    else{
     assert.equal(routes.length,1);
     assert.deepEqual(routes[0].handle,handle);
     assert.equal(routes[0].operationId,q.operationId);
     assert.equal(routes[0].cleanup.state,'confirmed');
     assert.equal(routes[0].published,null);
    }
    assert.equal(writes,afterClose,'fresh inventory performs no write');
    assert.deepEqual(config,foreign);
   }finally{await fresh.close();}
   continue;
  }
  if(pendingReplay){
   const replayRequest={...request,wait:'verified'};
   const requests=[];
   let settled;
   try{
    const first=api.ensureRoute(replayRequest);
    first.catch(()=>{});requests.push(first);
    await bounded(Promise.race([writeEntered,first.then(()=>{throw new Error('first route settled before the fixture commit');})]),'first fixture write never entered');
    assert.equal(writes,1,'the held write already changed provider state');
    assert.notDeepEqual(config,foreign,'provider state is independent of the operation reply');
    const retry=api.ensureRoute(replayRequest);
    retry.catch(()=>{});requests.push(retry);
   }finally{
    releaseReply();
    settled=await bounded(Promise.allSettled(requests),'route operations did not settle');
   }
   const route=settled[0]?.status==='fulfilled'?settled[0].value:null;
   const replay=settled[1]?.status==='fulfilled'?settled[1].value:null;
   const handle=route?.handle??replay?.handle;
   try{
    for(const result of settled)if(result.status==='rejected')throw result.reason;
    assert.ok(route&&replay,'both callers completed');
    assert.deepEqual(replay.handle,route.handle);
    for(const view of [route,replay]){
     assert.equal(view.operationId,q.operationId);
     assert.equal(view.verification.status,'verified');
     assert.equal(view.verification.subject.target,q.target);
     assert.ok(view.origin,'a verified route has the published origin');
    }
    assert.equal(writes,1,'one successful owned allocation');
    assert.equal(postAttempts,1,'even a rejected duplicate POST must not occur');
   }finally{
    if(handle){
     const removal=await bounded(api.closeRoute({home,handle,mode:'remove'}),'fixture route removal did not settle');
     assert.equal(removal.cleanup.state,'confirmed');
    }
   }
   assert.equal(writes,2,'close once removes exactly one owned rule');
   assert.equal(postAttempts,2,'one allocation POST and one removal POST');
   assert.deepEqual(config,foreign,'the pre-existing foreign configuration survives');
   return;
  }
  const route=await api.ensureRoute(request);assert.equal(route.verification.status,'verified');assert.equal(route.operationId,q.operationId);assert.equal(route.verification.subject.target,q.target);assert.equal(route.verification.subject.handleGeneration,route.handle.generation);assert.equal(route.verification.observedAt,route.verification.checkedAt);const written=writes;
  const review=await api.reviewRouteConsent({home,handle:route.handle});assert.equal(review.scope.reviewHandle,route.handle.id);assert.deepEqual(review.subject,route.verification.subject);
  assert.equal((await api.routeStatus({home,handle:route.handle})).published,null);
  await assert.rejects(api.approveRouteConsent({home,handle:route.handle,approvalToken:review.approvalToken,consentFactsDigest:'changed'}),{code:'consent_mismatch'});
  const restored=await api.approveRouteConsent({home,handle:route.handle,approvalToken:review.approvalToken,consentFactsDigest:review.consentFactsDigest});assert.equal(restored.verification.status,'verified');assert.deepEqual(restored.handle,route.handle);assert.equal(writes,written);
  assert.deepEqual((await api.ensureRoute(request)).handle,route.handle);assert.equal(writes,written);
  const suspended=await api.suspendRoute({home,handle:route.handle});
  if(lifecycleEvidence){
   assert.equal(suspended.state,'suspended');
   assert.equal(suspended.origin,route.origin);
   assert.equal(suspended.operationId,route.operationId);
   assert.deepEqual(suspended.handle,route.handle);
   assert.equal(suspended.published,null);
   assert.deepEqual(config,foreign,'suspension removes only the owned rule');
  }
  if(removeWhileSuspended){
   const afterSuspend=writes;
   const removed=await api.closeRoute({home,handle:suspended.handle,mode:'remove'});
   assert.equal(removed.state,'released','the immediate public response is terminal');
   assert.equal(removed.cleanup.state,'confirmed');
   assert.equal(removed.published,null);
   assert.deepEqual(removed.handle,route.handle);
   const terminalPath=join(home,'operations',createHash('sha256').update(JSON.stringify([owner,q.operationId])).digest('hex')+'.json');
   const terminalBytes=await readFile(terminalPath);
   const journal=JSON.parse(terminalBytes.toString('utf8'));
   assert.equal(journal.phase,'terminal');
   assert.deepEqual(journal.view.handle,route.handle);
   assert.deepEqual(journal.view.cleanup,removed.cleanup);
   const replay=await api.ensureRoute(request);
   assert.equal(replay.state,'released');
   assert.equal(replay.published,null);
   assert.equal(replay.operationId,q.operationId);
   assert.deepEqual(replay.handle,route.handle);
   assert.deepEqual(replay.cleanup,removed.cleanup);
   assert.equal(writes,afterSuspend,'terminal removal and replay require no provider write after suspend');
   assert.deepEqual(config,foreign);
   assert.deepEqual(await readFile(terminalPath),terminalBytes);
   const fresh=await createTestingGozar({effects});
   try{
    const freshReplay=await fresh.gozar.ensureRoute(request);
    assert.equal(freshReplay.state,'released');
    assert.equal(freshReplay.published,null);
    assert.equal(freshReplay.operationId,q.operationId);
    assert.deepEqual(freshReplay.handle,route.handle);
    assert.deepEqual(freshReplay.cleanup,removed.cleanup);
    await assert.rejects(fresh.gozar.ensureRoute({...request,target:'127.0.0.1:1'}),{code:'operation_conflict'});
    assert.equal(writes,afterSuspend,'a fresh facade must not change provider state');
    assert.deepEqual(config,foreign);
    assert.deepEqual(await readFile(terminalPath),terminalBytes);
   }finally{await fresh.close();}
   lifecycleProviders.add(provider.providerId);
   continue;
  }
  const beforeResume=writes;
  const resumed=await api.ensureRoute({...q,operationId:undefined});assert.equal(resumed.handle.generation,route.handle.generation+1);
  assert.equal(writes,beforeResume+1,'resume restores the pinned rule exactly once');
  if(lifecycleEvidence){
   assert.equal(resumed.origin,route.origin);
   assert.ok(resumed.origin);
   assert.equal(resumed.verification.status,'verified');
   assert.equal(resumed.verification.subject.handleGeneration,resumed.handle.generation,
    'resume supplies proof for the new generation, not the pre-suspend handle');
   assert.equal(resumed.verification.subject.target,q.target);
  }
  if(resumeJournal){
   // The committed engine record plus stale operation journal is the crash
   // boundary before operation-result persistence. Replay must not allocate.
   const name=createHash('sha256').update(JSON.stringify([owner,q.operationId])).digest('hex')+'.json';
   const journal=JSON.parse(await readFile(join(home,'operations',name),'utf8'));
   assert.deepEqual(journal.view.handle,route.handle,'journal retains the pre-resume generation');
   assert.equal(resumed.operationId,q.operationId);
   const committed=(await api.listRoutes({home,owner})).routes.filter(row=>row.handle.kind==='durable'&&row.handle.id===resumed.handle.id);
   assert.equal(committed.length,1);assert.deepEqual(committed[0].handle,resumed.handle);
   await assert.rejects(api.closeRoute({home,handle:route.handle,mode:'remove'}),{code:'route_conflict'});
   assert.equal(writes,beforeResume+1,'stale Stop must not remove the replacement');
   await assert.rejects(api.ensureRoute({...request,target:'127.0.0.1:1'}),{code:'operation_conflict'});
   assert.equal(writes,beforeResume+1,'conflicting old-operation intent must not write');
  }
  const afterResume=writes;assert.deepEqual((await api.ensureRoute(request)).handle,resumed.handle);assert.equal(writes,afterResume,'replay reconciles the existing generation without another allocation');
  const recovery=(await api.listRoutes({home,owner})).routes.filter(row=>row.handle.kind==='durable'&&row.handle.id===resumed.handle.id);assert.equal(recovery.length,1);assert.deepEqual(recovery[0].handle,resumed.handle);assert.equal(recovery[0].published,null);
  assert.equal((await api.closeRoute({home,handle:resumed.handle,mode:'remove'})).cleanup.state,'confirmed');
  if(reopened){
   // Each new record starts at generation 1: first below the closed one that the resume had raised, then beside an equal one.
   for(const round of ['after a resume','after a plain close']){
    const again={...q,operationId:`${q.operationId} ${round}`},offer=(await api.catalogRoutes(again)).candidates[0];
    const open=await api.ensureRoute({...again,approval:{kind:'route',candidateToken:offer.candidateToken,disclosureRevision:offer.disclosure.revision,consentFactsDigest:offer.consentFactsDigest}});
    assert.equal(open.verification.status,'verified');assert.equal(open.handle.generation,1);
    const fresh=await createTestingGozar({effects});
    try{for(const [reader,name]of [[api,'same'],[fresh.gozar,'fresh']]){
     const rows=(await reader.listRoutes({home,owner})).routes.filter(row=>row.handle.id===open.handle.id);
     assert.deepEqual(rows.map(row=>[row.handle,row.operationId,row.state==='released']),[[open.handle,again.operationId,false]],`${round}, ${name} reader: the list shows the open address and not the closed one`);
    }}finally{await fresh.close();}
    assert.equal((await api.closeRoute({home,handle:open.handle,mode:'remove'})).cleanup.state,'confirmed');
    const rows=(await api.listRoutes({home,owner})).routes.filter(row=>row.handle.id===open.handle.id);
    assert.deepEqual(rows.map(row=>row.state),['released'],`${round}: a closed address stays in the list as closed`);
   }
   continue;
  }
  const terminalName=createHash('sha256').update(JSON.stringify([owner,q.operationId])).digest('hex')+'.json';
  const terminalJournal=JSON.parse(await readFile(join(home,'operations',terminalName),'utf8'));
  assert.equal(terminalJournal.owner,owner);
  assert.equal(terminalJournal.operationId,q.operationId);
  assert.equal(terminalJournal.phase,'terminal','resumed Stop persists terminal operation evidence');
  assert.deepEqual(terminalJournal.view.handle,resumed.handle,'terminal journal follows exact committed restoration');
  assert.equal(terminalJournal.view.cleanup.state,'confirmed');
  assert.deepEqual(config,foreign);assert.equal(writes,afterResume+1,'Stop removes exactly the resumed rule');
  if(terminalInventory){
   const journalPath=join(home,'operations',terminalName);
   const beforeInventory=await readFile(journalPath),inventoryWrites=writes;
   const fresh=await createTestingGozar({effects});
   try{
    const {routes}=await fresh.gozar.listRoutes({home,owner});
    const owned=routes.filter(row=>row.handle.kind==='durable'&&row.handle.id===resumed.handle.id);
    assert.equal(owned.length,1,'inventory contains one row for the exact durable identity');
    assert.deepEqual(owned[0].handle,resumed.handle,'terminal inventory uses the restored generation');
    assert.notEqual(owned[0].handle.generation,route.handle.generation);
    assert.equal(owned[0].state,'released');
    assert.equal(owned[0].cleanup.state,'confirmed');
    assert.equal(owned[0].published,null);
    assert.equal(writes,inventoryWrites,'listing must not change provider rules');
    assert.deepEqual(config,foreign);
    assert.deepEqual(await readFile(journalPath),beforeInventory,'listing must not rewrite terminal evidence');
   }finally{await fresh.close();}
   terminalInventoryProviders.add(provider.providerId);
   continue;
  }
  const terminalWrites=writes,terminal=await api.ensureRoute(request);
  assert.equal(terminal.state,'released');assert.deepEqual(terminal.handle,resumed.handle);
  assert.equal(terminal.cleanup.state,'confirmed');
  assert.equal(writes,terminalWrites,'stopped replay must remain terminal without a write');
  if(terminalReplay){
   const terminalPath=join(home,'operations',terminalName);
   const terminalBytes=await readFile(terminalPath);
   const fresh=await createTestingGozar({effects});
   try{
    const replay=await fresh.gozar.ensureRoute(request);
    assert.equal(replay.operationId,q.operationId);
    const closed=await fresh.gozar.closeRoute({home,handle:resumed.handle,mode:'remove'});
    for(const view of [replay,closed]){
     assert.equal(view.state,'released');
     assert.equal(view.published,null);
     assert.deepEqual(view.handle,resumed.handle);
     assert.deepEqual(view.cleanup,terminal.cleanup);
    }
    await assert.rejects(fresh.gozar.closeRoute({home,handle:route.handle,mode:'remove'}),
     error=>['route_conflict','route_not_found'].includes(error?.code));
    await assert.rejects(fresh.gozar.ensureRoute({...request,target:'127.0.0.1:1'}),{code:'operation_conflict'});
    assert.equal(writes,terminalWrites,'fresh replays and refused requests must not write');
    assert.deepEqual(config,foreign);
    assert.deepEqual(await readFile(terminalPath),terminalBytes,'terminal journal bytes remain unchanged');
   }finally{await fresh.close();}
  }
  if(lifecycleEvidence)lifecycleProviders.add(provider.providerId);
 }
 if(lifecycleEvidence){
  assert.equal(lifecycleProviders.size,2,'the added lifecycle witness must complete for two distinct providers');
  assert.deepEqual(lifecycleProviders,new Set(Object.keys(expectedReach)));
 }
 if(terminalInventory){
  assert.equal(terminalInventoryProviders.size,2,'terminal inventory must complete for two distinct providers');
  assert.deepEqual(terminalInventoryProviders,new Set(Object.keys(expectedReach)));
 }
 assert.ok(harness.events.some(e=>e.kind==='local-api'&&e.operation==='request'));
}
test('shipped durable modules parse source observations, conditionally write, prove and remove only their rule',t=>exercise(t));
test('known partial durable writes leave exact terminal recovery evidence for both providers',async t=>{
 for(const onlyProvider of Object.keys(expectedReach))await t.test(onlyProvider,sub=>exercise(sub,{partialWrite:true,onlyProvider}));
});
test('public adoption binds configuration, claims without rewriting and closes for both providers',async t=>{
 for(const onlyProvider of Object.keys(expectedReach))await t.test(onlyProvider,sub=>exercise(sub,{adoptExisting:true,onlyProvider}));
});
test('fresh owned inventory keeps confirmed restored terminal evidence for both durable providers',t=>exercise(t,{terminalInventory:true}));
test('suspend hides publication and resume proves the new generation for both durable providers',t=>exercise(t,{transitionEvidence:true}));
test('explicit removal while suspended is terminal without further writes for both durable providers',t=>exercise(t,{removeWhileSuspended:true}));
test('fresh facade replays restored terminal operations without changing either provider',t=>exercise(t,{terminalReplay:true}));
test('an in-process retry during a held durable provider reply does not allocate twice',t=>exercise(t,{pendingReplay:true}));
test('an address that is opened again under its old name is the one in the list',async t=>{
 for(const onlyProvider of Object.keys(expectedReach))await t.test(onlyProvider,sub=>exercise(sub,{reopened:true,onlyProvider}));
});
