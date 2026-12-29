import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { isPublicIp,resolvePublicOrigin,createPinnedPublicRequest,PublicRelayVerifier } from '../../packages/gozar-node/public-relay.mjs';
import { failedProof } from '../../packages/gozar-node/proof-failure.mjs';
import { inconclusive } from '../../packages/gozar-node/proof-patience.mjs';
import { networkMissing } from '../../packages/gozar-node/faults.mjs';

function network(t,handler) {
  const calls=[];
  t.mock.method(https,'request',(options,onResponse)=>{
    const request=new EventEmitter();let response;
    request.end=body=>{
      const call={options,body};calls.push(call);
      // As https.request does, an aborted signal ends the request. An answer of null never comes.
      options.signal?.addEventListener('abort',()=>request.destroy(Object.assign(new Error('aborted'),{code:'ABORT_ERR'})),{once:true});
      queueMicrotask(async()=>{
        const answer=handler(options,body);
        if(answer===null)return;
        if(answer.fails){request.destroy(answer.fails);return;}
        if(answer.afterMs)await new Promise(resolve=>setTimeout(resolve,answer.afterMs));
        const stream=answer.chunks ?? [Buffer.from(JSON.stringify(answer.json ?? {}))];
        response=Readable.from(stream,{objectMode:false});
        call.response=response;
        response.statusCode=answer.status ?? 200;
        response.headers=answer.headers ?? {'content-type':'application/json'};
        let peer=options.hostname;
        options.lookup(options.hostname,{all:true},(_error,addresses)=>{peer=addresses[0].address;});
        response.socket={remoteAddress:answer.peer ?? peer,authorized:answer.authorized ?? true,getProtocol:()=> 'TLSv1.3'};
        onResponse(response);
      });
    };
    request.destroy=error=>{ if(error)queueMicrotask(()=>request.emit('error',error));response?.destroy();return request; };
    return request;
  });
  return calls;
}
function dns(options,address='8.8.8.8') {
  if(options.hostname!=='1.1.1.1')return null;
  const type=Number(new URL(options.path,'https://1.1.1.1').searchParams.get('type'));
  return {json:{Status:0,Answer:type===1?[{type:1,data:address}]:[]}};
}

test('public IP classifier rejects private, loopback, CGNAT, mapped, metadata and documentation addresses',()=>{
  for(const ip of ['8.8.8.8','1.1.1.1','100.128.0.1','199.38.181.54','2606:4700:4700::1111'])assert.equal(isPublicIp(ip),true,ip);
  for(const ip of ['0.0.0.0','10.0.0.1','100.64.0.1','100.127.255.255','127.0.0.1','169.254.169.254','172.16.0.1','192.168.1.1','192.0.2.1','198.18.0.1','198.51.100.1','203.0.113.1','224.0.0.1','255.255.255.255','::1','fc00::1','fe80::1','::ffff:8.8.8.8','2001:db8::1','3ffe::1','3fff::1','not-an-ip'])assert.equal(isPublicIp(ip),false,ip);
});

test('public DNS is pinned to resolver IP and all target HTTPS requests retain the same IP, SNI and certificate checks',async t=>{
  const calls=network(t,options=>dns(options) ?? {json:{ok:true},headers:{server:'relay-fixture','set-cookie':'secret=never-report'}});
  const resolution=await resolvePublicOrigin('https://service.example:8443');
  assert.equal(resolution.resolvedIp,'8.8.8.8');assert.equal(resolution.resolver,'https://1.1.1.1/dns-query');
  const request=createPinnedPublicRequest(resolution);
  const first=await request('https://service.example:8443/one');assert.deepEqual(await first.json(),{ok:true});
  await (await request('/two')).json();
  for(const {options} of calls){assert.equal(options.rejectUnauthorized,true);assert.equal(options.agent,false);}
  for(const {options} of calls.slice(2)){assert.equal(options.hostname,'service.example');assert.equal(options.servername,'service.example');assert.equal(options.port,'8443');}
  assert.equal(request.evidence.length,2);assert.equal(request.evidence[0].resolvedIp,'8.8.8.8');
  assert.equal(request.evidence[0].relayHeaders['set-cookie'],undefined);
  assert.throws(()=>request('https://other.example/'),/outside/);
  assert.throws(()=>request('/x',{headers:{host:'other.example'}}),/Host header/);
});

