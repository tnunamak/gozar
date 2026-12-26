// From "Tailscale is installed, nobody is signed in" to a first address, as an app drives it through forward. The person signs in and
// allows the feature on Tailscale's own pages; the steps go on by themselves; and nothing opens before the yes to the address.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ALLOW, SIGN_IN } from './fake-tailscaled.mjs';
import { shown, world } from './tailscale-world.mjs';

const FUNNEL = { way: 'tailscale-funnel:durable' }, PRIVATE = { way: 'tailscale-private:durable', needs: { reach: 'tailnet' } };

const yes = (route, step) => route.answer(step, step.kind === 'choice' ? { choice: step.options[0].value } : { approve: true });
const saved = async directory => (await Promise.all((await readdir(directory, { recursive: true, withFileTypes: true })).filter(item => item.isFile())
  .map(item => readFile(join(item.parentPath, item.name), 'utf8')))).join('\n');
const signIn = async route => { await yes(route, await shown(route, /^Sign in to Tailscale$/)); return shown(route, /^Approve the sign-in/); };

for (const [name, way, feature] of [['public', FUNNEL, 'funnel'], ['private', PRIVATE, 'serve']])
  test(`a first ${name} address: two pages of Tailscale, no typed name, and nothing opens before the yes`, async t => {
    const { home, daemon, start } = await world(t), route = start(way);
    const browser = await signIn(route);
    assert.equal(browser.kind, 'open'); assert.equal(browser.link, daemon.authUrl);
    daemon.signIn(); // and the app does nothing
    const node = await shown(route, /^Confirm this computer/);
    assert.deepEqual(node.options.map(option => option.label), ['laptop.example-tailnet.ts.net (person@example.invalid)'], 'the person sees which account it is');
    await assert.rejects(route.answer(browser, { approve: true }), { code: 'step_changed' });
    await yes(route, node);
    const allow = await shown(route, /^Allow (the|a secure) address in Tailscale$/);
    assert.equal(allow.kind, 'open'); assert.equal(allow.link, `${ALLOW}${feature}?node=fixture-node`);
    await yes(route, allow); // too early: the same step stays
    assert.equal((await shown(route, /^Allow/)).revision, allow.revision);
    const files = await saved(home);
    for (const link of [SIGN_IN, ALLOW]) assert.ok(!files.includes(link), 'the link is shown and never saved');
    daemon.allow(feature);
    const address = await shown(route, /^Turn on/);
    assert.deepEqual(daemon.questions(), [`POST /localapi/v0/query-feature?feature=${feature}`], 'Tailscale is asked once');
    await assert.rejects(route.answer(allow, { approve: true }), { code: 'step_changed' });
    await new Promise(resolve => setTimeout(resolve, 2500));
    assert.equal(route.snapshot().step.revision, address.revision, 'the yes to the address is never given by itself');
    assert.equal(daemon.writes(), 0); assert.deepEqual(daemon.config, {});
    await yes(route, address);
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(JSON.stringify(route.snapshot()))), 20_000); route.on('snapshot', now => { if (now.status === 'on') { clearTimeout(timer); resolve(); } }); });
    assert.equal(route.snapshot().address.url, 'https://laptop.example-tailnet.ts.net');
    await route.stop();
    assert.deepEqual(daemon.config, {});
  });

test('Tailscale names no page of its own: the administrator page is shown, and goes on by itself too', async t => {
  for (const answer of [{ status: 404 }, { status: 500 }, { Text: 'Ask an administrator.' }, { URL: 'https://login.tailscale.com.example.invalid/f/funnel' }, { URL: 'http://login.tailscale.com/f/funnel' }]) {
    const { daemon, start } = await world(t, { state: 'Running' }), route = start(FUNNEL); daemon.answer = answer;
    await yes(route, await shown(route, /^Confirm this computer/));
    const page = await shown(route, /./);
    assert.equal(page.link, 'https://login.tailscale.com/admin/dns', JSON.stringify(answer));
    daemon.allow('funnel');
    await shown(route, /^Turn on/); assert.equal(daemon.writes(), 0);
  }
});

test('Tailscale refuses the question, or says yes before this computer has it: nobody is stuck', async t => {
  const refused = await world(t, { state: 'Running', mayRead: false }), one = refused.start(FUNNEL);
  await yes(one, await shown(one, /^Confirm this computer/));
  assert.equal((await shown(one, /./)).link, 'https://login.tailscale.com/admin/dns');
  const early = await world(t, { state: 'Running' }), two = early.start(FUNNEL); early.daemon.answer = { Complete: true };
  await yes(two, await shown(two, /^Confirm this computer/));
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(two.snapshot().step, null, 'nothing to do for the person');
  early.daemon.allow('funnel');
  await shown(two, /^Turn on/);
});

test('a step that changes by itself many times does not end the setup: a page may stay open for hours', async t => {
  const { daemon, start } = await world(t, { state: 'missing' }), route = start(FUNNEL);
  for (let count = 0; count < 12; count++) {
    await shown(route, /^Install Tailscale$/); daemon.state = 'not started';
    await shown(route, /^Start Tailscale$/); daemon.state = 'missing';
  }
  await shown(route, /^Install Tailscale$/); daemon.install();
  await shown(route, /^Sign in to Tailscale$/);
});

test('a refused sign-in is offered again', async t => {
  const { daemon, start } = await world(t), route = start(FUNNEL);
  await signIn(route);
  daemon.refuse();
  await yes(route, await shown(route, /^Sign in to Tailscale$/));
  assert.equal((await shown(route, /^Approve the sign-in/)).link, daemon.authUrl);
});

test('an app with one handler: a finished step is taken back, and its late answer opens nothing', async t => {
  const { daemon, forward, request, keep } = await world(t), asked = [], late = [];
  const opening = forward({ ...request(), onAction: (step, { signal }) => {
    asked.push(step.step);
    if (step.kind === 'open-url') {
      setTimeout(() => (step.step === 'tailscale-browser' ? daemon.signIn() : daemon.allow('funnel')), 100);
      return new Promise(resolve => signal.addEventListener('abort', () => { late.push(step.step); setTimeout(resolve, 50, { approve: true }); }));
    }
    if (step.kind === 'consent') { assert.equal(daemon.writes(), 0); return new Promise(resolve => setTimeout(resolve, 500, { approve: false })); }
    return step.answer.options ? { approve: true, value: step.answer.options[0].value } : { approve: true };
  } });
  await assert.rejects(opening.then(keep), { code: 'stopped_by_user' });
  assert.deepEqual(asked.slice(0, 4).concat('approve-route:durable'), ['tailscale-login', 'tailscale-browser', 'tailscale-node', 'tailscale-enable', 'approve-route:durable']);
  assert.equal(asked.length, 5); assert.deepEqual(late, ['tailscale-browser', 'tailscale-enable']);
  assert.equal(daemon.writes(), 0);
});

test('an app that answers with resume(): the shown step waits for it, so its answer never reaches the address', async t => {
  const { daemon, forward, request, keep } = await world(t, { state: 'Running' });
  let route = keep(await forward(request()));
  route = await route.resume({ approve: true, value: route.needsAction.answer.options[0].value });
  assert.equal(route.needsAction.step, 'tailscale-enable'); assert.match(route.needsAction.href, /^https:\/\/login\.tailscale\.com\/f\/funnel/);
  daemon.allow('funnel');
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(route.needsAction.step, 'tailscale-enable');
  route = await route.resume({ approve: true });
  assert.equal(route.needsAction.kind, 'consent'); assert.equal(daemon.writes(), 0);
});
