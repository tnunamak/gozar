import test from 'node:test';
import assert from 'node:assert/strict';
import { durableStatusPatience } from '../../packages/gozar-node/durable-status-patience.mjs';

const row={home:'/fixture',routeId:'a',generation:1,origin:'https://fixture.example',target:'localhost:3',owner:'fixture-owner',consentDigest:'approved'};
const good={state:'usable',verification:{status:'verified',checkedAt:new Date(0).toISOString(),validUntil:new Date(15_000).toISOString(),subject:{origin:row.origin,target:row.target,handleGeneration:1}}};
const failed={state:'unverified',verification:{status:'failed',failure:{step:'connect',reason:'ECONNREFUSED'}}};
const wrong={state:'unverified',verification:{status:'failed',failure:{step:'answer',reason:'WRONG_IDENTITY'}}};

test('only an exact current process proof can be kept; its validity never moves',()=>{
 let at=100;const p=durableStatusPatience({now:()=>at,monotonicNow:()=>at});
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
 let at=100;const p=durableStatusPatience({now:()=>at,monotonicNow:()=>at});
 p.answer(row,good,true);
 for(const ms of [1000,2000,4000]){at=ms;assert.equal(p.answer(row,failed,true).state,'usable');}
 at=8000;assert.equal(p.answer(row,failed,true),failed);
 p.answer(row,good,true);assert.equal(p.answer(row,wrong,true),wrong);
 assert.equal(p.size,0);
});
test('stop, mismatched identity, provider lost, acknowledgment, release and new process all fail closed',()=>{
 let at=100;const p=durableStatusPatience({now:()=>at,monotonicNow:()=>at});
 for(const other of [{...row,owner:'other'},{...row,origin:'https://other.example'},{...row,target:'localhost:4'},{...row,consentDigest:'different'},{...row,generation:2}]){
   p.answer(row,good,true);
   assert.equal(p.answer(other,failed,true),failed);
 }
 p.answer(row,good,true);assert.equal(p.answer(row,failed,false),failed);
 p.answer(row,good,true);p.forget(row.home,row.routeId,row.generation);assert.equal(p.size,0);
 assert.equal(durableStatusPatience({now:()=>at,monotonicNow:()=>at}).answer(row,failed,true),failed);
 assert.deepEqual(good.verification.failure,undefined);
});
test('a clock that is set back does not lengthen a kept proof or the patience',()=>{
 for(const back of [60_000,3_600_000]){
   let wall=back+100,mono=0;const p=durableStatusPatience({now:()=>wall,monotonicNow:()=>mono});
   const fresh={...good,verification:{...good.verification,checkedAt:new Date(wall).toISOString(),validUntil:new Date(wall+15_000).toISOString()}};
   const pass=ms=>{wall+=ms;mono+=ms;};
   p.answer(row,fresh,true);
   pass(5000);assert.equal(p.answer(row,failed,true).state,'usable');
   wall-=back;
   pass(1000);assert.equal(p.answer(row,failed,true).state,'usable');
   pass(9000);assert.equal(p.answer(row,failed,true),failed,'15 seconds after the good check');
   assert.equal(p.size,0);
 }
});
test('a clock set back between the check and its first use does not lengthen the proof',()=>{
 let wall=3_600_100,mono=0;const p=durableStatusPatience({now:()=>wall,monotonicNow:()=>mono,upNow:()=>mono});
 const fresh={...good,verification:{...good.verification,checkedAt:new Date(wall).toISOString(),validUntil:new Date(wall+15_000).toISOString()}};
 wall-=3_600_000;p.answer(row,fresh,true);
 mono+=14_000;wall+=14_000;assert.equal(p.answer(row,failed,true).state,'usable');
 mono+=1000;wall+=1000;assert.equal(p.answer(row,failed,true),failed,'15 seconds after the good check');
});
test('time asleep counts towards the age of a proof, also when the clock is set back in the sleep',()=>{
 let wall=100_000,mono=0,up=0;const p=durableStatusPatience({now:()=>wall,monotonicNow:()=>mono,upNow:()=>up});
 const fresh={...good,verification:{...good.verification,checkedAt:new Date(wall).toISOString(),validUntil:new Date(wall+15_000).toISOString()}};
 p.answer(row,fresh,true);
 // Linux: the steady clock stands still in a sleep. The time since the start of the computer goes on.
 up+=60_000;mono+=1000;up+=1000;wall+=1000;
 assert.equal(p.answer(row,failed,true),failed);
 assert.equal(p.size,0);
});
test('a computer that can not say how long it has been on keeps no proof',()=>{
 const p=durableStatusPatience({now:()=>100,monotonicNow:()=>100,upNow:()=>NaN});
 p.answer(row,good,true);assert.equal(p.answer(row,failed,true),failed);
});