test('private DNS answers, peer mismatch, TLS failure and redirects fail closed',async t=>{
  network(t,options=>dns(options,'100.64.0.1'));
  await assert.rejects(resolvePublicOrigin('https://service.example'),/nonpublic/);
  t.mock.restoreAll();
  for(const answer of [{peer:'127.0.0.1'},{authorized:false},{status:302,headers:{location:'http://127.0.0.1/'}}]){
    network(t,()=>answer);
    const request=createPinnedPublicRequest({origin:'https://service.example',resolvedIp:'8.8.8.8'});
    await assert.rejects(request('/'),/mismatch|redirects/);
    t.mock.restoreAll();
  }
});

const lookups=calls=>calls.filter(call=>call.options.hostname==='1.1.1.1');
const asksA=options=>options.hostname==='1.1.1.1'&&new URL(options.path,'https://1.1.1.1').searchParams.get('type')==='1';

test('a name lookup whose connection never opens is asked again on a second connection, and the stalled one is closed',async t=>{
  let asked=0;
  const calls=network(t,options=>asksA(options)&&asked++===0 ? null : dns(options));
  const started=Date.now();
  const resolution=await resolvePublicOrigin('https://service.example',{signal:AbortSignal.timeout(5000),timeoutMs:5000});
  assert.equal(resolution.resolvedIp,'8.8.8.8');
  assert.ok(Date.now()-started<2000,'well inside the limit of the proof');
  assert.equal(lookups(calls).length,3);
  const stalled=lookups(calls).find(call=>asksA(call.options));
  assert.equal(stalled.options.signal.aborted,true);
});

test('a name lookup that is answered in time, or fails at once, is not asked twice',async t=>{
  const calls=network(t,options=>dns(options));
  await resolvePublicOrigin('https://service.example');
  await new Promise(resolve=>setTimeout(resolve,700));
  assert.equal(lookups(calls).length,2);
  t.mock.restoreAll();
  const failed=network(t,()=>({status:503}));
  await assert.rejects(resolvePublicOrigin('https://service.example'),{proofReason:'HTTP_503'});
  await new Promise(resolve=>setTimeout(resolve,700));
  assert.equal(lookups(failed).length,2);
});

test('a name server that answers neither connection ends at the request limit',async t=>{
  const calls=network(t,()=>null),timers=[],real=globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',(run,ms,...rest)=>{timers.push(ms);return real(run,ms,...rest);});
  await assert.rejects(resolvePublicOrigin('https://service.example',{timeoutMs:900}),{proofReason:'TIMEOUT',limit:{name:'request',ms:900}});
  assert.equal(lookups(calls).length,4);
  // Both questions are asked again after 500 ms, so about 400 are left for them. A timer can end a moment early.
  assert.equal(timers.filter(ms=>ms>500&&ms<=900).length,2,'the first two connections: '+timers);
  assert.ok(timers.every(ms=>ms<=900),'nothing waits past the limit: '+timers);
  assert.ok(timers.slice(-2).every(ms=>ms<=410),'the second connections add no time: '+timers);
});

test('an unusable answer on one connection does not end the other, and counts when nothing better comes',async t=>{
  const bad=[{json:{Status:2}},{json:{Status:0,TC:true}},{status:503},dns({hostname:'1.1.1.1',path:'/?type=1'},'10.0.0.1')];
  for(const answer of bad){
    let asked=0;
    network(t,options=>asksA(options) ? asked++===0 ? {...dns(options),afterMs:650} : answer : dns(options));
    assert.equal((await resolvePublicOrigin('https://service.example')).resolvedIp,'8.8.8.8');
    t.mock.restoreAll();
  }
  let asked=0;
  network(t,options=>asksA(options) ? asked++===0 ? null : bad[0] : dns(options));
  await assert.rejects(resolvePublicOrigin('https://service.example',{timeoutMs:900}),{proofReason:'DNS_STATUS_2'});
});

