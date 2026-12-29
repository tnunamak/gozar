import { Resolver } from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable, Transform } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { safeOrigin } from './catalog.mjs';
import { failedProof, proofError } from './proof-failure.mjs';

export const PUBLIC_PROBE_MS = 7000;
const resolver = 'https://1.1.1.1/dns-query';
const ipv4Denied = new BlockList();
for (const [address, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]]) ipv4Denied.addSubnet(address,prefix,'ipv4');
const ipv6Global = new BlockList(); ipv6Global.addSubnet('2000::',3,'ipv6');
const ipv6Denied = new BlockList();
for (const [address,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20],['3ffe::',16]]) ipv6Denied.addSubnet(address,prefix,'ipv6');

// Fail closed on special-use ranges, mapped addresses, scope IDs and unknown address syntax.
export function isPublicIp(address) {
  if (typeof address !== 'string' || address.includes('%')) return false;
  const family = isIP(address);
  if (family === 4) return !ipv4Denied.check(address,'ipv4');
  return family === 6 && ipv6Global.check(address,'ipv6') && !ipv6Denied.check(address,'ipv6');
}

const headerNames = ['server','via','date','content-type','content-length','cache-control','age','x-cache','x-served-by','x-request-id'];
function headersForEvidence(headers) {
  return Object.fromEntries(headerNames.filter(name => headers[name] !== undefined).map(name => [name, String(headers[name]).slice(0,2048)]));
}

// https.request ignores proxy environment variables; an isolated agent prevents ambient agent/proxy reuse.
function pinnedResponse(url, address, options = {}, evidence = []) {
  return new Promise((resolve,reject) => {
    const limit = Math.min(options.maxResponseBytes ?? 65536,1048576);
    let received = 0, responseStarted = false, bodyStream;
    const reached = step => { if (options.progress?.request) options.progress.step = step; };
    reached('connect');
    const request = https.request({ hostname: url.hostname, port: url.port || 443, path: url.pathname + url.search,
      method: options.method ?? 'GET', headers: options.headers, servername: isIP(url.hostname) ? undefined : url.hostname,
      rejectUnauthorized: true, agent: false, signal: options.signal,
      lookup: (_name, lookupOptions, callback) => lookupOptions.all ? callback(null,[{address,family:isIP(address)}]) : callback(null,address,isIP(address)),
    }, response => {
      responseStarted = true;
      reached('answer');
      if (response.socket.remoteAddress !== address || !response.socket.authorized) { clearTimeout(deadline); response.destroy(); request.destroy(); reject(proofError('PEER_MISMATCH', 'Pinned TLS peer or certificate validation mismatch')); return; }
      if (response.statusCode >= 300 && response.statusCode < 400) { clearTimeout(deadline); response.destroy(); request.destroy(); reject(proofError('REDIRECT', 'Public relay redirects are not admitted')); return; }
      evidence.push({ resolvedIp: address, tlsServername: url.hostname, tlsProtocol: response.socket.getProtocol(), status: response.statusCode,
        relayHeaders: headersForEvidence(response.headers), observedAtMs: Date.now() });
      const bounded = new Transform({ transform(chunk,_encoding,callback) {
        received += chunk.length;
        callback(received > limit ? proofError('TOO_LARGE', 'Public response exceeds byte limit') : null, received > limit ? undefined : chunk);
      } });
      bodyStream = bounded;
      response.once('end',()=>clearTimeout(deadline));
      response.on('error',error => bounded.destroy(error));
      bounded.on('close',() => { clearTimeout(deadline); response.destroy(); request.destroy(); });
      response.pipe(bounded);
      const headers = new Headers();
      for (const [name,value] of Object.entries(response.headers)) if (value !== undefined) {
        for (const item of Array.isArray(value) ? value : [value]) headers.append(name,item);
      }
      if ([204,205].includes(response.statusCode)) { response.resume(); bounded.resume(); resolve(new Response(null,{ status: response.statusCode, headers })); }
      else resolve(new Response(Readable.toWeb(bounded),{ status: response.statusCode, headers }));
    });
    const timeoutMs = options.timeoutMs ?? 10000;
    const deadline = setTimeout(() => request.destroy(Object.assign(proofError('TIMEOUT', 'Public network request timed out'), { limit: { name: 'request', ms: timeoutMs } })),timeoutMs);
    request.on('socket', socket => { socket.once('connect', () => reached('tls')); socket.once('secureConnect', () => reached('request')); });
    request.on('error',error => { clearTimeout(deadline); if (bodyStream) bodyStream.destroy(error); else if (!responseStarted) reject(error); });
    request.end(options.body);
  });
}

