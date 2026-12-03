import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,chmod,stat} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {prepareReleaseHandoff,finalizeReleaseHandoff,parsePackOutput} from '../../scripts/prepare-release-handoff.mjs';

import {runInstalledJourney} from '../../scripts/release-installed-journey.mjs';

const sha='a'.repeat(40);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const gitBlobId=bytes=>createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const dryRunOutput=f=>JSON.stringify([{name:'@tnunamak/gozar',version:'0.4.0',files:[...(f.expectedMembers??Object.keys(f.sourceFiles)).map(path=>({path}))]}]);
function archive(files={'package.json':'{"name":"@tnunamak/gozar","version":"0.4.0"}'},modes={}){
 const parts=[];
 for(const [name,text] of Object.entries(files)){
  const body=Buffer.from(text),h=Buffer.alloc(512);
  h.write('package/'+name);h.write((modes[name]??'644').padStart(7,'0')+'\0',100);h.write('0000000\0',108);h.write('0000000\0',116);
  h.write(body.length.toString(8).padStart(11,'0')+'\0',124);h.write('00000000000\0',136);h.fill(32,148,156);h[156]=48;h.write('ustar\0',257);
  h.write([...h].reduce((n,b)=>n+b,0).toString(8).padStart(6,'0')+'\0 ',148);
  parts.push(h,body,Buffer.alloc((512-body.length%512)%512));
 }
 return gzipSync(Buffer.concat([...parts,Buffer.alloc(1024)]));
}
async function fixture(t){
 const dir=await mkdtemp(join(tmpdir(),'handoff-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const root=join(dir,'source');await mkdir(root);
 await writeFile(join(root,'package.json'),' {"name":"@tnunamak/gozar","version":"0.4.0"}');
 const gate={schemaVersion:1,kind:'gozar-offline-host-gate',sourceSha:sha,status:'passed',
  node:{exitCode:0,failed:0,passed:1084},rust:{exitCode:0,failed:0,passed:1}};
 const gateReceipt=join(dir,'gate.json');await writeFile(gateReceipt,JSON.stringify(gate));
 return {dir,root,gate,gateReceipt,outputDirectory:join(dir,'output'),bytes:archive(),
  sourceFiles:{'package.json':'{"name":"@tnunamak/gozar","version":"0.4.0"}'}};
}
function injected(f,{form='array',dirty=false,fault=false,packVersion='0.4.0'}={}){
 const calls=[];
 return {calls,run:async(command,args,options)=>{
  calls.push({command,args,options});
  if(command==='git'){
   if(args[0]==='cat-file'&&args[1]==='blob'){
    const body=Object.values(f.sourceFiles).find(contents=>gitBlobId(Buffer.from(contents))===args[2]);
    return {status:body===undefined?1:0,stdout:body??'',stderr:''};
   }
   if(args[0]==='ls-tree')return {status:0,stdout:Object.entries(f.sourceFiles).map(([path,contents])=>`100644 blob ${gitBlobId(Buffer.from(contents))}\t${path}\0`).join(''),stderr:''};
   return {status:0,stdout:args.includes('rev-parse')?sha+'\n':dirty?' M changed\n':'',stderr:''};
  }
  if(args.includes('--dry-run'))return {status:0,stdout:dryRunOutput(f),stderr:''};
  if(fault)return {status:23,stdout:'pack stdout',stderr:'prepack failed'};
  await writeFile(join(f.outputDirectory,'gozar-0.4.0.tgz'),f.bytes);
  const entry={filename:'gozar-0.4.0.tgz',name:'@tnunamak/gozar',version:packVersion};
  return {status:0,stdout:JSON.stringify(form==='array'?[entry]:entry),stderr:''};
 }};
}
for(const form of ['array','object'])test('ordinary pack preserves prepack and records actual archive identity: '+form,async t=>{
 const f=await fixture(t),stub=injected(f,{form});
 const result=await prepareReleaseHandoff({...f,sourceSha:sha},{run:stub.run});
 assert.equal(result.schemaVersion,2);assert.equal(result.sourceBinding.sourceSha,sha);
 assert.equal(result.status,'prepared-consumer-pending');assert.equal(result.sha256,hash(f.bytes));
 assert.equal(result.publishCommand,null);assert.deepEqual(result.members.map(x=>x.path),['package.json']);
 const packs=stub.calls.filter(c=>c.command==='npm');assert.equal(packs.length,2);
 assert.ok(packs[0].args.includes('--dry-run'));
 const pack=packs.find(c=>!c.args.includes('--dry-run'));assert.ok(pack);
 assert.ok(packs.some(c=>c.args.includes('--dry-run')));
 assert.ok(pack.args.includes('--ignore-scripts=false'));assert.ok(!pack.args.includes('--ignore-scripts'));
 assert.equal(pack.args[0],'pack');assert.equal(pack.options.env.npm_config_ignore_scripts,'false');
});
test('ambiguous npm output is refused',()=>{
 assert.throws(()=>parsePackOutput('[{},{}]'));
 assert.throws(()=>parsePackOutput('{"unexpected":true}'));
});
test('pack output with a different archive package version fails before handoff',async t=>{
 const f=await fixture(t);
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f,{packVersion:'9.9.9'}).run}),/archive package identity/i);
});
test('archive cannot claim sourceSha for bytes from a transient worktree edit',async t=>{
 const f=await fixture(t),sourcePath=join(f.root,'source.txt');
 await writeFile(sourcePath,'committed bytes');
 f.sourceFiles['source.txt']='committed bytes';
 f.bytes=archive({'package.json':'{"name":"@tnunamak/gozar","version":"0.4.0"}','source.txt':'transient bytes'});
 const run=async(command,args,options)=>{
  if(command==='npm'&&args.includes('--dry-run'))return {status:0,stdout:dryRunOutput(f),stderr:''};
  if(command==='git'){
   if(args[0]==='cat-file'&&args[1]==='blob'){
    const body=Object.values(f.sourceFiles).find(contents=>gitBlobId(Buffer.from(contents))===args[2]);
    return {status:body===undefined?1:0,stdout:body??'',stderr:''};
   }
   if(args[0]==='ls-tree')return {status:0,stdout:Object.entries(f.sourceFiles).map(([path,contents])=>`100644 blob ${gitBlobId(Buffer.from(contents))}\t${path}\0`).join(''),stderr:''};
   return {status:0,stdout:args.includes('rev-parse')?sha+'\n':'',stderr:''};
  }
  await writeFile(sourcePath,'transient bytes');
  await writeFile(join(f.outputDirectory,'gozar-0.4.0.tgz'),f.bytes);
  await writeFile(sourcePath,'committed bytes');
  return {status:0,stdout:JSON.stringify([{filename:'gozar-0.4.0.tgz',name:'@tnunamak/gozar',version:'0.4.0'}]),stderr:''};
 };
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run}),/source commit|source blob/i);
 assert.equal(await readFile(sourcePath,'utf8'),'committed bytes');
});