test('of two failed lookups the clearer reason counts, whichever comes first',async t=>{
  const failures=[['DNS_PRIVATE_ADDRESS',dns({hostname:'1.1.1.1',path:'/?type=1'},'10.0.0.1')],['DNS_STATUS_2',{json:{Status:2}}],
    ['HTTP_503',{status:503}],['BAD_ANSWER',{chunks:[Buffer.from('not JSON')]}],['BAD_ANSWER',{json:{Status:0,Answer:'8.8.8.8'}}],['BAD_ANSWER',{json:{Status:0,Answer:[null]}}]];
  const wins=[['DNS_PRIVATE_ADDRESS','HTTP_503'],['DNS_PRIVATE_ADDRESS','DNS_STATUS_2'],['DNS_STATUS_2','HTTP_503'],['DNS_STATUS_2','BAD_ANSWER'],['BAD_ANSWER','HTTP_503']];
  const answer=reason=>failures.find(([name])=>name===reason)[1];
  for(const [clearer,other] of wins)for(const [first,second] of [[clearer,other],[other,clearer]]){
    let asked=0;
    network(t,options=>asksA(options) ? asked++===0 ? {...answer(first),afterMs:700} : {...answer(second),afterMs:400} : dns(options));
    await assert.rejects(resolvePublicOrigin('https://service.example'),{proofReason:clearer},`${first}, then ${second}`);
    t.mock.restoreAll();
  }
  for(const [reason,only] of failures){
    network(t,()=>only);
    await assert.rejects(resolvePublicOrigin('https://service.example'),{proofReason:reason});
    t.mock.restoreAll();
  }
});

test('a caller who gives up after an unusable answer reads that, and nothing goes on',async t=>{
  let asked=0;
  const stop=new AbortController(),gaveUp=new Error('the caller gave up');
  const calls=network(t,options=>asksA(options) ? asked++===0 ? null : {status:503} : dns(options));
  setTimeout(()=>stop.abort(gaveUp),700);
  await assert.rejects(resolvePublicOrigin('https://service.example',{signal:stop.signal}),error=>error===gaveUp);
  assert.ok(lookups(calls).every(call=>call.options.signal.aborted));
  t.mock.restoreAll();
  const other=network(t,options=>asksA(options) ? {status:503} : null);
  await assert.rejects(resolvePublicOrigin('https://service.example'),{proofReason:'HTTP_503'});
  await new Promise(resolve=>setTimeout(resolve,600));
  assert.equal(lookups(other).length,2,'the other question is not asked again after the end');
});

test('an answer that ends the proof early is closed, not left to its time limit',async t=>{
  for(const [badPath,requirements] of [['/id',{}],['/stream',{sse:true}]]){
    const calls=network(t,options=>dns(options) ?? (options.path===badPath ? {status:500} : {json:{nonce:'n'}}));
    await assert.rejects(new PublicRelayVerifier({nameServer:async()=>null}).verify({origin:'https://service.example',vantage:'public',authorization:{allowPublicRelay:true},
      challenge:{identityPath:'/id',streamPath:'/stream',nonce:'n'},requirements}),{proofReason:'HTTP_500'});
    const {response}=calls.find(call=>call.options.path===badPath);
    if(!response.destroyed)await new Promise(resolve=>response.once('close',resolve));
    assert.equal(response.destroyed,true);
    t.mock.restoreAll();
  }
});