// One connection to the resolver can fail to open while another, made at the same moment, opens in milliseconds. Waiting
// for it spends the whole probe limit, so a question with no answer yet is asked again on a second connection. The first
// usable answer counts and ends the other; when both fail, the reason that says most counts. A question that fails at once
// is not asked again. Both connections share one time limit.
const secondLookupAfterMs = 500;

// Which of two failures a person reads must not depend on which came first. From most to least useful to them: the address
// itself is wrong, the name server refuses the name, the name server gives no proper answer, no connection to it, no time left.
const says = error => {
  const reason = String(error.proofReason ?? error.cause?.code ?? error.code ?? '');
  const rank = reason === 'DNS_PRIVATE_ADDRESS' ? 0 : reason.startsWith('DNS_') ? 1 : ['', 'TIMEOUT', 'ABORT_ERR'].includes(reason) ? 4 : error.proofReason ? 2 : 3;
  return [rank, reason];
};
const clearest = failures => failures.reduce((best, error) => {
  const [a, b] = [says(error), says(best)];
  return a[0] < b[0] || a[0] === b[0] && a[1] < b[1] ? error : best;
});

function askResolver(endpoint, read, { signal, timeoutMs }) {
  const settled = new AbortController(), began = performance.now();
  const ask = async () => {
    const leftMs = Math.max(1, timeoutMs - (performance.now() - began));
    const response = await pinnedResponse(endpoint,'1.1.1.1',{ signal: AbortSignal.any([settled.signal, ...(signal ? [signal] : [])]), timeoutMs: leftMs, maxResponseBytes: 32768, headers: { accept:'application/dns-json' } });
    if (response.status !== 200) throw proofError(`HTTP_${response.status}`, 'Public DNS resolver failed');
    const document = await json(response, 'Public DNS response is invalid');
    return read(document);
  };
  return new Promise((resolve,reject) => {
    const failures = []; let open = 0, second;
    const end = () => { clearTimeout(second); settled.abort(); };
    const run = () => { open++; ask().then(answer => { end(); resolve(answer); }, error => { if (error.limit?.name === 'request') error.limit.ms = timeoutMs; failures.push(error); if (--open === 0) { end(); reject(clearest(failures)); } }); };
    second = setTimeout(run, secondLookupAfterMs);
    signal?.addEventListener('abort', end, { once: true });
    run();
  });
}

