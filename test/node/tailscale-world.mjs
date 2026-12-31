// One computer with the stand-in for Tailscale, one app on it, and the real Gozar between them. Not a test file.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createServiceVerifier } from '@tnunamak/gozar/service';
import { createTestingGozar } from '@tnunamak/gozar/testing';
import { createForward } from '../../packages/gozar-node/forward.mjs';
import { fakeTailscaled } from './fake-tailscaled.mjs';
import { scratch } from './route-schema-check.mjs';

export async function world(t, options) {
  // Hooks run in the order they are given: the folder may go only after everything that writes in it has stopped.
  const removals = [], home = await scratch({ after: remove => removals.push(remove) }), daemon = fakeTailscaled(options), verifier = createServiceVerifier();
  const ours = (req, res) => { if (!verifier(req, res)) res.end('app'); }, servers = new Set();
  const listen = async (answer, at) => {
    const server = http.createServer(answer); servers.add(server);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(at, '127.0.0.1', resolve); });
    return server;
  };
  const close = async server => { servers.delete(server); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); };
  let app = await listen(ours, 0);
  const port = app.address().port, net = { away: false, elapsed: 0 };
  /** The app, another HTTP server, a custom restart response, or a closed port. */
  const atPort = async who => {
    if (app) await close(app);
    const answer = typeof who === 'function' ? who : who === 'app' ? ours : (req, res) => res.end('another program');
    app = who ? await listen(answer, port) : null;
  };
  const through = ({ url: address, method = 'GET', headers = {} }) => new Promise((resolve, reject) => {
    // Simulate an HTTP gateway failure, not a local network error.
    if (net.away && address.startsWith('https:')) return resolve({ status: 504, headers: {}, chunks: [] });
    const url = new URL(address), target = daemon.config.Web?.[`${url.hostname}:${url.port || 443}`]?.Handlers?.['/']?.Proxy ?? (url.protocol === 'http:' ? url.origin : null);
    if (!target) return resolve({ status: 502, headers: {}, chunks: [] });
    http.request(target + url.pathname + url.search, { method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push({ data: Buffer.from(chunk).toString('base64'), delayMs: 0 }));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, chunks }));
    }).on('error', reject).end();
  });
  const harness = await createTestingGozar({ forwardHome: home, acknowledgeOrigin: options?.acknowledgeOrigin, hostCapabilities: {}, identity: { instanceId: randomUUID(), bootId: randomUUID() }, effects: [
    { kind: 'recipe', operation: 'probe', handle: async ({ recipe }) => (recipe.program === 'tailscale' ? daemon.run(recipe.args)
      : options?.ssh && /^ssh/.test(recipe.program) ? { stdout: 'OpenSSH_9.6p1', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 1 }) },
    { kind: 'spawn', operation: 'run', handle: async ({ args }) => daemon.run(args) },
    { kind: 'local-api', operation: 'request', handle: async request => daemon.request(request) },
    { kind: 'network', operation: 'fetch', handle: through },
  ] });
  const forward = createForward(harness.gozar, { home, now: () => Date.now() + net.elapsed,
    monotonicNow: () => performance.now() + net.elapsed, reconnect: { attempts: 2, baseMs: 20, capMs: 100 }, pollMs: 50 }), routes = [];
  t.after(async () => {
    for (const route of routes) await (route.stop ?? route.close)().catch(() => {});
    await harness.close().catch(() => {});
    for (const server of servers) await close(server);
    for (const remove of removals) await remove();
  });
  const request = way => ({ app: 'demo', port, policy: { accounts: 'allow-setup', lifetime: 'lasting' }, ...way });
  return { home, port, daemon, net, atPort, another: async () => (await listen(ours, 0)).address().port, gozar: harness.gozar, forward, request, start(way) { const route = forward.start(request(way)); routes.push(route); return route; }, keep: route => { routes.push(route); return route; } };
}

/** The next step with this title. Every other step on the way is a surprise, and so is an error. */
export function shown(route, title, ms = 20_000) {
  return new Promise((resolve, reject) => {
    let off = () => {}, last;
    const end = (settle, value) => { clearTimeout(timer); off(); settle(value); };
    const timer = setTimeout(() => end(reject, new Error(`"${title}" was not shown; last: ${JSON.stringify(last)?.slice(0, 900)}`)), ms);
    const before = route.snapshot().step?.id;
    off = route.on('snapshot', snapshot => {
      last = snapshot;
      if (snapshot.error) end(reject, new Error(`"${title}" was not shown: ${JSON.stringify(snapshot.error)}`));
      else if (title.test(snapshot.step?.words.title ?? '')) end(resolve, snapshot.step);
      else if (snapshot.step && snapshot.step.id !== before) end(reject, new Error(`instead of "${title}": ${snapshot.step.words.title}`));
    });
  });
}