test('default verifier binds public-relay receipt to issued permission, gate nonce and timed SSE without product tool assumptions',async t=>{
  const nonce='fixture-instance';
  const calls=network(t,options=>{
    const answer=dns(options);if(answer)return answer;
    if(options.path==='/owned/identity')return {json:{nonce}};
    assert.equal(options.path,'/owned/stream');
    async function* chunks(){for(let sequence=0;sequence<3;sequence++){if(sequence)await new Promise(resolve=>setTimeout(resolve,400));yield Buffer.from(`data: ${JSON.stringify({nonce,sequence})}\n\n`);}}
    return {headers:{'content-type':'text/event-stream',server:'public-relay-fixture'},chunks:chunks()};
  });
  const verifier=new PublicRelayVerifier({nameServer:async()=>null});
  const context={origin:'https://service.example',vantage:'public',authorization:{nonceRef:'one',verifierRef:'verify',expiresAtMs:Date.now()+10000,allowPublicRelay:true},
    challenge:{identityPath:'/owned/identity',streamPath:'/owned/stream',nonce},requirements:{sse:true},signal:AbortSignal.timeout(3000)};
  const result=await verifier.verify(context);
  assert.equal(result.probeReceipt.networkPath,'public-relay');assert.equal(result.probeReceipt.remote,false);assert.equal(result.probeReceipt.publicDns,true);
  assert.equal(result.probeReceipt.resolvedIp,'8.8.8.8');assert.equal(result.probeReceipt.tlsServername,'service.example');assert.equal(result.probeReceipt.sse,true);
  assert.equal(result.probeReceipt.streamableHttp,false);
  assert.equal(calls.filter(call=>call.options.hostname==='service.example').length,2);
  await assert.rejects(verifier.verify({...context,authorization:{...context.authorization,allowPublicRelay:false}}),/authority/);
});

// The resolver that the proof asks is blocked; the name server of this computer still answers.
const lostAddress={origin:'https://service.example',vantage:'public',authorization:{allowPublicRelay:true},challenge:{identityPath:'/identity',streamPath:'/stream',nonce:'n'},requirements:{}};
const refused={fails:Object.assign(new Error('connect ECONNREFUSED 1.1.1.1:443'),{code:'ECONNREFUSED'})};
const names=known=>async name=>known[name]===undefined?null:known[name];
for(const [label,known,answer,reason,counts] of [
  ['the other name server says that the address does not exist',{'service.example':[],'example.com':['8.8.4.4']},null,'DNS_NO_ADDRESS',true],
  ['the relay answers for itself',{'service.example':['8.8.8.8']},{status:502},'HTTP_502',true],
  ['another app answers',{'service.example':['8.8.8.8']},{json:{nonce:'other'}},'WRONG_INSTANCE',true],
  ['this app answers: not proven, and not gone',{'service.example':['8.8.8.8']},{json:{nonce:'n'}},'ECONNREFUSED',false],
  ['the other name server denies every name',{'service.example':[],'example.com':[]},null,'ECONNREFUSED',false],
  ['the other name server does not answer',{},null,'ECONNREFUSED',false],
  ['the other name server leads into a private network',{'service.example':['10.0.0.1']},null,'ECONNREFUSED',false],
  ['a certificate is not accepted, as on a sign-in page of a network',{'service.example':['8.8.8.8']},{fails:Object.assign(new Error('self-signed'),{code:'DEPTH_ZERO_SELF_SIGNED_CERT'})},'ECONNREFUSED',false],
])test(`a blocked name server: ${label}`,async t=>{
  network(t,options=>options.hostname==='1.1.1.1'?refused:answer);
  const progress={};
  const error=await new PublicRelayVerifier({nameServer:names(known)}).verify({...lostAddress,progress}).then(()=>assert.fail('proven'),error=>error);
  const failure=failedProof(error,{progress,elapsedMs:1});
  assert.equal(failure.reason,reason);
  assert.equal(networkMissing(failure),!counts,JSON.stringify(failure));
});

test('a name server that never answers: what the other one shows is told before the proof ends, and a late proof is still a proof',async t=>{
  network(t,options=>options.hostname==='1.1.1.1'?null:{status:502});
  const verifier=new PublicRelayVerifier({nameServer:names({'service.example':['8.8.8.8']})});
  const began=Date.now();
  await assert.rejects(verifier.verify({...lostAddress,networkTimeoutMs:5000}),{proofReason:'HTTP_502'});
  assert.ok(Date.now()-began<4800,'inside the time limit of a proof');
  t.mock.restoreAll();
  network(t,options=>options.hostname==='1.1.1.1'?{...dns(options),afterMs:2000}:{json:{nonce:'n'}});
  const {probeReceipt}=await new PublicRelayVerifier({nameServer:names({'service.example':[],'example.com':['8.8.4.4']})}).verify({...lostAddress,authorization:{allowPublicRelay:true,expiresAtMs:Date.now()+60000}});
  assert.equal(probeReceipt.instanceMatched,true);
});

