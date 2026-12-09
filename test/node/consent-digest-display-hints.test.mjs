import {test} from 'node:test';import assert from 'node:assert/strict';
import {loadAdapters} from '../../packages/gozar-node/adapter-runtime.mjs';
import {completeProperties,PORT_NOTE} from '../../packages/gozar-node/route-view.mjs';
import {consentDisclosureRevision} from '../../packages/gozar-node/adopt-disclosure.mjs';
import {routeConsentReview,setupConsentReview} from '../../packages/gozar-node/consent-facts.mjs';
import {WORD_FIELDS,actionDigest} from '../../packages/gozar-node/setup-approval.mjs';

const review=(adapter,kind,properties)=>routeConsentReview({registryId:'registry',providerId:adapter.id,usage:{kind},
 configuration:{revision:'r1',scopeId:'scope'},target:'http://127.0.0.1:3000',origin:null,ownership:'gozar-owned',properties,disclosure:{...adapter.definition.disclosure},facts:[]});

test('the port hints never move an approval digest',async()=>{
 // Pinned at this release. A route's approval holds its operational scope where `main` held the registry identity, so every digest
 // moved once with this release (see the CHANGELOG); the address hints must not move it again. consent-v1 is an encoding contract.
 const properties={reach:'public',transport:'https',traffic:{tlsTermination:'provider',providerCanReadPayload:true,readers:['provider'],metadataVisibleTo:['provider'],evidenceRef:null},
  address:{stability:'durable',scope:'owner-managed',conditions:[],ports:null},cost:{kind:'free',summary:'Free'},lifetimes:['durable'],supervision:'host-supervised',
  protocols:{sse:true,streamableHttp:true,oauthDcr:false}};
 const adapter={id:'example',definition:{disclosure:{revision:'d1',text:'Publish.'}}};
 const base=routeConsentReview({registryId:'reg',providerId:'example',usage:{kind:'durable'},configuration:{revision:'r1',scopeId:'s1'},target:'http://127.0.0.1:3000',
  origin:'https://app.example',ownership:'gozar-owned',properties,disclosure:adapter.definition.disclosure,facts:[]});
 assert.equal(base.consentFactsDigest,'consent-v1:e831f2619da1face2217fc5387eff1873d153b19ae0a54af1908eb44346b3b14');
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

const everyAction = async () => {
 const rows = [];
 for (const adapter of await loadAdapters()) {
  const actions = [...adapter.setupActions({ setupNeeded: true, detected: false, runtimeInstall: true, proofTool: false }), ...adapter.setupActions({ setupNeeded: true, detected: true }),
   ...(adapter.configurationActions?.() ?? []), ...(adapter.configurationInputActions?.() ?? [])];
  const seen = new Set();
  for (const action of actions) { const key = action.id + JSON.stringify(action.step?.options ?? null); if (!seen.has(key)) { seen.add(key); rows.push({ adapter, action }); } }
 }
 return rows;
};
const setupDigest = (adapter, action) => setupConsentReview({ registryId: 'registry', providerId: adapter.id, configuration: { revision: 'r1', scopeId: 'scope' }, action, facts: [] }).consentFactsDigest;

// Every word a person reads, changed: the top-level words, the step's permission label and the labels of the values on offer.
const rewordedAction = action => {
 const out = structuredClone(action);
 for (const key of WORD_FIELDS) if (typeof out[key] === 'string') out[key] = 'Reworded: ' + out[key];
 if (out.person) out.person = rewordedPerson(out.person);
 if (out.step?.permission) out.step.permission.label = 'Reworded: ' + out.step.permission.label;
 if (out.step?.options) out.step.options = out.step.options.map(option => ({ ...option, label: 'Reworded: ' + option.label }));
 return out;
};

test('rewording any word of a built-in setup action leaves its approval and its digest alone', async () => {
 const rows = await everyAction();
 assert.ok(rows.length > 30);
 let reworded = 0;
 for (const { adapter, action } of rows) {
  const where = adapter.id + ' ' + action.id;
  const copy = rewordedAction(action);
  if (JSON.stringify(copy) !== JSON.stringify(action)) reworded++;
  assert.equal(setupDigest(adapter, copy), setupDigest(adapter, action), where + ' consent digest');
  // The action's own digest is the one an app passes back when approving: it is computed from the approved part alone.
  const { digest, ...bare } = action;
  if (!action.step?.browser) assert.equal(digest, actionDigest(bare), where + ' own digest');
  assert.equal(actionDigest(rewordedAction(bare)), digest, where + ' own digest without words');
 }
 assert.equal(reworded, rows.length, 'each action has some words to change');
});

const changed = value => Array.isArray(value) ? [...value, 'changed'] : value && typeof value === 'object' ? { ...value, changed: true }
 : typeof value === 'number' ? value + 1 : typeof value === 'boolean' ? !value : String(value) + '-changed';

test('changing anything a built-in setup action acts on asks again', async () => {
 const rows = await everyAction();
 const ACTED = ['id', 'kind', 'href', 'command', 'requires', 'connect', 'listen', 'uses', 'subject', 'record', 'valueRange', 'valueFormat', 'required', 'artifact', 'effects', 'inputId', 'disclosure'];
 const seenFields = new Set();
 for (const { adapter, action } of rows) {
  const where = adapter.id + ' ' + action.id;
  const base = setupDigest(adapter, action), baseOwn = actionDigest((({ digest, ...rest }) => rest)(action));
  const tries = [];
  for (const key of ACTED) if (key in action) tries.push([key, copy => { copy[key] = changed(copy[key]); }]);
  for (const key of ['actor', 'purpose', 'verification']) if (action.step?.[key]) tries.push(['step.' + key, copy => { copy.step[key] = changed(copy.step[key]); }]);
  if (action.step?.permission) tries.push(['step.permission.id', copy => { copy.step.permission.id = 'changed'; }]);
  if (action.step?.options?.length) tries.push(['step.options.value', copy => { copy.step.options[0].value = 'changed'; }]);
  for (const [field, change] of tries) {
   const copy = structuredClone(action); change(copy);
   assert.notEqual(setupDigest(adapter, copy), base, where + ' ' + field + ' consent digest');
   assert.notEqual(actionDigest((({ digest, ...rest }) => rest)(copy)), baseOwn, where + ' ' + field + ' own digest');
   seenFields.add(field);
  }
 }
 // Every field this release lifts out of a sentence is on at least one real action.
 for (const field of ['href', 'command', 'requires', 'connect', 'listen', 'uses', 'subject', 'record', 'valueRange'])
  assert.ok(seenFields.has(field) || ['subject', 'record'].includes(field), 'a built-in action declares ' + field);
});

test('a command, a program, a connection or a scope named in a sentence is also a declared field', async () => {
 const rows = new Map((await everyAction()).map(({ adapter, action }) => [adapter.id + '/' + action.id, action]));
 const get = key => { const action = rows.get(key); assert.ok(action, key); return action; };
 assert.deepEqual(get('tailscale-funnel/login').command, ['tailscale', 'up']);
 assert.deepEqual(get('tailscale-private/tailscale-client-proof').command ?? null, null);
 assert.deepEqual(get('ngrok-https-edge/install-sdk').command, ['npm', 'install', '@ngrok/ngrok@1.7.0']);
 assert.deepEqual(get('ngrok-tls-passthrough/install-proof-tool').requires, ['openssl']);
 assert.deepEqual(get('localhost-run/ssh-install').requires, ['ssh']);
 assert.deepEqual(get('tunnl-gg/ssh-install').requires, ['ssh', 'ssh-keygen']);
 assert.deepEqual(get('localhost-run/trial-consent').connect, { host: 'localhost.run', port: 22, transport: 'tcp', hostKeyTrust: 'accept-new', identity: 'anonymous' });
 assert.deepEqual(get('tunnl-gg/trial-consent').connect, { host: 'proxy.tunnl.gg', port: 22, transport: 'tcp', hostKeyTrust: 'accept-new', identity: 'installation-key' });
 assert.equal(get('lan/firewall').listen.protocol, 'http');
 assert.deepEqual(get('cloudflare-named/install-connector').requires, ['cloudflared']);
 assert.deepEqual(get('cloudflare-named/managed-api-token').uses.permissions.length, 3);
 assert.deepEqual(get('cloudflare-named/managed-port').valueRange, { min: 1024, max: 65535 });
 // The sentence and the field agree: any command a sentence tells a person to run is the declared one.
 for (const [key, action] of rows) {
  for (const text of [action.instructions, action.help].filter(Boolean)) {
   for (const match of text.matchAll(/\bRun: ([^.]+?)(?:\.|$)/g)) assert.equal(action.command?.join(' '), match[1], key);
   for (const match of text.matchAll(/\b(npm install \S+?)(?:,| in )/g)) assert.equal(action.command?.join(' '), match[1], key);
   for (const match of text.matchAll(/\b(sudo [a-z-]+(?: [^\s.]+)*)/g)) assert.ok(action.command?.join(' ').startsWith(match[1].split(' ').slice(0, 3).join(' ')) || /administrator|local-user/.test(text), key);
  }
 }
});

// The route review as `currentRouteReview` builds it, from a definition's own facts.
const reviewWithFacts = (adapter, kind, facts) => {
 const properties = completeProperties(adapter.definition.capabilities, adapter.definition, kind);
 const definition = { ...adapter.definition, facts };
 const disclosure = { ...definition.disclosure, revision: consentDisclosureRevision(definition) };
 return routeConsentReview({ registryId: 'registry', providerId: adapter.id, usage: { kind }, configuration: { revision: 'r1', scopeId: 'scope' },
  target: 'http://127.0.0.1:3000', origin: null, ownership: 'gozar-owned', properties, disclosure, facts });
};

test('rewording a fact label leaves every built-in route digest alone, and changing a fact value moves it', async () => {
 let relabeled = 0, moved = 0;
 for (const adapter of await loadAdapters()) for (const kind of adapter.definition.supportedKinds) {
  const facts = adapter.definition.facts ?? [];
  const where = adapter.id + ' ' + kind;
  const base = reviewWithFacts(adapter, kind, facts);
  const reworded = facts.map(fact => ({ ...fact, label: 'Reworded: ' + fact.label }));
  const after = reviewWithFacts(adapter, kind, reworded);
  assert.equal(after.consentFactsDigest, base.consentFactsDigest, where + ' label');
  assert.equal(after.canonicalInput.typedDisclosures.disclosure.revision, base.canonicalInput.typedDisclosures.disclosure.revision, where + ' disclosure revision');
  // The label is still there for an app to show.
  assert.deepEqual(after.canonicalInput.facts.map(row => row.label).sort(), facts.filter(fact => fact.affectsConsent).map(fact => 'Reworded: ' + fact.label).sort());
  relabeled += facts.filter(fact => fact.affectsConsent).length;
  for (const [index, fact] of facts.entries()) {
   const edited = facts.map((other, at) => at === index ? { ...other, known: true, value: other.known && typeof other.value === 'string' ? other.value + ' changed' : other.known && typeof other.value === 'number' ? other.value + 1
    : other.known && typeof other.value === 'boolean' ? !other.value : 'changed', reason: undefined } : other).map(other => other.reason === undefined ? (({ reason, ...rest }) => rest)(other) : other);
   const digest = reviewWithFacts(adapter, kind, edited).consentFactsDigest;
   if (fact.affectsConsent) { assert.notEqual(digest, base.consentFactsDigest, where + ' value of ' + fact.id); moved++; }
   else assert.equal(digest, base.consentFactsDigest, where + ' ' + fact.id + ' does not affect consent');
  }
 }
 assert.ok(relabeled > 0 && moved > 0, 'the built-in ways declare facts that affect consent');
});
