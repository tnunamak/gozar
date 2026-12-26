// What an app sees when it drives `forward.start` through every kind of setup step, for each bundled way.
//
// The app's whole surface here is the public managed route: start -> snapshot -> answer -> stop (and release for an app that
// exits). Nothing below reads a candidate token, a consent digest or an operation id. The providers are the shipped
// adapters; only their effects are faked (a world with a tailnet daemon, an ngrok-style SDK listener, an ssh relay, a
// cloudflared process and a Cloudflare account API). The fake world holds the independent ledger of what is live at each
// provider, so a test can tell "the route is off" from "the snapshot says off".
//
// A test marked `todo` fails at the head it was written against; its reason names the cause. Nothing was weakened to make a
// test pass: each todo asserts what docs/library-ux.md promises.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createServiceVerifier } from '@tnunamak/gozar/service';
import { createTestingGozar } from '@tnunamak/gozar/testing';
import { createForward } from '../../packages/gozar-node/forward.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const FAST = { attempts: 3, baseMs: 20, capMs: 100 };

// --- The fake world ------------------------------------------------------------------------------------------------

const hex = n => n.toString(16).padStart(32, '0');
const FIRST_MANAGEMENT_FIXTURE = 'synthetic-secret-1';
const tailnetNode = { BackendState: 'Running', Self: { DNSName: 'fixture.node.invalid.', ID: 'fixture-node',
  CapMap: { https: [], funnel: [], 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000': [] } },
  CurrentTailnet: { MagicDNSEnabled: true, MagicDNSSuffix: 'node.invalid' }, CertDomains: ['fixture.node.invalid'] };

/**
 * One scratch home, one app that mounts createServiceVerifier(), and one set of provider effects. `faults.proof502` makes
 * every public address answer 502, without claiming which layer caused the failure.
 */
async function world(t) {
  await mkdir(join(homedir(), '.tmp'), { recursive: true });
  const home = await mkdtemp(join(homedir(), '.tmp', 'gozar-journeys-'));
  const verifier = createServiceVerifier();
  const app = http.createServer((req, res) => { if (!verifier(req, res)) res.end('app'); });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const port = app.address().port;
  const w = { home, port, faults: { proof502: false, expireFirstManagement: false, noSsh: false }, reached: [], routes: [], processes: new Map(),
    tailnet: { config: {}, version: 1 }, ledger: new Map(), cloudflare: { tunnels: new Map(), dns: new Map(), config: new Map() }, serial: 0 };

  const cloudflare = ({ method, path: full, token, body }) => {
    const ok = (result, extra = {}) => ({ status: 200, body: { success: true, result, ...extra } });
    const missing = { status: 404, body: { success: false } };
    const [path, query] = full.split('?');
    const q = new URLSearchParams(query ?? '');
    const cf = w.cloudflare;
    if (path === '/user/tokens/verify') {
      // The old synthetic authorization stays expired while the person answers the new step.
      // The replacement is not seen here until the SDK has accepted that step.
      return ok({ status: w.faults.expireFirstManagement && token === FIRST_MANAGEMENT_FIXTURE ? 'expired' : 'active' });
    }
    if (method === 'GET' && path === '/zones') return ok([{ id: hex(1), name: 'example.test', account: { id: hex(2), name: 'Acme' } }], { result_info: { total_pages: 1 } });
    let g = /^\/zones\/(\w+)\/dns_records(?:\/(\w+))?$/.exec(path);
    if (g) {
      if (method === 'GET' && !g[2]) return ok([...cf.dns.values()].filter(record => record.name === q.get('name.exact')));
      if (method === 'POST') { const now = new Date().toISOString(); const record = { id: hex(100 + cf.dns.size), ...body, created_on: now, modified_on: now }; cf.dns.set(record.id, record); return ok(record); }
      if (method === 'GET') return cf.dns.has(g[2]) ? ok(cf.dns.get(g[2])) : missing;
      if (method === 'DELETE') { cf.dns.delete(g[2]); return ok({ id: g[2] }); }
    }
    g = /^\/accounts\/(\w+)\/cfd_tunnel(?:\/([\w-]+))?(\/configurations|\/token)?$/.exec(path);
    if (g) {
      const [, account, id, sub] = g;
      if (method === 'POST' && !id) {
        const tunnel = { id: `00000000-0000-4000-8000-${String(cf.tunnels.size + 1).padStart(12, '0')}`, account_tag: account, name: body.name,
          config_src: 'cloudflare', created_at: new Date().toISOString(), deleted_at: null };
        cf.tunnels.set(tunnel.id, tunnel); return ok(tunnel);
      }
      if (method === 'GET' && !id) return ok([...cf.tunnels.values()].filter(tunnel => tunnel.id === q.get('uuid') && !tunnel.deleted_at));
      if (method === 'GET' && id && !sub) return cf.tunnels.has(id) ? ok(cf.tunnels.get(id)) : missing;
      if (sub === '/configurations') { if (method === 'PUT') { cf.config.set(id, body); return ok(body); } return ok(cf.config.get(id) ?? { config: { ingress: [] } }); }
      if (sub === '/token') return ok('fixture-tunnel-run-token');
      if (method === 'DELETE') { cf.tunnels.delete(id); return ok({ id }); }
    }
    return missing;
  };

  /** Where a public https address (or a loopback http one) really leads, in this world; null when nothing serves it. */
  const proxyFor = url => {
    if (url.protocol === 'http:') return `http://${url.host}`;
    if (url.origin === 'https://own.example.test') return `http://127.0.0.1:${port}`;
    const resource = [...w.ledger.values()].find(item => item.url === url.origin);
    if (resource) return `http://${resource.target}`;
    return w.tailnet.config.Web?.[`${url.hostname}:${url.port || 443}`]?.Handlers?.['/']?.Proxy ?? null;
  };
  const fetchThrough = (url, headers = {}, method = 'GET') => {
    if (url.protocol === 'https:') w.reached.push(url.origin + url.pathname);
    const proxy = w.faults.proof502 && url.protocol === 'https:' ? null : proxyFor(url);
    if (!proxy) return { status: 502, headers: {}, chunks: [] };
    return new Promise((resolve, reject) => {
      const pending = http.request(proxy + url.pathname + url.search, { method, headers }, response => {
        const chunks = []; let last = Date.now();
        response.on('data', chunk => { const at = Date.now(); chunks.push({ data: Buffer.from(chunk).toString('base64'), delayMs: at - last }); last = at; });
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, chunks }));
      });
      pending.on('error', reject); pending.end();
    });
  };

  const effects = [
    { kind: 'recipe', operation: 'probe', handle: async ({ recipe }) => {
      const text = JSON.stringify(recipe);
      if (/ssh/.test(text) && !/tailscale/.test(text)) return w.faults.noSsh ? { stdout: '', stderr: 'ssh: command not found', exitCode: 127 } : { stdout: 'OpenSSH_9.6p1', stderr: '', exitCode: 0 };
      return { stdout: JSON.stringify(recipe.args?.[0] === 'serve' ? w.tailnet.config : tailnetNode), stderr: '', exitCode: 0 };
    } },
    { kind: 'local-api', operation: 'request', handle: async request => {
      if (request.path.includes('status?')) return { status: 200, headers: {}, body: JSON.stringify(tailnetNode) };
      if (request.method === 'GET') return { status: 200, headers: { etag: `"${w.tailnet.version}"` }, body: JSON.stringify(w.tailnet.config) };
      if (request.headers['If-Match'] !== `"${w.tailnet.version}"`) return { status: 412, headers: {}, body: '' };
      w.tailnet.config = structuredClone(request.body); w.tailnet.version++;
      return { status: 200, headers: {}, body: '' };
    } },
    { kind: 'process-runtime', operation: 'detect', handle: async () => ({ available: true }) },
    { kind: 'process-runtime', operation: 'open', handle: async input => { const handle = randomUUID(); w.ledger.set(handle, { url: new URL(input.origin).origin, target: input.target, by: 'process' }); return { handle }; } },
    { kind: 'process-runtime', operation: 'read', handle: async ({ handle }) => ({ present: w.ledger.has(handle) }) },
    { kind: 'process-runtime', operation: 'close', handle: async ({ handle }) => { w.ledger.delete(handle); return { closed: true }; } },
    { kind: 'sdk-listener', operation: 'detect', handle: async () => ({ available: true }) },
    { kind: 'sdk-listener', operation: 'open', handle: async ({ options }) => {
      const handle = `listener-${++w.serial}`, url = `https://${options.domain}`;
      w.ledger.set(handle, { url, target: options.addr, by: 'sdk' }); return { handle, url };
    } },
    { kind: 'sdk-listener', operation: 'read', handle: async ({ handle }) => w.ledger.has(handle) ? { present: true, url: w.ledger.get(handle).url } : { present: false } },
    { kind: 'sdk-listener', operation: 'close', handle: async ({ handle }) => { w.ledger.delete(handle); return { closed: true }; } },
    { kind: 'spawn', operation: 'run', handle: async input => {
      if (!input.longRunning) return w.faults.noSsh ? { stdout: '', stderr: 'ssh: command not found', exitCode: 127 } : { stdout: 'OpenSSH_9.6p1', stderr: '', exitCode: 0 };
      const joined = input.args.join(' '), tunnl = /tunnl/.test(joined);
      const target = input.args.find(arg => /^80:127\.0\.0\.1:\d+$/.test(arg))?.replace(/^80:/, '');
      const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      const handle = `ssh-${++w.serial}`, url = tunnl ? 'https://wild-fox-10bf6aa2.tunnl.gg' : 'https://abc123.lhr.life';
      w.processes.set(handle, child); w.ledger.set(handle, { url, target, by: 'ssh' });
      child.once('exit', () => w.ledger.delete(handle));
      const stdout = tunnl ? JSON.stringify({ event: 'tunnel', url, upgrade: 'https://tunnl.gg/pricing' }) + '\n' : `abc123.lhr.life tunneled with tls termination, ${url}\n`;
      return { handle, pid: child.pid, stdout, stderr: '', exitCode: null };
    } },
    { kind: 'spawn', operation: 'read', handle: async ({ handle }) => ({ present: w.processes.get(handle)?.exitCode === null && w.processes.get(handle)?.signalCode === null }) },
    { kind: 'spawn', operation: 'close', handle: async ({ handle }) => { w.processes.get(handle)?.kill(); w.ledger.delete(handle); return { closed: true }; } },
    { kind: 'cloudflare-api', operation: 'request', handle: async request => cloudflare(request) },
    { kind: 'network', operation: 'fetch', handle: async request => fetchThrough(new URL(request.url), request.headers, request.method) },
  ];

  const harness = await createTestingGozar({ effects, forwardHome: home, hostCapabilities: {}, identity: { instanceId: randomUUID(), bootId: randomUUID() } });
  t.after(async () => {
    for (const route of w.routes.splice(0)) await route.stop().catch(() => {});
    await harness.close().catch(() => {});
    for (const child of w.processes.values()) child.kill();
    await new Promise(resolve => { app.closeAllConnections?.(); app.close(resolve); });
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  /** A new app process: the same home, a fresh engine. Two of these at once are two processes of one app. */
  w.forward = (options = {}) => createForward(harness.gozar, { home, reconnect: FAST, pollMs: 50, ...options });
  w.api = harness.gozar;
  w.start = (forward, request = {}) => {
    const route = forward.start({ app: 'demo', port, policy: { accounts: 'allow-setup', lifetime: 'prefer-lasting' }, ...request });
    w.routes.push(route);
    return route;
  };
  /** What a request to a public address does in this world (the app answers through whatever serves that address). */
  w.through = async address => {
    const reply = await fetchThrough(new URL(address));
    return { status: reply.status, body: Buffer.concat(reply.chunks.map(chunk => Buffer.from(chunk.data, 'base64'))).toString() };
  };
  /** What is really live at the providers, whatever the snapshot says. */
  w.live = () => ({ listeners: [...w.ledger.values()].map(item => item.url), serveRules: Object.keys(w.tailnet.config.Web ?? {}),
    relays: [...w.processes.values()].filter(child => child.exitCode === null && child.signalCode === null).length });
  w.quiet = () => { const live = w.live(); return live.listeners.length === 0 && live.serveRules.length === 0 && live.relays === 0; };
  return w;
}

// --- What an app does with a managed route -------------------------------------------------------------------------

/** Resolves with the first snapshot (the current one counts) for which `ready` holds. Rejects with the last one on timeout. */
function untilSnapshot(route, ready, ms = 20_000) {
  return new Promise((resolve, reject) => {
    let off = () => {}, last = null;
    const timer = setTimeout(() => { off(); reject(new Error(`no matching snapshot in ${ms} ms; last: ${JSON.stringify(last)?.slice(0, 1500)}`)); }, ms);
    off = route.on('snapshot', snapshot => { last = snapshot; if (ready(snapshot)) { clearTimeout(timer); off(); resolve(snapshot); } });
  });
}
const settled = snapshot => snapshot.status === 'on' || snapshot.status === 'off' || snapshot.status === 'down' || snapshot.step !== null || snapshot.error !== null;

/** The answer a person would give a step: the same text for the same field in every journey. */
function answerTo(step, overrides = {}) {
  const base = { stepId: step.id, stepRevision: step.revision, generation: step.generation };
  const field = `${step.words.field ?? ''} ${step.words.title ?? ''} ${step.words.support ?? ''}`;
  switch (step.kind) {
    case 'secret': return { ...base, secret: overrides.secret ?? 'synthetic-secret-value' };
    case 'choice': return { ...base, choice: step.options[0].value };
    case 'value':
      if (step.format === 'https-origin') return { ...base, value: 'https://own.example.test' };
      if (/Unused hostname/.test(field)) return { ...base, value: 'app.example.test' };
      if (step.format === 'domain') return { ...base, value: 'demo.ngrok-free.dev' };
      if (/port/i.test(field)) return { ...base, value: '18080' };
      if (step.options?.length) return { ...base, value: step.options[0].value };
      return { ...base, value: '192.0.2.10' };
    default: return { ...base, approve: true };
  }
}

/**
 * Answers every step the way an app's UI would, in the order shown, until the route is on (or ends). Returns the steps seen, in
 * order, and every snapshot observed on the way (the snapshots an app would have rendered).
 */
async function drive(route, { answer = answerTo, max = 30 } = {}) {
  const steps = [], snapshots = [];
  route.on('snapshot', snapshot => snapshots.push(snapshot));
  for (let count = 0; count < max; count++) {
    const snapshot = await untilSnapshot(route, settled);
    if (!snapshot.step) return { final: snapshot, steps, snapshots };
    if (snapshot.step.kind === 'wait') { await sleep(100); continue; }
    steps.push({ id: snapshot.step.id, kind: snapshot.step.kind, title: snapshot.step.words.title, support: snapshot.step.words.support, reason: snapshot.step.reason });
    await route.answer(answer(snapshot.step));
  }
  assert.fail(`still asking after ${max} steps: ${JSON.stringify(steps.slice(-3))}`);
}

const on = snapshot => assert.equal(snapshot.status, 'on', `expected on; error ${JSON.stringify(snapshot.error)}, step ${JSON.stringify(snapshot.step?.words)}`);

// --- The bundled ways ----------------------------------------------------------------------------------------------
// One row per way that can be driven without a real account. `steps` is what the app is asked, in order, as kinds.

const REACH = { lan: { reach: 'lan', transport: 'http' }, tailnet: { reach: 'tailnet' } };
const ways = [
  { way: 'tailscale-funnel:durable', steps: ['approve'], origin: 'https://fixture.node.invalid', lasting: true },
  { way: 'tailscale-private:durable', needs: REACH.tailnet, steps: ['approve'], origin: 'https://fixture.node.invalid', lasting: true, reach: 'tailnet' },
  { way: 'ngrok-https-edge:attached', steps: ['secret', 'value', 'approve'], origin: 'https://demo.ngrok-free.dev' },
  { way: 'cloudflare-named:attached', steps: ['secret', 'choice', 'choice', 'value', 'value', 'approve', 'approve', 'approve', 'approve', 'approve'],
    origin: 'https://app.example.test' },
  { way: 'localhost-run:session', steps: ['approve'], origin: 'https://abc123.lhr.life', session: true },
  { way: 'tunnl-gg:session', steps: ['approve'], origin: 'https://wild-fox-10bf6aa2.tunnl.gg', session: true },
];

for (const row of ways) {
  test(`${row.way}: start, answer every step, on through the proof, off with nothing left behind`, async t => {
    const w = await world(t);
    const route = w.start(w.forward(), { way: row.way, ...(row.needs ? { needs: row.needs } : {}) });
    assert.equal(route.snapshot().intent, 'on');
    const { final, steps } = await drive(route);

    assert.deepEqual(steps.map(step => step.kind), row.steps, 'the person is asked these kinds of step, in this order');
    on(final);
    assert.equal(final.exposure, 'published');
    assert.equal(final.address.url, row.origin);
    assert.equal(final.address.reach, row.reach ?? 'internet');
    assert.equal(final.way.id, row.way);
    assert.equal(final.way.lifetime, row.session || row.way.endsWith(':attached') ? 'session' : 'lasting');
    assert.equal(final.step, null);
    assert.equal(final.error, null);
    assert.equal(final.cleanup.state, 'none');
    if (row.session) assert.match(final.address.expiresAt, /^\d{4}-\d\d-\d\dT/, 'a temporary address says when it ends');
    else assert.equal(final.address.expiresAt, null);

    // The address was proven by reaching it, not by trusting the provider: the proof fetched it, and the app answers there.
    assert.ok(w.reached.some(reached => reached.startsWith(`${row.origin}/`) && /gozar/.test(reached)), `the proof fetched the public address through its verifier path; fetched ${JSON.stringify(w.reached)}`);
    assert.deepEqual(await w.through(final.address.url + '/'), { status: 200, body: 'app' });
    assert.ok(!w.quiet(), 'the provider really has the route while it is on');

    const off = await route.stop();
    assert.equal(off.status, 'off');
    assert.equal(off.intent, 'off');
    assert.equal(off.exposure, 'none');
    assert.equal(off.address, null);
    assert.equal(off.cleanup.state, 'confirmed');
    assert.ok(w.quiet(), `the provider holds nothing after off: ${JSON.stringify(w.live())}`);
    assert.equal((await w.through(row.origin + '/')).status, 502, 'the address no longer reaches the app');
  });
}

test('every step an app is shown carries what it needs to render and answer it', async t => {
  const w = await world(t);
  const route = w.start(w.forward(), { way: 'cloudflare-named:attached' });
  const seen = [];
  for (;;) {
    const snapshot = await untilSnapshot(route, settled);
    if (!snapshot.step) { on(snapshot); break; }
    const { step } = snapshot;
    seen.push(step);
    assert.match(step.id, /^step_/);
    assert.equal(typeof step.revision, 'string');
    assert.equal(snapshot.status, 'needs-you');
    assert.equal(typeof step.words.title, 'string');
    if (step.kind === 'choice') assert.ok(step.options.every(option => option.value && option.label), 'a choice lists its accepted values');
    if (step.kind === 'secret') assert.ok(step.words.field, 'a secret names what it asks for');
    await route.answer(answerTo(step));
  }
  assert.ok(new Set(seen.map(step => step.id)).size === seen.length, 'every step has its own id');
  assert.ok(seen.every(step => step.generation === seen[0].generation), 'one run, one generation');
});

// --- A secret after a value ------------------------------------------------------------------------------------------

test('a secret step after a saved value is taken (an earlier step saved a value, a later one asks for a secret)', async t => {
  // Cloudflare saves the account and zone choices, then the person's API token expires: the same setup asks for a secret again.
  const w = await world(t);
  const route = w.start(w.forward(), { way: 'cloudflare-named:attached' });
  let secrets = 0, expired = false;
  const { final } = await drive(route, { answer: step => {
    if (step.kind === 'secret') secrets++;
    // The account and zone are saved. Authorization expires while the owner is choosing the hostname,
    // before that answer can be applied. The engine must re-read and show the new authorization offer.
    if (step.kind === 'value' && /Unused hostname/.test(step.words.support) && !expired) {
      expired = true;
      w.faults.expireFirstManagement = true;
    }
    return answerTo(step, { secret: secrets === 1 ? FIRST_MANAGEMENT_FIXTURE : `synthetic-secret-${secrets}` });
  } });
  assert.equal(expired, true, 'the existing authorization expired while the hostname was being chosen');
  assert.equal(secrets, 2, 'the app was asked for the token a second time, after values were saved');
  on(final);
  assert.equal(final.address.url, 'https://app.example.test');
});

test('a secret step is taken when an earlier run already saved a value for this provider', async t => {
  // The app saved the domain earlier (through the configuration calls); the only step forward shows is the secret.
  const w = await world(t);
  const catalog = await w.api.listProviders({ home: w.home, owner: 'forward:demo', refresh: true });
  const configuration = catalog.providers.find(provider => provider.providerId === 'ngrok-https-edge').configuration;
  const action = configuration.actions.find(item => item.id === 'reserved-domain');
  await w.api.runSetupAction({ home: w.home, owner: 'forward:demo', providerId: 'ngrok-https-edge', expectedConfigurationRevision: configuration.revision,
    actionId: action.id, value: 'demo.ngrok-free.dev', approval: { kind: 'setup', digest: action.digest, disclosureRevision: action.disclosure.revision, consentFactsDigest: action.consent.consentFactsDigest } });
  const route = w.start(w.forward(), { way: 'ngrok-https-edge:attached' });
  const { final, steps } = await drive(route);
  assert.deepEqual(steps.map(step => step.kind), ['secret', 'approve']);
  on(final);
  assert.equal(final.address.url, 'https://demo.ngrok-free.dev');
});

// --- A stale answer ---------------------------------------------------------------------------------------------------

/** A step shown, and a real change to the configuration it was shown under, made by another part of the app. */
async function secretShownThenConfigurationChanged(w) {
  const route = w.start(w.forward(), { way: 'ngrok-https-edge:attached' });
  const shown = (await untilSnapshot(route, settled)).step;
  assert.equal(shown.kind, 'secret');
  const providers = await w.api.listProviders({ home: w.home, owner: 'forward:demo', refresh: true });
  const configuration = providers.providers.find(provider => provider.providerId === 'ngrok-https-edge').configuration;
  const action = configuration.actions.find(item => item.id === 'reserved-domain');
  await w.api.runSetupAction({ home: w.home, owner: 'forward:demo', providerId: 'ngrok-https-edge', expectedConfigurationRevision: configuration.revision,
    actionId: action.id, value: 'other.ngrok-free.dev', approval: { kind: 'setup', digest: action.digest, disclosureRevision: action.disclosure.revision, consentFactsDigest: action.consent.consentFactsDigest } });
  return { route, shown };
}

test('an unchanged step can be answered after an unrelated configuration change', async t => {
  const w = await world(t);
  const { route, shown } = await secretShownThenConfigurationChanged(w);
  const accepted = await route.answer(answerTo(shown));
  assert.equal(accepted.step, null, 'the unchanged UI step accepts the answer');
  // Accepting an answer does not authorize a setup write under a stale configuration revision.
  const after = await untilSnapshot(route, snapshot => snapshot.error !== null);
  assert.equal(after.error?.code, 'configuration_stale');
  assert.notEqual(after.status, 'on');
});

test('a refused stale answer says which step is current (error.step), when the step itself changed', async t => {
  const w = await world(t);
  const route = w.start(w.forward(), { way: 'cloudflare-named:attached' });
  const first = (await untilSnapshot(route, settled)).step;
  assert.equal(first.kind, 'secret');
  await route.answer(answerTo(first));
  const second = (await untilSnapshot(route, snapshot => snapshot.step && snapshot.step.id !== first.id)).step;
  // The app still holds the first step on screen (a slow UI) and answers it again.
  await assert.rejects(route.answer(answerTo(first)), error => {
    assert.equal(error.code, 'step_changed');
    assert.equal(error.step?.id, second.id, 'the refusal carries the step to render now');
    assert.equal(error.step?.revision, second.revision);
    return true;
  });
  const { final } = await drive(route);
  on(final);
});

test('a step answered with the revision it was shown stays valid across a mere re-read of the provider', async t => {
  const w = await world(t);
  const forward = w.forward();
  const route = w.start(forward, { way: 'ngrok-https-edge:attached' });
  const shown = (await untilSnapshot(route, settled)).step;
  // Nothing changed: the app (or its other code) asks the providers again.
  await w.api.listProviders({ home: w.home, owner: 'forward:demo', refresh: true });
  await forward.plan({ app: 'demo', port: w.port, policy: { accounts: 'allow-setup' } });
  await sleep(150);
  const again = route.snapshot().step;
  assert.equal(again.id, shown.id);
  assert.equal(again.revision, shown.revision, 'a re-read that finds the same content keeps the revision');
  await route.answer(answerTo(shown));
  const { final } = await drive(route);
  on(final);
});

// --- Off, on, and a provider that does not serve --------------------------------------------------------------------

test('off, then on again: the second run needs no second approval, makes one new route and cleans it up too', async t => {
  const w = await world(t);
  const forward = w.forward();
  const first = w.start(forward, { way: 'tailscale-funnel:durable' });
  const one = await drive(first);
  on(one.final);
  const off = await first.stop();
  assert.equal(off.cleanup.state, 'confirmed');
  assert.ok(w.quiet());

  const second = w.start(w.forward(), { way: 'tailscale-funnel:durable' });
  const two = await drive(second);
  assert.deepEqual(two.steps, [], 'unchanged approved disclosure needs no second click');
  on(two.final);
  assert.equal(two.final.address.url, one.final.address.url);
  assert.equal(w.live().serveRules.length, 1, 'one rule, not two');
  assert.equal((await second.stop()).cleanup.state, 'confirmed');
  assert.ok(w.quiet());
});

test('off, then on again, for a way with saved setup: no setup step is asked again', async t => {
  const w = await world(t);
  const first = w.start(w.forward(), { way: 'ngrok-https-edge:attached' });
  const one = await drive(first);
  assert.deepEqual(one.steps.map(step => step.kind), ['secret', 'value', 'approve']);
  await first.stop();
  const second = w.start(w.forward(), { way: 'ngrok-https-edge:attached' });
  const two = await drive(second);
  assert.deepEqual(two.steps, [], 'the saved token, domain and approval are used');
  on(two.final);
  assert.equal(w.live().listeners.length, 1);
  await second.stop();
  assert.ok(w.quiet());
});

test('on after a first try that failed proof (the provider answered 502), then the provider recovers', async t => {
  const w = await world(t);
  w.faults.proof502 = true;
  const first = w.start(w.forward(), { way: 'tailscale-funnel:durable' });
  const failed = await drive(first);
  assert.notEqual(failed.final.status, 'on', 'an address that does not serve is never shown as on');
  assert.equal(failed.final.address, null);
  assert.ok(failed.final.error || failed.final.down, 'the app is told why');
  assert.equal(failed.final.exposure === 'published', false);
  await untilSnapshot(first, snapshot => snapshot.cleanup.state !== 'unconfirmed' && snapshot.exposure === 'none', 10_000);
  assert.ok(w.quiet(), 'a route that failed proof is not left at the provider');

  w.faults.proof502 = false;
  const second = w.start(w.forward(), { way: 'tailscale-funnel:durable' });
  const recovered = await drive(second);
  assert.deepEqual(recovered.steps, [], 'the approval given on the first try still stands');
  on(recovered.final);
  assert.deepEqual(await w.through(recovered.final.address.url + '/'), { status: 200, body: 'app' });
});

test('a route that is on and then stops serving goes down, then back on, without the app starting again', { todo: 'A public 502 alone does not establish which typed route status arrived first; this fixture cannot require a provider-attributed outage' }, async t => {
  const w = await world(t);
  const route = w.start(w.forward(), { way: 'tailscale-funnel:durable' });
  on((await drive(route)).final);
  w.faults.proof502 = true;
  const down = await untilSnapshot(route, snapshot => snapshot.status !== 'on', 15_000);
  assert.equal(down.address, null, 'a failing address is withdrawn at once');
  assert.equal(down.status, 'down');
  assert.equal(down.down.cause, 'provider');
  w.faults.proof502 = false;
  const back = await untilSnapshot(route, snapshot => snapshot.status === 'on', 20_000);
  assert.equal(back.address.url, 'https://fixture.node.invalid');
  assert.equal(back.down, null);
});

// --- The app process restarts -----------------------------------------------------------------------------------------

test('restart of the app process mid-setup: the same step comes back with the same id and nothing answered is asked again', async t => {
  const w = await world(t);
  const before = w.forward();
  const route = w.start(before, { way: 'cloudflare-named:attached' });
  const secret = (await untilSnapshot(route, settled)).step;
  await route.answer(answerTo(secret));
  const account = (await untilSnapshot(route, snapshot => snapshot.step && snapshot.step.id !== secret.id)).step;
  assert.equal(account.kind, 'choice');
  await route.release({ deadlineMs: 5000 });

  const restarted = w.start(w.forward(), { way: 'cloudflare-named:attached' });
  const resumed = (await untilSnapshot(restarted, settled)).step;
  assert.equal(resumed.id, account.id, 'a step keeps its id across restarts');
  assert.equal(resumed.kind, 'choice');
  assert.equal(restarted.snapshot().intent, 'on');
  const { final, steps } = await drive(restarted);
  assert.ok(!steps.some(step => step.kind === 'secret'), 'the token already given is not asked for again');
  on(final);
  assert.equal(final.address.url, 'https://app.example.test');
  assert.equal(w.cloudflare.tunnels.size, 1, 'one tunnel, created once');
});

test('restart of the app process mid-setup, after approved run steps: those steps are not run twice', async t => {
  const w = await world(t);
  const route = w.start(w.forward(), { way: 'cloudflare-named:attached' });
  // Answer until the person is asked to create the DNS record: the tunnel was created and mapped by then.
  for (;;) {
    const snapshot = await untilSnapshot(route, settled);
    assert.ok(snapshot.step, 'a step is waiting');
    if (/proxied CNAME/.test(snapshot.step.words.support)) break;
    await route.answer(answerTo(snapshot.step));
  }
  assert.equal(w.cloudflare.tunnels.size, 1);
  await route.release({ deadlineMs: 5000 });

  const restarted = w.start(w.forward(), { way: 'cloudflare-named:attached' });
  const { final, steps } = await drive(restarted);
  on(final);
  assert.ok(!steps.some(step => /Create a Cloudflare tunnel|Map app/.test(step.support)), `answered run steps are not asked again: ${JSON.stringify(steps.map(step => step.title))}`);
  assert.equal(w.cloudflare.tunnels.size, 1, 'the tunnel was created once');
  assert.equal(w.cloudflare.dns.size, 1, 'the DNS record was created once');
});

for (const row of [ways[0], ways[4]]) {
  test(`restart of the app process while on (${row.way}): the same address comes back and no second route is made`, async t => {
    const w = await world(t);
    const route = w.start(w.forward(), { way: row.way });
    const one = (await drive(route)).final;
    on(one);
    await route.release({ deadlineMs: 5000 });
    assert.equal(route.snapshot().intent, 'on', 'release keeps the intent');

    const restarted = w.start(w.forward(), { way: row.way });
    const { final, steps } = await drive(restarted);
    assert.deepEqual(steps, [], 'a restarted app is not asked again');
    on(final);
    assert.equal(final.address.url, one.address.url, 'the address is the one before the restart');
    assert.equal(w.live().listeners.length + w.live().serveRules.length, 1, 'exactly one route at the provider');
    assert.equal((await restarted.stop()).cleanup.state, 'confirmed');
    assert.ok(w.quiet());
  });
}

test('an app that exited with release() can have its route turned off without being started again', async t => {
  const w = await world(t);
  const route = w.start(w.forward(), { way: 'tailscale-funnel:durable' });
  on((await drive(route)).final);
  await route.release({ deadlineMs: 5000 });
  assert.equal(await w.forward().exposure?.({ app: 'demo' }) ?? 'unknown', 'unknown', 'exposure is unknown until a process manages the app again');
  const done = await w.forward().settle({ app: 'demo', intent: 'off' });
  assert.equal(done.status, 'off');
  assert.equal(done.intent, 'off');
  assert.equal(done.exposure, 'none');
  assert.equal(done.cleanup.state, 'confirmed');
  assert.ok(w.quiet());
});

// --- Two engines on one home ------------------------------------------------------------------------------------------

test('a second forward.start on one home, while the first holds the route: refused with busy or joins, never a second route', async t => {
  const w = await world(t);
  const first = w.start(w.forward(), { way: 'tailscale-funnel:durable' });
  const one = (await drive(first)).final;
  on(one);

  const second = w.start(w.forward(), { way: 'tailscale-funnel:durable' });
  const other = await untilSnapshot(second, snapshot => snapshot.error !== null || snapshot.status === 'on' || snapshot.step !== null, 15_000);
  if (other.error) {
    assert.equal(other.error.code, 'busy', `the second start is refused as busy, not ${other.error.code}`);
    assert.equal(other.status === 'on', false);
    assert.equal(other.address, null, 'a refused start shows no address');
  } else {
    assert.equal(other.address?.url, one.address.url, 'a start that joins shows the same address');
  }
  assert.equal(w.live().serveRules.length, 1, 'one route at the provider whichever way');
  assert.equal(first.snapshot().status, 'on', 'the first manager is undisturbed');
  assert.equal((await first.stop()).cleanup.state, 'confirmed');
  assert.ok(w.quiet(), 'the second start did not leave a route behind');
});

// The saved approval is for the way, not for the computer's name. So a rename must not hide that somebody closed the address.
const LASTING = { way: 'tailscale-funnel:durable' };
const [FIRST_NAME, OTHER_NAME] = ['fixture.node.invalid', 'other.node.invalid'];
const renamed = name => { tailnetNode.Self.DNSName = `${name}.`; if (tailnetNode.CertDomains) tailnetNode.CertDomains = [name]; };
const openToAll = w => Object.keys(w.tailnet.config.AllowFunnel ?? {});
const cleared = w => { w.tailnet.config = {}; w.tailnet.version++; };
const nextAnswer = route => untilSnapshot(route, snapshot => snapshot.step !== null || snapshot.status === 'on');
for (const [label, { act, asks }] of Object.entries({
  'closed under the new name': { asks: true, act: async w => { renamed(OTHER_NAME); cleared(w); } },
  'started under the new name, renamed back, then closed': { asks: true, act: async w => {
    renamed(OTHER_NAME);
    const between = w.start(w.forward(), LASTING);
    on(await nextAnswer(between));
    await between.release({ deadlineMs: 2000 });
    renamed(FIRST_NAME); cleared(w);
  } },
  'closed by nobody': { asks: false, act: async () => { renamed(OTHER_NAME); } },
})) test(`a computer that was renamed while the app was away: ${label}`, async t => {
  t.after(() => renamed(FIRST_NAME));
  const w = await world(t), first = w.start(w.forward(), LASTING);
  on((await drive(first)).final);
  await first.release({ deadlineMs: 0 }).catch(() => {});
  assert.equal(openToAll(w).length, 1, 'the address stands without the app');
  await act(w);
  const next = await nextAnswer(w.start(w.forward(), LASTING));
  if (!asks) { on(next); assert.deepEqual(openToAll(w).map(at => at.split(':')[0]), [OTHER_NAME], 'it moved, and nothing is left under the old name'); return; }
  assert.equal(next.step?.reason, 'approval-ended', JSON.stringify(next));
  assert.deepEqual(openToAll(w), [], 'nothing is open before the answer');
});

test('a computer that is renamed while the app runs: when somebody closes the address then, the app asks', async t => {
  t.after(() => renamed(FIRST_NAME));
  const w = await world(t), route = w.start(w.forward(), LASTING);
  on((await drive(route)).final);
  renamed(OTHER_NAME); cleared(w);
  const next = await untilSnapshot(route, snapshot => snapshot.step !== null);
  assert.equal(next.step.reason, 'approval-ended', JSON.stringify(next));
  assert.deepEqual(openToAll(w), []);
});

test('settle while a live process manages the app is refused with busy, and the route stays on', async t => {
  const w = await world(t);
  const route = w.start(w.forward(), { way: 'tailscale-funnel:durable' });
  on((await drive(route)).final);
  await assert.rejects(w.forward().settle({ app: 'demo', intent: 'off' }), { code: 'busy' });
  assert.equal(route.snapshot().status, 'on');
  assert.equal(w.live().serveRules.length, 1);
});

test('two apps on one home are independent: stopping one leaves the other on', async t => {
  const w = await world(t);
  const forward = w.forward();
  const verifier = createServiceVerifier();
  const second = http.createServer((req, res) => { if (!verifier(req, res)) res.end('app'); });
  await new Promise(resolve => second.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { second.closeAllConnections?.(); second.close(resolve); }));
  const a = w.start(forward, { app: 'alpha', way: 'tunnl-gg:session' });
  on((await drive(a)).final);
  const b = w.start(forward, { app: 'beta', port: second.address().port, way: 'localhost-run:session' });
  on((await drive(b)).final);
  await a.stop();
  assert.equal(b.snapshot().status, 'on');
  assert.equal(w.live().relays, 1, 'only beta’s relay is left');
  assert.equal((await b.stop()).cleanup.state, 'confirmed');
  assert.ok(w.quiet());
});

