// A stand-in for tailscaled and for the control server behind it, for setups that start signed out. Not a test file.
//
// Built from the source of Tailscale 1.104.7:
//   ipn/localapi/localapi.go   serveQueryFeature: 403 without read permission, then 405 unless POST, then 500 "missing feature",
//                              then 503 without a netmap; else the control server's answer with its status, as it is
//   tailcfg/tailcfg.go         QueryFeatureResponse { Complete, Text, URL, ShouldWait }, every field left out when it is empty
//   ipn/localapi/serve.go      serve-config: GET with an Etag, POST with If-Match, 412 when that is not the current one
//   ipn/prefs.go               LoginProfile { ID, NetworkProfile { MagicDNSName } }: the accounts that this computer knows, for `account`
//   cmd/tailscale/cli/up.go    `up --json` prints { AuthURL, BackendState } and fails when nobody signs in before its time limit
//   cmd/tailscale/cli/serve_legacy.go  enableFeatureInteractive: a feature is on when Self.CapMap has 'https', and 'funnel' too
// What the pages behind the links look like, and what a brand-new account is asked there, is not in that source.
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const HOST = 'laptop.example-tailnet.ts.net';
export const SIGN_IN = 'https://login.tailscale.com/a/', ALLOW = 'https://login.tailscale.com/f/';
const PORTS = 'https://tailscale.com/cap/funnel-ports?ports=443,8443,10000';

