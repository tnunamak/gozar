// Both live entry points exercise the shipped session CLI. Approval stays in the
// operator's private file. A catalog reply (including its bearer) never enters a report.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalHome } from '../packages/gozar-node/service-state.mjs';
import { consentBinding, peekConsentGrant } from '../packages/gozar-node/consent-token.mjs';
import { portListening } from '../packages/gozar-node/target-check.mjs';
import { startDummy } from './dummy-server.mjs';
import { acquireLiveLock, assertUnusedPort, canonical, routeBaseline } from './live-safety.mjs';
import { probe } from './probe.mjs';
import { command } from './process.mjs';
import { createPublicRelayTransport } from '../packages/gozar-node/public-relay.mjs';

const cli = fileURLToPath(new URL('../bin/gozar.mjs', import.meta.url));
const privateFile = { mode: 0o600, flag: 'wx' };
function parse(text) {
  // JSON syntax errors can quote part of a private approval or catalog.
  try { return JSON.parse(text); } catch { throw new Error('Expected a JSON object from the route command or its input file.'); }
}
const read = async file => parse(await readFile(file, 'utf8'));
const signals = ['SIGHUP', 'SIGINT', 'SIGTERM'];

// The CLI proves the route. Probe the actual MCP service separately over a fresh
// public DNS pin. A request from this computer is never a remote peer receipt.
async function relay({ origin, nonce, signal }) {
  const transport = await createPublicRelayTransport(origin, { signal, timeoutMs: 10_000 });
  await probe({ origin, nonce, request: transport.request });
  return { remote: false, resolvedIp: transport.resolvedIp, requests: transport.request.evidence.length };
}