export async function resolvePublicOrigin(value, { signal, timeoutMs = 10000 } = {}) {
  const origin = safeOrigin(value), url = new URL(origin);
  if (url.protocol !== 'https:' || isIP(url.hostname.replace(/^\[|\]$/g,''))) throw new Error('Public relay verification requires an HTTPS DNS hostname');
  // A failed question ends the other one too.
  const ended = new AbortController(), either = AbortSignal.any([ended.signal, ...(signal ? [signal] : [])]);
  const answers = await Promise.all([1,28].map(async type => {
    const endpoint = new URL(resolver); endpoint.searchParams.set('name',url.hostname); endpoint.searchParams.set('type',String(type));
    return askResolver(endpoint,document => {
      if (![0,3].includes(document?.Status) || document.TC === true) throw proofError(document?.TC === true ? 'DNS_TRUNCATED' : Number.isInteger(document?.Status) ? `DNS_STATUS_${document.Status}` : 'BAD_ANSWER', 'Public DNS answer failed or was truncated');
      const listed = document.Answer ?? [];
      if (!Array.isArray(listed) || listed.some(answer => !answer || typeof answer !== 'object')) throw proofError('BAD_ANSWER', 'Public DNS answer is not a list of records');
      const addresses = listed.filter(answer => answer.type === type).map(answer => answer.data);
      if (addresses.some(address => !isPublicIp(address))) throw proofError('DNS_PRIVATE_ADDRESS', 'Public DNS returned a nonpublic IP address');
      return addresses;
    },{ signal: either, timeoutMs });
  })).catch(error => { throw signal?.aborted && signal.reason instanceof Error ? signal.reason : error; }) // a caller who gave up reads that
    .finally(() => ended.abort());
  const addresses = [...new Set(answers.flat())];
  if (!addresses.length) throw proofError('DNS_NO_ADDRESS', 'Public DNS returned no usable public address');
  return { origin, hostname:url.hostname, resolver, resolvedIp:addresses[0], addresses, publicDns:true };
}

export function createPinnedPublicRequest({ origin: value, resolvedIp, timeoutMs = 10000, signal, progress } = {}) {
  const origin = safeOrigin(value);
  if (!origin.startsWith('https:') || !isPublicIp(resolvedIp)) throw new Error('An HTTPS origin and approved public IP are required');
  const evidence = [];
  const request = (value, options = {}) => {
    const url = new URL(value,origin);
    if (url.origin !== origin || url.username || url.password || url.hash) throw new Error('Request is outside the approved public origin');
    const declaredHost = Object.entries(options.headers ?? {}).find(([name]) => name.toLowerCase() === 'host');
    if (declaredHost && declaredHost[1] !== url.host) throw new Error('Host header differs from approved TLS origin');
    return pinnedResponse(url,resolvedIp,{ timeoutMs, signal, progress, ...options },evidence);
  };
  request.evidence = evidence;
  request.origin = origin; request.resolvedIp = resolvedIp; request.tlsServername = new URL(origin).hostname;
  return request;
}

export async function createPublicRelayTransport(origin,options = {}) {
  const resolution = await resolvePublicOrigin(origin,options);
  const request = createPinnedPublicRequest({ ...resolution, timeoutMs:options.timeoutMs, signal:options.signal, progress:options.progress });
  return { ...resolution, networkPath:'public-relay', tlsServername:resolution.hostname, request, evidence:request.evidence };
}

// The pinned resolver can be out of reach on a network that works (a company may block it). Then nothing says whether the address is
// still there, and nothing would ever end the waiting. So the name server that this computer uses is asked too, for evidence
// only: what it says can show that the address is gone, never that the address is good.
const secondLookAfterMs = 1500;
// A name that always exists (RFC 2606). A name server without a network can deny every name; one that knows this one works.
const knownName = 'example.com';

/** The addresses that this computer's own name server gives for a name: none when it says there are none, null when it does not answer. */
async function systemNameServer(hostname, { signal } = {}) {
  const server = new Resolver({ timeout: 1000, tries: 1 }), cancel = () => server.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const answers = await Promise.allSettled([server.resolve4(hostname), server.resolve6(hostname)]);
    const addresses = answers.flatMap(answer => answer.value ?? []);
    return addresses.length || answers.every(answer => ['ENOTFOUND', 'ENODATA'].includes(answer.reason?.code)) ? addresses : null;
  } finally { signal?.removeEventListener('abort', cancel); }
}

