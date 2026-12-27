// `forward`, the real engine behind it, and a Tailscale that somebody switches to another account and back. The address was made by an
// earlier version, whose record names no account.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { world } from './tailscale-world.mjs';

const LASTING = { way: 'tailscale-funnel:durable' }, HOME = 'laptop.example-tailnet.ts.net', AWAY = 'laptop.other-tailnet.ts.net';
const CAPS = ['https', 'funnel', 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000'];
const until = (route, wanted, ms = 20_000) => new Promise((resolve, reject) => {
  const look = now => { if (wanted(now)) { clearTimeout(timer); off(); resolve(now); } };
  const timer = setTimeout(() => { off(); reject(new Error(JSON.stringify(route.snapshot()))); }, ms);
  let off = () => {};
  off = route.on('snapshot', look); look(route.snapshot());
});
const isOn = now => now.status === 'on', isAway = now => now.status === 'down' && /another account/.test(now.down.words);
const open = daemon => Object.keys(daemon.config.AllowFunnel ?? {});
const recordFile = async home => { for (const item of await readdir(home, { recursive: true, withFileTypes: true }))
  if (/[/\\]routes$/.test(item.parentPath) && /^[0-9a-f]{64}\.json$/.test(item.name)) return join(item.parentPath, item.name);
  return null; };
const record = async w => JSON.parse(await readFile(await recordFile(w.home), 'utf8'));

/** The address is on, the app is closed, and the record is as 0.8.0 wrote it. */
async function earlier(t) {
  const w = await world(t, { state: 'Running', caps: CAPS, https: true, account: 'first' }), route = w.start(LASTING);
  let answered = null;
  const { address } = await until(route, now => {
    if (now.step && now.step.id !== answered) { answered = now.step.id; route.answer(now.step, now.step.kind === 'choice' ? { choice: now.step.options[0].value } : { approve: true }).catch(() => {}); }
    return isOn(now);
  });
  await route.release({ deadlineMs: 0 }).catch(() => {});
  const { intent, receipt, ...rest } = await record(w), old = ({ account, ...pin }) => pin;
  await writeFile(await recordFile(w.home), JSON.stringify({ ...rest, intent: old(intent), receipt: old(receipt) }));
  assert.equal(open(w.daemon).length, 1, 'the address stands without the app');
  return { w, url: address.url, writes: w.daemon.writes(), away: () => w.daemon.switchTo('second', AWAY), back: () => w.daemon.switchTo('first') };
}
// Longer than a few looks: `forward` replaces a route that is gone after two.
const aWhile = () => new Promise(resolve => setTimeout(resolve, 5000));
async function same({ w, url, writes, back }, route) {
  await aWhile();
  assert.ok(isAway(route.snapshot()), JSON.stringify(route.snapshot()));
  assert.deepEqual(w.daemon.config, {}, 'nothing is opened in the other account');
  back();
  const now = await until(route, now => isOn(now) || now.step);
  assert.equal(now.step ?? null, null, 'nobody is asked');
  assert.equal(now.address.url, url);
  assert.equal(w.daemon.writes(), writes, 'the rule stood there all the time');
}

test('an address from an earlier version: Tailscale is switched to another account while the app runs', async t => {
  const s = await earlier(t), route = s.w.start(LASTING);
  await until(route, isOn);
  assert.equal((await record(s.w)).receipt.account, 'first', 'the first good look notes the account');
  s.away();
  await until(route, isAway);
  await same(s, route);
});

test('an address from an earlier version: Tailscale is switched while the app is closed', async t => {
  const s = await earlier(t), route = s.w.start(LASTING);
  await until(route, isOn);
  await route.release({ deadlineMs: 0 }).catch(() => {});
  s.away();
  const next = s.w.start(LASTING);
  await until(next, isAway);
  await same(s, next);
});

test('an address from an earlier version: the first look after the update is in the other account', async t => {
  const s = await earlier(t);
  s.away();
  const route = s.w.start(LASTING);
  await until(route, isAway);
  assert.equal((await record(s.w)).receipt.account, undefined, 'the wrong account is not noted');
  await same(s, route);
  assert.equal((await record(s.w)).receipt.account, 'first');
});

test('an address from an earlier version: a stop in the other account stays owed, and is finished in the right one', async t => {
  for (const seen of [true, false]) {
    const s = await earlier(t);
    if (seen) await s.w.gozar.routeStatus({ home: s.w.home, handle: { kind: 'durable', id: (await record(s.w)).routeId, generation: (await record(s.w)).generation } }).catch(() => {});
    s.away();
    const route = s.w.start(LASTING);
    await until(route, isAway);
    await route.stop().catch(() => {});
    assert.equal(route.snapshot().status, 'cleanup-unconfirmed', JSON.stringify(route.snapshot()));
    assert.match(route.snapshot().cleanup.next.words, /another account/);
    assert.equal((await record(s.w)).state, 'releasing', 'the address stays listed');
    s.back();
    assert.equal(open(s.w.daemon).length, 1);
    await route.stop();
    assert.deepEqual(open(s.w.daemon), []);
    assert.equal(await recordFile(s.w.home), null);
  }
});
