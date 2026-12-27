#!/usr/bin/env node
// Drives the installed gozar command and package the way a person does. Nothing leaves this computer and no account is used: the journeys
// that need the outside world run in a closed space with stand-ins (outside-journeys.mjs).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
class Failed extends Error {}
// Its FAIL line is already printed.
class Told extends Failed {}
class Blocked extends Error {}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function claim(name, passed, expected, seen) {
  console.log(passed ? `PASS ${name}` : `FAIL ${name}: expected ${expected}; saw ${String(seen).slice(0, 600)}`);
  if (!passed) throw new Told(name);
}

// One fresh installation of the package, used by every journey of this run.
function install(folder) {
  // npm works with a home, settings and cache of this run, not with the person's own.
  const home = path.join(folder, 'npm-home');
  fs.mkdirSync(home);
  const env = { HOME: home, npm_config_cache: path.join(home, 'cache'), npm_config_offline: 'true', npm_config_update_notifier: 'false', PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: home, LANG: 'C.UTF-8' };
  const quiet = (command, args, cwd) => {
    const out = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 180_000 });
    if (out.status !== 0) throw new Blocked(`${command} ${args.join(' ')} failed: ${out.error?.message ?? out.stderr.slice(-600)}`);
    return out.stdout;
  };
  let file = process.env.GOZAR_PACKAGE && path.resolve(process.env.GOZAR_PACKAGE);
  if (!file) {
    if (!fs.existsSync(path.join(ROOT, 'packages/gozar-core/generated/gozar_core_bg.wasm'))) throw new Blocked('the WebAssembly core is not built; run bash scripts/build-wasm.sh first');
    quiet('npm', ['pack', '--pack-destination', folder], ROOT);
    file = path.join(folder, fs.readdirSync(folder).find(name => name.endsWith('.tgz')));
  }
  fs.writeFileSync(path.join(folder, 'package.json'), '{"private":true,"type":"module"}');
  quiet('npm', ['install', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund', file], folder);
  fs.copyFileSync(path.join(ROOT, 'examples/forward-start.mjs'), path.join(folder, 'forward-start.mjs'));
  return folder;
}

class Run {
  constructor(installed, home, evidence) {
    Object.assign(this, { installed, home, evidence, n: 0, closers: [] });
    this.cli = path.join(installed, 'node_modules/@tnunamak/gozar/bin/gozar.mjs');
    // Nothing of the person's own settings, routes or accounts is in this environment.
    this.env = { HOME: home, GOZAR_HOME: path.join(home, 'state'), PATH: '/usr/bin:/bin', TMPDIR: home, LANG: 'C.UTF-8' };
  }
  file(name, value, mode = 0o600) {
    const file = path.join(this.home, name);
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, JSON.stringify(value), { mode });
    fs.chmodSync(file, mode);
    return file;
  }
  start(args) {
    const child = spawn(process.execPath, [this.cli, ...args], { cwd: this.home, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = { child, stdout: '', stderr: '' }, number = String(++this.n).padStart(2, '0');
    child.stdout.on('data', data => { out.stdout += data; });
    child.stderr.on('data', data => { out.stderr += data; });
    out.ended = new Promise(resolve => child.once('close', (code, signal) => {
      out.code = code;
      // A candidate token is a one-time secret; it stays out of the evidence.
      const clean = `gozar ${args.join(' ')}\nexit=${code ?? signal}\nstdout:\n${out.stdout}\nstderr:\n${out.stderr}`.replace(/("candidateToken":)"[^"]*"/g, '$1"(left out)"');
      fs.writeFileSync(path.join(this.evidence, `${number}.txt`), clean);
      resolve(out);
    }));
    return out;
  }
  async call(...args) {
    const out = this.start(args);
    out.child.stdin.end();
    const timer = setTimeout(() => out.child.kill('SIGKILL'), 40_000);
    await out.ended;
    clearTimeout(timer);
    try { out.json = JSON.parse(out.stdout); } catch { out.json = null; }
    return out;
  }
  async listen(server) {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    this.closers.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return server.address().port;
  }
  // The person's own app. Its reply names itself, the path and what was sent.
  async app(name, before = () => false) {
    const port = await this.listen(http.createServer(async (request, response) => {
      if (before(request, response)) return;
      let body = '';
      for await (const chunk of request) body += chunk;
      response.end(`${name} ${request.method} ${request.url} ${body}`);
    }));
    return { port, answers: async () => await ask(`http://127.0.0.1:${port}/own`) === `${name} GET /own ` };
  }
  // Processes that name this run's own folder. They are only looked at, never stopped.
  async running() {
    let left;
    for (let wait = 0; wait < 60; wait++) {
      left = spawnSync('ps', ['-Ao', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n').filter(line => line.includes(this.home) && !line.includes('verify.mjs'));
      if (!left.length) break;
      await sleep(500);
    }
    return left;
  }
  async end() { for (const close of this.closers.reverse()) await close(); return this.running(); }
}

// The text of a good reply. An error page is not an answer, whatever it says.
const ask = async (url, options = {}) => {
  try {
    const reply = await fetch(url, { ...options, headers: { connection: 'close' }, signal: AbortSignal.timeout(5000) }), text = await reply.text();
    return reply.status === 200 ? text : { failed: `HTTP ${reply.status}`, text };
  }
  catch (error) { return { failed: error.cause?.code ?? error.name }; }
};
const closed = reply => reply?.failed === 'ECONNREFUSED';

// Gozar accepts trusted extra providers (--registry-file). This one, from the package's own testing export, opens a real address on
// this computer only. All of Gozar runs for real around it: the choice, the approval, the check of the address, the stop.
async function route(run, app) {
  const { fakeRegistry } = await import(pathToFileURL(path.join(run.installed, 'node_modules/@tnunamak/gozar/packages/gozar-node/testing.mjs')));
  const registry = await fakeRegistry({ id: 'this-computer', label: 'This computer only', kinds: ['attached'], reach: 'this-device', transport: 'http', dir: path.join(run.home, 'registry') });
  const flags = ['--registry-file', run.file('registry.json', registry.manifest), '--registry-root', registry.root, '--json'];
  const query = run.file('query.json', { schemaVersion: 1, owner: 'verify-gozar', home: run.env.GOZAR_HOME, target: `127.0.0.1:${app.port}`, usage: { kind: 'attached' },
    requirements: { reach: 'this-device', transport: 'any', payloadAccess: 'allow-provider', address: 'any', setup: 'none', protocols: [] } });
  const listed = async () => {
    const out = await run.call('routes', '--home', run.env.GOZAR_HOME, ...flags);
    if (out.code !== 0) throw new Failed(`gozar routes exited ${out.code}: ${out.stderr}${out.stdout}`);
    return out.json.routes;
  };
  const choose = async () => {
    const catalog = await run.call('catalog', '--query-file', query, ...flags), [choice] = catalog.json?.candidates ?? [];
    return { catalog, choice, approval: choice && { kind: 'route', candidateToken: choice.candidateToken, consentFactsDigest: choice.consentFactsDigest, disclosureRevision: choice.disclosure?.revision } };
  };
  const open = approvalFile => run.call('expose', '--query-file', query, '--approval-file', approvalFile, ...flags);
  // An attached route lives as long as the command that opened it.
  const hold = async approvalFile => {
    const out = run.start(['expose', '--query-file', query, '--approval-file', approvalFile, ...flags]);
    // It is stopped here if the journey ends before the route does.
    run.closers.push(async () => { out.child.stdin.end(); await Promise.race([out.ended, sleep(10_000)]); out.child.kill('SIGKILL'); await out.ended; });
    for (let wait = 0; wait < 300 && out.code === undefined && !out.stdout.includes('\n'); wait++) await sleep(100);
    try { out.view = JSON.parse(out.stdout); } catch { out.view = null; }
    if (out.view?.handle) out.handle = run.file('handle.json', out.view.handle);
    return out;
  };
  // The provider notes each address that it opens. An address that was opened and closed again is seen here too.
  const opened = () => { try { return fs.readFileSync(path.join(registry.root, 'providers/this-computer/events.jsonl'), 'utf8').split('\n').filter(line => line.includes('"start"')).length; } catch (error) { if (error.code === 'ENOENT') return 0; throw error; } };
  return { flags, listed, choose, open, hold, opened };
}

const journeys = {
  async 'share-and-stop'(run) {
    const app = await run.app('my-app'), way = await route(run, app), name = 'share-and-stop';
    const { catalog, choice, approval } = await way.choose();
    claim(`${name}/shows-the-choice`, catalog.code === 0 && choice?.eligible && choice.display.label === 'This computer only' && !!choice.disclosure.text && choice.consent.scope.query.target === `127.0.0.1:${app.port}` && way.opened() === 0 && (await way.listed()).length === 0,
      "one possible route to the person's app with its disclosure, and none opened", `exit ${catalog.code}, ${catalog.stdout || catalog.stderr}`);
    const invented = await way.open(run.file('invented.json', { ...approval, candidateToken: randomBytes(32).toString('hex') }));
    claim(`${name}/needs-your-approval`, invented.code === 3 && way.opened() === 0 && (await way.listed()).length === 0, 'exit 3 and no address opened', `exit ${invented.code}, ${way.opened()} opened, ${invented.stdout}`);
    const readable = await way.open(run.file('readable.json', approval, 0o644));
    claim(`${name}/keeps-the-approval-private`, readable.code === 1 && /mode 0600/.test(readable.stdout + readable.stderr) && way.opened() === 0 && (await way.listed()).length === 0, 'a refusal of an approval file that others can read', `exit ${readable.code}, ${way.opened()} opened, ${readable.stdout}`);

    const file = run.file('approval.json', approval), held = await way.hold(file), address = held.view?.published;
    claim(`${name}/gives-an-address`, !!address && held.view.verification.status === 'verified' && way.opened() === 1 && new URL(address).port !== String(app.port), 'a checked address of its own, opened once', held.stdout || held.stderr);
    const reply = await ask(`${address}/notes?a=1`, { method: 'POST', body: 'hello' });
    claim(`${name}/reaches-the-app`, reply === 'my-app POST /notes?a=1 hello', "the app's own reply", JSON.stringify(reply));
    const routes = await way.listed();
    claim(`${name}/lists-it`, routes.length === 1 && routes[0].published === address, address, JSON.stringify(routes.map(item => item.published)));
    const stop = await run.call('close', '--handle-file', held.handle, ...way.flags), after = await ask(address);
    claim(`${name}/stops`, stop.code === 0 && stop.json.cleanup.state === 'confirmed' && closed(after), 'confirmed cleanup and a closed address', `exit ${stop.code}, ${stop.json?.cleanup?.state}, ${JSON.stringify(after)}`);
    await Promise.race([held.ended, sleep(15_000)]);
    claim(`${name}/gives-the-prompt-back`, held.code === 0, 'the command that opened the address ends with 0', held.code === undefined ? 'it still runs' : `exit ${held.code}, ${held.stderr}`);
    claim(`${name}/leaves-the-app-alone`, await app.answers(), 'the app still answers at its own port', 'no answer');
    const again = await run.call('close', '--handle-file', held.handle, ...way.flags);
    claim(`${name}/stop-twice`, again.code === 0 && again.json.cleanup.state === 'confirmed', 'the same answer', `exit ${again.code}, ${again.stdout}`);
    const reused = await way.open(file);
    claim(`${name}/approval-counts-once`, reused.code === 3 && way.opened() === 1 && closed(await ask(address)), 'exit 3 for a used approval, and no second address', `exit ${reused.code}, ${way.opened()} opened, ${reused.stdout}`);
  },

  async 'owner-gone'(run) {
    const app = await run.app('my-app'), way = await route(run, app), name = 'owner-gone';
    const { approval } = await way.choose(), held = await way.hold(run.file('approval.json', approval)), address = held.view?.published;
    claim(`${name}/open`, await ask(`${address}/`) === 'my-app GET / ', 'the app at an open address', held.stdout || held.stderr);
    const killed = Date.now();
    held.child.kill('SIGKILL');
    let reply;
    do { await sleep(500); reply = await ask(address); } while (!closed(reply) && Date.now() - killed < 40_000);
    claim(`${name}/address-closes`, closed(reply), 'a closed address within 40 seconds', `after ${Math.round((Date.now() - killed) / 1000)} s: ${JSON.stringify(reply)}`);
    const status = await run.call('route-status', '--handle-file', held.handle, ...way.flags);
    claim(`${name}/no-longer-offered`, status.code === 0 && status.json.published === null, 'no published address', `exit ${status.code}, ${status.json?.published}`);
    const stop = await run.call('close', '--handle-file', held.handle, ...way.flags);
    claim(`${name}/cleanup-can-be-finished`, stop.code === 0 && stop.json.cleanup.state === 'confirmed', 'confirmed cleanup', `exit ${stop.code}, ${stop.stdout}`);
    const left = await run.running();
    claim(`${name}/nothing-keeps-running`, left.length === 0, 'no process of this route', left.join('\n'));
    claim(`${name}/leaves-the-app-alone`, await app.answers(), 'the app still answers at its own port', 'no answer');
  },

  async 'own-address'(run) {
    const name = 'own-address', { createServiceVerifier } = await import(pathToFileURL(path.join(run.installed, 'node_modules/@tnunamak/gozar/packages/gozar-node/service.mjs')));
    const mine = await run.app('mine', createServiceVerifier()), other = await run.app('other', createServiceVerifier());
    // The person's own HTTPS proxy, with a certificate that only this run trusts.
    const key = path.join(run.home, 'key.pem'), cert = path.join(run.home, 'cert.pem');
    const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { encoding: 'utf8' });
    if (made.status !== 0) throw new Blocked(`openssl could not make a test certificate: ${made.error?.message ?? made.stderr.slice(-300)}`);
    const ca = fs.readFileSync(cert);
    let behind = mine.port;
    const proxy = target => run.listen(https.createServer({ key: fs.readFileSync(key), cert: ca }, (request, response) => {
      const onward = http.request({ host: '127.0.0.1', port: target(), path: request.url, method: request.method, headers: request.headers, timeout: 5000 }, reply => { response.writeHead(reply.statusCode, reply.headers); reply.pipe(response); });
      onward.on('timeout', () => onward.destroy()).on('error', () => response.headersSent ? response.destroy() : response.writeHead(502).end());
      request.pipe(onward);
    }));
    const port = await proxy(() => behind), otherPort = await proxy(() => other.port);
    run.env.NODE_EXTRA_CA_CERTS = cert;
    const origin = `https://localhost:${port}`, second = `https://localhost:${otherPort}`;
    const visit = () => new Promise(resolve => https.get(`${origin}/page`, { ca, agent: false, timeout: 5000 }, async reply => { let text = ''; for await (const chunk of reply) text += chunk; resolve(`${reply.statusCode} ${text}`); }).on('timeout', function () { this.destroy(); }).on('error', error => resolve(error.code)));
    // The answer must be about this address and this app, not about another saved one.
    const status = async () => {
      const out = await run.call('service', 'status', '--origin', origin, '--json'), rows = out.json?.routes ?? [];
      return { out, code: out.code, state: rows.length === 1 && rows[0].origin === origin && rows[0].target === `127.0.0.1:${mine.port}` ? rows[0].verification.status : 'not this address' };
    };
    const beside = await run.call('service', 'add', '--origin', second, '--target', `127.0.0.1:${other.port}`, '--json');
    if (beside.code !== 0) throw new Failed(`the second address could not be saved: ${beside.stdout || beside.stderr}`);
    const added = await run.call('service', 'add', '--origin', origin, '--target', `127.0.0.1:${mine.port}`, '--json'), first = await status();
    claim(`${name}/checks-your-address`, added.code === 0 && first.code === 0 && first.state === 'verified', 'a verified address', `exit ${added.code}, ${first.out.stdout || added.stderr}`);
    behind = other.port;
    const wrong = await status();
    claim(`${name}/notices-another-service`, wrong.code === 1 && wrong.state === 'failed', 'a failed check: the address now leads to another service', wrong.out.stdout);
    behind = mine.port;
    const back = await status();
    claim(`${name}/notices-it-is-back`, back.code === 0 && back.state === 'verified', 'a verified address', back.out.stdout);
    const removed = await run.call('service', 'remove', '--origin', origin, '--json'), list = await run.call('service', 'status', '--json');
    claim(`${name}/forgets-it`, removed.code === 0 && list.code === 0 && list.json.routes.length === 1 && list.json.routes[0].origin === second, 'no record of this address, and the other one still saved', `exit ${removed.code}, ${list.stdout}`);
    const page = await visit();
    claim(`${name}/leaves-your-service-alone`, page === '200 mine GET /page ', 'the page is still served', page);
  },

  // A program that watches an address hears that it ended, from a stop in another terminal, and
  // the watch itself ends instead of waiting for ever.
  async 'watch-it-end'(run) {
    const app = await run.app('my-app'), way = await route(run, app), name = 'watch-it-end';
    const { approval } = await way.choose(), held = await way.hold(run.file('approval.json', approval)), address = held.view?.published;
    claim(`${name}/open`, await ask(`${address}/`) === 'my-app GET / ', 'the app at an open address', held.stdout || held.stderr);
    const watching = run.start(['watch', '--handle-file', held.handle, '--interval-ms', '250', ...way.flags]);
    run.closers.push(async () => { watching.child.kill('SIGKILL'); await watching.ended; });
    for (let wait = 0; wait < 100 && !watching.stdout.includes('\n'); wait++) await sleep(100);
    const first = watching.stdout.trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } })[0];
    claim(`${name}/says-it-is-open`, first?.route?.published === address, 'a first event naming the open address', watching.stdout || watching.stderr);
    const stop = await run.call('close', '--handle-file', held.handle, ...way.flags);
    await Promise.race([watching.ended, sleep(20_000)]);
    const events = watching.stdout.trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    const last = events.at(-1);
    claim(`${name}/hears-the-end`, stop.code === 0 && watching.code === 0 && last?.type === 'terminal' && last.route.published === null,
      'a terminal event with no address, and the watch ends with 0', `stop exit ${stop.code}, watch exit ${watching.code}, last ${JSON.stringify(last)}`);
    claim(`${name}/the-address-is-gone`, closed(await ask(address)), 'a closed address', JSON.stringify(await ask(address)));
    claim(`${name}/leaves-the-app-alone`, await app.answers(), 'the app still answers at its own port', 'no answer');
  },
};

