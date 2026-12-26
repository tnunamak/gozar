import test from 'node:test';
import assert from 'node:assert/strict';
import { consentReview } from '../../packages/gozar-node/consent-facts.mjs';

const fact = (id,value,extra={}) => ({id,label:id,value,known:true,group:'access',affectsConsent:true,source:'fixture',asOf:null,...extra});
const review = facts => consentReview({scope:{registryId:'r',providerId:'p',usage:'attached',configurationRevision:'c',target:'tcp://127.0.0.1:1',expectedOrigin:null},typedDisclosures:{reach:'internet',cost:{kind:'unknown'}},facts});
test('consent-v1 has a stable published canonical input and golden digest',()=>{
 const result=review([fact('z',false),fact('a',0)]);
 assert.equal(result.canonicalJson,'{"facts":[{"affectsConsent":true,"group":"access","id":"a","known":true,"reason":null,"source":"fixture","value":0},{"affectsConsent":true,"group":"access","id":"z","known":true,"reason":null,"source":"fixture","value":false}],"scope":{"configurationRevision":"c","expectedOrigin":null,"providerId":"p","registryId":"r","target":"tcp://127.0.0.1:1","usage":"attached"},"typedDisclosures":{"cost":{"kind":"unknown"},"reach":"internet"},"version":"consent-v1"}');
 assert.equal(result.consentFactsDigest,'consent-v1:20bf0a7f0740374d62b7bfc2e32df498034d8ed915061463450eb3948ce88f3a');
});
test('false, zero, empty, null and unknown retain different consent meanings',()=>{
 const values=[false,0,'',null].map(v=>review([fact('a',v)]).consentFactsDigest);
 values.push(review([fact('a',null,{known:false,reason:'needs-provider-call'})]).consentFactsDigest);
 assert.equal(new Set(values).size,5);
});
test('row order and observation time do not change approval; consent edits do',()=>{
 const original=[fact('a',false),fact('b','')], digest=review(original).consentFactsDigest;
 assert.equal(review([...original].reverse().map(f=>({...f,asOf:'2099-01-01T00:00:00Z'}))).consentFactsDigest,digest);
 assert.equal(review([...original,fact('display','first',{affectsConsent:false})]).consentFactsDigest,digest);
 for(const changed of [[fact('a',true),original[1]],[original[0]], [...original,fact('c',0)],[{...original[0],affectsConsent:false},original[1]]])assert.notEqual(review(changed).consentFactsDigest,digest);
});
test('ambiguous values and duplicate IDs fail before an approval can be issued',()=>{
 for(const rows of [[fact('a',0),fact('a',1)], [fact('a',NaN)], [fact('a',undefined)], [fact('a',{})],[fact('a',null,{known:false})]])assert.throws(()=>review(rows),{code:'invalid_input'});
 assert.throws(()=>consentReview({scope:{ambiguous:undefined},typedDisclosures:{},facts:[]}),{code:'invalid_input'});
});

test('a listed exact operational scope keeps only the same route consent and never mutates the original', async () => {
 const { routeConsentReview, consentSnapshot, consentMatches } = await import('../../packages/gozar-node/consent-facts.mjs');
 const { operationalScopeOf } = await import('../../packages/gozar-node/operational-scope.mjs');
 const makeAdapter = (revision, scopes) => ({ id:'fixture', definition:{ id:'fixture', operationalRevision:revision, ...(scopes ? {approvedScopes:scopes} : {}) } });
 const make = (adapter, options={}) => routeConsentReview({ registryId:'reg', adapter, providerId:adapter.id,
   usage:{kind:'durable'}, configuration:{revision:options.config??'r1',scopeId:'scope'}, target:'http://127.0.0.1:3000', origin:null,
   ownership:'gozar-owned', properties:{reach:'public',transport:'https',traffic:{tlsTermination:'provider',providerCanReadPayload:true,readers:['provider'],metadataVisibleTo:['provider'],evidenceRef:null},address:{stability:'durable',scope:'owner-managed',conditions:[],ports:null},cost:{kind:'free',summary:'Free'},lifetimes:['durable'],supervision:'host-supervised',protocols:{sse:true,streamableHttp:true,oauthDcr:false}},
   disclosure:{revision:options.disclosure??'d1',text:'Publish'}, facts:[fact('sample',options.value??false)] });
 const a = makeAdapter(1), b = makeAdapter(2), old = make(a), oldBytes=JSON.stringify(old);
 const scopeA=operationalScopeOf(a,'reg'), scopeB=operationalScopeOf(b,'reg');
 const allowed = makeAdapter(2,[scopeA]);
 assert.equal(operationalScopeOf(allowed,'reg'),scopeB);
 assert.equal(consentMatches(old.consentFactsDigest,make(b)),false);
 assert.equal(consentMatches(old.consentFactsDigest,make(allowed)),true);
 assert.equal(consentMatches(old.consentFactsDigest,consentSnapshot(make(allowed))),true);
 assert.equal(consentMatches(old.consentFactsDigest, structuredClone(consentSnapshot(make(allowed)))),false);
 for(const changed of [{value:true},{disclosure:'d2'},{config:'r2'}]) assert.equal(consentMatches(old.consentFactsDigest,make(allowed,changed)),false);
 assert.equal(consentMatches(old.consentFactsDigest,make(makeAdapter(3,[scopeB]))),false);
 assert.equal(consentMatches(old.consentFactsDigest,make(makeAdapter(2,['bogus']))),false);
 const mutated = consentSnapshot(make(allowed)); mutated.scope.configurationRevision='r99';
 assert.equal(consentMatches(old.consentFactsDigest,mutated),false);
 assert.equal(JSON.stringify(old),oldBytes);
});