for(const changed of [false,true])test('binds executable mode while allowing npm bin normalization: '+changed,async t=>{
 const f=await fixture(t);
 const info=JSON.stringify({name:'@tnunamak/gozar',version:'0.4.0',bin:{gozar:'./bin.js'},files:['bin.js','helper.sh']});
 f.sourceFiles={'package.json':info,'bin.js':'#!/usr/bin/env node\n','helper.sh':'#!/bin/sh\n'};
 for(const [name,bytes] of Object.entries(f.sourceFiles))
  await writeFile(join(f.root,name),bytes,{mode:0o644});
 const stub=injected(f);
 const npmConfig=join(f.dir,'empty.npmrc');
 await writeFile(npmConfig,'');
 const run=async(command,args,options)=>{
  if(command==='git')return stub.run(command,args,options);
  const flip=changed&&!args.includes('--dry-run'),helper=join(f.root,'helper.sh');
  if(flip)await chmod(helper,0o755);
  try{return spawnSync(command,args,{...options,encoding:'utf8',timeout:20000,env:{
   ...options.env,HOME:f.dir,npm_config_userconfig:npmConfig,npm_config_cache:join(f.dir,'npm-cache'),
  }});}
  finally{if(flip)await chmod(helper,0o644);}
 };
 const prepared=prepareReleaseHandoff({...f,sourceSha:sha},{run});
 if(changed)await assert.rejects(prepared,/archive.*executable mode.*helper\.sh/i);
 else assert.equal((await prepared).status,'prepared-consumer-pending');
 assert.equal((await stat(join(f.root,'helper.sh'))).mode&0o111,0);
});

