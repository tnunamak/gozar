import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNpmPackSucceeded } from '../../scripts/check-package.mjs';
import { probe } from '../../harness/probe.mjs';
import { observeLive } from '../../harness/live-probe.mjs';
import { createJourneyOutputDirectory } from '../../scripts/release-installed-journey.mjs';
import { preservePreparationFailure } from '../../scripts/prepare-release-handoff.mjs';

const fixture = t => {
  const root = mkdtempSync(join(tmpdir(), 'gozar-local-tools-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const run = (file, args = [], options = {}) => spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', ...options });

for (const [field, mutate] of [
  ['ownership', d => { d.ownership = 'externl'; }],
  ['validation', d => { d.validation = 'public'; }],
  ['validation.vantage', d => { d.validation.vantage = 'publc'; }],
  ['validation.sse', d => { d.validation.sse = false; }],
  ['bindings.port.candidates', d => { d.bindings.port.candidates = ['443']; }],
  ['bindings.port.candidates', d => { d.bindings.port.candidates = [0]; }],
  ['durableRecipe.candidatePorts', d => { d.durableRecipe.candidatePorts = [70000]; }],
]) test('registry refuses malformed ' + field + ' without writes', t => {
  const root = fixture(t), manifest = join(root, 'manifest.json'), wrapped = join(root, 'plan.json'), def = join(root, 'fixture.definition.json');
  writeFileSync(join(root, 'fixture.mjs'), 'export {}');
  writeJson(manifest, {providers: [{id:'fixture', module:'fixture.mjs', definition:'fixture.definition.json'}], definitions:['fixture.definition.json'], normalizedDefinitions:['fixture.definition.json']});
  const plan = {ownership:'owned',validation:{vantage:'public',sse:'timed'},bindings:{port:{candidates:[1,65535]}},durableRecipe:{candidatePorts:[443]}};
  mutate(plan);
  writeJson(wrapped, {definition:plan});
  writeJson(def, {wraps:'plan.json', adapter:{id:'fixture',label:'Fixture',ownership:'gozar-owned',capabilities:{transport:'https',address:{ports:[1,65535]},proof:{vantage:'public',checks:['sse']}},byUsage:{durable:{ports:[443]}}}});
  const before = [manifest, wrapped, def].map(p => readFileSync(p,'utf8'));
  const script = fileURLToPath(new URL('../../scripts/sync-adapter-registry.mjs', import.meta.url));
  for (const args of [['--check'], []]) {
    const result = run(script, ['--root',root,...args]);
    assert.equal(result.status,1,result.stderr || result.stdout);
    assert.ok(result.stderr.includes('fixture') && result.stderr.includes(field), result.stderr);
    assert.deepEqual([manifest, wrapped, def].map(p => readFileSync(p,'utf8')),before);
  }
});

for (const [field, mutate] of [
  ['capabilities.address.ports', c => { c.address.ports = '443'; }],
  ['capabilities.proof.checks', c => { c.proof = {vantage:'public'}; }],
  ['capabilities.proof.checks', c => { c.proof.checks = 'tls'; }],
  ['capabilities.proof', c => { c.proof = null; }],
  ['capabilities.reach', c => { delete c.reach; }],
  ['capabilities.cost.summary', c => { delete c.cost.summary; }],
]) test('provider docs refuse malformed ' + field + ' without changing output', t => {
  const root = fixture(t); for (const dir of ['scripts','adapters','docs']) mkdirSync(join(root,dir));
  const script = join(root,'scripts/generate-adapter-docs.mjs');
  copyFileSync(new URL('../../scripts/generate-adapter-docs.mjs',import.meta.url),script);
  writeJson(join(root,'adapters/manifest.json'),{providers:[{id:'fixture',definition:'fixture.json'}]});
  const c = {reach:'this-device',address:{stability:'stable',ports:[443]},traffic:{},protocols:{},cost:{summary:'Fixture'},proof:{vantage:'this-device',checks:[]}};
  mutate(c);
  writeJson(join(root,'adapters/fixture.json'), {adapter:{id:'fixture',label:'Fixture',supportedKinds:[],capabilities:c}});
  const output = join(root,'docs/providers.md'); writeFileSync(output,'existing\n');
  for (const args of [['--check'], []]) {
    const result = run(script,args);
    assert.equal(result.status,1,result.stderr);
    assert.ok(result.stderr.includes('fixture') && result.stderr.includes(field),result.stderr);
    assert.equal(readFileSync(output,'utf8'),'existing\n');
  }
});

test('package diagnostic distinguishes spawn error, deadline, signal and ordinary exit', t => {
  const missing = spawnSync(join(fixture(t),'missing-npm'),[],{encoding:'utf8'});
  const timeout = spawnSync(process.execPath,['-e','setTimeout(()=>{},2000)'],{encoding:'utf8',timeout:55});
  const signaled = spawnSync(process.execPath,['-e','process.kill(process.pid,"SIGTERM")'],{encoding:'utf8'});
  const failed = spawnSync(process.execPath,['-e','console.error("fixture failure");process.exit(7)'],{encoding:'utf8'});
  assert.throws(()=>assertNpmPackSucceeded(missing),/could not start.*ENOENT/i);
  assert.throws(()=>assertNpmPackSucceeded(timeout),/timed out/i);
  assert.throws(()=>assertNpmPackSucceeded(signaled),/stopped.*SIGTERM/i);
  assert.throws(()=>assertNpmPackSucceeded(failed),/exit 7.*fixture failure/is);
  assert.doesNotThrow(()=>assertNpmPackSucceeded({status:0}));
});

test('build-wasm preserves explicitly constrained cargo jobs in a fake build', t => {
  const root=fixture(t); mkdirSync(join(root,'scripts')); mkdirSync(join(root,'packages/gozar-core/generated'),{recursive:true});
  copyFileSync(new URL('../../scripts/build-wasm.sh',import.meta.url),join(root,'scripts/build-wasm.sh'));
  const cargo=join(root,'cargo'),bindgen=join(root,'wasm-bindgen');
  writeFileSync(cargo,'#!/bin/sh\nprintf "%s\\n" "$CARGO_BUILD_JOBS"\n',{mode:0o700});
  writeFileSync(bindgen,'#!/bin/sh\nif [ "$1" = --version ]; then echo "wasm-bindgen 0.2.105"; fi\n',{mode:0o700});
  const result=spawnSync('bash',[join(root,'scripts/build-wasm.sh')],{encoding:'utf8',env:{...process.env,PATH:root+':'+process.env.PATH,WASM_BINDGEN:bindgen,CARGO_BUILD_JOBS:'1',CARGO_TARGET_DIR:join(root,'target')}});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.trim(),'1');
});

