#!/usr/bin/env node
import {readFile,writeFile,mkdir,lstat,realpath,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {spawnSync} from 'node:child_process';
import {join,resolve,relative,isAbsolute,basename,dirname,sep,posix} from 'node:path';
import {pathToFileURL} from 'node:url';
import {completeFixtureScreen,completeFixtureLifecycle,installedStepFailed,optionalPackageNames} from './release-installed-journey.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const generatedPackageDirectory='packages/gozar-core/generated';
// The Node target from scripts/build-wasm.sh ships glue, types, WASM and CommonJS metadata.
const requiredGeneratedMembers=['package.json','gozar_core.js','gozar_core.d.ts','gozar_core_bg.wasm','gozar_core_bg.wasm.d.ts']
 .map(name=>generatedPackageDirectory+'/'+name);
const json=async path=>JSON.parse(await readFile(path,'utf8'));
const save=(path,value)=>writeFile(path,JSON.stringify(value,null,2)+'\n',{mode:0o600});
export async function preservePreparationFailure(error, saveFailure) {
 try { await saveFailure(); }
 catch(saveError) {
  if(error && typeof error==='object' && Object.isExtensible(error)) {
   try { error.manifestSaveError=saveError; } catch { /* original failure retains priority */ }
  }
 }
 throw error;
}
export function parsePackOutput(text){
 let value;
 try{value=JSON.parse(text);}
 catch(cause){throw new Error('Unknown or ambiguous npm pack output: expected valid JSON',{cause});}
 const entries=Array.isArray(value)?value:value?.filename?[value]:Object.values(value??{});
 if(entries.length!==1||typeof entries[0]?.filename!=='string'||entries[0].name!=='@tnunamak/gozar'||
    typeof entries[0].version!=='string'||!entries[0].version.trim())throw new Error('Unknown or ambiguous npm pack output');
 const entry=entries[0];
 if(basename(entry.filename)!==entry.filename||!entry.filename.endsWith('.tgz'))throw new Error('Unsafe npm archive filename');
 return entry;
}
function inventory(bytes,onPackage=()=>{},onMember=()=>{}){
 const data=gunzipSync(bytes,{maxOutputLength:256*1024*1024}),members=[];let at=0,pax=null,ended=false;
 const str=b=>b.toString().replace(/\0.*$/s,'');
 const number=b=>{const s=str(b).trim();if(!/^[0-7]*$/.test(s))throw new Error('Unsupported tar number');return parseInt(s||'0',8);};
 while(at+512<=data.length){
  const h=data.subarray(at,at+512);at+=512;
  if(h.every(x=>x===0)){ended=true;break;}
  if(number(h.subarray(148,156))!==[...h].reduce((n,b,i)=>n+(i>=148&&i<156?32:b),0))throw new Error('Tar checksum mismatch');
  const size=number(h.subarray(124,136));
  if(!Number.isSafeInteger(size)||at+size>data.length)throw new Error('Truncated archive');
  const body=data.subarray(at,at+size);at+=Math.ceil(size/512)*512;
  const type=h[156];
  if(type===120){
   if(pax)throw new Error('Repeated pax header');pax={};let pos=0;
   while(pos<body.length){
    const space=body.indexOf(32,pos),len=Number(body.subarray(pos,space).toString());
    if(space<0||!Number.isSafeInteger(len)||len<=space-pos+1||pos+len>body.length||body[pos+len-1]!==10)throw new Error('Invalid pax header');
    const entry=body.subarray(space+1,pos+len-1).toString(),eq=entry.indexOf('=');
    if(eq<0)throw new Error('Invalid pax entry');
    const key=entry.slice(0,eq);
    if(!['path','mtime','atime','ctime','uid','gid','uname','gname'].includes(key))throw new Error('Unsupported pax field');
    pax[key]=entry.slice(eq+1);pos+=len;
   }
   continue;
  }
  const prefix=str(h.subarray(345,500)),name=pax?.path??((prefix?prefix+'/':'')+str(h.subarray(0,100)));pax=null;
  if(!name.startsWith('package/')||name.includes('\\')||name.includes('\0'))throw new Error('Unsafe archive member');
  const path=name.slice(8).replace(/\/$/,'');
  if(!path&&type===53)continue;
  if(!path||path.split('/').some(x=>!x||x==='.'||x==='..'))throw new Error('Unsafe archive path');
  if(type===53)continue;
  if(![0,48].includes(type)||members.some(m=>m.path===path))throw new Error('Nonregular or duplicate archive member');
  members.push({path,bytes:size,sha256:hash(body)});
  if(path==='package.json')onPackage(body);
  onMember(path,body,number(h.subarray(100,108)));
 }
 if(!ended||pax||data.subarray(at).some(x=>x!==0)||!members.length)throw new Error('Invalid archive end');
 return members;
}
function gitBlobId(bytes){return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');}
function coversGeneratedDirectory(entry){
 if(typeof entry!=='string')return false;
 if(entry==='.'||entry==='./')return true;
 const folder=entry.replace(/^\.\//,'').replace(/\/\*\*\/?$/,'').replace(/\/$/,'');
 if(!folder||folder.split('/').some(part=>!part||part==='.'||part==='..')||
    folder.includes('\\')||folder.startsWith('!'))return false;
 const parts=generatedPackageDirectory.split('/');
 return parts.some((_,index)=>posix.matchesGlob(parts.slice(0,index+1).join('/'),folder));
}
async function generatedArtifacts(root){
 const base=generatedPackageDirectory,files=new Map();
 async function walk(directory){
  let entries;
  try{entries=await readdir(directory,{withFileTypes:true});}
  catch(error){if(error.code==='ENOENT')return;throw error;}
  for(const entry of entries){
   const absolute=join(directory,entry.name),path=relative(root,absolute).split(sep).join('/'),info=await lstat(absolute);
   if(info.isSymbolicLink())throw new Error(`Generated package input must be a regular file: ${path}`);
   if(info.isDirectory())await walk(absolute);
   else if(info.isFile()){
    const bytes=await readFile(absolute);files.set(path,{bytes:bytes.length,sha256:hash(bytes)});
   }else throw new Error(`Generated package input must be a regular file: ${path}`);
  }
 }
 const directory=join(root,base);
 let info;
 try{info=await lstat(directory);}
 catch(error){if(error.code==='ENOENT')return files;throw error;}
 if(info.isSymbolicLink()||!info.isDirectory())throw new Error(`Generated package inputs must be a real directory: ${base}`);
 await walk(directory);
 return files;
}
function checkGate(gate,sourceSha){
 if(gate?.schemaVersion!==1||gate.kind!=='gozar-offline-host-gate'||gate.status!=='passed'||gate.sourceSha!==sourceSha||
    !['node','rust'].every(name=>gate[name]?.exitCode===0&&gate[name]?.failed===0&&Number.isSafeInteger(gate[name]?.passed)&&gate[name].passed>0))
  throw new Error('Unknown, mismatched or unsuccessful host gate receipt');
}
const defaultRun=(command,args,options)=>spawnSync(command,args,{...options,encoding:'utf8',timeout:600000,maxBuffer:32*1024*1024});
function environment(){
 const env={...process.env,npm_config_ignore_scripts:'false',NPM_CONFIG_IGNORE_SCRIPTS:'false',
  npm_config_offline:'true',npm_config_audit:'false',npm_config_fund:'false'};
 delete env.NODE_OPTIONS;delete env.NODE_PATH;
 return env;
}
export async function prepareReleaseHandoff({root,sourceSha,gateReceipt,outputDirectory},{run=defaultRun}={}){
 if(!/^[a-f0-9]{40}$/.test(sourceSha??'')||![root,gateReceipt,outputDirectory].every(x=>typeof x==='string'&&x))throw new Error('Explicit root, SHA, gate receipt and output directory required');
 root=await realpath(root);
 const gatePath=resolve(gateReceipt),gateBytes=await readFile(gatePath),gate=JSON.parse(gateBytes);
 checkGate(gate,sourceSha);
 const requested=resolve(outputDirectory),output=join(await realpath(dirname(requested)),basename(requested));
 const rel=relative(root,output);
 if(!(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)))throw new Error('Output must be outside source');
 const steps=[],env=environment();
 async function call(command,args){
  const result=await run(command,args,{cwd:root,env:command==='git'?{...env,GIT_NO_REPLACE_OBJECTS:'1'}:env});
  steps.push({command,args,result});
  if(result.status!==0||result.signal||result.error){const error=new Error('Release subprocess failed');error.result={...result,error:result.error?String(result.error):undefined};throw error;}
  return result.stdout;
 }
 async function clean(){
  if((await call('git',['rev-parse','HEAD'])).trim()!==sourceSha)throw new Error('Source SHA mismatch');
  if((await call('git',['status','--porcelain=v1','--untracked-files=all'])).trim())throw new Error('Source must be clean');
 }
 await clean();
 await mkdir(output,{mode:0o700});
 const manifestPath=join(output,'manifest.json');
const manifest={schemaVersion:2,kind:'gozar-release-handoff',status:'failed',sourceSha,root,gateReceipt:gatePath,gateReceiptSha256:hash(gateBytes),
  outputDirectory:output,publishCommand:null,steps,
  sourceBinding:{schemaVersion:1,kind:'git-blobs-plus-generated-snapshot',sourceSha,generatedDirectory:generatedPackageDirectory},
  limits:['ngrok rows are detect-only; no credentialed/live-provider acceptance claimed','consumer journey unresolved until exact artifact PASS receipt','host receipts are trusted local evidence, not cryptographic attestations',
   'ignored generated WASM package inputs are bound to their prepack snapshot, not Git blobs']};
 try{
  const generated=await generatedArtifacts(root);
  const tree=(await call('git',['ls-tree','-r','-z','--full-tree',sourceSha])).split('\0');
  const sourceBlobs=new Map();
  for(const record of tree){
   if(!record)continue;
   const tab=record.indexOf('\t');
   if(tab<0)throw new Error('Invalid source commit tree');
   const [mode,type,object]=record.slice(0,tab).split(' ');
   if(!mode||!['blob','commit'].includes(type)||!/^[a-f0-9]{40}$/.test(object??''))throw new Error('Invalid source commit tree');
   if(type==='blob')sourceBlobs.set(record.slice(tab+1),{object,mode});
  }
  const packageBlob=sourceBlobs.get('package.json');
  if(!packageBlob||!['100644','100755'].includes(packageBlob.mode))
   throw new Error('Source commit package.json must be a tracked regular file');
  const packageBytes=Buffer.from(await call('git',['cat-file','blob',packageBlob.object]),'utf8');
  if(gitBlobId(packageBytes)!==packageBlob.object)throw new Error('Source commit package.json blob does not match its object ID');
  const sourcePackage=JSON.parse(packageBytes);
  const dryRun=JSON.parse(await call('npm',['pack','--dry-run','--json','--ignore-scripts']));
  const dryRunEntries=Array.isArray(dryRun)?dryRun:Object.values(dryRun??{});
  if(dryRunEntries.length!==1||dryRunEntries[0]?.name!==sourcePackage.name||dryRunEntries[0]?.version!==sourcePackage.version||
     !Array.isArray(dryRunEntries[0]?.files))throw new Error('Unknown or ambiguous npm dry-run output');
  const expectedMembers=dryRunEntries[0].files.map(file=>file?.path);
  if(expectedMembers.some(path=>typeof path!=='string'||!path||path.startsWith('/')||path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..'))||
     new Set(expectedMembers).size!==expectedMembers.length)throw new Error('Unknown or ambiguous npm dry-run membership');
  if(Array.isArray(sourcePackage.files)&&sourcePackage.files.some(coversGeneratedDirectory)){
   for(const path of requiredGeneratedMembers){
    if(!generated.has(path)||!expectedMembers.includes(path))throw new Error(`Missing required generated member: ${path}`);
   }
  }
  await clean();
  const packed=parsePackOutput(await call('npm',['pack','--json','--ignore-scripts=false','--pack-destination',output]));
  await clean();
  const tarball=join(output,packed.filename),info=await lstat(tarball);
  if(!info.isFile()||info.isSymbolicLink())throw new Error('Archive must be regular');
  const bytes=await readFile(tarball);
  let archivePackage;
  const memberBodies=new Map(),memberModes=new Map();
  const members=inventory(bytes,body=>{archivePackage=JSON.parse(body);},(path,body,mode)=>{
   memberBodies.set(path,body);memberModes.set(path,mode);
  });
  const bins=typeof sourcePackage.bin==='string'?[sourcePackage.bin]:Object.values(sourcePackage.bin??{});
  const binPaths=new Set(bins.filter(path=>typeof path==='string').map(path=>path.replace(/^\.\//,'')));
  const actualMembers=members.map(member=>member.path).sort(),expected=expectedMembers.slice().sort();
  if(JSON.stringify(actualMembers)!==JSON.stringify(expected))throw new Error('Archive membership differs from npm dry-run expectation');
  for(const member of members){
   const generatedInput=generated.get(member.path),body=memberBodies.get(member.path);
   const sourceBlob=sourceBlobs.get(member.path);
   if(sourceBlob){
    if(sourceBlob.object!==gitBlobId(body))throw new Error(`Archive member does not match source commit blob: ${member.path}`);
    // npm normalizes declared bins to executable even when Git stores them as 100644.
    const executable=sourceBlob.mode==='100755'||binPaths.has(member.path);
    if(((memberModes.get(member.path)&0o111)!==0)!==executable)
     throw new Error(`Archive member executable mode does not match the source commit: ${member.path}`);
    continue;
   }
   if(generatedInput){
    if(member.bytes!==generatedInput.bytes||member.sha256!==generatedInput.sha256)
     throw new Error(`Archive member changed from generated prepack snapshot: ${member.path}`);
    continue;
   }
   if(member.path.startsWith(generatedPackageDirectory+'/'))
    throw new Error(`Archive member is missing from generated prepack snapshot: ${member.path}`);
   throw new Error(`Archive member does not match source commit blob: ${member.path}`);
  }
  if(archivePackage?.name!==packed.name||archivePackage?.version!==packed.version||
     archivePackage?.name!==sourcePackage.name||archivePackage?.version!==sourcePackage.version)
    throw new Error('Archive package identity does not match npm pack output and the source commit');
  Object.assign(manifest,{status:'prepared-consumer-pending',tarball,sha256:hash(bytes),archiveBytes:bytes.length,
   package:{name:archivePackage.name,version:archivePackage.version},members,
   generatedMembers:members.filter(member=>member.path.startsWith(generatedPackageDirectory+'/'))});
  await save(manifestPath,manifest);return manifest;
 }catch(error){manifest.failure={message:error.message,code:error.code??null,result:error.result??null};await preservePreparationFailure(error,()=>save(manifestPath,manifest));}
}
function checkConsumer(receipt,manifest,archivePackage){
 const reject=()=>{throw new Error('Unknown, mismatched or incomplete real consumer receipt');};
 // This release gate preserves the package policy that the optional ngrok SDK is absent.
 const expectedOptional=optionalPackageNames(archivePackage).sort();
 const actualOptional=receipt?.optionalDependenciesAbsent;
 const expectedMembers=new Map(manifest.members.map(member=>[member.path,member]));
 if(receipt?.schemaVersion!==1||receipt.kind!=='gozar-installed-consumer'||receipt.status!=='passed'||
    receipt.execution!=='real-installed-archive'||receipt.sourceSha!==manifest.sourceSha||receipt.sha256!==manifest.sha256||
    receipt.sourceShaProvenance!=='caller-supplied, not authenticated by archive'||receipt.failure||receipt.installedBytes!==true||
    !Array.isArray(actualOptional)||!expectedOptional.includes('@ngrok/ngrok')||
    JSON.stringify([...actualOptional].sort())!==JSON.stringify(expectedOptional)||
    !Array.isArray(receipt.members)||receipt.members.length!==expectedMembers.size||
    !Array.isArray(receipt.steps)||receipt.steps.map(step=>step?.name).join(',')!=='install,screen,lifecycle'||
    receipt.steps.some(step=>installedStepFailed(step.result))||!completeFixtureLifecycle(receipt.lifecycle))reject();
 const seen=new Set();
 for(const member of receipt.members){
  const wanted=expectedMembers.get(member?.path);
  if(!wanted||seen.has(member.path)||wanted.bytes!==member.bytes||wanted.sha256!==member.sha256)reject();
  seen.add(member.path);
 }
 const screen=receipt.steps[1].result.stdout;
 if(!completeFixtureScreen(screen))reject();
 let observed;
 try{observed=JSON.parse(receipt.steps[2].result.stdout);}catch{reject();}
 if(JSON.stringify(observed)!==JSON.stringify(receipt.lifecycle))reject();
}
const quote=value=>"'"+value.replace(/'/g,"'\\''")+"'";
export async function finalizeReleaseHandoff({manifestPath,consumerReceipt}){
 const manifest=await json(manifestPath);
 if(manifest?.schemaVersion!==2||manifest.kind!=='gozar-release-handoff'||manifest.status!=='prepared-consumer-pending'||
    manifest.sourceBinding?.schemaVersion!==1||manifest.sourceBinding.kind!=='git-blobs-plus-generated-snapshot'||
    manifest.sourceBinding.sourceSha!==manifest.sourceSha||manifest.sourceBinding.generatedDirectory!==generatedPackageDirectory)
  throw new Error('Unknown or unbound handoff manifest');
 const info=await lstat(manifest.tarball);
 if(!info.isFile()||info.isSymbolicLink())throw new Error('Archive must be regular');
 const bytes=await readFile(manifest.tarball);
 if(hash(bytes)!==manifest.sha256)throw new Error('Archive digest changed');
 let archivePackage;
 const members=inventory(bytes,body=>{archivePackage=JSON.parse(body);});
 if(!archivePackage||JSON.stringify(members)!==JSON.stringify(manifest.members))throw new Error('Archive inventory changed');
 if(JSON.stringify(members.filter(member=>member.path.startsWith(generatedPackageDirectory+'/')))!==JSON.stringify(manifest.generatedMembers))
  throw new Error('Generated member inventory changed');
 if(archivePackage.name!==manifest.package?.name||archivePackage.version!==manifest.package?.version)throw new Error('Archive package identity does not match the handoff manifest');
 const gateBytes=await readFile(manifest.gateReceipt);
 if(hash(gateBytes)!==manifest.gateReceiptSha256)throw new Error('Host gate receipt changed');
 checkGate(JSON.parse(gateBytes),manifest.sourceSha);
 const receiptBytes=await readFile(consumerReceipt),receipt=JSON.parse(receiptBytes);checkConsumer(receipt,manifest,archivePackage);
 manifest.status='qualified-artifact';manifest.consumerReceipt=resolve(consumerReceipt);manifest.consumerReceiptSha256=hash(receiptBytes);
 manifest.limits=manifest.limits.filter(x=>!x.startsWith('consumer journey unresolved'));
 manifest.publishCommand='npm publish '+quote(manifest.tarball)+' --access public --ignore-scripts';
 await save(manifestPath,manifest);return manifest;
}
function args(argv){
 const values={},keys={'--root':'root','--source-sha':'sourceSha','--gate-receipt':'gateReceipt','--output-directory':'outputDirectory','--manifest':'manifestPath','--consumer-receipt':'consumerReceipt'};
 for(let i=0;i<argv.length;i+=2){
  const key=keys[argv[i]],value=argv[i+1];if(!key||!value||value.startsWith('--')||key in values)throw new Error('Invalid arguments');
  values[key]=value;
 }
 return values;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  const [mode,...argv]=process.argv.slice(2),input=args(argv);
  const result=mode==='prepare'?await prepareReleaseHandoff(input):mode==='finalize'?await finalizeReleaseHandoff(input):(()=>{throw new Error('Choose prepare or finalize');})();
  console.log(JSON.stringify(result,null,2));
 }catch(error){
  console.error(error.stack??String(error));
  if(error.manifestSaveError)console.error(`Could not save preparation failure report (${error.manifestSaveError.code??'unknown error'})`);
  process.exitCode=1;
 }
}
