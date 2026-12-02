import test from 'node:test';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRouteApi, fakeRegistry, fakeReadContext, fakeRouteScenarios } from '@tnunamak/gozar/testing';
import { renderScreen } from '../../examples/remote-access-screen.mjs';
import { loadAdapters } from '../../packages/gozar-node/adapter-runtime.mjs';
import { projectSession } from '../../packages/gozar-node/route-view.mjs';
import { assertShape, scratch, query } from './route-schema-check.mjs';

test('every adapter fills availability and extensible facts without provider mutations', async t => {
  const home = await scratch(t), adapters = await loadAdapters();
  const api = createRouteApi({ adapters, readContext: fakeReadContext({ home }), profileHome: join(home, 'profile') });
  for (const usage of [{kind:'session',lifetimeMs:60000},{kind:'attached'},{kind:'durable',routeId:'screen'}]) {
    const catalog = await api.catalogRoutes(query({home,usage}));
    assertShape('Catalog',catalog);
    for (const candidate of catalog.candidates) {
      assert.equal(Object.keys(candidate.availability).length,3);
      for (const fact of candidate.facts) if (!fact.known) assert.ok(fact.reason);
      if (candidate.availability[usage.kind].state === 'detect-only') {
        assert.equal(candidate.setup.state,'detect-only'); assert.equal(candidate.eligible,false); assert.equal(candidate.candidateToken,null);
      }
      const entitlement = candidate.facts.find(f=>f.id==='entitlement');
      assert.equal(entitlement.known,false);
      assert.equal(entitlement.reason,candidate.providerId==='ngrok-tcp-passthrough'
        ? 'local-setup-does-not-check-eligibility' : 'needs-provider-call');
    }
  }
});

test('new fact row renders by group without an app or schema change', async t => {
  const home=await scratch(t);
  const fact={id:'new-property',label:'A newly discovered property',value:'visible without app changes',known:true,group:'new-group',affectsConsent:true,source:'test',asOf:null};
  const registry=await fakeRegistry({id:'new-row',kinds:['session'],reach:'internet',dir:join(home,'registry'),facts:[fact]}); t.after(registry.cleanup);
  const api=createRouteApi({manifest:registry.manifest,root:registry.root,readContext:fakeReadContext({home}),profileHome:join(home,'profile')});
  const catalog=await api.catalogRoutes(query({home,usage:{kind:'session',lifetimeMs:60000}})); assertShape('Catalog',catalog);
  const screen=renderScreen(catalog); assert.match(screen,/new-group/); assert.match(screen,/visible without app changes/); assert.match(screen,/show before approval/);
});

test('fake states cover every admitted kind with expiry, checks and cleanup as data', () => {
  const routes=fakeRouteScenarios(); assert.equal(routes.length,12);
  for(const route of routes) {
    assertShape('RouteView',route);
    assert.ok(route.facts.some(fact=>fact.id==='gozar-testing-effects'&&fact.known&&!fact.affectsConsent));
    if(route.routeState==='verified') {assert.ok(route.verification.checkedAt);assert.equal(route.verification.validUntil.known,true);assert.ok(route.verification.results.every(r=>r.status==='passed'));}
    if(route.routeState==='expired') {assert.equal(route.published,null);assert.equal(route.verification.status,'unverified');}
    if(route.routeState==='cleanup-unconfirmed') assert.equal(route.cleanup.state,'unconfirmed');
  }
  const screen=renderScreen({candidates:[]},routes);
  for(const kind of ['session','attached','durable']) for(const state of ['detected','verified','expired','cleanup-unconfirmed']) assert.ok(screen.includes(`Route: ${kind} ${state}`));
});

test('a fake provider observes its exact running local listener until removal', async t => {
  const registry = await fakeRegistry({ id: 'fake-listener-fixture', kinds: ['attached'], reach: 'this-device', transport: 'tcp', proofProtocol: 'echo' });
  t.after(registry.cleanup);
  const adapter = (await import(pathToFileURL(join(registry.root, registry.manifest.providers[0].module)).href)).default;
  const context = { generation: 1 };
  const request = { target: '127.0.0.1:9', usage: { kind: 'attached' } };
  const plan = await adapter.plan(context, request);
  const receipt = await adapter.create(context, plan);
  try {
    const observation = await adapter.observe(context, request);
    assert.equal(observation.present, true);
    assert.equal(observation.resourceKey, receipt.resourceKey);
  } finally { await adapter.remove(context, receipt); }
  assert.equal((await adapter.observe(context, request)).present, false);
});