// These need a relay, a name server, Tailscale or somebody on the internet. bwrap gives each a space of its own: no network, none of
// the person's files or programs of theirs that run, and outside.mjs answers for the world.
for (const name of ['temporary-address', 'address-in-trouble', 'lasting-address', 'tailscale-not-ready', 'says-why-not', 'change-of-mind', 'your-devices-only', 'address-of-your-own', 'several-at-once', 'from-the-terminal', 'example-in-a-terminal']) journeys[name] = async run => {
  const node = path.dirname(path.dirname(fs.realpathSync(process.execPath))), folder = path.dirname(fileURLToPath(import.meta.url));
  const links = ['bin', 'sbin', 'lib', 'lib64'].filter(one => fs.existsSync(`/${one}`)).flatMap(one => (fs.lstatSync(`/${one}`).isSymbolicLink() ? ['--symlink', fs.readlinkSync(`/${one}`), `/${one}`] : ['--ro-bind', `/${one}`, `/${one}`]));
  const child = spawn('bwrap', ['--die-with-parent', '--unshare-net', '--unshare-pid', '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc', ...links, '--dev', '/dev', '--proc', '/proc', '--perms', '0700', '--tmpfs', '/tmp', '--tmpfs', '/run',
    '--ro-bind', node, '/node', '--ro-bind', run.installed, '/app', '--ro-bind', folder, '/recipe', '--bind', run.evidence, '/evidence', '--chdir', '/tmp', '--clearenv',
    '/node/bin/node', '/recipe/outside-journeys.mjs', '/app', name, '/evidence'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', wrong = '';
  child.stdout.on('data', data => { out += data; });
  child.stderr.on('data', data => { wrong += data; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 240_000);
  const code = await new Promise(resolve => child.once('error', error => { wrong += error.message; resolve(null); }).once('close', resolve));
  clearTimeout(timer);
  process.stdout.write(out);
  if (!/^(PASS|FAIL) /m.test(out)) throw new Blocked(`bubblewrap (bwrap) could not start the closed space: ${wrong.slice(-400)}`);
  if (code !== 0 && !/^FAIL /m.test(out)) throw new Failed(`ended early: ${wrong.slice(-400)}`);
  if (code !== 0) throw new Told(name);
};

const args = process.argv.slice(2), at = args.indexOf('--evidence-dir'), wanted = args[0];
if (!wanted || wanted.startsWith('-') || (wanted !== 'all' && !journeys[wanted])) {
  console.error(`usage: verify.mjs all|${Object.keys(journeys).join('|')} [--evidence-dir DIR]`);
  process.exit(2);
}
fs.mkdirSync(path.resolve(at < 0 ? 'artifacts/verify-gozar' : args[at + 1]), { recursive: true });
const evidence = fs.mkdtempSync(path.join(path.resolve(at < 0 ? 'artifacts/verify-gozar' : args[at + 1]), 'run-'));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-gozar-'));
let result = 0, keep = false;
try {
  const folder = path.join(scratch, 'installed');
  fs.mkdirSync(folder);
  const installed = install(folder);
  // The journeys don't depend on each other: each has its own home, app and ports.
  await Promise.all(Object.keys(journeys).filter(name => wanted === 'all' || wanted === name).map(async name => {
    const home = path.join(scratch, name), proof = path.join(evidence, name);
    fs.mkdirSync(home, { mode: 0o700 });
    fs.mkdirSync(proof);
    const run = new Run(installed, home, proof);
    try { await journeys[name](run); } catch (error) {
      result = 1;
      if (!(error instanceof Told)) console.log(`${error instanceof Blocked ? 'BLOCKED' : 'FAIL'} ${name}: ${error.message}`);
    } finally {
      const left = await run.end();
      if (left.length) { result = 1; keep = true; console.log(`BLOCKED ${name}: these processes of the run are still there, so its folder stays: ${left.join('; ')}`); }
    }
  }));
} catch (error) {
  result = 1;
  console.log(`BLOCKED ${error.message}`);
} finally { if (!keep) fs.rmSync(scratch, { recursive: true, force: true }); }
console.log(`Evidence: ${path.relative(process.cwd(), evidence)}`);
process.exit(result);