const suffix = host => host.slice(host.indexOf('.') + 1);
export function fakeTailscaled({ state = 'NeedsLogin', caps = [], https = false, magicDns = true, mayRead = true, account = null } = {}) {
  const daemon = {
    /** The computer's name in the account that is signed in, and that account's ID. `account: null` is a Tailscale without accounts. */
    host: HOST, account, accounts: account ? { [account]: { host: HOST } } : {},
    /** `tailscale switch`: the rules of the other account take the place of these, and come back with it. */
    switchTo(id, host) {
      Object.assign(daemon.accounts[daemon.account], { host: daemon.host, config: daemon.config });
      const next = daemon.accounts[id] ??= { host, config: {} };
      Object.assign(daemon, { account: id, host: next.host, config: next.config }); daemon.version++;
    },
    state, caps: new Set(caps), https, magicDns, mayRead, authUrl: '', health: [], config: {}, version: 1,
    /** Every request to the local service and every command, in order. */
    calls: [],
    /** The control server's answer to a feature question, when a test wants another one. */
    answer: null,
    /** The person installs the program and starts it. */
    install() { daemon.state = 'NeedsLogin'; },
    /** The person signs in on Tailscale's page. */
    signIn() { daemon.state = 'Running'; daemon.authUrl = ''; },
    /** The person refuses there: the link is of no use any more. */
    refuse() { daemon.health = ['Authorization was denied']; daemon.authUrl = ''; },
    /** The person allows a feature on Tailscale's page: the node gets its new permissions with the next netmap. */
    allow(feature) {
      daemon.https = true; daemon.magicDns = true; daemon.caps.add('https');
      if (feature === 'funnel') { daemon.caps.add('funnel'); daemon.caps.add(PORTS); }
    },
    writes: () => daemon.calls.filter(call => call === 'POST /localapi/v0/serve-config').length,
    questions: () => daemon.calls.filter(call => call.includes('/query-feature')),
    status() {
      if (daemon.state !== 'Running') return { BackendState: daemon.state, AuthURL: daemon.authUrl, Health: daemon.health, CapMap: null };
      return { BackendState: 'Running', AuthURL: '', Health: daemon.health,
        Self: { ID: 'fixture-node', UserID: 7, DNSName: daemon.host + '.', CapMap: Object.fromEntries([...daemon.caps].map(cap => [cap, null])) },
        User: { 7: { ID: 7, LoginName: 'person@example.invalid' } },
        CurrentTailnet: { Name: 'person@example.invalid', MagicDNSSuffix: suffix(daemon.host), MagicDNSEnabled: daemon.magicDns },
        CertDomains: daemon.https ? [daemon.host] : null };
    },
    run(args) {
      if (process.env.GOZAR_TAILSCALED_SOCKET && args[0] === `--socket=${process.env.GOZAR_TAILSCALED_SOCKET}`) args = args.slice(1);
      daemon.calls.push(args.join(' '));
      if (daemon.state === 'missing') return { stdout: '', stderr: 'tailscale: command not found', exitCode: 127 };
      if (daemon.state === 'not started') return { stdout: '', stderr: 'failed to connect to local tailscaled; it doesn\'t appear to be running', exitCode: 1 };
      if (args[0] === 'status') return { stdout: JSON.stringify(daemon.status()), stderr: '', exitCode: 0 };
      if (args[0] === 'serve' && args[1] === 'status') return { stdout: JSON.stringify(daemon.config), stderr: '', exitCode: 0 };
      if (args[0] === 'up') {
        daemon.authUrl ||= SIGN_IN + randomUUID(); daemon.health = [];
        return { stdout: JSON.stringify({ AuthURL: daemon.authUrl, BackendState: 'NeedsLogin' }), stderr: 'timeout waiting for Tailscale service to enter a Running state', exitCode: 1 };
      }
      throw new Error('unexpected command: ' + args.join(' '));
    },
    request({ method, path, headers = {}, body = null }) {
      daemon.calls.push(`${method} ${path}`);
      const url = new URL(path, 'http://local-tailscaled.sock'), text = (status, body) => ({ status, headers: {}, body: body + '\n' });
      if (url.pathname === '/localapi/v0/status') return { status: 200, headers: {}, body: JSON.stringify(daemon.status()) };
      if (url.pathname === '/localapi/v0/serve-config') {
        const etag = `"${daemon.version}"`;
        if (method === 'GET') return { status: 200, headers: { etag }, body: JSON.stringify(daemon.config) };
        if (Object.entries(headers).find(([name]) => name.toLowerCase() === 'if-match')?.[1] !== etag) return text(412, 'etag mismatch');
        daemon.config = structuredClone(body); daemon.version++;
        return { status: 200, headers: {}, body: '' };
      }
      if (url.pathname.startsWith('/localapi/v0/profiles/') && daemon.account) {
        const profile = ID => ({ ID, NetworkProfile: { MagicDNSName: suffix(ID === daemon.account ? daemon.host : daemon.accounts[ID].host) } });
        return { status: 200, headers: {}, body: JSON.stringify(url.pathname.endsWith('/current') ? profile(daemon.account) : Object.keys(daemon.accounts).map(profile)) };
      }
      if (url.pathname !== '/localapi/v0/query-feature') return text(404, 'not found');
      const feature = url.searchParams.get('feature') ?? '';
      if (!daemon.mayRead) return text(403, 'access denied');
      if (method !== 'POST') return text(405, 'use POST');
      if (!feature) return text(500, 'missing feature');
      if (daemon.state !== 'Running') return text(503, 'no netmap');
      const reply = daemon.answer ?? (daemon.caps.has(feature === 'funnel' ? 'funnel' : 'https') ? { Complete: true }
        : { Text: `${feature} is not enabled on your tailnet.\nTo enable, visit:`, URL: `${ALLOW}${feature}?node=fixture-node`, ShouldWait: true });
      return reply.status ? text(reply.status, reply.text ?? '') : { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(reply) };
    },
    /** The same service on a unix socket. */
    async listen(t, socket) {
      const server = http.createServer(async (req, res) => {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const sent = Buffer.concat(chunks).toString(), reply = daemon.request({ method: req.method, path: req.url, headers: req.headers, body: sent ? JSON.parse(sent) : null });
        res.writeHead(reply.status, reply.headers); res.end(reply.body);
      });
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
      t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    },
  };
  return daemon;
}