test('generated package inputs are preserved when they match the prepack snapshot',async t=>{
 const f=await fixture(t),path='packages/gozar-core/generated/gozar_core_bg.wasm',artifact='wasm bytes';
 const generated=join(f.root,path);await mkdir(join(f.root,'packages/gozar-core/generated'),{recursive:true});
 await writeFile(generated,artifact);
 f.bytes=archive({'package.json':f.sourceFiles['package.json'],[path]:artifact});
 f.expectedMembers=['package.json',path];
 const result=await prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f).run});
 assert.deepEqual(result.generatedMembers.map(member=>member.path),[path]);
});
test('generated archive members cannot change during pack',async t=>{
 const f=await fixture(t),path='packages/gozar-core/generated/gozar_core_bg.wasm',generated=join(f.root,path);
 await mkdir(join(f.root,'packages/gozar-core/generated'),{recursive:true});await writeFile(generated,'committed generated bytes');
 f.bytes=archive({'package.json':f.sourceFiles['package.json'],[path]:'transient generated bytes'});
 f.expectedMembers=['package.json',path];
 const run=async(command,args)=>{
  if(command==='npm'&&args.includes('--dry-run'))return {status:0,stdout:dryRunOutput(f),stderr:''};
  if(command==='git'){
   if(args[0]==='cat-file'&&args[1]==='blob'){
    const body=Object.values(f.sourceFiles).find(contents=>gitBlobId(Buffer.from(contents))===args[2]);
    return {status:body===undefined?1:0,stdout:body??'',stderr:''};
   }
   if(args[0]==='ls-tree')return {status:0,stdout:Object.entries(f.sourceFiles).map(([path,contents])=>`100644 blob ${gitBlobId(Buffer.from(contents))}\t${path}\0`).join(''),stderr:''};
   return {status:0,stdout:args.includes('rev-parse')?sha+'\n':'',stderr:''};
  }
  await writeFile(generated,'transient generated bytes');
  await writeFile(join(f.outputDirectory,'gozar-0.4.0.tgz'),f.bytes);
  await writeFile(generated,'committed generated bytes');
  return {status:0,stdout:JSON.stringify([{filename:'gozar-0.4.0.tgz',name:'@tnunamak/gozar',version:'0.4.0'}]),stderr:''};
 };
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run}),/generated prepack snapshot/i);
 assert.equal(await readFile(generated,'utf8'),'committed generated bytes');
});
test('archive cannot omit a tracked member reported by npm before prepack',async t=>{
 const f=await fixture(t),path='tracked.txt';
 f.sourceFiles[path]='tracked bytes';f.expectedMembers=['package.json',path];
 await writeFile(join(f.root,path),'tracked bytes');
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f).run}),/membership/i);
});
test('archive cannot omit a generated member reported by npm before prepack',async t=>{
 const f=await fixture(t),path='packages/gozar-core/generated/gozar_core_bg.wasm';
 await mkdir(join(f.root,'packages/gozar-core/generated'),{recursive:true});
 await writeFile(join(f.root,path),'generated bytes');
 f.expectedMembers=['package.json',path];
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f).run}),/membership/i);
});
test('generated snapshot files legitimately excluded by npm do not become expected members',async t=>{
 const f=await fixture(t),path='packages/gozar-core/generated/.private-cache';
 await mkdir(join(f.root,'packages/gozar-core/generated'),{recursive:true});
 await writeFile(join(f.root,path),'ignored generated input');
 f.expectedMembers=['package.json'];
 const result=await prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f).run});
 assert.deepEqual(result.members.map(member=>member.path),['package.json']);
});
test('tracked file in generated directory is checked against its Git blob first',async t=>{
 const f=await fixture(t),path='packages/gozar-core/generated/tracked.json';
 await mkdir(join(f.root,'packages/gozar-core/generated'),{recursive:true});
 await writeFile(join(f.root,path),'generated snapshot bytes');
 f.sourceFiles[path]='tracked Git bytes';f.expectedMembers=['package.json',path];
 f.bytes=archive({'package.json':f.sourceFiles['package.json'],[path]:'generated snapshot bytes'});
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f).run}),/source commit blob/i);
});
const generatedNames=['package.json','gozar_core.js','gozar_core.d.ts','gozar_core_bg.wasm','gozar_core_bg.wasm.d.ts'];
const generatedDirectory='packages/gozar-core/generated';
const missingDeclarations=[
 ...generatedNames.map(missing=>[generatedDirectory+'/',missing]),
 ...[generatedDirectory,'./'+generatedDirectory,'./'+generatedDirectory+'/',generatedDirectory+'/**',generatedDirectory+'/*.js']
  .map(entry=>[entry,'gozar_core.d.ts']),
];
for(const [entry,missing] of missingDeclarations)test(`WASM files entry ${entry} with ${missing} absent throughout packing`,async t=>{
 const f=await fixture(t),directory=generatedDirectory;
 const pkg=JSON.stringify({name:'@tnunamak/gozar',version:'0.4.0',files:[entry]});
 await writeFile(join(f.root,'package.json'),pkg);f.sourceFiles['package.json']=pkg;
 await mkdir(join(f.root,directory),{recursive:true});
 const files={'package.json':pkg};
 for(const name of generatedNames){
  if(name===missing)continue;
  const path=directory+'/'+name,body='fixture '+name;
  await writeFile(join(f.root,path),body);
  if(entry!==directory+'/*.js'||name.endsWith('.js'))files[path]=body;
 }
 f.bytes=archive(files);f.expectedMembers=Object.keys(files);
 const prepared=prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f).run});
 if(entry===directory+'/*.js')assert.deepEqual((await prepared).generatedMembers.map(member=>member.path),[directory+'/gozar_core.js']);
 else await assert.rejects(prepared,/required generated member/i);
});

