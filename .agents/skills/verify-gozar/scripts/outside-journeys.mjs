#!/usr/bin/env node
// Journeys that need the world outside this computer. verify.mjs starts this file in a closed space (bwrap): no network, no files of
// the person, and stand-ins for the relays, the name server and Tailscale (outside.mjs). usage: outside-journeys.mjs INSTALLED JOURNEY EVIDENCE
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE, Outside } from './outside.mjs';

const [installed, wanted, evidence] = process.argv.slice(2), here = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let failed = false;
// A failed claim doesn't hide the later ones; `needed` marks one that the rest of the journey stands on.
class Stopped extends Error {}
function claim(name, passed, expected, seen, needed = false) {
  console.log(passed ? `PASS ${wanted}/${name}` : `FAIL ${wanted}/${name}: expected ${expected}; saw ${(typeof seen === 'string' ? seen : JSON.stringify(seen) ?? 'nothing').replaceAll('\n', ' ').slice(0, 700)}`);
  if (!passed) { failed = true; if (needed) throw new Stopped(); }
  return passed;
}
async function until(look, seconds = 20) {
  for (const end = Date.now() + seconds * 1000; ;) { const seen = await look(); if (seen || Date.now() > end) return seen; await sleep(100); }
}

const run = {
  home: '/tmp/person', closers: [],
  env: { HOME: '/tmp/person', GOZAR_HOME: '/tmp/person/state', TMPDIR: '/tmp/person', PATH: '', LANG: 'C.UTF-8', TERM: 'dumb' },
  async listen(server) {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    return server.address().port;
  },
  file(name, value) {
    const file = path.join(this.home, name);
    fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    return file;
  },
  // Not spawnSync: the stand-ins live in this process and must be able to answer meanwhile.
  start(...args) {
    const child = spawn(process.execPath, [path.join(installed, 'node_modules/@tnunamak/gozar/bin/gozar.mjs'), ...args], { cwd: this.home, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = { child, stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', text => { out[name] += text; });
        out.ended = new Promise(resolve => child.once('close', code => {
      out.status = code;
      fs.appendFileSync(path.join(evidence, 'commands.txt'), `gozar ${args.join(' ')}\nexit=${code}\n${out.stdout}${out.stderr}\n`.replace(/("candidateToken":)"[^"]*"/g, '$1"(left out)"'));
      try { out.json = JSON.parse(out.stdout); } catch { out.json = null; }
      resolve(out);
    }));
    return out;
  },
  async gozar(...args) {
    const out = this.start(...args), timer = setTimeout(() => out.child.kill('SIGKILL'), 60_000);
    out.child.stdin.end();
    await out.ended;
    clearTimeout(timer);
    return out;
  },
};
// Started by hand it would use the person's own network and computer.
if (Object.keys(os.networkInterfaces()).some(name => name !== 'lo')) { console.error('verify.mjs starts this file, in a space without a network'); process.exit(2); }
fs.mkdirSync(run.home, { mode: 0o700 });
const outside = await new Outside(run).start();

class App {
  static async open(name, port, env) {
    const app = new App();
    Object.assign(app, { name, n: 0, waiting: new Map(), seen: [], now: null });
    app.child = spawn(process.execPath, [path.join(here, 'app.mjs'), name, ...(port ? [String(port)] : [])], { cwd: installed, env: { ...run.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    app.ended = new Promise(resolve => app.child.once('close', resolve));
    const log = fs.createWriteStream(path.join(evidence, `${name}.txt`), { flags: 'a' });
    app.child.stderr.pipe(log);
    let text = '';
    app.child.stdout.on('data', data => {
      log.write(data);
      const lines = (text += data).split('\n');
      text = lines.pop();
      for (const line of lines.map(one => JSON.parse(one))) {
        if (line.port) app.port = line.port;
        if (line.snapshot) app.seen.push(app.now = line.snapshot);
        app.waiting.get(line.id)?.(line);
      }
    });
    await until(() => app.port);
    return app;
  }
  ask(call, extra) {
    const id = ++this.n;
    this.child.stdin.write(`${JSON.stringify({ id, call, extra })}\n`);
    return new Promise(resolve => this.waiting.set(id, resolve));
  }
  start(extra) { return this.ask('start', extra); }
  // The step that waits for the person, once Gozar has looked at this computer.
  async step(kind) { return await until(() => this.now?.status === 'needs-you' && (!kind || this.now.step?.kind === kind) && this.now.step, 60) || null; }
  next(before) { return until(() => this.now?.status === 'needs-you' && this.now.step && (this.now.step.id !== before?.id || this.now.step.generation !== before.generation) && this.now.step, 60); }
  answer(step, answer) { return this.ask('answer', { step, answer }); }
  async on(seconds = 30) { return await until(() => this.now?.status === 'on' && this.now.address.url, seconds) || null; }
  async turnedOn(extra) { await this.start(extra); const step = await this.step('approve'); if (step) await this.answer(step, { approve: true }); return this.on(); }
  // The person's own browser on this computer.
  async local() { try { return (await fetch(`http://127.0.0.1:${this.port}/own`, { headers: { connection: 'close' } })).text(); } catch (error) { return error.cause?.code; } }
  async quit() { this.child.stdin.end(); await this.ended; }
  async die() { this.child.kill('SIGKILL'); await this.ended; }
}
// What the app shows now, without the long description of the way.
const brief = app => ({ ...app.now, way: undefined, step: app.now?.step?.words });
const relays = [['localhost-run', 'localhost.run', '.lhr.life'], ['tunnl-gg-temporary', 'tunnl.gg', '.tunnl.gg']];
// Watches Gozar's files for some seconds: which were written again although nothing in them changed?
async function written(folder, seconds) {
  const look = () => new Map(files(folder).map(([at, stamp]) => [at, [stamp, (() => { try { return fs.readFileSync(at, 'utf8'); } catch { return null; } })()]])), idle = {};
  let last = look();
  for (let n = 0; n < seconds * 10; n++) {
    await sleep(100);
    const next = look();
    for (const [at, [stamp, text]] of next) if (last.has(at) && last.get(at)[0] !== stamp && last.get(at)[1] === text && text) idle[at] = (idle[at] ?? 0) + 1;
    last = next;
  }
  return idle;
}
const files = folder => fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter(one => one.isFile()).map(one => {
  const at = path.join(one.parentPath, one.name), stat = fs.statSync(at, { throwIfNoEntry: false });
  return [at, stat && `${stat.mtimeMs} ${stat.ino}`];
});

const journeys = {
  async 'temporary-address'() {
    const app = await App.open('notes');
    const ways = (await app.ask('plan', { appName: "Ada's notes" })).result ?? [];
    claim('ways-in-plain-words', relays.some(([id]) => ways.some(way => way.id.startsWith(id) && way.words.name && way.words.cost && way.words.readers && way.words.confirm.body.includes("Ada's notes"))), 'a temporary way that says what it is, costs and who can read it', ways.map(way => [way.id, way.words]));
    claim('looking-opens-nothing', outside.sshCalls().length === 0 && outside.visits.length === 0, 'no connection to a relay', outside.sshCalls());
    // A person must be able to read the name of the app that asks.
    const names = { nothing: '', 'spaces only': '   ', 'joiners only': '\u200d\u200c\u200d', 'two lines': 'notes\nand more', 'too long': 'n'.repeat(65) }, taken = [];
    for (const [what, appName] of Object.entries(names)) if ((await app.ask('plan', { appName })).error?.code !== 'invalid_input') taken.push(what);
    claim('the-app-has-a-readable-name', taken.length === 0, 'a refusal of each name that a person cannot read', `accepted: ${taken}`);
    await app.quit();
    await Promise.all(relays.map(async ([way, relay, ending]) => {
      const app = await App.open(`notes-${way}`), say = name => `${relay}/${name}`, mine = () => outside.sshCalls().filter(call => call.includes(relay));
      await app.start({ way: `${way}:session`, appName: "Ada's notes" });
      const step = await app.step('approve');
      claim(say('asks-first'), step && step.words.body.includes("Ada's notes") && step.words.body.includes(relay) && step.disclosures.readers.provider === true && step.disclosures.address.canChange === true && mine().length === 0 && app.now.address === null,
        'a question that names the app and who can read the traffic, and nothing open', step ?? app.now, true);
      await app.answer(step, { approve: true });
      const url = await app.on(), asked = Date.now();
      claim(say('gives-an-address'), url?.startsWith('https://') && url.endsWith(ending), 'an address at the relay', app.now, true);
      const reply = await outside.visit(`${url}/list?day=1`, { method: 'POST', body: 'milk' });
      claim(say('others-can-open-it'), reply.startsWith(`200 notes-${way} POST /list?day=1 milk`), "the app's own reply", reply);
      claim(say('app-knows-who-came-from-outside'), !/\((local|not-a-route)\)/.test(reply), 'a visit marked as from outside', reply);
      const ends = Date.parse(app.now.address.expiresAt) - asked;
      claim(say('says-when-it-ends'), ends > 60_000 && ends <= 24 * 3600_000, 'a time within a day', app.now.address);
      // Nothing happens for a while: Gozar may look, but it has nothing to save.
      const again = Object.entries(await written(run.env.GOZAR_HOME, 8)).filter(([at, times]) => times > 1 && /state\.json$/.test(at));
      claim(say('rests-when-nothing-happens'), again.length === 0, 'no settings file that is written again and again with the same words', again);
      // The relay gives the open connection another address.
      const moved = `moved-${way.split('-')[0]}${ending}`, n = outside.tunnels().find(one => `https://${one.name}` === url)?.n;
      outside.tell(n, moved);
      claim(say('nobody-comes-in-by-an-address-you-have-not-seen'), await until(async () => !(await outside.visit(`https://${moved}`)).startsWith('200'), 4), 'the connection to the relay ended within 4 seconds', outside.tunnels());
      claim(say('old-address-is-withdrawn'), await until(() => app.now.address?.url !== url, 12), 'the old address no longer shown within 12 seconds', app.now);
      const next = await until(() => app.now.status === 'on' && app.now.address.url !== url && app.now.address.url, 40);
      claim(say('a-working-address-follows'), next && (await outside.visit(`${next}/again`)).startsWith(`200 notes-${way} GET /again`), 'a new address that leads to the app', app.now);
      const stopped = await app.ask('stop'), last = next || url;
      claim(say('stops'), stopped.result?.status === 'off' && stopped.result.cleanup.state === 'confirmed' && stopped.result.exposure === 'none', 'off, with confirmed cleanup', stopped);
      claim(say('gone-for-others'), !(await outside.visit(last)).startsWith('200') && !outside.tunnels().some(one => one.to.includes(relay)), 'no way in any more, and no open connection to the relay', [await outside.visit(last), outside.tunnels()]);
      claim(say('leaves-the-app-alone'), (await app.local()).startsWith(`notes-${way} GET /own`), 'the app at its own port', await app.local());
      await app.quit();
    }));
  },
  async 'address-in-trouble'() {
    await Promise.all([async () => {
      // The computer leaves its network, and comes back.
      const app = await App.open('travel'), url = await app.turnedOn({ way: 'localhost-run:session' });
      claim('network-gone/open', url && (await outside.visit(url)).startsWith('200 travel'), 'an open address', app.now, true);
      outside.network(false);
      const from = app.seen.length;
      claim('network-gone/says-so', await until(() => app.now.status === 'down' && app.now.address === null && app.now.down.cause === 'network' && app.now.down.retrying && app.now.down.words, 40), 'down because of the network, no address offered, and still trying', { ...app.now, way: undefined });
      await sleep(3000);
      outside.network(true);
      const back = await app.on(60);
      claim('network-gone/comes-back-by-itself', back && app.now.status === 'on' && (await outside.visit(back)).startsWith('200 travel') && !app.seen.slice(from).some(one => one.step), 'the app at a working address, without a new question', { ...app.now, way: undefined });
      await app.ask('stop');
      // The app dies without a word. Nobody may keep reaching this computer, and the next start needs no new yes.
      const second = await App.open('crash'), before = await second.turnedOn({ way: 'localhost-run:session' });
      claim('app-dies/open', !!before, 'an open address', second.now, true);
      await second.die();
      claim('app-dies/address-closes', await until(async () => !(await outside.visit(before)).startsWith('200') && !outside.tunnels().some(one => `https://${one.name}` === before), 40), 'a closed address within 40 seconds', outside.tunnels());
      const third = await App.open('crash', second.port);
      await third.start({ way: 'localhost-run:session' });
      const after = await until(() => third.now.status === 'on' ? third.now.address.url : third.now.step, 40);
      claim('app-dies/next-start', typeof after === 'string' && (await outside.visit(after)).startsWith('200 crash'), 'an address again under the same yes', third.now);
      await third.quit();
    }].map(part => part()));
  },
  async 'lasting-address'() {
    // The person already uses Tailscale for something else, on another port and under their own rules.
    const theirs = { TCP: { 10000: { HTTPS: true } }, Web: { 'ada-laptop.invented-net.ts.net:10000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9100' } } } } };
    const untouched = () => JSON.stringify(outside.rules.Web?.['ada-laptop.invented-net.ts.net:10000']) === JSON.stringify(theirs.Web['ada-laptop.invented-net.ts.net:10000']) && !!outside.rules.TCP?.['10000']?.HTTPS;
    const app = await App.open('photos'), needs = { addressMayChange: false };
    const ways = (await app.ask('plan', { needs })).result ?? [];
    claim('only-lasting-ways', ways.some(way => way.id === 'tailscale-funnel:durable') && ways.every(way => !way.addressMayChange), 'no way whose address changes', ways.map(way => way.id));
    // Tailscale isn't there yet. Gozar says so, and goes on by itself once the person has installed it.
    await app.start({ needs, appName: 'Photos', way: 'tailscale-funnel:durable' });
    const missing = await app.step('open');
    claim('says-what-to-install', /Install Tailscale/.test(missing?.words.title) && missing.link?.startsWith('https://tailscale.com/'), 'a step with the page to get it from', missing ?? { ...app.now, way: undefined });
    await outside.tailscale({ config: structuredClone(theirs) });
    const account = await app.next(missing);
    claim('goes-on-by-itself', JSON.stringify(account ?? '').includes('ada@invented.example') && JSON.stringify(account).includes(outside.node), 'the next step, with the account and the name of this computer', account ?? { ...app.now, way: undefined }, true);
    await app.answer(account, { choice: account.options[0].value });
    const step = await app.next(account);
    claim('asks-first', step?.words.body.includes('Photos') && step.disclosures.address.canChange === false && !Object.keys(outside.rules.AllowFunnel ?? {}).length, 'a question with the name of the app, and no new rule', step ?? { ...app.now, way: undefined }, true);
    await app.answer(step, { approve: true });
    const url = await app.on();
    claim('gives-an-address', url?.startsWith(`https://${outside.node}`) && app.now.address.canChange === false, 'a lasting address of this computer', { ...app.now, way: undefined }, true);
    const reply = await outside.visit(`${url}/album`);
    claim('others-can-open-it', reply.startsWith('200 photos GET /album'), "the app's own reply", reply);
    claim('your-other-rules-stay', untouched(), 'the rule for port 10000 as it was', outside.rules);
    const status = await run.gozar('status'), stop = /gozar (stop --route \S+)/.exec(status.stdout)?.[1].split(' ');
    claim('listed', status.status === 0 && status.stdout.includes(url) && !!stop, 'the address, and the command that stops it', status.stdout + status.stderr, true);

    // The app closes for the night. The address stays, and the next start takes it back without a question.
    await app.ask('release');
    await app.quit();
    const second = await App.open('photos', app.port), from = Date.now();
    await second.start({ needs, appName: 'Photos' });
    const same = await second.on();
    claim('same-after-a-restart', same === url && !second.seen.some(one => one.step) && (await outside.visit(`${url}/album`)).startsWith('200 photos'), `${url} again without a question`, { seconds: (Date.now() - from) / 1000, now: { ...second.now, way: undefined } });

    // The person stops it with the command that Gozar printed. The app cannot turn it on again behind their back.
    const stopped = await run.gozar(...stop);
    claim('stop-command-works', stopped.status === 0 && /Stopped/.test(stopped.stdout) && !(await outside.visit(url)).startsWith('200') && untouched(), 'a stopped route, a closed address and the other rule as it was', [stopped.stdout + stopped.stderr, await outside.visit(url), outside.rules]);
    claim('app-learns-of-the-stop', await until(() => second.now.status !== 'on' && second.now.address === null, 30), 'no address in the app any more', { ...second.now, way: undefined });
    await sleep(3000);
    claim('stays-stopped', !(await outside.visit(url)).startsWith('200') && second.now.address === null, 'still closed', { ...second.now, way: undefined });
    const after = await run.gozar('status'), allow = /gozar (allow (?:--route )?\S+)/.exec(after.stdout)?.[1].split(' ');
    claim('says-how-to-allow-it-again', /Stopped by you/.test(after.stdout) && !!allow, 'the command that allows it again', after.stdout);
    if (allow) { const allowed = await run.gozar(...allow, '--yes'); claim('allow-command-works', allowed.status === 0 && /may be created again/.test(allowed.stdout), 'exit 0 for the command as printed', allowed.stdout + allowed.stderr); }
    await second.quit();
  },
  // A developer without an app of their own: the demo page, the ways in their own order, an address for a quarter of an hour, and the stop.
  async 'from-the-terminal'() {
    const demo = run.start('demo-server', '--port', '18765');
    claim('demo-page', await until(() => /18765/.test(demo.stdout)), 'the address of the demo page', demo.stdout + demo.stderr, true);
    await outside.tailscale();
    const query = run.file('query.json', { schemaVersion: 1, owner: 'demo', home: run.env.GOZAR_HOME, target: '127.0.0.1:18765', usage: { kind: 'session', lifetimeMs: 900_000 },
      requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'none', protocols: [] } });
    const catalog = async () => ((await run.gozar('catalog', '--query-file', query, '--json')).json?.candidates ?? []).filter(one => one.eligible);
    const prefer = async (...names) => {
      const { revision } = (await run.gozar('preference', 'show')).json, set = await run.gozar('preference', 'set', '--expected-revision', String(revision), ...names.flatMap(name => ['--prefer', name]));
      return [set.status, (await run.gozar('preference', 'show')).json?.adapterPreference, (await catalog()).map(one => one.providerId)];
    };
    const open = async () => {
      const [choice] = await catalog(), approval = run.file('approval.json', { kind: 'route', candidateToken: choice.candidateToken, consentFactsDigest: choice.consentFactsDigest, disclosureRevision: choice.disclosure.revision });
      // The command holds what the address needs while it is open, so it stays open here, as in a person's first terminal.
      const held = run.start('expose', '--query-file', query, '--approval-file', approval, '--json');
      await until(() => held.stdout.includes('\n') || held.status !== undefined, 40);
      return { held, url: /"published":"([^"]+)"/.exec(held.stdout)?.[1] };
    };
    const stop = () => run.gozar('stop', '--port', '18765'), said = out => `${out.status} ${out.stdout}${out.stderr}`;

    const order = ['tunnl-gg-temporary', 'tailscale-funnel', 'localhost-run'], first = await prefer(...order);
    claim('keeps-your-order', first[0] === 0 && [first[1], first[2].slice(0, 3)].every(list => JSON.stringify(list) === JSON.stringify(order)), `all three names, saved and offered in this order: ${order}`, first);
    const relay = await open();
    claim('gives-an-address', !!relay.url && (await outside.visit(relay.url)).startsWith('200 '), 'the demo page at an address of the relay', relay.held.stdout + relay.held.stderr, true);
    const listed = await run.gozar('status');
    claim('listed', listed.stdout.includes(relay.url) && listed.stdout.includes('18765'), 'the port and its address', listed.stdout);
    const stopped = await stop(), after = await outside.visit(relay.url), list = await run.gozar('status');
    claim('stops', stopped.status === 0 && /^Stopped/.test(stopped.stdout) && !after.startsWith('200') && !list.stdout.includes(relay.url), 'Stopped, a closed address and no address in the list', [said(stopped), after, list.stdout]);
    relay.held.child.kill('SIGKILL');

    // The same at Tailscale. The person quits Tailscale before they stop the address: its rule is still there, and Gozar must not say otherwise.
    await prefer('tailscale-funnel');
    const own = await open();
    claim('gives-an-address-at-tailscale', own.url?.includes(outside.node) && (await outside.visit(own.url)).startsWith('200 '), 'the demo page at an address of this computer', own.held.stdout + own.held.stderr, true);
    await outside.tailscaleRuns(false);
    const early = await stop();
    claim('says-that-it-could-not-stop', early.status !== 0 && !/^Stopped/m.test(early.stdout), 'an answer that the address is not closed yet', said(early));
    await outside.tailscaleRuns(true);
    let late; await until(async () => (late = await stop()).status === 0, 40);
    claim('stops-when-tailscale-is-back', late.status === 0 && outside.publicOnTailscale() === null, 'Stopped, and no rule left', [said(late), outside.rules]);
    own.held.child.kill('SIGKILL'); demo.child.kill();
  },

  // The first thing that a developer tries: the example, in a real terminal (`script` gives it one), read and answered by hand.
  async 'example-in-a-terminal'() {
    const play = async (asked, answer) => {
      const child = spawn('script', ['-qfec', `${process.execPath} forward-start.mjs`, '/dev/null'], { cwd: installed, env: run.env, stdio: ['pipe', 'pipe', 'pipe'] }), out = { text: '', child };
      child.stdout.setEncoding('utf8').on('data', text => { out.text += text; });
      out.ended = new Promise(resolve => child.once('close', resolve));
      out.asked = await until(() => out.text.includes(asked), 30);
      if (out.asked) child.stdin.write(answer);
      return out;
    };
    const end = async out => { const timer = setTimeout(() => out.child.kill('SIGKILL'), 30_000); await out.ended; clearTimeout(timer); fs.appendFileSync(path.join(evidence, 'terminal.txt'), `${out.text}\n`); };
    const yes = await play('[y/N]', 'y\n');
    claim('asks-first', yes.asked && /can read/.test(yes.text), 'the question, with who can read the traffic', yes.text, true);
    const url = await until(() => /Verified address: (https:\S+)/.exec(yes.text)?.[1], 40);
    claim('shows-the-address', !!url && (await outside.visit(url)).startsWith('200 Hello from the local app.'), 'an address that opens the example', yes.text, true);
    yes.child.stdin.write('\x03');
    await end(yes);
    claim('ctrl-c-closes-it', /Cleanup: confirmed/.test(yes.text) && !(await outside.visit(url)).startsWith('200'), 'Cleanup: confirmed, and a closed address', yes.text);
    const before = outside.sshCalls().length, no = await play('[y/N]', 'n\n');
    await end(no);
    claim('a-no-opens-nothing', no.asked && !/Verified address/.test(no.text) && outside.sshCalls().length === before, 'an end without an address', no.text);
  },

  // No, then yes; stop in the middle of the start; an app that restarts again and again. Never more open than the person said yes to.
  async 'change-of-mind'() {
    const way = 'localhost-run:session', open = () => outside.tunnels().length;
    let app = await App.open('notes');
    await app.start({ way });
    const first = await app.step('approve');
    await app.answer(first, { approve: false });
    claim('no-means-no', await until(() => app.now.status === 'off') && open() === 0 && app.now.address === null, 'off, and nothing opened', brief(app));
    await app.start({ way });
    const second = await app.next(first), late = await app.answer(first, { approve: true });
    claim('an-old-question-cannot-be-answered', !!second && !!late.error && open() === 0 && app.now.status === 'needs-you', 'a new question, and a refusal of the answer to the old one', [late, brief(app)], true);
    // Stop right after the yes, before the address is there.
    app.answer(second, { approve: true });
    await until(() => open() > 0, 15);
    await app.ask('stop');
    claim('stop-in-the-middle', app.now.status === 'off' && app.now.address === null && await until(() => open() === 0, 5), 'off, with no connection to the relay left', [brief(app), open()]);
    await sleep(3000);
    claim('stays-off', app.now.status === 'off' && open() === 0, 'still off', [brief(app), open()]);
    const url = await app.turnedOn({ way });
    claim('on-after-all', !!url && (await outside.visit(url)).startsWith('200 notes'), 'an address', brief(app), true);
    // The app restarts three times without closing anything.
    for (let n = 0; n < 3; n++) {
      const { port } = app;
      await app.die();
      app = await App.open('notes', port);
      await app.start({ way });
      await sleep(n * 1500);
    }
    const last = await app.on(60);
    claim('restarts-leave-one-address', !!last && (await outside.visit(last)).startsWith('200 notes') && !app.seen.some(one => one.step) && await until(() => open() === 1, 45), 'one open address, without a new question', [brief(app), outside.tunnels()]);
    await app.ask('stop');
    claim('stop-after-restarts', app.now.status === 'off' && open() === 0 && !(await outside.visit(last)).startsWith('200'), 'nothing open', [brief(app), outside.tunnels()]);
    // Without a new yes the app may come back later, but the command line still shows the truth.
    const status = await run.gozar('status');
    claim('list-says-the-same', status.status === 0 && !status.stdout.includes(last), 'no open address in the list', status.stdout + status.stderr);
  },

  // The name server that everybody uses has a bad day. The address doesn't open, and Gozar says why, the same way each time.
  async 'says-why-not'() {
    const answer = (data, status = 0) => (response, { name, type }) => response.end(JSON.stringify({ Status: status, TC: false, Question: [{ name, type }], Answer: data }));
    const day = {
      leadsHome: (response, { name, type }) => answer([{ name, type, TTL: 60, data: type === 1 ? '192.168.1.1' : 'fd00::1' }])(response, { name, type }), refuses: answer(undefined, 5), knowsNothing: answer(undefined, 3),
      hotelPage: response => response.end('<html>Welcome to the hotel</html>'), hangsUp: response => response.destroy(), silent: () => {},
    };
    const query = run.file('query.json', { schemaVersion: 1, owner: 'demo', home: run.env.GOZAR_HOME, target: '127.0.0.1:18765', usage: { kind: 'session', lifetimeMs: 900_000 },
      requirements: { reach: 'internet', transport: 'https', payloadAccess: 'allow-provider', address: 'any', setup: 'none', protocols: [] } });
    const demo = run.start('demo-server', '--port', '18765');
    await until(() => /18765/.test(demo.stdout));
    // A slow server is asked a second time; `later` is what it says to the first question, after it answered the second one.
    const why = async (now, later) => {
      const asked = {};
      outside.nameTrouble = (response, question) => {
        const nth = asked[question.type] = (asked[question.type] ?? 0) + 1;
        if (later && nth === 1) setTimeout(() => day[later](response, question), 1500); else day[now](response, question);
        return true;
      };
      const choice = (await run.gozar('catalog', '--query-file', query, '--json')).json.candidates.find(one => one.eligible);
      const out = await run.gozar('expose', '--query-file', query, '--json', '--approval-file', run.file('approval.json', { kind: 'route', candidateToken: choice.candidateToken, consentFactsDigest: choice.consentFactsDigest, disclosureRevision: choice.disclosure.revision }));
      outside.nameTrouble = null;
      return { status: out.status, published: out.json?.route?.published ?? out.json?.published ?? null, open: outside.tunnels().length, reason: out.json?.route?.verification?.failure?.reason };
    };
    const alone = {}, twice = [];
    for (const kind of Object.keys(day)) alone[kind] = await why(kind);
    const reasons = Object.values(alone).map(one => one.reason);
    claim('each-trouble-has-its-own-reason', reasons.every(Boolean) && new Set(reasons).size === reasons.length, 'six different reasons', alone);
    // From most to least useful to the person: where the name leads, what the name server says about it, and only then how it failed.
    for (const [more, less] of [['leadsHome', 'refuses'], ['leadsHome', 'hangsUp'], ['refuses', 'hotelPage'], ['refuses', 'hangsUp']]) for (const pair of [[more, less], [less, more]]) twice.push({ pair, wanted: alone[more].reason, ...await why(...pair) });
    claim('the-same-reason-whichever-came-first', twice.every(one => one.reason === one.wanted), 'the more useful of the two reasons, in both orders', twice.filter(one => one.reason !== one.wanted));
    claim('nothing-stays-open', [...Object.values(alone), ...twice].every(one => one.status !== 0 && one.published === null && one.open === 0), 'a failure, no address and no connection to the relay', [alone, twice]);
    demo.child.kill();
  },

  // The person starts the app a second time by mistake, and saves the addresses of several services at the same moment.
  async 'several-at-once'() {
    const one = await App.open('notes'), two = await App.open('notes'), other = await App.open('photos'), way = 'localhost-run:session';
    const [url, second] = await Promise.all([one.turnedOn({ way }), other.turnedOn({ way })]);
    claim('two-apps-two-addresses', !!url && !!second && url !== second && (await outside.visit(url)).startsWith('200 notes') && (await outside.visit(second)).startsWith('200 photos'), 'an address for each app', [url, second], true);
    await two.start({ way });
    const refused = await until(() => two.now.error, 20);
    claim('second-copy-is-told', refused?.code === 'busy' && two.now.address === null && !two.now.step, 'the word busy, and no question', brief(two));
    await two.quit();
    claim('second-copy-harms-nothing', one.now.status === 'on' && (await outside.visit(url)).startsWith('200 notes') && outside.tunnels().filter(tunnel => tunnel.open).length === 2, 'the first copy still at its address, and nothing opened for the second', [brief(one), outside.tunnels()]);
    await one.ask('stop');
    claim('stop-is-for-one-app', !(await outside.visit(url)).startsWith('200') && (await outside.visit(second)).startsWith('200 photos') && other.now.status === 'on', 'one address closed and the other still open', brief(other));
    await one.quit(); await other.ask('stop'); await other.quit();

    const names = Array.from({ length: 12 }, (_, n) => `https://service${n}.example`);
    const saved = await Promise.all(names.map((name, n) => run.gozar('service', 'add', '--origin', name, '--target', `127.0.0.1:${9200 + n}`, '--json')));
    const list = (await run.gozar('service', 'status', '--json')).json?.routes ?? [];
    claim('saves-every-service', saved.every(out => out.json?.route) && names.every((name, n) => list.some(one => one.origin === name && one.target === `127.0.0.1:${9200 + n}`)), 'all twelve in the list, each with its own port', [saved.filter(out => !out.json?.route).map(out => out.stdout + out.stderr), list.map(one => one.origin)]);
  },

  // Tailscale is there, but the network doesn't allow public addresses yet, and the usual port is taken by the person's own page.
  async 'tailscale-not-ready'() {
    const theirs = { TCP: { 443: { HTTPS: true } }, Web: { [`${NODE}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9100' } } } } };
    await outside.tailscale({ config: structuredClone(theirs), funnel: false });
    const app = await App.open('photos');
    await app.start({ needs: { addressMayChange: false }, appName: 'Photos', way: 'tailscale-funnel:durable' });
    const account = await app.step('choice');
    claim('asks-whether-this-is-you', account?.options[0].label.includes('ada@invented.example'), 'the account that is signed in', account ?? brief(app), true);
    await app.answer(account, { choice: account.options[0].value });
    const allow = await app.next(account);
    claim('says-what-to-allow', allow?.kind === 'open' && /public addresses/.test(allow.words.title) && allow.link?.startsWith('https://login.tailscale.com/admin/'), 'what to change at Tailscale, with the page for it', allow ?? brief(app), true);
    outside.funnelAllowed = true;
    const step = await app.next(allow);
    claim('goes-on-by-itself', step?.kind === 'approve' && step.words.body.includes('Photos') && !outside.rules.AllowFunnel, 'the question for the address, and no rule yet', step ?? brief(app), true);
    await app.answer(step, { approve: true });
    const url = await app.on();
    claim('takes-the-next-free-port', url === `https://${NODE}:8443` && (await outside.visit(`${url}/album`)).startsWith('200 photos GET /album'), 'an address with the next port, open to others', brief(app), true);
    claim('your-own-page-stays-private', JSON.stringify([outside.rules.TCP['443'], outside.rules.Web[`${NODE}:443`]]) === JSON.stringify([theirs.TCP['443'], theirs.Web[`${NODE}:443`]]) && !outside.rules.AllowFunnel[`${NODE}:443`], 'the rule for the usual port as it was, and not public', outside.rules);
    await app.ask('stop');
    claim('stop-takes-only-its-own-rule', JSON.stringify(outside.rules.Web) === JSON.stringify(theirs.Web) && !(await outside.visit(url)).startsWith('200'), "only the person's own rule left", outside.rules);
  },

  // Only the person's own devices, over their Tailscale network. Tailscale isn't running when they stop it.
  async 'your-devices-only'() {
    await outside.tailscale();
    const app = await App.open('photos'), needs = { reach: 'tailnet' }, ways = (await app.ask('plan', { needs })).result ?? [];
    claim('only-private-ways', ways.length > 0 && ways.every(way => way.id.startsWith('tailscale-private:')), 'no public way', ways.map(way => way.id));
    await app.start({ needs, appName: 'Photos' });
    const step = await app.step('approve');
    claim('asks-first', step?.words.body.includes('Photos') && /your Tailscale network/.test(step.words.body) && step.disclosures.readers.provider === false && !Object.keys(outside.rules).length, 'a question that says who can open it, and no rule', step ?? brief(app), true);
    await app.answer(step, { approve: true });
    const url = await app.on();
    claim('gives-an-address', !!url && app.now.address.reach === 'tailnet', 'an address on the Tailscale network', brief(app), true);
    const near = await outside.visitFromDevice(`${url}/album`), far = await outside.visit(`${url}/album`);
    claim('only-your-devices-open-it', near.startsWith('200 photos GET /album') && !far.startsWith('200') && !Object.values(outside.rules.AllowFunnel ?? {}).some(Boolean), "the app's reply for a device, and nothing for the internet", [near, far, outside.rules]);
    await app.ask('release');
    await app.quit();
    const stop = /gozar (stop --route \S+)/.exec((await run.gozar('status')).stdout)?.[1].split(' ') ?? ['stop'];
    await outside.tailscaleRuns(false);
    const early = await run.gozar(...stop);
    claim('says-that-it-could-not-stop', early.status !== 0 && !/^Stopped/m.test(early.stdout), 'an answer that the address is not closed yet', early.stdout + early.stderr);
    await outside.tailscaleRuns(true);
    const late = await run.gozar(...stop);
    claim('stops-when-tailscale-is-back', late.status === 0 && !Object.keys(outside.rules.Web ?? {}).length, 'no rule left', [late.stdout + late.stderr, outside.rules]);
  },

  // The person runs their own web address and tells the app what it is.
  async 'address-of-your-own'() {
    const way = 'own-address:durable', extra = { way, appName: 'Photos' };
    const typed = async (address, name) => {
      const app = await App.open(name, null, { GOZAR_HOME: path.join(run.home, `state-${name}`) });
      app.accepted = [];
      await app.start(extra);
      const step = await app.step('value');
      app.reply = await app.answer(step, { value: address });
      return app;
    };
    // Each of these leads to this computer or its own network only, however it is written. Behind each one the app itself answers, with a
    // certificate that fits, so that nothing but Gozar's own look at the address can refuse it.
    const local = ['localhost', 'localhost.', '127.0.0.1', '127.1', '[::1]', '[::ffff:127.0.0.1]', '192.168.7.20', '0.0.0.0', '[::]', '[::127.0.0.1]', '[64:ff9b::127.0.0.1]', '[fd00::20]', '[fe80::20]'];
    const tried = await Promise.all(local.map(async (host, n) => {
      const address = `https://${host}:${9001 + n}`, asked = [];
      let app;
      outside.answer(`${new URL(address).hostname.replace(/^\[|\]$/g, '')}:${9001 + n}`, await run.listen(https.createServer(outside.tls, (request, response) => { asked.push(request.url); outside.forward(app.port, request, response); })));
      app = await typed(address, `try${n}`);
      // Somebody who says yes to everything still doesn't get an address that nobody else can open.
      const step = app.reply.error ? null : await until(() => app.now.error || (app.now.step?.kind === 'approve' && app.now.step), 20);
      if (step?.id) { await app.answer(step, { approve: true }); await until(() => app.now.error || app.now.status === 'on', 30); }
      return { address, reply: app.reply.error, error: app.now.error, on: app.seen.some(one => one.status === 'on'), asked: asked.length, now: brief(app) };
    }));
    fs.writeFileSync(path.join(evidence, 'tried.json'), JSON.stringify(tried, null, 1));
    // Refused because of where it leads, not for another reason: before the question, or for a rarer form after it.
    const refused = one => !one.on && (one.error?.unmet?.[0]?.missing.includes('public-internet-https') || /does not give the internet reach/.test(one.error?.message));
    const plain = await typed('http://photos.example', 'plain');
    claim('an-address-of-this-computer-is-refused', tried.every(refused) && plain.reply.error?.code === 'invalid_input', 'each one refused because others cannot open it, and one without HTTPS too', [...tried.filter(one => !refused(one)), plain.reply]);

    let behind;
    outside.ownAddress('photos.example', () => behind);
    const app = await typed('https://photos.example', 'photos'), other = await App.open('letters'), step = await app.next({ id: null });
    behind = app.port;
    claim('asks-first', step?.kind === 'approve' && /own address/.test(step.words.title) && step.words.body.includes('Photos'), 'a question that names the app', step ?? brief(app), true);
    await app.answer(step, { approve: true });
    claim('turns-on-at-your-address', await app.on() === 'https://photos.example' && (await outside.visit('https://photos.example/album')).startsWith('200 photos GET /album'), 'https://photos.example', brief(app), true);
    behind = other.port;
    claim('notices-that-it-leads-elsewhere', await until(() => app.now.status !== 'on', 60), 'no longer on, because another app answers there', brief(app));
    behind = app.port;
    claim('on-again-when-it-leads-back', await app.on(90) === 'https://photos.example', 'on again without a question', brief(app));
    await app.ask('stop');
    claim('stop-leaves-your-server-alone', app.now.address === null && (await outside.visit('https://photos.example/')).startsWith('200 photos'), 'off in the app, and your own server as before', brief(app));
  },
};

try { await journeys[wanted](); } catch (error) { if (!(error instanceof Stopped)) { failed = true; console.log(`FAIL ${wanted}: ${error.stack}`); } }
fs.writeFileSync(path.join(evidence, 'connections.txt'), [...new Set(outside.connections())].join('\n'));
fs.writeFileSync(path.join(evidence, 'relay-calls.txt'), outside.sshCalls().join('\n'));
process.exit(failed ? 1 : 0);