test('session proof uses the recorded time, vantage and check results rather than the read clock', () => {
  const fixture = fakeRouteScenarios()[1];
  const receipt = { observedAtMs: 1000, expiresAtMs: 3000, vantage: 'public', tls: true, instanceMatched: true, sse: false };
  const route = projectSession({proofSubject:fixture.verification.subject,snapshot: {phase:'published-ready',published:fixture.origin}, validation:{probeReceipt:receipt} },
    {handle:fixture.handle,properties:fixture.properties,now:2000});
  assert.equal(route.verification.checkedAt, new Date(1000).toISOString());
  assert.equal(route.verification.vantage,'public');
  assert.equal(route.verification.validUntil.value,new Date(3000).toISOString());
  assert.deepEqual(route.verification.checks,['tls','nonce']);
});
test('a successful historical receipt with an unknown subject cannot publish',()=>{
 const fixture=fakeRouteScenarios()[1];const route=projectSession({snapshot:{phase:'published-ready',published:fixture.origin,checkedAtMs:1000}}, {handle:fixture.handle,properties:fixture.properties,now:2000});
 assert.equal(route.verification.status,'unverified');assert.equal(route.published,null);assert.equal(route.verification.subject,null);
});

test('secret intake, read-back, edit and rotation never return a secret', async t => {
  const home=await scratch(t), disclosure={revision:'test',text:'Test setup',links:[]};
  const actions=[{id:'auth',kind:'provide-secret',label:'Credential',digest:'auth',disclosure}, {id:'domain',kind:'provide-value',label:'Domain',valueFormat:'domain',digest:'domain',disclosure}];
  const registry=await fakeRegistry({id:'config-test',kinds:['session'],reach:'internet',dir:join(home,'registry'),setupActions:actions});t.after(registry.cleanup);
  const api=createRouteApi({manifest:registry.manifest,root:registry.root,readContext:fakeReadContext({home}),profileHome:join(home,'profile')});
  const q=query({home,usage:{kind:'session',lifetimeMs:60000}});
  const read=async()=> (await api.catalogRoutes(q)).candidates[0];
  assert.equal((await read()).configuration.credentials.auth.value,false);
  const setup=async(actionId,input)=>{const candidate=await read(),action=candidate.configuration.actions.find(a=>a.id===actionId);return api.runSetupAction({home,owner:q.owner,providerId:candidate.providerId,expectedConfigurationRevision:candidate.configuration.revision,actionId,...input,approval:{kind:'setup',digest:action.digest,disclosureRevision:action.disclosure.revision,consentFactsDigest:action.consent.consentFactsDigest}});};
  await setup('domain',{value:'example.invalid'});
  for(const secret of ['first-private-test-value','replacement-private-test-value']) {
    const before=await read(),configuration=before.configuration;
    const stored=await api.storeSecret({home,owner:q.owner,providerId:before.providerId,inputId:'auth',scopeId:configuration.scopeId,expectedConfigurationRevision:configuration.revision,bytes:new TextEncoder().encode(secret)});assert.deepEqual(Object.keys(stored).sort(),['configurationRevision','handle','scopeId']);
    await setup('auth',{secretHandle:stored.handle});
    const candidate=await read();assert.equal(candidate.configuration.credentials.auth.value,true);assert.equal(candidate.setup.state,'ready');
    assert.ok(candidate.configuration.actions.some(a=>a.id==='auth')); assert.ok(!JSON.stringify(candidate).includes(secret)); assert.ok(!JSON.stringify(candidate).includes(stored.handle));
  }
  await setup('domain',{value:'example.invalid'});
  assert.equal((await read()).configuration.values.domain,'example.invalid');
});

test('example contains no provider ids or provider display names', async () => {
  const source=await readFile(new URL('../../examples/remote-access-screen.mjs',import.meta.url),'utf8');
  const manifest=JSON.parse(await readFile(new URL('../../adapters/manifest.json',import.meta.url),'utf8'));
  for(const entry of manifest.providers) {
    const {adapter}=JSON.parse(await readFile(new URL(`../../adapters/${entry.definition}`,import.meta.url),'utf8'));
    for(const name of [entry.id,adapter.label]) assert.ok(!source.toLowerCase().includes(name.toLowerCase()),name);
  }
  assert.doesNotMatch(source,/tailscale|funnel|ngrok|cloudflare|cloudflared|localhost\.run|tunnl/i);
});
