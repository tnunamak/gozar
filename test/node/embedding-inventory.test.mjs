import {test} from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';import {dirname,join} from 'node:path';import {tmpdir} from 'node:os';
import {listProviders} from '../../packages/gozar-node/embedding-inventory.mjs';import {createEmbeddingServices} from '../../packages/gozar-node/embedding-services.mjs';
import {loadAdapters,recipeAdapter} from '../../packages/gozar-node/adapter-runtime.mjs';
import {fakeRegistry} from '../../packages/gozar-node/testing.mjs';

const latch=()=>{let release;const promise=new Promise(resolve=>{release=resolve;});return {promise,release};};
const flushReactions=()=>new Promise(resolve=>setImmediate(resolve));
const inventoryAdapter=id=>({id,definition:{id,label:id,supportedKinds:['session'],capabilities:{reach:'lan',transport:'https'},disclosure:{revision:'v'},facts:[]},detect:async()=>({state:'ready',facts:{}}),properties(){return this.definition.capabilities;},setupActions:()=>[]});

test('failed inventory joins a sibling real configuration write before the caller removes state',{timeout:5000},async()=>{
 const home=await mkdtemp(join(tmpdir(),'inventory-join-')),file=join(home,'embedding-state.json');
 const services=createEmbeddingServices({registryId:'inventory-join-fixture'});
 const entered=latch(),allowWrite=latch(),siblingDone=latch(),failure=new Error('fixture primary read failed');
 let rejectionObserved=false,siblingStarted=false,request;
 try{
  await services.readConfiguration({home,providerId:'prior'});
  const deps={adapters:['first','second'].map(inventoryAdapter),readContext:{configuration:async()=>null},embeddingServices:{...services,
   async readConfiguration(args){
    if(args.providerId==='first'){await entered.promise;throw failure;}
    siblingStarted=true;entered.release();
    try{await allowWrite.promise;return await services.readConfiguration(args);}
    finally{siblingDone.release();}
   }}};
  request=listProviders({home},deps).then(()=>({unexpected:true}),async error=>{
   rejectionObserved=true;
   await rm(file,{force:true});
   return {error};
  });
  await Promise.race([entered.promise,request]);
  assert.equal(siblingStarted,true,'the second real configuration read was reached');
  // This is an event-loop turn boundary, not a timing threshold: the first rejection and all
  // currently runnable promise reactions have a chance to execute, while our second read is held.
  await flushReactions();
  const premature=rejectionObserved;
  if(premature)await request; // Make the old implementation complete its caller-side cleanup first.
  allowWrite.release();
  await siblingDone.promise;
  assert.equal((await request).error,failure);
  const recreated=await readFile(file).then(()=>true,error=>{if(error.code!=='ENOENT')throw error;return false;});
  assert.deepEqual({premature,recreated},{premature:false,recreated:false});
 }finally{
  allowWrite.release();
  if(siblingStarted)await siblingDone.promise;
  await request?.catch(()=>{});
  await rm(home,{recursive:true,force:true});
 }
});

test('failed inventory throws the first provider failure by inventory order, not settlement order',{timeout:5000},async()=>{
 const home=await mkdtemp(join(tmpdir(),'inventory-ordered-failure-'));
 const releaseFirst=latch(),enteredSecond=latch(),first=new Error('first provider'),second=new Error('second provider');
 let request;
 try{
  request=listProviders({home},{adapters:['first','second'].map(inventoryAdapter),readContext:{configuration:async()=>null},embeddingServices:{
   async readConfiguration({providerId}){
    if(providerId==='first'){await releaseFirst.promise;throw first;}
    enteredSecond.release();throw second;
   }
  }}).then(()=>null,error=>error);
  await Promise.race([enteredSecond.promise,request]);
  await flushReactions();
  releaseFirst.release();
  assert.equal(await request,first);
 }finally{releaseFirst.release();await request?.catch(()=>{});await rm(home,{recursive:true,force:true});}
});

