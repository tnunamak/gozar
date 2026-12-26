// An app says what it needs and knows no provider. Gozar finds the best way for this computer, says every step in words for a person,
// and names who carries the traffic, and whether they can read it, before the yes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { publish } from './app-without-providers.mjs';
import { shown, world } from './tailscale-world.mjs';

const adapters = new URL('../../adapters/', import.meta.url);
const read = async path => JSON.parse(await readFile(new URL(path, adapters), 'utf8'));
const definitions = async () => Promise.all((await read('manifest.json')).providers.map(async row => (await read(row.definition)).adapter));
const TECHNICAL = /daemon|tailnet|\bnode\b|\bCLI\b|LocalAPI|capabilit|tailscaled|provider/i;

/** A page, and a person in front of it who knows nothing in advance: they open the link or do what it says, and press the button. */
function person(t, gozar, port, { daemon, keep, atAddress = async page => page.answer() }) {
  const pages = [], ended = Promise.withResolvers();
  let last = null;
  const act = {
    'Install Tailscale': () => daemon.install(), 'Start Tailscale': () => { daemon.state = 'NeedsLogin'; },
    'Sign in to Tailscale': page => {
      assert.match(page.text, /Tailscale.*account/); assert.ok(!daemon.calls.some(call => /^up\b/.test(call)), 'no sign-in starts before the person asks for it');
      return page.answer();
    }, 'Approve the sign-in in your browser': () => daemon.signIn(),
    'Confirm this computer in Tailscale': page => page.answer({ choice: page.choices[0].value }), 'Allow the address in Tailscale': () => daemon.allow('funnel'),
  };
  const timer = setTimeout(() => ended.reject(new Error(`stuck at ${JSON.stringify(pages.at(-1))}`)), 60_000);
  t.after(() => clearTimeout(timer));
  const route = publish(gozar, { port, draw: ({ status, address, error, step }) => {
    if (error) ended.reject(new Error(JSON.stringify(error)));
    if (status === 'on') ended.resolve(address);
    if (!step || step.title === last) return;
    last = step.title; pages.push(step);
    setTimeout(async () => { try { await (act[step.title] ?? atAddress)(step); } catch (error) { ended.reject(error); } }, 50);
  } });
  keep(route);
  return { route, pages, open: ended.promise };
}

test('the example app names no provider', async () => {
  const app = await readFile(new URL('./app-without-providers.mjs', import.meta.url), 'utf8');
  for (const { id, label, person } of await definitions()) for (const name of [id, label, person?.sentenceName].filter(Boolean)) assert.ok(!app.toLowerCase().includes(name.toLowerCase()), name);
});

