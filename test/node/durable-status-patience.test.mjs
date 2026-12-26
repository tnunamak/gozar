import test from 'node:test';
import assert from 'node:assert/strict';
import { durableStatusPatience } from '../../packages/gozar-node/durable-status-patience.mjs';

const row={home:'/fixture',routeId:'a',generation:1,origin:'https://fixture.example',target:'localhost:3',owner:'fixture-owner',consentDigest:'approved'};
const good={state:'usable',verification:{status:'verified',checkedAt:new Date(0).toISOString(),validUntil:new Date(15_000).toISOString(),subject:{origin:row.origin,target:row.target,handleGeneration:1}}};
const failed={state:'unverified',verification:{status:'failed',failure:{step:'connect',reason:'ECONNREFUSED'}}};
const wrong={state:'unverified',verification:{status:'failed',failure:{step:'answer',reason:'WRONG_IDENTITY'}}};

test('only an exact current process proof can be kept; its validity never moves',()=>{
 let at=100;const p=durableStatusPatience({now:()=>at});
 assert.equal(p.answer(row,failed,true),failed);
 p.answer(row,good,true);
 at=1000;const kept=p.answer(row,failed,true);
 assert.equal(kept.state,'usable');
 assert.equal(kept.verification.validUntil,good.verification.validUntil);
 assert.deepEqual(kept.verification.failure,failed.verification.failure);
 at=15000;assert.equal(p.answer(row,failed,true),failed);
 assert.equal(p.size,0);
});
test('the fourth due failed look and wrong app immediately withdraw',()=>{
 let at=100;const p=durableStatusPatience({now:()=>at});
 p.answer(row,good,true);
 for(const ms of [1000,2000,4000]){at=ms;assert.equal(p.answer(row,failed,true).state,'usable');}
 at=8000;assert.equal(p.answer(row,failed,true),failed);
 p.answer(row,good,true);assert.equal(p.answer(row,wrong,true),wrong);
 assert.equal(p.size,0);
});
test('stop, mismatched identity, provider lost, acknowledgment, release and new process all fail closed',()=>{
 let at=100;const p=durableStatusPatience({now:()=>at});
 for(const other of [{...row,owner:'other'},{...row,origin:'https://other.example'},{...row,target:'localhost:4'},{...row,consentDigest:'different'},{...row,generation:2}]){
   p.answer(row,good,true);
   assert.equal(p.answer(other,failed,true),failed);
 }
 p.answer(row,good,true);assert.equal(p.answer(row,failed,false),failed);
 p.answer(row,good,true);p.forget(row.home,row.routeId,row.generation);assert.equal(p.size,0);
 assert.equal(durableStatusPatience({now:()=>at}).answer(row,failed,true),failed);
 assert.deepEqual(good.verification.failure,undefined);
});