test('inventory includes unfamiliar providers, audiences, and unsupported usages without tokens',async()=>{
 const home=await mkdtemp(join(tmpdir(),'embed-inventory-'));const adapters=['unfamiliar-a','unfamiliar-b'].map((id,n)=>({id,definition:{id,label:id,supportedKinds:n?['durable']:['attached','session'],requiredCapabilities:['runtime.attached'],capabilities:{reach:n?'tailnet':'lan',transport:'https'},disclosure:{revision:'v'},facts:[]},detect:async()=>({state:'ready',facts:{}}),properties(){return this.definition.capabilities;},setupActions:()=>[]}));
 try{const deps={adapters,embeddingServices:createEmbeddingServices({registryId:'fixture'}),readContext:{configuration:async()=>null}};const v=await listProviders({home},deps);assert.deepEqual(v.providers.map(row=>row.providerId),['unfamiliar-a','unfamiliar-b']);assert.equal(v.providers[0].availability.durable.state,'unsupported');assert.equal(v.providers[0].availability.attached.state,'unsupported');assert.equal(v.providers[1].reach,'tailnet');assert.equal(v.providers[0].prerequisites.find(p=>p.id==='runtime.attached').observation.reason,'host-capability-undeclared');assert.equal(JSON.stringify(v).includes('candidateToken'),false);
 }finally{await rm(home,{recursive:true,force:true});}
});
test('inventory decorates actions and prerequisite remedies with the same configuration snapshot',async()=>{
 const home=await mkdtemp(join(tmpdir(),'embed-decorate-'));const action={id:'provide',kind:'provide-secret',label:'Key',disclosure:{revision:'v'},digest:'action'};
 const adapter={id:'unfamiliar',definition:{supportedKinds:['attached'],capabilities:{reach:'internet',transport:'https'},disclosure:{revision:'v'},prerequisites:[{id:'key',label:'Key',observation:'detected',actionId:'provide'}]},detect:async()=>({state:'action-required',facts:{detected:false}}),properties(){return this.definition.capabilities;},setupActions:()=>[action]};
 try{const s=createEmbeddingServices({registryId:'fixture'});const v=await listProviders({home},{adapters:[adapter],embeddingServices:s,readContext:{configuration:async()=>null},decorateSetupAction:({action,configuration,draftId})=>({...action,consentFactsDigest:`fixture:${configuration.revision}:${draftId}`})});const p=v.providers[0];assert.equal(p.configuration.actions[0].consentFactsDigest,`fixture:${p.configuration.revision}:null`);assert.equal(p.prerequisites[0].remedy.consentFactsDigest,p.configuration.actions[0].consentFactsDigest);
 }finally{await rm(home,{recursive:true,force:true});}
});