for(const field of ['files','bin'])test('committed policy wins over transient worktree '+field,async t=>{
 const f=await fixture(t),path=join(f.root,'package.json');
 const base={name:'@tnunamak/gozar',version:'0.4.0'};
 const committed=field==='files'?{...base,files:[generatedDirectory]}:{...base,files:['helper.js']};
 const transient=field==='files'?{...base,files:['other.txt']}:{...committed,bin:{helper:'helper.js'}};
 f.sourceFiles['package.json']=JSON.stringify(committed);
 await writeFile(path,f.sourceFiles['package.json']);
 if(field==='bin'){
  f.sourceFiles['helper.js']='fixture helper';
  await writeFile(join(f.root,'helper.js'),f.sourceFiles['helper.js']);
 }
 f.bytes=archive(f.sourceFiles,field==='bin'?{'helper.js':'755'}:{});
 const stub=injected(f);let afterInitialClean=false;
 const run=async(command,args,options)=>{
  if(command==='git'&&args[0]==='status'&&!afterInitialClean){
   afterInitialClean=true;
   await writeFile(path,JSON.stringify(transient));
  }
  if(command==='npm'&&args.includes('--dry-run'))await writeFile(path,f.sourceFiles['package.json']);
  return stub.run(command,args,options);
 };
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run}),
   field==='files'?/missing required generated member/i:/executable mode.*helper\.js/i);
 assert.equal(await readFile(path,'utf8'),f.sourceFiles['package.json']);
});
for(const entry of [generatedDirectory+'/', 'packages/gozar-core', './packages/**', '.', './', '**', 'packages/*/generated', 'packages/*']){
for(const omit of [false,true])test('declared WASM package requires its fixed output set in npm membership: '+entry+' '+omit,async t=>{
 const f=await fixture(t),directory='packages/gozar-core/generated';
 const pkg=JSON.stringify({name:'@tnunamak/gozar',version:'0.4.0',files:[entry]});
 await writeFile(join(f.root,'package.json'),pkg);f.sourceFiles['package.json']=pkg;
 await mkdir(join(f.root,directory),{recursive:true});
 const files={'package.json':pkg};
 for(const name of generatedNames){
  const path=directory+'/'+name;await writeFile(join(f.root,path),'fixture '+name);
  if(!omit||name!=='gozar_core.d.ts')files[path]='fixture '+name;
 }
 await writeFile(join(f.root,directory,'.private-cache'),'excluded');
 f.bytes=archive(files);f.expectedMembers=Object.keys(files);
 const prepared=prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f).run});
 if(omit)await assert.rejects(prepared,/required generated member/i);
 else assert.equal((await prepared).generatedMembers.length,5);
});
}
test('tracked generated member appearing after snapshot has consistent finalization inventory',async t=>{
 const f=await fixture(t),path='packages/gozar-core/generated/tracked.json';
 f.sourceFiles[path]='tracked Git bytes';f.expectedMembers=Object.keys(f.sourceFiles);f.bytes=archive(f.sourceFiles);
 const stub=injected(f);
 await prepareReleaseHandoff({...f,sourceSha:sha},{run:async(command,args,options)=>{
  if(command==='npm'&&args.includes('--dry-run')){
   await mkdir(join(f.root,'packages/gozar-core/generated'),{recursive:true});
   await writeFile(join(f.root,path),f.sourceFiles[path]);
  }
  return stub.run(command,args,options);
 }});
 const consumerReceipt=join(f.dir,'consumer.json');await writeFile(consumerReceipt,'{}');
 await assert.rejects(finalizeReleaseHandoff({manifestPath:join(f.outputDirectory,'manifest.json'),consumerReceipt}),/consumer/i);
});
for(const kind of ['unknown','wrong-sha','nonzero'])test('gate refuses '+kind+' before pack',async t=>{
 const f=await fixture(t),stub=injected(f);
 const gate=kind==='unknown'?{status:'passed'}:kind==='wrong-sha'?{...f.gate,sourceSha:'b'.repeat(40)}:{...f.gate,rust:{exitCode:1,failed:1,passed:0}};
 await writeFile(f.gateReceipt,JSON.stringify(gate));
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run:stub.run}),/gate/i);
 assert.equal(stub.calls.some(c=>c.command==='npm'),false);
});
test('dirty source refuses ordinary pack',async t=>{
 const f=await fixture(t),stub=injected(f,{dirty:true});
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run:stub.run}),/clean/i);
 assert.equal(stub.calls.some(c=>c.command==='npm'),false);
});
test('prepack failure remains exact and never becomes prepared',async t=>{
 const f=await fixture(t),stub=injected(f,{fault:true});
 await assert.rejects(prepareReleaseHandoff({...f,sourceSha:sha},{run:stub.run}),e=>e.result.status===23&&e.result.stderr==='prepack failed');
 const result=JSON.parse(await readFile(join(f.outputDirectory,'manifest.json'),'utf8'));
 assert.equal(result.status,'failed');assert.equal(result.publishCommand,null);
});
test('changed archive refuses finalization before trusting consumer receipt',async t=>{
 const f=await fixture(t),stub=injected(f);
 const result=await prepareReleaseHandoff({...f,sourceSha:sha},{run:stub.run});
 await writeFile(result.tarball,'changed bytes');
 await assert.rejects(finalizeReleaseHandoff({manifestPath:join(f.outputDirectory,'manifest.json'),consumerReceipt:join(f.dir,'absent.json')}),/digest/i);
});
test('unknown consumer PASS cannot produce a publish command',async t=>{
 const f=await fixture(t),stub=injected(f);
 await prepareReleaseHandoff({...f,sourceSha:sha},{run:stub.run});
 const receipt=join(f.dir,'consumer.json');await writeFile(receipt,JSON.stringify({status:'passed'}));
 await assert.rejects(finalizeReleaseHandoff({manifestPath:join(f.outputDirectory,'manifest.json'),consumerReceipt:receipt}),/consumer/i);
 const result=JSON.parse(await readFile(join(f.outputDirectory,'manifest.json'),'utf8'));
 assert.equal(result.publishCommand,null);
});
test('legacy handoff without source binding cannot be finalized',async t=>{
 const f=await fixture(t),prepared=await prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f).run});
 const manifestPath=join(f.outputDirectory,'manifest.json'),manifest=JSON.parse(await readFile(manifestPath,'utf8'));
 manifest.schemaVersion=1;delete manifest.sourceBinding;await writeFile(manifestPath,JSON.stringify(manifest));
 await assert.rejects(finalizeReleaseHandoff({manifestPath,consumerReceipt:join(f.dir,'absent.json')}),/unbound handoff/i);
 assert.equal(prepared.status,'prepared-consumer-pending');
});

