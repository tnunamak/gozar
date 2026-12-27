// Fake Tailscale LocalAPI on a unix socket, for durable-route tests. It models what durable
// routes use: GET/POST /localapi/v0/serve-config with an Etag that changes on every write and
// 412 on a stale If-Match (an absent If-Match writes unconditionally, as in tailscaled), and GET /localapi/v0/status?peers=false. State lives in memory in
// the test process, so tests read and edit it directly.
//
// `accounts` and `account` model Tailscale's login profiles (ipn/localapi/localapi.go, serveProfiles; ipn/ipnlocal/serve.go keeps the
// serve config per profile). `account: null` is a tailscaled without them. switchAccount(state, id, dnsName) does what
// `tailscale switch` does: the rules of the other account take the place of these, and come back with it.
//
// Hooks: beforePost(state) runs when a POST arrives, before the ETag check, so a test can
// inject a foreign edit between Gozar's GET and its POST. crash ('before-apply' | 'after-apply')
// kills the client process around the write. createProxy makes the provider store a different
// proxy than requested, to model a readback mismatch. afterPost(state) runs right after a write was applied, and dropReply loses
// the reply to it. afterGet { left, run(state) } runs right after that many reads of the serve config were answered. refusePost
// { status, body, applied } answers one write with an error, and applies it only with `applied`. failure selects a typed transport failure.
import http from 'node:http';

export function switchAccount(state, id, dnsName) {
  (state.shelf ??= {})[state.account] = { config: state.config, dnsName: state.dnsName };
  state.config = state.shelf[id]?.config ?? {};
  state.dnsName = dnsName ?? state.shelf[id]?.dnsName ?? state.dnsName;
  state.account = id;
  if (!state.accounts.includes(id)) state.accounts.push(id);
}

export async function startFakeLocalApi(socketPath, initial = {}) {
  const state = { dnsName: 'node.tailnet.test', backendState: 'Running', funnelPorts: [8443], config: {}, etag: 1,
    requests: [], writes: [], crash: null, createProxy: null, createDelayMs: 0, beforePost: null, afterGet: null, refusePost: null, failure: null, client: null, account: 'a1b2', accounts: ['a1b2'], ...initial };
  const etag = () => `"fake-${state.etag}"`;
  const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(body); };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      state.requests.push({ method: req.method, path: req.url });
      if (req.headers.host !== 'local-tailscaled.sock') return send(res, 403, 'invalid localapi request');
      if (state.failure === 'denied') return send(res, 403, 'serve config denied');
      if (state.failure === 'missing-endpoint') return send(res, 404, '404 page not found');
      if (req.url === '/localapi/v0/status?peers=false' && req.method === 'GET') {
        const capMap = { funnel: null, https: null };
        if (state.funnelPorts.length) capMap[`https://tailscale.com/cap/funnel-ports?ports=${state.funnelPorts.join(',')}`] = null;
        return send(res, 200, JSON.stringify({ BackendState: state.backendState, Self: { ID: 'node-1', DNSName: state.dnsName + '.', CapMap: capMap } }));
      }
      if (req.url.startsWith('/localapi/v0/profiles/') && req.method === 'GET' && state.account !== null) {
        // `savedNetwork`: the name of the network as Tailscale saved it, which is empty in an old profile, and stays the old one after a rename.
        const profile = ID => { const name = ID === state.account ? state.dnsName : state.shelf?.[ID]?.dnsName;
          return { ID, Name: 'someone', NetworkProfile: { MagicDNSName: state.savedNetwork ?? name?.slice(name.indexOf('.') + 1) ?? '' } }; };
        if (state.profilesDenied) return send(res, 403, 'profiles access denied');
        return send(res, 200, JSON.stringify(req.url.endsWith('/current') ? profile(state.account) : state.accounts.map(profile)));
      }
      if (req.url !== '/localapi/v0/serve-config') return send(res, 404, '404 page not found');
      if (req.method === 'GET') {
        if (state.pendingReadbackFailure) { state.pendingReadbackFailure--; return send(res, 500, 'readback failed'); }
        if (state.failure === 'bad-shape') return send(res, 200, '[1,2]', { Etag: etag() });
        const empty = !Object.keys(state.config).length;
        send(res, 200, empty ? 'null' : JSON.stringify(state.config), state.failure === 'no-etag' ? {} : { Etag: etag() });
        if (state.afterGet && --state.afterGet.left === 0) { const hook = state.afterGet; state.afterGet = null; hook.run(state); state.etag++; }
        return;
      }
      if (req.method !== 'POST') return send(res, 405, 'method not allowed');
      if (state.beforePost) { const hook = state.beforePost; if (!state.beforePostAlways) state.beforePost = null; hook(state); state.etag++; }
      // As in tailscaled (ipn/ipnlocal/serve.go), an absent If-Match is an unconditional write.
      if (req.headers['if-match'] && req.headers['if-match'] !== etag()) return send(res, 412, 'etag mismatch');
      let config;
      try { config = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 500, '{"error":"decoding config"}'); }
      if (state.createDelayMs) await new Promise(resolve => setTimeout(resolve, state.createDelayMs));
      if (state.refusePost) {
        const { status, body = '', applied = false } = state.refusePost;
        state.refusePost = null;
        if (applied) { state.config = config ?? {}; state.writes.push(structuredClone(state.config)); state.etag++; }
        return send(res, status, body);
      }
      if (state.crash === 'before-apply') { state.crash = null; state.client?.kill('SIGKILL'); return req.socket.destroy(); }
      if (state.createProxy) {
        for (const [hostPort, web] of Object.entries(config.Web ?? {}))
          if (!state.config.Web?.[hostPort]) web.Handlers['/'].Proxy = state.createProxy;
      }
      state.config = config ?? {};
      state.writes.push(structuredClone(state.config));
      state.etag++;
      if (state.crash === 'after-apply') { state.crash = null; state.client?.kill('SIGKILL'); return req.socket.destroy(); }
      if (state.afterPost) { const hook = state.afterPost; state.afterPost = null; hook(state); state.etag++; }
      if (state.failReadback) { state.pendingReadbackFailure = Number(state.failReadback); state.failReadback = false; }
      if (state.dropReply) { state.dropReply = false; return req.socket.destroy(); }
      send(res, 200, '');
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  return { state, close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}

// Where the provider would forward a request for dnsName:port, or null. A listener needs a TCP
// HTTPS handler and a web handler; a public (Funnel) request also needs AllowFunnel.
export function forwardTarget(config, dnsName, port, { publicVantage = false } = {}) {
  const hostPort = `${dnsName}:${port}`;
  if (config.TCP?.[port]?.HTTPS !== true) return null;
  if (publicVantage && config.AllowFunnel?.[hostPort] !== true) return null;
  return config.Web?.[hostPort]?.Handlers?.['/']?.Proxy ?? null;
}