test('historical live examples are warned about before the commands',()=>{
  const doc=readFileSync(new URL('../../harness/README.md',import.meta.url),'utf8');
  assert.ok(doc.indexOf('Known gap')>=0 && doc.indexOf('Known gap') < doc.indexOf('node harness/drop1a.mjs --route localhost-run'));
  assert.match(doc,/auto-allocated.*retained.*cleanup/is);
});

test('failed local probe names stage and status without changing the refusal',async()=>{
  await assert.rejects(probe({origin:'http://127.0.0.1:9',nonce:'fixture',request:async()=>new Response('',{status:502})}),/\/identity.*502/i);
});

test('installed journey identifies retained output without reading or replacing it',async t=>{
  const root=fixture(t),output=join(root,'prior');mkdirSync(output);writeFileSync(join(output,'result.json'),'old result');
  await assert.rejects(createJourneyOutputDirectory(output), /output directory already exists.*choose a new directory/i);
  assert.equal(readFileSync(join(output,'result.json'),'utf8'),'old result');
});

test('preparation keeps the original error even when report save fails',async()=>{
  const primary=new Error('fixture packaging failure'), secondary=new Error('fixture disk full');
  await assert.rejects(preservePreparationFailure(primary,async()=>{throw secondary;}), error=>error===primary&&error.manifestSaveError===secondary);
});

const observerFixture = () => ({
  origin:'https://example.invalid',vantage:'public',requirements:{},authorization:{nonceRef:'fixture',verifierRef:'fixture',expiresAtMs:Date.now()+60000},
  challenge:{identityPath:'/.gozar-fixture-identity',streamPath:'/.gozar-fixture-stream',nonce:'fixture'},
  serviceNonce:'fixture',toolEcho:'fixture',
});
test('observer reports failed identity HTTP status without echoing challenge details',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:404}));
  await assert.rejects(observeLive(observerFixture()), /identity endpoint.*404/i);
});
test('observer names an invalid identity JSON response type without echoing its body',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response('fixture html',{headers:{'content-type':'text/html'}}));
  await assert.rejects(observeLive(observerFixture()), error=>/identity endpoint.*text\/html/i.test(error.message)&&!error.message.includes('fixture html'));
});
