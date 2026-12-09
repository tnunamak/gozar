import {test} from 'node:test';import assert from 'node:assert/strict';
import {executeArtifact,capabilityPrerequisites} from '../../packages/gozar-node/embedding-prerequisites.mjs';
import {bindingFor,cleanupRecovery} from '../../packages/gozar-node/embedding-projections.mjs';
import {createEmbeddingServices} from '../../packages/gozar-node/embedding-services.mjs';
import {offeredConfiguration,runEmbeddingSetup,clearConfigurationInput,clearInputActions} from '../../packages/gozar-node/embedding-setup.mjs';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
test('artifact mismatch and unknown capability never execute',async()=>{let executions=0,fetches=0;const action={artifact:{url:'https://fixture.invalid/a',sha256:'0'.repeat(64),platform:process.platform,architecture:process.arch},effects:{writes:[],networkOrigins:['https://fixture.invalid'],requiresPrivilege:false,restartRequired:false}};const executor={fetchArtifact:async()=>{fetches++;return Buffer.from('wrong');},executeArtifact:async()=>executions++};await assert.rejects(executeArtifact(action,{hostCapabilities:{'installer.execute':{known:true,value:true}},executor}),{code:'artifact_integrity_failed'});assert.equal(fetches,1);await assert.rejects(executeArtifact(action,{executor}),{code:'unsupported'});assert.equal(fetches,1,'unknown capability must not fetch');assert.equal(executions,0);assert.equal(capabilityPrerequisites({requiredCapabilities:['custom']})[0].state,'unknown');});
test('requested target never becomes observed binding; retained close action is explicit',()=>{assert.equal(bindingFor({target:'localhost:3'}).target.known,false);assert.equal(cleanupRecovery({state:'unconfirmed'},{kind:'attached'}).nextAction.id,'retry-close');assert.equal(cleanupRecovery({state:'confirmed'},{}).nextAction,null);});
test('provider and action CAS reject with zero adapter effects',async()=>{
 const home=await mkdtemp(join(tmpdir(),'embed-setup-'));let effects=0;
 const s=createEmbeddingServices({registryId:'test'});const action={id:'same',kind:'gozar-runs',digest:'digest',disclosure:{revision:'v'}};
 const adapter={id:'opaque',definition:{capabilities:{},supportedKinds:['attached'],disclosure:{revision:'v'}},detect:async()=>({state:'ready',facts:{}}),properties:()=>({}),setupActions:()=>[action],setup:async()=>{effects++;return {state:'complete'};}};
 try{const c=await s.readConfiguration({home,providerId:'opaque'});const r={home,providerId:'opaque',actionId:'same',expectedConfigurationRevision:c.revision,approval:{kind:'setup',digest:'digest',disclosureRevision:'v'}};const deps={embeddingServices:s,adapters:[adapter],readContext:{configuration:async()=>null}};
 await assert.rejects(runEmbeddingSetup({...r,approval:{...r.approval,kind:'route'}},deps),{code:'consent_required'});
 await assert.rejects(runEmbeddingSetup({...r,expectedConfigurationRevision:'old'},deps),{code:'configuration_stale'});
 await assert.rejects(runEmbeddingSetup({...r,providerId:'other'},deps),{code:'candidate_stale'});
 await assert.rejects(runEmbeddingSetup({...r,approval:{...r.approval,digest:'old'}},deps),{code:'candidate_stale'});assert.equal(effects,0);
 await s.registerConfigurationUse({home,providerId:'opaque',revision:c.revision,handle:'live'});
 await assert.rejects(runEmbeddingSetup(r,deps),{code:'configuration_in_use'});assert.equal(effects,0);
 await s.releaseConfigurationUse({home,providerId:'opaque',handle:'live'});
 await runEmbeddingSetup(r,deps);assert.equal(effects,1);
 }finally{await rm(home,{recursive:true,force:true});}
});

