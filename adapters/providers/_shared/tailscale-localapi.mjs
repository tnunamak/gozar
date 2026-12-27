// Tailscale LocalAPI transport for durable routes: a unix socket (Linux, and open-source tailscaled on
// macOS) or, for the macOS apps, a loopback TCP port with a token.
//
// Reference: the official Go client and handler at tailscale v1.104.6:
//   client/local/serve.go    GetServeConfig (GET, Etag response header), SetServeConfig (POST, If-Match)
//   client/local/local.go    Host "local-tailscaled.sock", 403 -> AccessDeniedError,
//                            412 -> PreconditionsFailedError (IsPreconditionsFailedError)
//   ipn/localapi/serve.go    serve-config handler: 403 without read/write permission, 412 on ETag mismatch
//   ipn/serve.go             ServeConfig { TCP, Web, Services, AllowFunnel, Foreground }
// The macOS app transport and its discovery are in tailscale-app-discovery.mjs, with the upstream files they follow.
//
// Fail closed: every failure is a typed error that names the next action. There is no
// fallback to the `tailscale` CLI, whose read-modify-write is not conditional on our read.
import http from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { lstat } from 'node:fs/promises';
import { discoverAppLocalApi } from './tailscale-app-discovery.mjs';

const host = 'local-tailscaled.sock';
const linuxSockets = ['/var/run/tailscale/tailscaled.sock', '/run/tailscale/tailscaled.sock'];
// Open-source tailscaled on macOS (including Homebrew's) listens on /var/run/tailscaled.socket:
//   tailscale/paths/paths.go   DefaultTailscaledSocket: `if runtime.GOOS == "darwin" { return "/var/run/tailscaled.socket" }`
// The Mac App Store and standalone Tailscale apps run tailscaled inside the app and expose no such socket.
// Their LocalAPI is a loopback TCP port plus a token (tailscale/safesocket/safesocket_darwin.go). With no socket,
// the request goes to that port; see tailscale-app-discovery.mjs.
const darwinSockets = ['/var/run/tailscaled.socket', ...linuxSockets];
export const defaultSocketCandidates = (platform = process.platform) => platform === 'darwin' ? darwinSockets : linuxSockets;
const replyLimit = 4 * 1024 * 1024;
const timeoutMs = 10000;

// Generic provider error codes: apps react to the code, `provider` and `nextAction`, and need no
// provider knowledge. `provider` is the provider family; this layer does not know the adapter id.
const provider = 'tailscale';
const typed = (code, message, nextAction) => Object.assign(new Error(message), { code, provider, nextAction });
const unavailable = () => (platformNow() === 'darwin'
  ? typed('provider_unavailable', 'Tailscale LocalAPI is unavailable: open the Tailscale app and sign in (or start tailscaled), then retry', 'open the Tailscale app, or start tailscaled')
  : typed('provider_unavailable', 'Tailscale LocalAPI is unavailable: start tailscaled, then retry', 'start tailscaled'));
const denied = () => typed('provider_denied', 'Tailscale LocalAPI denied access: run `sudo tailscale set --operator=$USER`, then retry', 'sudo tailscale set --operator=$USER');
// The Tailscale app refused the token. The token is never in this message; the file it came from names the running app.
const deniedByApp = () => typed('provider_denied', 'The Tailscale app refused the LocalAPI credentials: quit and reopen the Tailscale app, then retry', 'quit and reopen the Tailscale app');
// `applied: false` on an error: the request was never sent, tailscaled refused to take it, or a fresh read shows the rules unchanged.
// Without it nobody knows.
const notApplied = error => Object.assign(error, { applied: false });
const unsupported = () => typed('provider_unsupported', 'Tailscale LocalAPI does not offer serve config with an ETag: upgrade tailscaled', 'upgrade tailscaled');

// Platform and app discovery are replaceable so that tests run the macOS path on any host.
// Overrides are for tests only; production uses `process.platform` and the real discovery.
let overrides = {};
const platformNow = () => overrides.platform?.() ?? process.platform;
/** Test seam: replace the platform, the socket candidates and the app discovery effects (see tailscale-app-discovery.mjs). Returns a restore function. */
export function setTransportEffectsForTest(effects) {
  const saved = overrides;
  overrides = { ...saved, ...effects };
  return () => { overrides = saved; };
}