// --- What a snapshot may say ---------------------------------------------------------------------------------------------

/** The values a setup step's approval covers (its action rows), by step id. */
function approvedValues(step) {
  return step.facts.filter(fact => fact.source === 'action' && /command|host|port|connection|listener|subject\.(hostname|port|name)/i.test(fact.id) && fact.value !== 'none' &&
    (typeof fact.value === 'number' || (typeof fact.value === 'string' && fact.value.length >= 4))).map(fact => String(fact.value));
}

test('a snapshot never shows a setup step’s exact command, hosts or ports outside that step’s approval', async t => {
  for (const way of ['cloudflare-named:attached', 'ngrok-https-edge:attached']) {
    const w = await world(t);
    const route = w.start(w.forward(), { way });
    const { snapshots, final } = await drive(route);
    on(final);
    const byStep = new Map();
    for (const snapshot of snapshots) if (snapshot.step && !byStep.has(snapshot.step.id)) byStep.set(snapshot.step.id, approvedValues(snapshot.step));
    const every = [...byStep].filter(([, values]) => values.length);
    if (way.startsWith('cloudflare')) assert.ok(every.length > 0, `${way}: its run steps show their action rows (${[...byStep.keys()].length} steps)`);
    for (const snapshot of snapshots) {
      const text = JSON.stringify({ ...snapshot, step: undefined, way: snapshot.way, address: snapshot.address ? { ...snapshot.address, url: null } : null });
      for (const [stepId, values] of every) {
        if (snapshot.step?.id === stepId) continue;
        for (const value of values) {
          // The public address and the route's own words may repeat a host the person chose; nothing may repeat a command or a port.
          if (/^https?:\/\//.test(value) || value === final.address?.url?.replace(/^https:\/\//, '')) continue;
          assert.equal(text.includes(value), false, `${way}: "${value}" from step ${stepId} appears in a snapshot where that step is not shown: ${text.slice(0, 400)}`);
        }
      }
    }
    await route.stop();
  }
});

test('a failed start does not put a setup step’s command, relay host or port into the error the app sees', async t => {
  const w = await world(t);
  w.faults.proof502 = true;
  const route = w.start(w.forward(), { way: 'localhost-run:session' });
  const { final, snapshots } = await drive(route);
  assert.ok(final.error, 'the start ended with an error');
  for (const snapshot of snapshots) {
    const text = JSON.stringify(snapshot.error ?? {}) + JSON.stringify(snapshot.down ?? {}) + JSON.stringify(snapshot.progress ?? {});
    assert.doesNotMatch(text, /\bssh\b|-R\s|127\.0\.0\.1|localhost\.run|StrictHostKey|\b80:127/, `no command, host or port in: ${text}`);
  }
});

// --- Ways that cannot be reached through forward ------------------------------------------------------------------------

test('the testing API binds managed methods to its fixture home', async t => {
  const harness = await createTestingGozar({ effects: [] });
  t.after(() => harness.close());
  const { gozar } = harness;
  assert.equal(gozar.plan, gozar.forward.plan);
  assert.equal(gozar.settle, gozar.forward.settle);
  assert.equal(await gozar.exposure({ app: 'never-started' }), 'none');
});

test('the local-network way (lan) is offered to an app that asks for a local-network address over plain http', { todo: 'The full journey still needs synthetic interface inventory and an independent trusted-client proof fixture' }, async t => {
  const w = await world(t);
  const forward = w.api.forward;
  const listed = await forward.plan({ app: 'demo', port: w.port, needs: REACH.lan, policy: { accounts: 'allow-setup', lifetime: 'session' } });
  assert.ok(listed.some(item => item.id === 'lan:session'), `lan:session is listed; got ${JSON.stringify(listed.map(item => item.id))}`);
  const route = w.start(forward, { way: 'lan:session', needs: REACH.lan, policy: { accounts: 'allow-setup', lifetime: 'session' } });
  const { final, steps } = await drive(route);
  assert.deepEqual(steps.map(step => step.kind), ['approve', 'value', 'value', 'approve']);
  on(final);
  assert.equal(final.address.reach, 'lan');
});

test('an address the person runs themselves is listed as a way and asks for its https origin, then the approval', async t => {
  const w = await world(t);
  const forward = w.api.forward;
  const listed = await forward.plan({ app: 'demo', port: w.port, policy: { accounts: 'allow-setup' } });
  const own = listed.find(item => item.id.startsWith('own-address:'));
  assert.ok(own, `own-address is listed; got ${JSON.stringify(listed.map(item => item.id))}`);
  assert.deepEqual(own.asks, ['value', 'approve']);
  const route = w.start(forward, { way: own.id });
  const { final, steps } = await drive(route);
  assert.deepEqual(steps.map(step => step.kind), ['value', 'approve']);
  assert.equal(final.status === 'on' ? final.address.url : null, 'https://own.example.test');
});

test('the raw-passthrough ways (ngrok tcp and tls) are listed as not offered, and choosing one is a typed refusal, not a hang', async t => {
  const w = await world(t);
  const forward = w.forward();
  const absent = await forward.plan.diagnostics({ app: 'demo', port: w.port, policy: { accounts: 'allow-setup' } });
  for (const way of ['ngrok-tcp-passthrough:attached', 'ngrok-tls-passthrough:attached']) {
    assert.deepEqual(absent.find(item => item.way === way)?.missing, ['detect-only'], way);
    const route = w.start(forward, { way });
    const snapshot = await untilSnapshot(route, settled);
    assert.equal(snapshot.error?.code, 'requirements_unsatisfied');
    assert.equal(snapshot.status, 'off');
    assert.equal(snapshot.exposure, 'none');
  }
});