/** The proof error that shows that the address does not lead to this app any more, or null: then nothing is known. */
async function evidenceOfLoss(origin, { challenge, nameServer, signal }) {
  const addresses = await nameServer(new URL(origin).hostname, { signal });
  if (!addresses) return null;
  if (!addresses.length) return (await nameServer(knownName, { signal }))?.length ? proofError('DNS_NO_ADDRESS', 'The name server of this computer does not know the address') : null;
  const resolvedIp = addresses.find(isPublicIp);
  if (!resolvedIp) return null;
  try {
    const answer = await createPinnedPublicRequest({ origin, resolvedIp, signal, timeoutMs: 2000 })(origin + challenge.identityPath);
    if (answer.status !== 200) { closeBody(answer); return proofError(`HTTP_${answer.status}`, `Public endpoint returned HTTP ${answer.status}`); }
    return (await json(answer, 'Public endpoint returned invalid JSON')).nonce === challenge.nonce ? null : proofError('WRONG_INSTANCE', 'Public route points to a different instance');
  } catch (error) {
    // Only an answer under the certificate of the address is evidence. No answer, or another certificate, can be the network.
    return error.proofReason && !['TIMEOUT', 'PEER_MISMATCH'].includes(error.proofReason) ? error : null;
  }
}

// An answer nobody will read must not hold its connection until the time limit.
const closeBody = response => { response.body?.cancel?.()?.catch(() => {}); };

// Only text that is not JSON is a bad answer. A body that was cut off, too large or late keeps its own reason and limit.
async function json(response, invalid) {
  try { return await response.json(); } catch (error) { throw error instanceof SyntaxError ? proofError('BAD_ANSWER', invalid) : error; }
}

// A failed lookup is evidence about the address only when the resolver gave a definite answer.
export const resolverUnavailable = failure => failure?.step === 'name-server' &&
  !['DNS_NO_ADDRESS', 'DNS_PRIVATE_ADDRESS'].includes(failure.reason);