// Where the request goes. `{ socket }` is a unix socket. `{ port, token }` is the macOS app's loopback port:
// the token is the Basic-auth password for this one request and is not kept.
// GOZAR_TAILSCALED_SOCKET (a test seam and non-default installs) names one socket path and overrides everything.
// Otherwise a unix socket comes first, then, on macOS only, the app's loopback port, as Tailscale's own CLI finds it.
async function locate() {
  const platform = platformNow();
  const override = process.env.GOZAR_TAILSCALED_SOCKET;
  for (const path of override ? [override] : overrides.socketCandidates?.() ?? defaultSocketCandidates(platform)) {
    try { if ((await lstat(path)).isSocket()) return { socket: path }; }
    catch (error) { if (error.code === 'EACCES') throw denied(); if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw unavailable(); }
  }
  if (!override) {
    const app = await discoverAppLocalApi(overrides);
    if (app) return app;
  }
  throw unavailable();
}

async function request(path, options = {}) {
  const where = await locate().catch(error => { throw notApplied(error); });
  try { return await send(where, path, options); }
  catch (error) {
    // A socket file left behind by a stopped tailscaled refuses connections. On macOS the user may have moved
    // to the Tailscale app since, so try the app's loopback port before giving up (never with an override).
    if (!where.socket || error.refused !== true || process.env.GOZAR_TAILSCALED_SOCKET || platformNow() !== 'darwin') throw error;
    const app = await discoverAppLocalApi(overrides);
    if (!app) throw error;
    return send(app, path, options);
  }
}

function send(where, path, { method = 'GET', headers = {}, body = null } = {}) {
  return Promise.resolve(where).then(where => new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    // Basic auth as in tailscale client/local DoLocalRequest: SetBasicAuth("", token).
    const route = where.socket ? { socketPath: where.socket } : { host: '127.0.0.1', port: where.port };
    const auth = where.socket ? {} : { Authorization: 'Basic ' + Buffer.from(':' + where.token).toString('base64') };
    const req = http.request({ ...route, path, method, timeout: timeoutMs,
      headers: { Host: host, ...auth, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}), ...headers } }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > replyLimit) { res.destroy(); reject(unsupported()); return; }
        chunks.push(chunk);
      });
      res.on('error', () => reject(unavailable()));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), app: !where.socket }));
    });
    req.once('timeout', () => {
      reject(typed('provider_unavailable', 'Tailscale LocalAPI timed out: retry the request', 'retry'));
      req.destroy();
    });
    req.on('error', error => reject(['EACCES', 'EPERM'].includes(error.code) ? notApplied(denied())
      : ['ECONNREFUSED', 'ENOENT'].includes(error.code) ? Object.assign(notApplied(unavailable()), { refused: true }) : unavailable()));
    req.end(payload ?? undefined);
  }));
}
function checkStatus(reply) {
  if (reply.status === 401 || reply.status === 403) throw notApplied(reply.app ? deniedByApp() : denied());
  if (reply.status === 404 || reply.status === 405) throw notApplied(unsupported());
}
const isMap = value => value === undefined || (value !== null && typeof value === 'object' && !Array.isArray(value));

// GET serve-config: the whole config and its ETag. An empty config is JSON null.
const requestFor=(ctx,path,options={})=>ctx?.dispatchEffect?ctx.dispatchEffect({kind:'local-api',operation:'request',input:{path,method:options.method??'GET',headers:options.headers??{},body:options.body??null}}):request(path,options);
export async function getServeConfig(ctx) {
  const reply = await requestFor(ctx,'/localapi/v0/serve-config');
  checkStatus(reply);
  if (reply.status !== 200) throw unavailable();
  const etag = reply.headers.etag;
  if (typeof etag !== 'string' || !etag) throw unsupported();
  let config;
  try { config = JSON.parse(reply.body); } catch { throw unsupported(); }
  if (config === null) config = {};
  if (!isMap(config) || !['TCP', 'Web', 'AllowFunnel', 'Foreground', 'Services'].every(key => isMap(config[key]))) throw unsupported();
  return { config, etag };
}

// POST serve-config with If-Match. Returns false on 412 (another program changed the
// config after our read); the caller must re-read and re-decide, never repeat the write.
export async function setServeConfig(config, etag,ctx) {
  if (typeof etag !== 'string' || !etag) throw typed('invalid_input', 'Serve config write requires the ETag of a read', 'read the serve config first');
  const reply = await requestFor(ctx,'/localapi/v0/serve-config', { method: 'POST', headers: { 'If-Match': etag }, body: config });
  checkStatus(reply);
  if (reply.status === 412) return false;
  if (reply.status !== 200) {
    const rejected = typed('provider_failed', 'Tailscale rejected the serve config change; nothing else was changed', 'retry; check the tailscaled logs if it persists');
    // An error answer alone proves nothing. The ETag is the hash of the rules: the same one means that they are as before our write.
    // One exception, "writing ServeConfig to StateStore" (ipn/ipnlocal/serve.go): tailscaled can still load the new rules later.
    const unchanged = !/StateStore/.test(reply.body) && await getServeConfig(ctx).then(now => now.etag === etag, () => false);
    throw unchanged ? notApplied(rejected) : rejected;
  }
  return true;
}

