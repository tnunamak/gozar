import test from 'node:test';
import assert from 'node:assert/strict';
import { verification } from '../../packages/gozar-node/service-state.mjs';
import { projectDurable, unknownProperties } from '../../packages/gozar-node/route-view.mjs';

const route = { origin:'https://service.example', target:'localhost:1234', verifyCmd:null };
test('durable challenge identifies no answer versus wrong answer without leaking input', async () => {
 const refused = await verification(route,{fetch:async()=>{throw Object.assign(new Error('secret test text'),{code:'ECONNREFUSED'});}});
 const wrong = await verification(route,{fetch:async()=>new Response('not the service', {status:200})});
 assert.equal(refused.status,'failed');
 assert.equal(wrong.status,'failed');
 assert.equal(refused.failure.reason,'ECONNREFUSED');
 assert.equal(wrong.failure.reason,'WRONG_IDENTITY');
 assert(!JSON.stringify(refused).includes('secret test text'));
 const view=projectDurable({state:'unverified',origin:route.origin,target:route.target,verification:refused},
   {handle:{kind:'durable',id:'fixture',generation:1},properties:unknownProperties(),limits:{}});
 assert.equal(view.verification.failure.reason,'ECONNREFUSED');
 assert.equal(view.published,null);
});