export async function liveRoute(options, report, deps = {}) {
  const { route, 'query-file': input, 'approval-file': approvalFile } = options;
  assert.ok(['localhost-run', 'tailscale-funnel'].includes(route), 'The CLI can check public relay sessions only. Private routes need a host with a trusted peer executor.');
  assert.ok(input && approvalFile, 'Supply --query-file and --approval-file for the reviewed session before starting a live check.');
  const query = await read(input);
  assert.ok(Object.keys(query).every(key => ['schemaVersion', 'home', 'owner', 'providerId', 'target', 'usage', 'requirements'].includes(key)),
    'Use a session query without approval, credentials or a previous operation id.');
  assert.ok(query.usage?.kind === 'session' && query.requirements?.reach === 'internet' && query.requirements.transport === 'https',
    'The live check requires an internet HTTPS session.');
  assert.ok(isAbsolute(query.home) && query.owner && (!query.providerId || query.providerId === route),
    'Use a private absolute home, an owner and the selected provider.');
  const port = Number(/^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(query.target)?.[1]);
  assert.ok(port && port <= 65535, 'Use an unused loopback target on 127.0.0.1.');
  const info = await lstat(approvalFile);
  assert.ok(info.isFile() && !(info.mode & 0o077) && info.uid === process.getuid(), 'Use a private approval file owned by you.');
  const approval = await read(approvalFile);
  const binding = consentBinding(query, await canonicalHome(query.home), approval.disclosureRevision, approval.consentFactsDigest);
  const grant = await (deps.peek ?? peekConsentGrant)({ home: query.home, token: approval.candidateToken, binding });
  assert.ok(approval.kind === 'route' && grant?.adapterId === route && grant.consentFactsDigest === approval.consentFactsDigest,
    'Use the current route approval for the selected provider.');
  assert.ok(!await (deps.listening ?? portListening)(port), 'The echo server needs an unused loopback port.');
  await access(cli);
  await access(new URL('../packages/gozar-core/generated/gozar_core_bg.wasm', import.meta.url));
  const base = options['work-directory'] ? resolve(options['work-directory']) :
    process.env.GOZAR_TEST_TMPDIR ?? join(homedir(), '.cache', 'gozar', 'tests');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(base, 'gz-live-'));
  const queryFile = join(directory, 'query.json'), handleFile = join(directory, 'handle.json');
  const operationId = randomUUID();
  const invoke = async (name, ...args) => {
    report.commands.push(name);
    const result = await (deps.run ?? command)(process.execPath, [cli, name, ...args, '--json'], { timeoutMs: 150_000 });
    const reply = parse(result.stdout);
    if (result.code !== 0) {
      const error = new Error('gozar ' + name + ' failed (' + (reply.error?.code ?? result.code) + ')');
      error.route = reply.route;
      throw error;
    }
    return reply;
  };
  const baseline = deps.baseline ?? routeBaseline;
  const funnelBaseline = async () => {
    const rules = await baseline();
    assert.ok([443, 8443, 10000].some(candidate => {
      try { assertUnusedPort(rules, candidate); return true; } catch { return false; }
    }), 'All Funnel ports are occupied.');
    return rules;
  };
  const source = deps.signals ?? process;
  const interrupted = new AbortController();
  const stop = () => interrupted.abort(new Error('Live check interrupted'));
  const check = () => interrupted.signal.throwIfAborted();
  for (const signal of signals) source.on(signal, stop);
  let release, dummy, before, attempted = false, handle, saved = false, passed = false;
  const saveHandle = async () => {
    assert.equal(handle.kind, 'session');
    if (!saved) {
      await writeFile(handleFile, JSON.stringify({ home: query.home, handle }), privateFile);
      saved = true;
    }
  };
  report.directory = directory;
  try {
    // Use one immutable request for both calls. A fresh operation id also identifies
    // this run if the opening reply is lost before we can save its handle.
    await writeFile(queryFile, JSON.stringify({ ...query, providerId: route, operationId }), privateFile);
    const catalog = await invoke('catalog', '--query-file', queryFile);
    const offer = catalog.candidates.find(item => item.providerId === route);
    assert.ok(offer?.eligible && offer.setup.state === 'ready' && offer.candidateToken &&
      offer.disclosure.revision === approval.disclosureRevision && offer.consentFactsDigest === approval.consentFactsDigest,
    'Review a fresh catalog offer and its approval before running the check.');
    check();
    if (route === 'tailscale-funnel') await funnelBaseline();
    check();
    release = await acquireLiveLock(route);
    check();
    // Check again under the lock in case another run took the last port.
    if (route === 'tailscale-funnel') before = await funnelBaseline();
    check();
    dummy = await (deps.start ?? startDummy)({ port });
    await (deps.local ?? probe)({ origin: dummy.origin, nonce: dummy.nonce });
    check();
    attempted = true;
    const opened = await invoke('expose', '--query-file', queryFile, '--approval-file', approvalFile, '--wait', 'verified')
      .catch(error => { handle = error.route?.handle; throw error; });
    handle = opened.handle;
    check();
    await saveHandle();
    const status = await invoke('route-status', '--handle-file', handleFile);
    check();
    assert.deepEqual(status.handle, handle);
    assert.equal(status.state, 'usable');
    assert.equal(status.verification.status, 'verified');
    assert.equal(status.published, opened.published);
    assert.equal(new URL(status.published).protocol, 'https:');
    if (before) assertUnusedPort(before, Number(new URL(status.published).port || 443));
    report.realRoute = true;
    report.publicRelay = await (deps.relay ?? relay)({ origin: status.published, nonce: dummy.nonce, signal: interrupted.signal });
    check();
    report.outsideProof = true;
    report.remoteExecution = false;
    passed = true;
  } finally {
    // Finish an in-flight opening even on a signal. Closing by port or by pid could
    // stop someone else's session. Each finalizer runs even if another one failed.
    const errors = [];
    const finish = async action => { try { await action(); } catch (error) { errors.push(error); } };
    if (attempted) await finish(async () => {
      if (!handle) {
        const list = await invoke('routes', '--home', query.home, '--owner', query.owner);
        const owned = list.routes.filter(row => row.operationId === operationId);
        assert.equal(owned.length, 1, 'No unique recovery handle for the attempted session.');
        handle = owned[0].handle;
      }
      await saveHandle();
      const closed = await invoke('close', '--handle-file', handleFile);
      assert.deepEqual(closed.handle, handle);
      assert.equal(closed.cleanup.state, 'confirmed');
    });
    if (dummy) await finish(() => dummy.close());
    if (before) await finish(async () => assert.ok(canonical(await baseline()) === canonical(before), 'Tailscale rules changed during the check.'));
    if (release) await finish(release);
    for (const signal of signals) source.off(signal, stop);
    if (attempted) report.zeroOwnedResidue = errors.length === 0;
    if (errors.length) {
      report.cleanupError = errors.map(error => error.message).join(', ');
      throw new AggregateError(errors, 'Live check cleanup failed');
    }
    if (!options['work-directory'] && (passed || !attempted)) {
      await rm(directory, { recursive: true, force: true });
      delete report.directory;
    }
    check();
  }
}