test('actual installed journey qualifies its exact fixture archive without translating evidence',async t=>{
 const f=await fixture(t),artifact={
  'package.json':JSON.stringify({name:'@tnunamak/gozar',version:'0.4.0',peerDependencies:{'@ngrok/ngrok':'1.0.0'},peerDependenciesMeta:{'@ngrok/ngrok':{optional:true}}}),
  'examples/remote-access-screen.mjs':"console.log('Remote access\\nHost inputs: {}\\nChoice: Fixture');",
  'examples/provider-lifecycle-fixture.mjs':'console.log(JSON.stringify('+JSON.stringify({
   fixtureOnly:true,providerId:'fixture-handoff',proof:{status:'verified'},cleanup:{state:'confirmed'},
   resourceLedger:{foreignPreserved:true,ownedAfter:[]},statusPreservedProofTime:true,
   events:['setup','start','proof','stop','cleanup'],
  })+'));',
 };
 f.bytes=archive(artifact);
 f.sourceFiles=artifact;
 const prepared=await prepareReleaseHandoff({...f,sourceSha:sha},{run:injected(f).run});
 const journeyDir=join(f.dir,'journey');
 const input={tarball:prepared.tarball,sha256:prepared.sha256,sourceSha:sha,outputDirectory:journeyDir};
 const receiptPath=join(journeyDir,'result.json'),manifestPath=join(f.outputDirectory,'manifest.json');
 let receipt;
 try{
  receipt=await runInstalledJourney(input);
  for(const alter of [
   bad=>{bad.status='failed';},
   bad=>{bad.members[0].path='unknown-receipt-member.txt';},
   bad=>{bad.steps[2].result.stdout='{';},
   bad=>{bad.steps[1].result.stdout='Remote access\nChoice: Fixture';},
   bad=>{bad.steps[1].result.stdout='Remote access\nHost inputs: {}';},
   bad=>{bad.steps[1].result.stdout='Remote access\nHost inputs: {}\nChoice: ';},
   bad=>{bad.installedBytes=false;},
   bad=>{bad.execution='injected-process-runner';},
   bad=>{bad.sourceShaProvenance='authenticated';},
   bad=>{bad.schemaVersion=2;},
   bad=>{bad.kind='unknown-consumer';},
   bad=>{bad.failure={message:'retained fixture failure'};},
   bad=>{bad.members[0].sha256='e'.repeat(64);},
   bad=>{bad.members[0].bytes++;},
   bad=>{bad.members[1]=structuredClone(bad.members[0]);},
   bad=>{[bad.steps[0],bad.steps[1]]=[bad.steps[1],bad.steps[0]];},
   bad=>{bad.steps[1].name='other-screen';},
   bad=>{bad.steps[1].result.stdout='not the screen';},
   bad=>{bad.steps[2].result.stdout=JSON.stringify({...bad.lifecycle,extra:'mismatched observation'});},
   bad=>{bad.lifecycle.proof.status='unverified';},
   bad=>{bad.lifecycle.resourceLedger.foreignPreserved=false;},
   bad=>{bad.sourceSha='b'.repeat(40);},
   bad=>{bad.sha256='c'.repeat(64);},
   bad=>{bad.steps.find(step=>step.name==='screen').result.timedOut=true;},
   bad=>{bad.steps.find(step=>step.name==='install').result.status=1;},
   bad=>{bad.steps.find(step=>step.name==='lifecycle').result.overflow=true;},
   bad=>{bad.members.pop();},
   bad=>{bad.members.push({path:'extra.txt',sha256:'d'.repeat(64),bytes:1});},
   bad=>{bad.optionalDependenciesAbsent=[];},
   bad=>{bad.lifecycle.cleanup.state='unconfirmed';},
  ]){
   const bad=structuredClone(receipt);alter(bad);
   await writeFile(receiptPath,JSON.stringify(bad));
   await assert.rejects(finalizeReleaseHandoff({manifestPath,consumerReceipt:receiptPath}),/consumer/i);
  }
  await writeFile(receiptPath,JSON.stringify(receipt));
  const result=await finalizeReleaseHandoff({manifestPath,consumerReceipt:receiptPath});
  assert.equal(result.status,'qualified-artifact');
  assert.equal(result.sha256,prepared.sha256);
 }finally{
  const record=receipt??await readFile(receiptPath,'utf8').then(JSON.parse,()=>null);
  if(record?.scratch)await rm(record.scratch,{recursive:true,force:true});
 }
});