test('a host that nothing leads to, just after the name server answered, is about the address',async t=>{
  network(t,options=>dns(options)??{fails:Object.assign(new Error('connect EHOSTUNREACH'),{code:'EHOSTUNREACH'})});
  const progress={},error=await new PublicRelayVerifier({nameServer:async()=>null}).verify({...lostAddress,progress}).then(()=>assert.fail('proven'),error=>error);
  const failure=failedProof(error,{progress,elapsedMs:1});
  assert.deepEqual([failure.reason,networkMissing(failure),inconclusive(failure)],['HOST_UNREACHABLE',false,true]);
});

test('driver cannot enable public-relay authority by changing the completion or current host after issue',async t=>{
  const {fixture}=await import('./helpers.mjs');
  const {prepareHost}=await import('../../packages/gozar-node/host.mjs');
  const {createGate}=await import('../../packages/gozar-node/gate.mjs');
  const {driver}=await fixture(t,{});
  const gate=await createGate(1);t.after(()=>gate.close());driver.targetPort=gate.port;driver.origin='https://service.example';
  const verifier=new PublicRelayVerifier({nameServer:async()=>null});
  await prepareHost(driver,{bindings:{}},{gate,probeExecutor:verifier});
  const original={...driver.host.probe,allowPublicRelay:false};
  verifier.verify=async()=>{
    driver.host.probe.allowPublicRelay=true;
    const now=driver.nowMs();
    return {probeReceipt:{nonceRef:original.nonceRef,verifierRef:original.verifierRef,origin:driver.origin,vantage:'public',
      observedAtMs:now,expiresAtMs:now+1000,networkPath:'public-relay',remote:false,publicDns:true,resolvedIp:'8.8.8.8',tlsServername:'service.example',tls:true,instanceMatched:true,sse:true}};
  };
  const result=await driver.execute({id:'issued-denied',sessionId:'test',generation:1,kind:'http-probe',operation:'probe',url:driver.origin,
    vantage:'public',recipeRef:'probe',stepId:'probe',stage:'probe',probe:original,sse:true});
  assert.equal(result.ok,false);assert.equal(driver.acceptedProbeReceipt,undefined);
});

for (const afterMs of [4500, 5250]) test(`the public probe accepts a fixed name server answer after ${afterMs} ms despite a stale local denial`, async t => {
  const { fixture } = await import('./helpers.mjs');
  const { prepareHost } = await import('../../packages/gozar-node/host.mjs');
  const { createGate } = await import('../../packages/gozar-node/gate.mjs');
  const { driver } = await fixture(t, {});
  const gate = await createGate(1);
  t.after(() => gate.close());
  driver.targetPort = gate.port;
  driver.origin = lostAddress.origin;
  const verifier = new PublicRelayVerifier({ nameServer: names({ 'service.example': [], 'example.com': ['8.8.4.4'] }) });
  await prepareHost(driver, { bindings: {} }, { gate, probeExecutor: verifier });
  network(t, options => options.hostname === '1.1.1.1' ? { ...dns(options), afterMs } : { json: { nonce: gate.challenge().nonce } });
  // The core issues a 5 s probe. Do not override the driver's own deadline.
  const result = await driver.probe({ url: driver.origin, vantage: 'public', probe: driver.host.probe, timeoutMs: 5000 });
  assert.equal(result.probeReceipt.instanceMatched, true);
});

test('an unusable public DNS answer still checks for independent evidence of loss', async t => {
  network(t, () => ({ status: 503 }));
  const verifier = new PublicRelayVerifier({ nameServer: names({ 'service.example': [], 'example.com': ['8.8.4.4'] }) });
  await assert.rejects(verifier.verify(lostAddress), { proofReason: 'DNS_NO_ADDRESS' });
});