test('inventory observes effective provider metadata without consent tokens', async()=>{
 const home=await mkdtemp(join(tmpdir(),'metadata-inventory-'));
 const known=value=>({known:true,value});
 const unknown=reason=>({known:false,reason});
 const inertMarker='INERT_TEST_SENTINEL_NOT_A_CREDENTIAL';
 const cases=new Map([
  ['wrapped-ephemeral',{outer:null,wrappedIdle:4000,idle:known(4000),account:false,stability:'ephemeral',address:known('ephemeral')}],
  ['wrapped-unlimited',{outer:8000,wrappedIdle:null,idle:known(null),account:true,stability:'stable',address:known('stable')}],
  ['wrapped-zero',{outer:8000,wrappedIdle:0,idle:known(0),stability:'stable',address:known('stable')}],
  ['wrapped-unobserved',{outer:8000,idle:unknown('not-declared'),address:unknown('not-observed')}],
  ['wrapped-negative-idle',{outer:8000,wrappedIdle:-1,idle:unknown('not-declared'),address:unknown('not-observed')}],
  ['wrapped-fractional-idle',{outer:8000,wrappedIdle:1.5,idle:unknown('not-declared'),address:unknown('not-observed')}],
  ['wrapped-string-idle',{outer:8000,wrappedIdle:'10',idle:unknown('not-declared'),address:unknown('not-observed')}],
  ['wrapped-blank-name',{outer:8000,blankName:true,idle:unknown('not-declared'),address:unknown('not-observed')}],
  ['wrapped-invalid',{outer:8000,idle:unknown('not-declared'),stability:'invalid',address:unknown('not-observed')}],
  ['native-zero',{outer:0,idle:known(0),stability:'stable',address:known('stable'),native:true}],
 ]);
 const adapters=[...cases].map(([id,entry])=>{
  const {outer,wrappedIdle,account,stability,native,blankName}=entry;
  const definition={id,label:blankName?' \t ':'Outer name',supportedKinds:['attached','session'],idleTimeoutMs:outer,copy:{human:{name:'Outer copy',address:'Declared address'}},capabilities:{reach:'lan',transport:'https',needsAccount:account,candidateToken:inertMarker,address:{stability:'stable'}},disclosure:{revision:'v'},facts:[]};
  return {id,definition,...(native?{}:{operationalDefinition:{candidateToken:inertMarker,...(blankName?{}:{displayName:'Wrapped name'}),copy:{human:{name:'Wrapped copy',summary:'Wrapped summary',address:'Wrapped address',setup:'Wrapped setup'}},...(wrappedIdle===undefined?{}:{idleTimeoutMs:wrappedIdle})}}),detect:async()=>({state:'ready',facts:{}}),properties:()=>({...definition.capabilities,...(stability===undefined?{address:undefined}:{address:{stability}})}),setupActions:()=>[]};
 });
 try {
  assert.equal(adapters[0].definition.capabilities.candidateToken,inertMarker);
  assert.equal(adapters[0].properties().candidateToken,inertMarker);
  assert.equal(adapters[0].operationalDefinition.candidateToken,inertMarker);
  const inventory=await listProviders({home},{adapters,embeddingServices:createEmbeddingServices({registryId:'metadata-fixture'}),readContext:{configuration:async()=>null}});
  const {providers}=inventory;
  assert.deepEqual(providers.map(row=>row.providerId).sort(),[...cases.keys()].sort());
  for (const row of providers){
   const expected=cases.get(row.providerId);
   assert.ok(expected);
   const {idle,account,native,address,blankName}=expected;
   assert.deepEqual(row.idleTimeoutMs,idle);
   assert.deepEqual(row.displayName,blankName?unknown('not-declared'):known(native?'Outer name':'Wrapped name'));
   assert.deepEqual(row.copy.human.name,known('Outer copy'));
   assert.deepEqual(row.copy.human.summary,native?unknown('not-declared'):known('Wrapped summary'));
   assert.deepEqual(row.copy.human.address,known('Declared address'));
   assert.deepEqual(row.copy.human.setup,native?unknown('not-declared'):known('Wrapped setup'));
   assert.deepEqual(row.addressStability,address);
   assert.deepEqual(row.needsAccount,account===undefined?unknown('not-observed'):known(account));
  }
  const serialized=JSON.stringify(inventory);
  assert.doesNotMatch(serialized,/candidateToken/);
  assert.equal(serialized.includes(inertMarker),false);
 } finally { await rm(home,{recursive:true,force:true}); }
});

