import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,cp,readFile,rename,writeFile,rm,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {registryIdentity} from '../../packages/gozar-node/registry-identity.mjs';
import {createRouteApi} from '../../packages/gozar-node/route-api.mjs';
import {fakeRegistry} from '../../packages/gozar-node/testing.mjs';
test('registry identity survives relocation and changes with adapter code or data',async()=>{
 const parent=join(homedir(),'.tmp','gz040-b1');await mkdir(parent,{recursive:true});const root=await mkdtemp(join(parent,'reg-'));
 try{await cp(new URL('../../adapters/',import.meta.url),join(root,'a'),{recursive:true});await cp(join(root,'a'),join(root,'b'),{recursive:true});
 const options=name=>({manifest:join(root,name,'manifest.json')});
 const id=await registryIdentity(options('a'));assert.equal(await registryIdentity(options('b')),id);
 const manifest=JSON.parse(await readFile(join(root,'b','manifest.json'),'utf8'));
 const module=join(root,'b',manifest.providers[0].module);await writeFile(module,(await readFile(module,'utf8'))+'\n// changed\n');
 assert.notEqual(await registryIdentity(options('b')),id);
 }finally{await rm(root,{recursive:true,force:true});}
});
test('a registry that could not be read once is read again on the next call',async t=>{
 const home=await mkdtemp(join(homedir(),'.tmp','gozar-retry-')),registry=await fakeRegistry({id:'fake',kinds:['durable'],reach:'internet'});
 t.after(()=>Promise.all([home,registry.root].map(path=>rm(path,{recursive:true,force:true}))));
 const manifest=join(registry.root,'manifest.json'),aside=`${manifest}.aside`;
 await writeFile(manifest,JSON.stringify(registry.manifest));
 const api=createRouteApi({manifest,root:registry.root});
 await rename(manifest,aside);
 await assert.rejects(api.listRoutes({home,owner:'test'}));
 await rename(aside,manifest);
 assert.deepEqual((await api.listRoutes({home,owner:'test'})).routes,[]);
});