test('setup reads its own draft and applied configuration for a dependency', async t => {
 const home=await mkdtemp(join(tmpdir(),'embed-draft-dependency-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const services=createEmbeddingServices({registryId:'test'});
 const owner='test-owner', providerId='own', dependencyId='dependency';
 const setValue=async (id,value,draftId)=>{
  const scope={home,owner,providerId:id,draftId};
  const current=await services.readConfiguration(scope);
  return (await services.mutateConfiguration({...scope,expectedConfigurationRevision:current.revision},
   async tx=>tx.bindText('region',value))).configuration;
 };
 const ownApplied=await setValue(providerId,'own-applied');
 const dependency=await setValue(dependencyId,'dependency-applied');
 const scope={home,owner,providerId};
 const {draftId}=await services.beginConfigurationDraft({...scope,expectedConfigurationRevision:ownApplied.revision});
 const draft=await setValue(providerId,'own-draft',draftId);
 assert.notEqual(draft.revision,dependency.revision);

 const action={id:'check',kind:'instructions',digest:'digest',disclosure:{revision:'v'}};
 const reads=[];
 const adapter={id:providerId,definition:{capabilities:{},supportedKinds:['attached'],disclosure:{revision:'v'}},
  detect:async context=>{
   reads.push([await context.providerConfiguration(providerId),await context.providerConfiguration(dependencyId)]);
   return {state:'ready',facts:{}};
  },
  properties:()=>({}),setupActions:()=>[action]};
 const other={...adapter,id:dependencyId,detect:async()=>({state:'ready',facts:{}})};
 const deps={embeddingServices:services,adapters:[adapter,other],readContext:{configuration:async()=>null}};
 const request={...scope,draftId,expectedConfigurationRevision:draft.revision,actionId:action.id,
  approval:{kind:'setup',digest:action.digest,disclosureRevision:'v'}};
 const expected=[{region:'own-draft'},{region:'dependency-applied'}];
 const offered=await offeredConfiguration(request,draft,deps);
 assert.ok(offered.configuration.actions.some(candidate=>candidate.id===action.id));
 assert.deepEqual(reads.splice(0),[expected]);
 assert.equal((await runEmbeddingSetup(request,deps)).state,'pending');
 assert.ok(reads.length>1);
 for(const read of reads)assert.deepEqual(read,expected);
 await assert.rejects(runEmbeddingSetup({...request,draftId:'missing'},deps),{code:'configuration_stale'});
 const current=await services.readConfiguration({...scope,draftId});
 const clear=clearInputActions(current).find(action=>action.inputId==='region');
 reads.length=0;
 await clearConfigurationInput({...request,inputId:'region',expectedConfigurationRevision:current.revision,
  approval:{kind:'setup',digest:clear.digest,disclosureRevision:clear.disclosure.revision}},deps);
 assert.deepEqual(reads[0],expected,'clear-input must read the dependency applied values');
 for(const read of reads.slice(1))assert.deepEqual(read,[null,{region:'dependency-applied'}]);
 assert.equal(await services.resolveConfiguration({...scope,draftId}),null);
 assert.deepEqual(await services.resolveConfiguration({...scope,providerId:dependencyId}),{region:'dependency-applied'});
});

test('setup preview reads a dependency at its own revision, while a stale revision of the requested provider refuses before any credential is read', async t => {
 const home=await mkdtemp(join(tmpdir(),'embed-dependency-revision-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const records=new Map(),reads=[];
 const secretBackend={
  async put({scopeId,bytes}){const handle=`h${records.size+1}`;records.set(handle,{scopeId,bytes:Uint8Array.from(bytes)});return {handle};},
  async withSecret({handle},use){reads.push(handle);return use(Uint8Array.from(records.get(handle).bytes));},
  async presence({handle}){return {known:true,value:records.has(handle)};},
  async delete({handle}){return {deleted:records.delete(handle)};},
 };
 const services=createEmbeddingServices({registryId:'test',secretBackend});
 const owner='test-owner',providerId='own',dependencyId='dependency';
 // Each provider holds one saved credential; the two configurations have different revisions.
 const bindCredential=async(id,text)=>{
  const scope={home,owner,providerId:id},current=await services.readConfiguration(scope);
  const {handle}=await services.storeSecret({...scope,scopeId:current.scopeId,expectedConfigurationRevision:current.revision,inputId:'token',bytes:new TextEncoder().encode(text)});
  const bound=(await services.mutateConfiguration({...scope,expectedConfigurationRevision:current.revision},async tx=>tx.bindSecret('token',handle))).configuration;
  return {handle,revision:bound.revision};
 };
 const own=await bindCredential(providerId,'own-secret'),dependency=await bindCredential(dependencyId,'dependency-secret');
 assert.notEqual(own.revision,dependency.revision);
 reads.length=0;

 const action={id:'check',kind:'instructions',digest:'digest',disclosure:{revision:'v'}};
 const seen=[];
 const adapter={id:providerId,definition:{capabilities:{},supportedKinds:['attached'],disclosure:{revision:'v'}},
  // The requested provider's own configuration is read first, then the dependency's.
  detect:async context=>{seen.push(await context.providerConfiguration(providerId));seen.push(await context.providerConfiguration(dependencyId));return {state:'ready',facts:{}};},
  properties:()=>({}),setupActions:()=>[action]};
 const other={...adapter,id:dependencyId,detect:async()=>({state:'ready',facts:{}})};
 const deps={embeddingServices:services,adapters:[adapter,other],readContext:{configuration:async()=>null}};
 const request={home,owner,providerId,expectedConfigurationRevision:own.revision,actionId:action.id,approval:{kind:'setup',digest:action.digest,disclosureRevision:'v'}};

 // The dependency's revision differs from the one the request names, and its read still passes.
 assert.equal((await runEmbeddingSetup(request,deps)).state,'pending');
 assert.ok(reads.includes(dependency.handle),'the dependency credential was read at its own revision');
 assert.ok(seen.some(values=>values?.token==='dependency-secret'));

 // A stale revision of the requested provider refuses at the first read, before either credential's bytes are read.
 reads.length=0;seen.length=0;
 await assert.rejects(runEmbeddingSetup({...request,expectedConfigurationRevision:dependency.revision},deps),{code:'configuration_stale'});
 assert.deepEqual(reads,[],'no credential was read for a stale request');
 assert.deepEqual(seen,[]);
});
