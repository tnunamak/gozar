import {test} from 'node:test';import assert from 'node:assert/strict';
import {loadAdapters} from '../../packages/gozar-node/adapter-runtime.mjs';
import {completeProperties,PORT_NOTE} from '../../packages/gozar-node/route-view.mjs';
import {routeConsentReview} from '../../packages/gozar-node/consent-facts.mjs';

const review=(adapter,kind,properties)=>routeConsentReview({registryId:'registry',providerId:adapter.id,usage:{kind},
 configuration:{revision:'r1',scopeId:'scope'},target:'http://127.0.0.1:3000',origin:null,ownership:'gozar-owned',properties,disclosure:{...adapter.definition.disclosure},facts:[]});

test('a route approved before the port hints existed keeps its approval digest',async()=>{
 // Pinned from `main` (251d5e1), where an address carried no `portInAddress` or `portNote`. consent-v1 is an encoding contract:
 // a change to this value means every approval made before it is asked for again.
 const properties={reach:'public',transport:'https',traffic:{tlsTermination:'provider',providerCanReadPayload:true,readers:['provider'],metadataVisibleTo:['provider'],evidenceRef:null},
  address:{stability:'durable',scope:'owner-managed',conditions:[],ports:null},cost:{kind:'free',summary:'Free'},lifetimes:['durable'],supervision:'host-supervised',
  protocols:{sse:true,streamableHttp:true,oauthDcr:false}};
 const adapter={id:'example',definition:{disclosure:{revision:'d1',text:'Publish.'}}};
 const base=routeConsentReview({registryId:'reg',providerId:'example',usage:{kind:'durable'},configuration:{revision:'r1',scopeId:'s1'},target:'http://127.0.0.1:3000',
  origin:'https://app.example',ownership:'gozar-owned',properties,disclosure:adapter.definition.disclosure,facts:[]});
 assert.equal(base.consentFactsDigest,'consent-v1:daf30a113d9033d7d940adc5596f54b8f0d8e669d8f8394107b62dd5bedbb537');
 const withHints=routeConsentReview({registryId:'reg',providerId:'example',usage:{kind:'durable'},configuration:{revision:'r1',scopeId:'s1'},target:'http://127.0.0.1:3000',
  origin:'https://app.example',ownership:'gozar-owned',properties:{...properties,address:{...properties.address,portInAddress:true,portNote:PORT_NOTE}},disclosure:adapter.definition.disclosure,facts:[]});
 assert.equal(withHints.consentFactsDigest,base.consentFactsDigest);
 assert.deepEqual(withHints.canonicalInput.typedDisclosures.address,{stability:'durable',scope:'owner-managed',conditions:[],ports:null});
});

test('every built-in way reviews to one digest whatever port hints its address carries',async()=>{
 const adapters=await loadAdapters();
 assert.ok(adapters.length>0);
 for(const adapter of adapters)for(const kind of adapter.definition.supportedKinds){
  const properties=completeProperties(adapter.definition.capabilities,adapter.definition,kind);
  assert.ok('portInAddress' in properties.address&&'portNote' in properties.address,adapter.id+' still carries the hints for an app to show');
  const bare={...properties,address:Object.fromEntries(Object.entries(properties.address).filter(([key])=>key!=='portInAddress'&&key!=='portNote'))};
  const flipped={...properties,address:{...properties.address,portInAddress:properties.address.portInAddress===true?false:true,portNote:'Another note.'}};
  const digest=review(adapter,kind,bare).consentFactsDigest;
  assert.equal(review(adapter,kind,properties).consentFactsDigest,digest,adapter.id+' '+kind);
  assert.equal(review(adapter,kind,flipped).consentFactsDigest,digest,adapter.id+' '+kind+' with other hints');
 }
});

test('a real change to what an address may use still changes the digest',async()=>{
 const adapter=(await loadAdapters()).find(item=>item.id==='tailscale-funnel');
 const properties=completeProperties(adapter.definition.capabilities,adapter.definition,'session');
 const moved={...properties,address:{...properties.address,ports:[8443]}};
 assert.notEqual(review(adapter,'session',moved).consentFactsDigest,review(adapter,'session',properties).consentFactsDigest);
});

const reword = text => text === null ? null : 'Reworded: ' + text;
const rewordedPerson = person => Object.fromEntries(Object.entries(person).map(([key, value]) => [key, reword(value)]));

test('rewording a way or a setup step leaves an approved route verified',async t=>{
 const {mkdtemp,rm,chmod}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {currentRouteReview}=await import('../../packages/gozar-node/route-consent.mjs');
 const {createEmbeddingServices}=await import('../../packages/gozar-node/embedding-services.mjs');
 const home=await mkdtemp(join(tmpdir(),'words-digest-'));await chmod(home,0o700);
 t.after(()=>rm(home,{recursive:true,force:true}));
 const adapter=(await loadAdapters()).find(item=>item.id==='own-address');
 const deps={registryId:'registry',embeddingServices:createEmbeddingServices({registryId:'registry'}),readContext:{configuration:async()=>null},platform:'linux'};
 const request={home,usage:{kind:'durable'},target:'http://127.0.0.1:3000',origin:'https://app.example.test',intent:'start',requirements:{protocols:[]}};
 const approved=(await currentRouteReview(request,adapter,deps)).review;
 // Every person-facing word of the way, its setup steps and the address hints, each changed.
 const definition={...adapter.definition,person:rewordedPerson(adapter.definition.person),
  setupCopy:Object.fromEntries(Object.entries(adapter.definition.setupCopy).map(([id,copy])=>[id,{...copy,person:rewordedPerson(copy.person),
   ...(copy.obtainUrl&&{obtainUrl:'https://reworded.example.test/'})}]))};
 assert.notDeepEqual(definition.person,adapter.definition.person);
 const reworded=Object.create(adapter,{definition:{value:definition}});
 const current=(await currentRouteReview(request,reworded,deps)).review;
 assert.equal(current.consentFactsDigest,approved.consentFactsDigest);
 // The check a kept route runs: the digest recomputed from what was approved.
 assert.deepEqual(current.canonicalInput,approved.canonicalInput);
});

test('rewording a setup step\'s person words or lookup page leaves its approval digest alone, and rewording what it does does not',async()=>{
 const {setupConsentReview}=await import('../../packages/gozar-node/consent-facts.mjs');
 const adapters=await loadAdapters();
 let compared=0;
 for(const adapter of adapters){
  const actions=[...adapter.setupActions({setupNeeded:true,detected:false,runtimeInstall:true,proofTool:false}),...adapter.setupActions({setupNeeded:true,detected:true}),
   ...(adapter.configurationActions?.()??[]),...(adapter.configurationInputActions?.()??[])];
  for(const action of actions){
   const digest=value=>setupConsentReview({registryId:'registry',providerId:adapter.id,configuration:{revision:'r1',scopeId:'scope'},action:value,facts:[]}).consentFactsDigest;
   const base=digest(action);
   assert.equal(digest({...action,person:rewordedPerson(action.person),obtainUrl:'https://reworded.example.test/'}),base,adapter.id+' '+action.id);
   const {person,obtainUrl,...bare}=action;
   assert.equal(digest(bare),base,adapter.id+' '+action.id+' without them');
   assert.notEqual(digest({...action,label:action.label+' (changed)'}),base,adapter.id+' '+action.id+' label is still approved');
   compared++;
  }
 }
 assert.ok(compared>0);
});