export class PublicRelayVerifier {
  constructor({ protocolProbe, nameServer = systemNameServer, now = () => Math.floor(performance.timeOrigin + performance.now()) } = {}) { this.vantages = ['public']; this.protocolProbe = protocolProbe; this.nameServer = nameServer; this.now = now; }
  /** Resolve the address through the pinned resolver. While that is out of reach, look for evidence that the address is gone. */
  async reach(origin, { challenge, signal, timeoutMs, progress }) {
    const over = new AbortController(), looking = new AbortController(), began = performance.now();
    const either = other => AbortSignal.any([other.signal, ...(signal ? [signal] : [])]);
    // Allow a slow pinned answer until the final second of the proof.
    const secondLookWithinMs = Math.max(0, timeoutMs - 1000);
    const left = () => Math.max(0, secondLookWithinMs - (performance.now() - began));
    const rest = ms => delay(ms, null, { signal: either(looking) });
    let look;
    const secondLook = () => look ??= evidenceOfLoss(origin, { challenge, nameServer: this.nameServer, signal: either(looking) }).catch(() => null);
    const tell = error => { if (error.proofReason !== 'DNS_NO_ADDRESS') Object.assign(progress, { step: 'answer', request: 'identity' }); return error; };
    const pinned = createPublicRelayTransport(origin, { signal: either(over), timeoutMs, progress });
    // Still no answer after some time: look, and tell what was found just before the proof would end.
    const late = rest(secondLookAfterMs).then(secondLook).then(async lost => { if (!lost) return pinned; await rest(left()); throw tell(lost); });
    late.catch(() => {});
    try { return await Promise.race([pinned, late]); }
    catch (error) {
      over.abort();
      if (signal?.aborted || !resolverUnavailable(failedProof(error, { progress, elapsedMs: 0 }))) throw error;
      const lost = await Promise.race([secondLook(), rest(left()).catch(() => null)]);
      throw lost ? tell(lost) : error;
    } finally { looking.abort(); }
  }
  async verify({ origin, vantage, authorization, challenge, requirements, signal, networkTimeoutMs = 10000, progress = {} }) {
    if (vantage !== 'public' || authorization.allowPublicRelay !== true) throw new Error('Public relay authority is not enabled');
    Object.assign(progress, { step: 'name-server', request: null });
    const transport = await this.reach(origin, { challenge, signal, timeoutMs: networkTimeoutMs, progress });
    // The resolver answered a moment ago, so the network works: a host that nothing leads to is about the address.
    const request = (...args) => transport.request(...args).catch(error => { throw error.code === 'EHOSTUNREACH' ? proofError('HOST_UNREACHABLE', 'Nothing leads to the host of the address') : error; });
    Object.assign(progress, { step: 'connect', request: 'identity' });
    const answer = await request(origin+challenge.identityPath);
    if (answer.status !== 200) { closeBody(answer); throw proofError(`HTTP_${answer.status}`, `Public endpoint returned HTTP ${answer.status}`); }
    const identity = await json(answer, 'Public endpoint returned invalid JSON');
    if (identity.nonce !== challenge.nonce) throw proofError('WRONG_INSTANCE', 'Public route points to a different instance');
    let sse = false;
    const events = [];
    if (requirements.sse) {
      Object.assign(progress, { step: 'connect', request: 'stream' });
      const response = await request(origin+challenge.streamPath,{ headers:{accept:'text/event-stream'},maxResponseBytes:4096 });
      if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/event-stream')) { closeBody(response); throw proofError(response.status === 200 ? 'NOT_A_STREAM' : `HTTP_${response.status}`, 'Public timed SSE endpoint unavailable'); }
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += new TextDecoder().decode(chunk);
        while (buffer.includes('\n\n')) {
          const end = buffer.indexOf('\n\n'), frame=buffer.slice(0,end); buffer=buffer.slice(end+2);
          if (!frame.startsWith('data: ')) throw proofError('BAD_FRAME', 'Public SSE frame is invalid');
          let event; try { event=JSON.parse(frame.slice(6)); } catch { throw proofError('BAD_FRAME', 'Public SSE JSON is invalid'); }
          const at=performance.now();
          if (event.nonce !== challenge.nonce || event.sequence !== events.length || (events.length && at-events.at(-1)<80)) throw proofError(event.nonce !== challenge.nonce ? 'WRONG_INSTANCE' : event.sequence !== events.length ? 'BAD_SEQUENCE' : 'FRAMES_BUFFERED', 'Public SSE instance changed or frames were buffered');
          events.push(at);
        }
      }
      if (events.length !== 3) throw proofError('STREAM_INCOMPLETE', 'Public timed SSE sequence incomplete');
      sse=true;
    }
    let protocols = { streamableHttp:false, oauthDcr:false };
    if (requirements.streamableHttp || requirements.oauthDcr) {
      Object.assign(progress, { step: 'connect', request: 'application' });
      if (!this.protocolProbe) throw new Error('Requested application protocol checks need a trusted probe profile');
      protocols = await this.protocolProbe({ origin, request: transport.request, requirements, signal });
      if ((requirements.streamableHttp && protocols.streamableHttp !== true) || (requirements.oauthDcr && protocols.oauthDcr !== true)) throw new Error('Requested application protocol verification failed');
    }
    const observedAtMs=this.now();
    const metadata = { networkPath:'public-relay',remote:false,publicDns:true,resolver:transport.resolver,resolvedIp:transport.resolvedIp,
      tlsServername:transport.tlsServername,relayHeaders:transport.evidence.map(item=>item.relayHeaders),requests:transport.evidence };
    return { probeReceipt:{ nonceRef:authorization.nonceRef,verifierRef:authorization.verifierRef,origin,vantage:'public',observedAtMs,
      expiresAtMs:Math.min(observedAtMs+30000,authorization.expiresAtMs),tls:true,instanceMatched:true,sse,
      streamableHttp:protocols.streamableHttp===true,oauthDcr:protocols.oauthDcr===true,...metadata },provenance:metadata };
  }
}