for (const state of ['missing', 'not started', 'NeedsLogin', 'Running'])
  test(`an app that knows no provider gets a lasting address; the computer starts at "${state}"`, async t => {
    const { daemon, gozar, port, keep } = await world(t, { state }), { route, pages, open } = person(t, gozar, port, { daemon, keep, atAddress: async page => {
      assert.equal(daemon.writes(), 0, 'nothing is open before the yes'); assert.deepEqual(daemon.config, {});
      assert.match(page.text, /Example will get a public web address/);
      assert.match(page.text, /Tailscale carries everything that passes through but cannot read it\. Only this computer can\./);
      await page.answer();
    } });
    assert.equal(await open, 'https://laptop.example-tailnet.ts.net');
    const first = { missing: 0, 'not started': 1, NeedsLogin: 2, Running: 4 }[state];
    assert.deepEqual(pages.map(page => page.title), ['Install Tailscale', 'Start Tailscale', 'Sign in to Tailscale', 'Approve the sign-in in your browser',
      'Confirm this computer in Tailscale', 'Allow the address in Tailscale', 'Turn on a Tailscale public address?'].filter((_, i) => i >= first && !(i === 1 && first === 0)));
    if (state === 'missing') assert.match(pages[0].text, /needs a Tailscale account/, 'the first step says that an account is needed, and with whom');
    for (const page of pages) {
      assert.ok(page.text, `"${page.title}" says what to do`);
      // A command to type is shown as it is. The words around it are for a person.
      assert.doesNotMatch(`${page.title} ${page.text.replace(/(run this in a terminal: )sudo systemctl start tailscaled$/, '$1')} ${page.field}`, TECHNICAL);
      assert.equal(page.hint, /^(Install|Start|Approve|Allow) /.test(page.title) ? 'When it is done, the next step comes by itself.' : null, page.title);
      if (/Install|Approve|Allow/.test(page.title)) assert.match(page.link, /^https:\/\/(login\.)?tailscale\.com\//);
    }
    const [best] = await gozar.plan({ app: 'example', port, needs: { reach: 'internet', addressMayChange: false } });
    assert.equal(best.id, route.snapshot().way.id, 'the first way in the list is the one that a start takes');
    assert.equal((await route.stop()).exposure, 'none'); assert.deepEqual(daemon.config, {});
  });

test('the app is closed in the middle: it comes back to the same step, and nothing done is asked again', async t => {
  const { daemon, gozar, port, keep } = await world(t, { state: 'Running' }), titles = [];
  const draw = ({ step }) => { if (step && step.title !== titles.at(-1)) titles.push(step.title); };
  const one = publish(gozar, { port, draw }), node = await shown(one, /^Confirm this computer/);
  await one.answer(node, { choice: node.options[0].value });
  const before = await shown(one, /^Allow the address/);
  await one.release();
  const two = keep(publish(gozar, { port, draw }));
  const after = await shown(two, /^Allow the address/);
  assert.equal(after.id, before.id); assert.equal(after.link, before.link);
  daemon.allow('funnel'); await shown(two, /^Turn on/);
  assert.deepEqual(titles, ['Confirm this computer in Tailscale', 'Allow the address in Tailscale', 'Turn on a Tailscale public address?']);
});

test('the person turns back at a step: nothing is open, and what they installed stays', async t => {
  for (const state of ['missing', 'NeedsLogin', 'Running']) {
    const { daemon, gozar, port, keep } = await world(t, { state }), route = keep(publish(gozar, { port, draw() {} }));
    await shown(route, /./);
    const end = await route.stop();
    assert.equal(end.status, 'off'); assert.equal(end.cleanup.state === 'unconfirmed', false);
    assert.equal(daemon.writes(), 0); assert.equal(daemon.state, state);
  }
});

test('every way that an app can offer says who carries the traffic and whether they can read it, before the yes', async () => {
  for (const { id, person, capabilities } of await definitions()) {
    if (!person) continue;
    assert.ok(person.confirm.body.includes(person.readers), `${id}: the confirmation holds the sentence about readers`);
    const reads = capabilities.traffic.providerCanReadPayload;
    // A plain local address has no carrier, and its sentence says that others on the network can read it.
    assert.match(person.readers, reads === false && id !== 'lan' ? /cannot read|can.t read|Only |No |stays/i : /can read|may be able to read/i, id);
  }
});

for (const state of ['missing', 'NeedsLogin', 'Running'])
  test(`a computer with ssh and Tailscale "${state}": the strict lasting request lists the lasting way with its steps`, async t => {
    const { gozar, port, keep } = await world(t, { state, ssh: true }), policy = { accounts: 'allow-setup', lifetime: 'lasting' };
    const ways = async request => (await gozar.plan({ app: 'example', port, ...request })).map(({ id, lifetime, steps, asks }) => ({ id, lifetime, steps, asks }));
    const any = await ways({ policy: { accounts: 'allow-setup' } }), lasting = await ways({ policy });
    assert.ok(any.some(way => way.lifetime === 'session'), 'this computer can open a temporary address at once');
    assert.equal(lasting[0].id, 'tailscale-funnel:durable');
    assert.ok(lasting.every(way => way.lifetime === 'lasting'));
    assert.ok(lasting[0].steps >= 2, 'the steps of the setup are counted, not only the yes');
    const route = keep(gozar.forward.start({ app: 'example', port, policy, way: lasting[0].id })), step = await shown(route, /./);
    assert.match(step.words.title, { missing: /^Install Tailscale$/, NeedsLogin: /^Sign in to Tailscale$/, Running: /^Confirm this computer/ }[state]);
  });