// Node DNS name and funnel-ports capability. Read only; callers never print them.
const funnelPortsKey = /^https:\/\/tailscale\.com\/cap\/funnel-ports\?ports=([0-9,]+)$/;
export async function getNode(ctx) {
  const reply = await requestFor(ctx,'/localapi/v0/status?peers=false');
  checkStatus(reply);
  if (reply.status !== 200) throw unavailable();
  let status;
  try { status = JSON.parse(reply.body); } catch { throw unsupported(); }
  if (status?.BackendState !== 'Running') throw typed('provider_not_running', 'Tailscale is not running: run `tailscale up`, then retry', 'tailscale up');
  if (typeof status.Self?.DNSName !== 'string' || !status.Self.DNSName) throw unsupported();
  const dnsName = status.Self.DNSName.replace(/\.$/, '').toLowerCase();
  const funnelPorts = Object.keys(status.Self.CapMap ?? {}).flatMap(key => funnelPortsKey.exec(key)?.[1].split(',').map(Number) ?? []);
  return { dnsName, funnelPorts };
}

// The signed-in account. Tailscale keeps the serve config of each account ("login profile") apart and serves only the current one:
//   ipn/ipnlocal/serve.go     reloadServeConfigLocked: the config is stored under the current profile's ID
//   ipn/localapi/localapi.go  serveProfiles: GET profiles/current is one LoginProfile, GET profiles/ is the list of them; both need write
//                             permission, so a reader who is not the operator gets 403
//   ipn/prefs.go              LoginProfile { ID, NetworkProfile { MagicDNSName }, ... }: the ID is random, made once per account, and empty
//                             for one that is not saved yet; the name is the part of the computer's name after the first dot, saved since 2023
// Nobody has to be able to answer this: null means unknown, undefined that this Tailscale has no accounts.
async function profiles(ctx, path) {
  try {
    const reply = await requestFor(ctx, `/localapi/v0/profiles/${path}`);
    return reply.status === 200 ? JSON.parse(reply.body) : reply.status === 404 ? undefined : null;
  } catch { return null; }
}
const profileId = profile => typeof profile?.ID === 'string' && profile.ID ? profile.ID : null;
export const getAccount = async ctx => profileId(await profiles(ctx, 'current'));
export async function getAccounts(ctx) {
  const list = await profiles(ctx, '');
  return Array.isArray(list) ? list.map(profileId) : null;
}
/** Each account, and the network that the computer has its name from there: null when Tailscale didn't save it. */
export async function getNetworks(ctx) {
  const list = await profiles(ctx, '');
  if (!Array.isArray(list)) return list === null ? null : undefined;  // an answer that is no list has no accounts either
  return list.map(profile => {
    const name = profile?.NetworkProfile?.MagicDNSName;
    return { account: profileId(profile), network: typeof name === 'string' && name.replace(/^\.|\.$/g, '').toLowerCase() || null };
  });
}
export const accountChanged = () => typed('provider_unavailable', 'Tailscale switched to another account during this look: retry', 'retry');

// Ask how this tailnet can allow 'serve' (HTTPS certificates) or 'funnel' (these and Funnel for this node).
//   ipn/localapi/localapi.go  serveQueryFeature: POST query-feature?feature=NAME, read permission. "This request itself does
//                             not directly enable the feature"; it passes the question to the control server.
//   tailcfg/tailcfg.go        QueryFeatureResponse { Complete, Text, URL, ShouldWait }: Complete when it is allowed already,
//                             URL the page where the person allows it, empty when there is nothing for this person to do
// `tailscale funnel` asks the same before its first use, and then opens the address. Gozar only asks.
const approvalPage = value => {
  const url = typeof value === 'string' && value.length <= 2048 ? URL.parse(value) : null;
  return url?.origin === 'https://login.tailscale.com' && !url.username && !url.password && !url.hash ? url.href : null;
};
export async function queryFeature(ctx, feature) {
  const reply = await requestFor(ctx, `/localapi/v0/query-feature?feature=${feature}`, { method: 'POST' });
  checkStatus(reply);
  if (reply.status !== 200) throw unavailable();
  let answer;
  try { answer = JSON.parse(reply.body); } catch { throw unsupported(); }
  return { complete: answer?.Complete === true, url: approvalPage(answer?.URL) };
}

