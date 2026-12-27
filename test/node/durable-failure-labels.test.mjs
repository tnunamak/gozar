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

const refuse = () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); };
const isPublic = url => url.protocol === 'https:';
test('a wrong public answer is told although the own port of the app refuses first', async () => {
 for (const [answer, reason] of [[() => new Response('another program', { status: 200 }), 'WRONG_IDENTITY'], [() => new Response('', { status: 404 }), 'HTTP_404']]) {
  const checked = await verification(route, { fetch: async url => {
   if (!isPublic(url)) return refuse();
   await new Promise(resolve => setTimeout(resolve, 50));
   return answer();
  } });
  assert.equal(checked.status, 'failed');
  assert.equal(checked.failure.reason, reason);
 }
});
test('without a wrong answer the first reason stays, also when the public address never answers', async t => {
 const away = await verification(route, { fetch: async url => isPublic(url) ? new Response('', { status: 502 }) : refuse() });
 assert.equal(away.failure.reason, 'ECONNREFUSED');
 const timer = globalThis.setTimeout;
 t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => timer(run, ms === 5000 ? 100 : ms, ...rest));
 const silent = await verification(route, { fetch: (url, { signal }) => isPublic(url)
  ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) : (async () => refuse())() });
 assert.equal(silent.failure.reason, 'ECONNREFUSED');
});