test('admitted recipe idle limits agree with inventory while omission remains unknown', async t=>{
 const home=await mkdtemp(join(tmpdir(),'recipe-idle-parity-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const cases=[
  ['finite',{idleTimeoutMs:4000},4000,{known:true,value:4000}],
  ['zero',{idleTimeoutMs:0},0,{known:true,value:0}],
  ['unlimited',{idleTimeoutMs:null},null,{known:true,value:null}],
  ['omitted',{},null,{known:false,reason:'not-declared'}],
 ];
 const adapters=[];
 for(const [name,fields] of cases){
  const id='idle-'+name;
  const fixture=await fakeRegistry({id,kinds:['durable'],reach:'lan',dir:home});
  const definition=join(fixture.root,fixture.manifest.providers[0].definition);
  const wrappedFile=join(dirname(definition),'wrapped.definition.json');
  const wrapped=JSON.parse(await readFile(wrappedFile,'utf8'));
  delete wrapped.definition.idleTimeoutMs;
  Object.assign(wrapped.definition,fields);
  await writeFile(wrappedFile,JSON.stringify(wrapped));
  adapters.push(recipeAdapter({definition}));
 }
 const result=await listProviders({home},{adapters,platform:'linux',
  embeddingServices:createEmbeddingServices({registryId:'recipe-idle-parity'}),readContext:{configuration:async()=>null}});
 for(const [[name,,runtimeIdle,observedIdle],adapter] of cases.map((entry,i)=>[entry,adapters[i]])){
  const runtime=await adapter.runtimeFacts();
  const row=result.providers.find(item=>item.providerId==='idle-'+name);
  assert.ok(row,name);
  assert.equal(runtime.limits.idleTimeoutMs,runtimeIdle,name);
  assert.deepEqual(row.idleTimeoutMs,observedIdle,name);
  if(row.idleTimeoutMs.known) assert.equal(row.idleTimeoutMs.value,runtime.limits.idleTimeoutMs,name);
 }
});

test('each uncached inventory read projects the current host prerequisite observation', async t=>{
 const home=await mkdtemp(join(tmpdir(),'prerequisite-observation-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const definition={id:'prerequisite-fixture',supportedKinds:['attached'],capabilities:{reach:'lan',transport:'https'},
  disclosure:{revision:'v'},prerequisites:[{id:'local-setup',label:'Local setup',observation:'detected'}]};
 let observed;
 const adapter={id:definition.id,definition,properties:()=>definition.capabilities,setupActions:()=>[],
  detect:async()=>({state:observed===true?'ready':'action-required',facts:{detected:observed}})};
 const deps={adapters:[adapter],embeddingServices:createEmbeddingServices({registryId:'prerequisite-fixture'}),
  readContext:{configuration:async()=>null}};
 for(const [fact,state] of [[true,'present'],[false,'missing'],['denied','denied'],[undefined,'unknown']]){
  observed=fact;
  const {providers:[row]}=await listProviders({home},deps);
  assert.equal(row.prerequisites.find(item=>item.id==='local-setup')?.state,state);
 }
});

test('admitted wrapper gates each supported kind without changing inventory presentation', async t=>{
 const home=await mkdtemp(join(tmpdir(),'recipe-host-observation-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const id='host-observation', kinds=['attached','session','durable'];
 const fixture=await fakeRegistry({id,kinds,reach:'lan',dir:home});
 const definition=join(fixture.root,fixture.manifest.providers[0].definition);
 const outer=JSON.parse(await readFile(definition,'utf8'));
 const wrappedPath=join(dirname(definition),'wrapped.definition.json');
 const wrapped=JSON.parse(await readFile(wrappedPath,'utf8'));
 const capability='process-supervisor';
 outer.adapter.requiredCapabilities=[capability];
 wrapped.definition.displayName='Wrapped fixture';
 wrapped.definition.copy={human:{name:'Wrapped name',address:'Wrapped address',summary:'Stable summary',setup:'Stable setup'}};
 await writeFile(definition,JSON.stringify(outer));
 await writeFile(wrappedPath,JSON.stringify(wrapped));
 const adapter=recipeAdapter({definition,externalOwned:true});
 const deps={adapters:[adapter],platform:'linux',
  embeddingServices:createEmbeddingServices({registryId:'recipe-host-observation'}),readContext:{configuration:async()=>null}};
 const presentation=({displayName,copy,addressStability,idleTimeoutMs,needsAccount})=>({displayName,copy,addressStability,idleTimeoutMs,needsAccount});
 const observed=async hostCapabilities=>(await listProviders({home,hostCapabilities},deps)).providers[0];
 const cases=[
  [{[capability]:{known:true,value:true}},'available',null],
  [{[capability]:{known:true,value:false}},'unsupported','host-capability-denied'],
  [{[capability]:{known:true,value:'not-a-boolean'}},'unsupported','host-capability-unsupported'],
  [{},'unsupported','host-capability-unknown'],
 ];
 const known=value=>({known:true,value});
 const expected={displayName:known('Wrapped fixture'),copy:{human:{
  name:known('Wrapped name'),address:known('Wrapped address'),summary:known('Stable summary'),setup:known('Stable setup'),
 }},addressStability:known('stable'),idleTimeoutMs:known(null),needsAccount:known(false)};
 for(const [hostCapabilities,state,reason] of cases){
  const row=await observed(hostCapabilities);
  for(const kind of kinds){
   assert.equal(row.availability[kind].state,state,kind);
   if(reason!==null)assert.equal(row.availability[kind].reason,reason,kind);
  }
  assert.deepEqual(presentation(row),expected);
  assert.deepEqual(Object.keys(row.copy.human).sort(),['address','name','setup','summary']);
 }
 for(const extra of [{copy:{human:{name:'Not admitted'}}},{idleTimeoutMs:0},{undeclaredFixtureMarker:'inert'}]){
  await writeFile(definition,JSON.stringify({...outer,adapter:{...outer.adapter,...extra}}));
  assert.throws(()=>recipeAdapter({definition,externalOwned:true}),/invalid definition/i);
 }
});

// The approved ways table: the four sentences of each way and its first turn-on confirmation. `{app}` is where the app's name goes.
const approvedWayCopy = {
 "tunnl-gg-temporary": {
  "title": "Temporary tunnl.gg address",
  "sentenceName": "the temporary tunnl.gg address",
  "address": "You get a public web address for a quick test. It is new each time you connect and ends after a day at most.",
  "cost": "It is free and needs no account.",
  "needs": "The ssh command must already be on this computer.",
  "readers": "tunnl.gg carries everything that passes through and can read it.",
  "confirm": {
   "title": "Turn on a temporary tunnl.gg address?",
   "body": "{app} will get a public web address from tunnl.gg. It is free and needs no account. tunnl.gg carries everything that passes through and can read it. The address is new each time."
  }
 },
 "localhost-run": {
  "title": "Temporary address",
  "sentenceName": "the temporary address",
  "address": "You get a public web address for a quick test. It changes from time to time, and pages load slowly.",
  "cost": "It is free and needs no account.",
  "needs": "The ssh command must already be on this computer.",
  "readers": "localhost.run carries everything that passes through and can read it.",
  "confirm": {
   "title": "Turn on a temporary address?",
   "body": "{app} will get a public web address from localhost.run. It is free and needs no account. localhost.run carries everything that passes through and can read it. The address changes from time to time."
  }
 },
 "tailscale-funnel": {
  "title": "Tailscale · public address",
  "sentenceName": "Tailscale",
  "address": "You get a public web address that stays the same.",
  "cost": "It is free and needs a Tailscale account.",
  "needs": "The Tailscale app, signed in on this computer, with Funnel allowed for your Tailscale network. The setup asks for what is missing, step by step.",
  "readers": "Tailscale carries everything that passes through but cannot read it. Only this computer can.",
  "confirm": {
   "title": "Turn on a Tailscale public address?",
   "body": "{app} will get a public web address from Tailscale. It is free and needs a Tailscale account. Tailscale carries everything that passes through but cannot read it. Only this computer can. The address stays the same."
  }
 },
 "own-address": {
  "title": "Your own address",
  "sentenceName": "your own address",
  "address": "You use a web address you already run, so it stays the same.",
  "cost": "It costs only what you already pay for that address and its server. It needs no new account.",
  "needs": "A server you run must already send that address on to this computer.",
  "readers": "The server behind your address may be able to read what passes through.",
  "confirm": {
   "title": "Turn on your own address?",
   "body": "{app} will be reached at the web address you gave. It costs only what you already pay for that address and its server. It needs no new account. The server behind your address may be able to read what passes through. The address stays the same."
  }
 },
 "cloudflare-named": {
  "title": "Cloudflare",
  "sentenceName": "Cloudflare",
  "address": "You get a public web address on a domain you own, and it stays the same.",
  "cost": "It needs a Cloudflare account. Check your Cloudflare plan for cost.",
  "needs": "Your domain must already be set up with Cloudflare, and the cloudflared program must be on this computer.",
  "readers": "Cloudflare carries everything that passes through and can read it.",
  "confirm": {
   "title": "Turn on a Cloudflare address?",
   "body": "{app} will get a public web address on your domain through Cloudflare. It needs a Cloudflare account. Check your Cloudflare plan for cost. Cloudflare carries everything that passes through and can read it. The address stays the same."
  }
 },
 "ngrok-https-edge": {
  "title": "ngrok",
  "sentenceName": "ngrok",
  "address": "You get a public web address from ngrok that stays the same. On a free ngrok plan, ngrok may show its own warning page before your sign-in page.",
  "cost": "It needs an ngrok account. Check your ngrok plan for cost.",
  "needs": "This app must include ngrok's add-on, or be able to install it. You paste your ngrok token when asked.",
  "readers": "ngrok carries everything that passes through and can read it.",
  "confirm": {
   "title": "Turn on an ngrok address?",
   "body": "{app} will get a public web address from ngrok. It needs an ngrok account. Check your ngrok plan for cost. ngrok carries everything that passes through and can read it. The address stays the same."
  }
 },
 "tunnl-gg": {
  "title": "tunnl.gg",
  "sentenceName": "tunnl.gg",
  "address": "You get a public web address that stays the same.",
  "cost": "It is free and needs a free tunnl.gg account.",
  "needs": "The ssh command must already be on this computer.",
  "readers": "tunnl.gg carries everything that passes through and can read it.",
  "confirm": {
   "title": "Turn on a tunnl.gg address?",
   "body": "{app} will get a public web address from tunnl.gg. It is free and needs a free tunnl.gg account. tunnl.gg carries everything that passes through and can read it. The address stays the same."
  }
 },
 "tailscale-private": {
  "title": "Tailscale · your Tailscale network",
  "sentenceName": "Tailscale",
  "address": "You get an address that works only on devices in your Tailscale network, and it stays the same.",
  "cost": "It needs a Tailscale account. Check your Tailscale plan for cost.",
  "needs": "The Tailscale app, signed in on this computer. The setup asks for what is missing, step by step.",
  "readers": "Only this computer can read what passes through. Anyone your Tailscale network allows can connect, and on a shared network that can include other people.",
  "confirm": {
   "title": "Turn on an address on your Tailscale network?",
   "body": "{app} will get an address on your Tailscale network. It needs a Tailscale account. Check your Tailscale plan for cost. Only this computer can read what passes through. Anyone your Tailscale network allows can connect, and on a shared network that can include other people. The address stays the same."
  }
 },
 "lan": {
  "title": "Your local network only",
  "sentenceName": "your local network",
  "address": "You get an address that works only on this local network. It can change from time to time.",
  "cost": "It is free and needs no account.",
  "needs": "Your phone and this computer must be on the same local network.",
  "readers": "The connection is not encrypted, so anyone on your local network can read what passes through.",
  "confirm": {
   "title": "Turn on an address on your local network?",
   "body": "{app} will get an address on your local network. It is free and needs no account. The connection is not encrypted, so anyone on your local network can read what passes through. The address can change from time to time."
  }
 },
 "ngrok-tls-passthrough": {
  "title": "ngrok encrypted web address",
  "sentenceName": "ngrok",
  "address": "You get a public web address from ngrok that stays the same.",
  "cost": "It needs an ngrok account with a reserved domain. Check your ngrok plan for cost.",
  "needs": "The ngrok add-on and the openssl program must already be on this computer.",
  "readers": "ngrok carries everything that passes through but cannot read it. Only this computer can.",
  "confirm": {
   "title": "Turn on an ngrok encrypted address?",
   "body": "{app} will get a public web address from ngrok. It needs an ngrok account with a reserved domain. Check your ngrok plan for cost. ngrok carries everything that passes through but cannot read it. Only this computer can. The address stays the same."
  }
 },
 "ngrok-tcp-passthrough": {
  "title": "ngrok network address",
  "sentenceName": "ngrok",
  "address": "You get a network address from ngrok without a name. It can change.",
  "cost": "It needs an ngrok account. Check your ngrok plan for cost.",
  "needs": "The ngrok add-on must already be on this computer.",
  "readers": "If the connection is not encrypted, ngrok can read what passes through.",
  "confirm": {
   "title": "Turn on an ngrok network address?",
   "body": "{app} will get a network address from ngrok. It needs an ngrok account. Check your ngrok plan for cost. If the connection is not encrypted, ngrok can read what passes through. The address can change."
  }
 }
};

test('built-in provider inventory and setup actions carry person-facing copy', async t => {
 const home=await mkdtemp(join(tmpdir(),'person-inventory-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const adapters=await loadAdapters();
 const forbidden=/\b(?:gozar|hosts?|listeners?|digests?|nodes?|tailnets?|agent credentials?)\b/i;
 const plainWords=/gozar|ephemeral|reach not established|payload|owner-managed proxy|known-hosts|127\.0\.0\.1|\bport\b|\b\d{2,5}\b/i;
 const checkPerson = (person, where) => {
  assert.ok(person?.title?.trim(), where);
  for(const field of ['obtainHelp','fieldLabel']) {
   assert.ok(person[field]===null || typeof person[field]==='string', where+' '+field);
  }
  for(const value of Object.values(person)) if(value!==null) assert.doesNotMatch(value,forbidden,where);
 };
 const {providers}=await listProviders({home},{adapters,embeddingServices:createEmbeddingServices({registryId:'person-inventory'}),readContext:{configuration:async()=>null}});
 assert.deepEqual(Object.fromEntries(providers.map(row => [row.providerId,
  Object.fromEntries(Object.entries(row.person).map(([field, observation]) => [field, observation.value]))])), approvedWayCopy);
 const unavailable={};
 for(const row of providers) {
  // "Free" is a claim about cost, so it needs a cost the way declares as free; an unknown cost says so.
  const cost=adapters.find(adapter=>adapter.id===row.providerId).definition.capabilities.cost.kind;
  const person=row.person;
  if(/\bfree\b/i.test(person.cost.value)) assert.equal(cost,'free',row.providerId+' says free');
  for(const field of ['title','sentenceName','address','cost','needs','readers','confirm']) {
   assert.equal(person[field]?.known,true,row.providerId+' '+field);
  }
  const confirm=person.confirm.value;
  const shown=[person.title,person.sentenceName,person.address,person.cost,person.needs,person.readers]
   .map(item=>item.value).concat(confirm.title,confirm.body.replaceAll('{app}',()=>'DataConnect'));
  for(const text of shown) {
   assert.ok(text.trim(),row.providerId);
   assert.doesNotMatch(text,forbidden,row.providerId+' '+text);
   assert.doesNotMatch(text,plainWords,row.providerId+' '+text);
  }
  assert.ok(confirm.body.startsWith('{app}'),row.providerId+' confirm starts with the app name');
  assert.ok(confirm.body.includes(person.cost.value),row.providerId+' confirm says the cost sentence');
  assert.ok(confirm.body.includes(person.readers.value),row.providerId+' confirm says the readers sentence');
  assert.equal(row.offered.known,true,row.providerId);
  if(!row.offered.value) {
   assert.ok(row.offered.reason);
   unavailable[row.providerId] = row.offered.reason;
  }
  for(const action of [...row.configuration.actions,...row.prerequisites.flatMap(item=>item.remedy?[item.remedy]:[])]) {
   checkPerson(action.person,row.providerId+' '+action.id);
  }
  for(const field of row.configuration.inputRequirements) {
   checkPerson(field.person,row.providerId+' '+field.id);
   assert.deepEqual(field.person,row.configuration.actions.find(action=>action.id===field.actionId)?.person);
  }
 }
 assert.deepEqual(unavailable,{
  'ngrok-tcp-passthrough': 'Starting this type of address is unavailable in this release.',
  'ngrok-tls-passthrough': 'Starting this type of address is unavailable in this release.',
  'tunnl-gg': 'This app cannot guide tunnl.gg key registration yet.',
  'tunnl-gg-temporary': 'This way is for quick tests from a terminal.',
 });
 for(const adapter of adapters) {
  for(const [id,{person}] of Object.entries(adapter.definition.setupCopy)) checkPerson(person,adapter.id+' '+id);
  const actions=[...adapter.setupActions({setupNeeded:true,detected:false,runtimeInstall:true,proofTool:false}),
   ...adapter.setupActions({setupNeeded:true,detected:true}),
   ...(adapter.configurationActions?.()??[]),...(adapter.configurationInputActions?.()??[])];
  for(const action of actions) checkPerson(action.person,adapter.id+' '+action.id);
 }
 const ngrok=providers.find(row=>row.providerId==='ngrok-https-edge');
 const domain=ngrok.configuration.actions.find(action=>action.id==='reserved-domain');
 assert.equal(domain.valuePlaceholder,'your-name.ngrok-free.dev');
 assert.equal(domain.obtainUrl,'https://dashboard.ngrok.com/domains');
 assert.match(domain.person.obtainHelp,/claim your free address/);
});

test('a definition with the 0.6 person block still loads and gives no person words; blank new words are refused', async () => {
  const { definitionErrors, providerPresentation } = await import('../../packages/gozar-node/adapter-runtime.mjs');
  const { adapter: lan } = JSON.parse(await readFile(new URL('../../adapters/providers/lan/definition.json', import.meta.url), 'utf8'));
  assert.deepEqual(definitionErrors(lan), []);
  const older = { ...lan, person: { title: 'Local network', line: 'Works on this network.', sentenceName: 'your network', reader: 'No one else' } };
  assert.deepEqual(definitionErrors(older), [], 'the 0.6 shape is accepted');
  const shown = providerPresentation({ definition: older, operationalDefinition: null }, lan.capabilities).person;
  for (const key of ['address', 'cost', 'needs', 'readers', 'confirm']) assert.equal(shown[key].known, false, key);
  assert.notDeepEqual(definitionErrors({ ...lan, person: { ...lan.person, address: '  ' } }), [], 'a blank sentence');
  assert.notDeepEqual(definitionErrors({ ...lan, person: { ...lan.person, confirm: { title: 'Turn on?', body: '' } } }), [], 'a blank confirmation');
  assert.notDeepEqual(definitionErrors({ ...lan, person: { ...older.person, address: 'mixed' } }), [], 'the two shapes do not mix');
});