// --- Listener arithmetic on a serve config (pure) ---
// One implementation of "what is on this port", "is it free", "the config with this listener" and
// "without it". The durable engine and the Tailscale adapters share it, so a plan, a receipt and a
// removal always agree on what a listener is. A listener is the TCP handler for the port, the "/"
// handler of `dnsName:port` and, for Funnel, its AllowFunnel flag.
//
// Only "/" is Gozar's. Another program can serve other paths on the same port, and AllowFunnel is one
// switch for all of them: `tailscale serve --set-path` turns it off and `tailscale funnel --set-path`
// turns it on, whatever else is there. So Gozar never writes the switch while another path is on the port.
const absentRule = rule => Object.values(rule).every(value => value === null);
const otherPaths = web => Object.keys(web?.Handlers ?? {}).some(path => path !== '/');
const isPublic = value => value === true;
const foreground = (config, dnsName, port) => Object.values(config.Foreground ?? {})
  .some(session => session?.TCP?.[port] || session?.Web?.[`${dnsName}:${port}`]);
export const serveListener = {
  ruleAt: (config, dnsName, port) => ({ tcp: config.TCP?.[port] ?? null, web: config.Web?.[`${dnsName}:${port}`] ?? null,
    funnel: config.AllowFunnel?.[`${dnsName}:${port}`] ?? null }),
  absent: absentRule,
  // True when anything at all holds the port, including a bare TCP entry and any foreground session.
  occupied: (config, dnsName, port) => !absentRule(serveListener.ruleAt(config, dnsName, port)) || config.TCP?.[port] !== undefined ||
    foreground(config, dnsName, port),
  foreground,
  // What is at "/" of this port, with the port's TCP entry and switch, or null. Other paths are not in it.
  rootAt(config, dnsName, port) {
    const { tcp, web, funnel } = serveListener.ruleAt(config, dnsName, port), root = web?.Handlers?.['/'];
    return root ? { tcp, web: { Handlers: { '/': root } }, funnel: isPublic(funnel) ? true : null } : null;
  },
  // Can this listener stand here without changing what anybody else has? "/" must be free, the TCP entry the same or
  // free, and the switch as the listener needs it. A free port gets its switch from Gozar, a port with other paths never.
  placeable(config, dnsName, port, listener) {
    const { tcp, web, funnel } = serveListener.ruleAt(config, dnsName, port);
    if (web?.Handlers?.['/'] || foreground(config, dnsName, port)) return false;
    if (config.TCP?.[port] !== undefined && !isDeepStrictEqual(tcp, listener.tcp)) return false;
    return isPublic(funnel) === isPublic(listener.funnel) || (!isPublic(funnel) && !otherPaths(web));
  },
  withListener(config, dnsName, port, listener) {
    const next = structuredClone(config), hostPort = `${dnsName}:${port}`, web = next.Web?.[hostPort];
    if (isPublic(next.AllowFunnel?.[hostPort]) !== isPublic(listener.funnel)) {
      if (otherPaths(web) || !isPublic(listener.funnel)) throw new Error('The public switch of this port belongs to another path; nothing was changed');
      (next.AllowFunnel ??= {})[hostPort] = listener.funnel;
    }
    (next.TCP ??= {})[port] = listener.tcp;
    (next.Web ??= {})[hostPort] = { ...web, Handlers: { ...web?.Handlers, ...listener.web.Handlers } };
    return next;
  },
  // The config without exactly this port's "/". With another path on the port everything else stays, the switch included.
  // Else the port's entry and switch go too, and the TCP entry, unless a rule under another name of this computer uses it.
  without(config, dnsName, port) {
    const next = structuredClone(config), hostPort = `${dnsName}:${port}`;
    const drop = (key, field) => { if (!next[key]) return; delete next[key][field]; if (!Object.keys(next[key]).length) delete next[key]; };
    if (otherPaths(next.Web?.[hostPort])) { delete next.Web[hostPort].Handlers['/']; return next; }
    drop('Web', hostPort);
    drop('AllowFunnel', hostPort);
    if (!Object.keys(next.Web ?? {}).some(name => name.endsWith(`:${port}`))) drop('TCP', String(port));
    return next;
  },
};
