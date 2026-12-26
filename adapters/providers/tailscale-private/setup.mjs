// Serve and Funnel use the same daemon and account. Setup observes that shared
// identity and its permissions. The route lifecycle owns the mappings.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { shellLine } from '../../../packages/gozar-node/setup-approval.mjs';
import { EffectDriver } from '../../../packages/gozar-node/driver.mjs';
import { setupCopyFor, actionDigest, effectError } from '../../../packages/gozar-node/adapter-runtime.mjs';
import { supportedPlatform } from '../../../packages/gozar-node/platform.mjs';
import { createProgramResolver } from '../_shared/tailscale-program.mjs';
import { queryFeature } from '../_shared/tailscale-localapi.mjs';

const statusArgs = ['status', '--json', '--peers=false'];
const loginArgs = ['up', '--timeout=12s', '--json'];
const configArgs = ['serve', 'status', '--json'];
const adminMachines = 'https://login.tailscale.com/admin/machines';
const adminDns = 'https://login.tailscale.com/admin/dns';
const artifacts = JSON.parse(readFileSync(new URL('./install-artifacts.json', import.meta.url), 'utf8'));
const displayLifetimeMs = 10 * 60_000;
// How long a state that Tailscale passes through by itself is waited for before the person is asked to look at it.
// Shorter than the 30 seconds that `forward` waits for a setup without a step.
const settlingMs = 20_000;
// After an answer without a page, the control server is asked again at most this often.
const askAgainMs = 60_000;
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const domain = value => typeof value === 'string' && /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(value);
const loginName = value => typeof value === 'string' && /^[^\s\u0000-\u001f@]{1,150}@[^\s\u0000-\u001f@]{1,100}$/.test(value);
const readJson = stdout => {
  try { const value = JSON.parse(stdout); return object(value) ? value : null; } catch { return null; }
};
const statusFailure = value => {
  if (/\bcommand not found\b/i.test(value)) return 'install';
  if (/\b(?:access denied|permission denied|not an operator)\b/i.test(value)) return 'operator';
  if (/\b(?:failed to connect to local tailscaled|tailscaled (?:is not running|does not appear to be running))\b/i.test(value)) return 'daemon';
  return 'unavailable';
};
const authFailure = value => {
  if (/\b(?:auth(?:entication|orization)? (?:URL|link|request) (?:has )?expired|login (?:link|request) (?:has )?expired)\b/i.test(value)) return 'expired';
  if (/\b(?:login|authentication|authorization) (?:was )?(?:denied|rejected)\b/i.test(value)) return 'denied';
  return null;
};

async function run(ctx, args, timeoutMs = 5000) {
  const socket = process.env.GOZAR_TAILSCALED_SOCKET;
  const options = { program: 'tailscale', args: socket ? ['--socket=' + socket, ...args] : args, timeoutMs, maxOutputBytes: 65536 };
  try {
    const result = ctx.dispatchEffect
      ? await ctx.dispatchEffect(args === loginArgs
        ? { kind: 'spawn', operation: 'run', input: { program: options.program, args, longRunning: false } }
        : { kind: 'recipe', operation: 'probe', input: { recipe: { kind: 'spawn', ...options, parser: { kind: 'exit-code' } } } })
      : await new EffectDriver({ adapters: [], journal: {}, sessionId: 'tailscale-setup', resolveProgram: createProgramResolver({ platform: ctx.platform }) }).runProcess(options);
    if (typeof result?.stdout !== 'string' || typeof result?.stderr !== 'string' ||
        !Number.isInteger(result.exitCode) || Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > options.maxOutputBytes)
      return { problem: 'unavailable' };
    const parsed = readJson(result.stdout);
    return {
      doc: parsed, exitCode: result.exitCode,
      problem: result.exitCode === 0 ? null : statusFailure(result.stderr),
      authorization: authFailure(result.stderr),
    };
  } catch (error) {
    return { problem: error?.code === 'ENOENT' ? 'install' : error?.code === 'EACCES' ? 'operator' : 'unavailable' };
  }
}

// AuthURL is a transient provider handoff. Compare a fingerprint and never use
// stdout, stderr or a browser return as proof of authorization.
function handoffOf(document) {
  if (typeof document?.AuthURL !== 'string' || document.AuthURL.length > 2048) return null;
  try {
    const url = new URL(document.AuthURL);
    if (url.origin === 'https://login.tailscale.com' && url.pathname.startsWith('/a/') &&
        !url.username && !url.password && !url.hash) return url.href;
  } catch { /* Invalid provider handoff. */ }
  return null;
}

function joinedIdentity(status) {
  const self = status.Self;
  const user = status.User?.[self?.UserID];
  const host = typeof self?.DNSName === 'string' ? self.DNSName.replace(/\.$/, '').toLowerCase() : null;
  const tailnet = status.CurrentTailnet?.MagicDNSSuffix?.toLowerCase?.();
  if (typeof self?.ID !== 'string' || !/^[\w-]{1,128}$/.test(self.ID) ||
      !Number.isSafeInteger(self.UserID) || user?.ID !== self.UserID || !loginName(user.LoginName) ||
      !domain(tailnet) || !domain(host) || !host.endsWith('.' + tailnet)) return null;
  return { node: self.ID, user: self.UserID, account: user.LoginName, tailnet, host };
}

function portInUse(config, port) {
  return [config, ...Object.values(config.Foreground ?? {}), ...Object.values(config.Services ?? {})].some(entry =>
    Object.hasOwn(entry?.TCP ?? {}, port) ||
    [...Object.keys(entry?.Web ?? {}), ...Object.keys(entry?.AllowFunnel ?? {})].some(name => name.endsWith(':' + port)));
}

// Both adapters drive the one local daemon. Avoid overlapping login subprocesses
// within this runtime. Each approved dispatch also re-reads the daemon state.
let loginRunning = false;
let handoffWindow;
// By setup: the control server's last answer, so that a look every two seconds does not ask it every time.
const approvals = new Map();
// By setup: since when it waits without a step for the person. Such waits in a row share one time, because `forward` counts them as one.
const waits = new Map();
const forget = operation => { approvals.delete(operation.id); waits.delete(operation.id); };

/**
 * True for the first seconds in which this setup waits for something that Tailscale does by itself. After them the person gets a
 * step, and the next thing to wait for gets a time of its own.
 */
function settles(ctx, operation, what) {
  const now = ctx.now();
  let wait = waits.get(operation.id);
  if (!wait || (wait.over && wait.what !== what)) waits.set(operation.id, wait = { since: now });
  wait.what = what; wait.over = now - wait.since >= settlingMs;
  return !wait.over;
}

/** The page (`url`) where the person allows `feature`, or that it is allowed already (`complete`), or neither when Tailscale names none. */
async function approvalFor(ctx, operation, node, feature) {
  const key = JSON.stringify([ctx.home, operation.id, node, feature]), now = ctx.now();
  const last = approvals.get(operation.id);
  if (last?.key === key && now < last.until) return last;
  const answer = await queryFeature(ctx, feature).catch(() => null);
  const asked = { key, until: now + (answer?.url ? displayLifetimeMs : askAgainMs), url: answer?.url, complete: answer?.complete };
  approvals.set(operation.id, asked);
  return asked;
}

// These are instructions for a person, never commands Gozar executes.
export function tailscalePlatformHelp(platform, { systemd, username } = {}) {
  const daemonCommand = platform === 'linux' && systemd ? ['sudo', 'systemctl', 'start', 'tailscaled'] : undefined;
  const operatorCommand = platform === 'linux' && typeof username === 'string' && username &&
    username !== 'root' && !/[\x00-\x1f\x7f]/.test(username)
    ? ['sudo', 'tailscale', 'set', '--operator=' + username] : undefined;
  const daemonText = platform === 'darwin' ? 'Open the Tailscale app and connect it.'
    : 'Ask the administrator to start the installed Tailscale service.';
  const operatorText = platform === 'darwin' ? 'Open the Tailscale app in the same user session and check access.'
    : 'Ask the administrator to allow the account running Gozar to use Tailscale.';
  const help = (text, command) => ({ text: command ? text + ' Run: ' + shellLine(command) : text, ...(command ? { command } : {}) });
  return {daemon:help(daemonText, daemonCommand), operator:help(operatorText, operatorCommand)};
}

function localHelp(platform) {
  let username = null;
  if (platform === 'linux') {
    try { const user = userInfo(); if (user.uid !== 0) username = user.username; } catch { /* no command */ }
  }
  return tailscalePlatformHelp(platform, { systemd: platform === 'linux' && existsSync('/run/systemd/system'), username });
}

export function tailscaleSetup(definition, wrapped, base) {
  const funnel = definition.id === 'tailscale-funnel';
  const action = (id, label, fields, actor, permission, verification, purpose = 'configure', subject = null) => {
    const { href, browser, ...safe } = fields;
    const stable = { id, label, disclosure: definition.disclosure, ...safe,
      step: { actor, permission: { id, label: permission }, verification, purpose } };
    const approved = { ...stable, ...(browser || !href ? {} : { href }) };
    return { ...stable, digest: actionDigest(approved, subject), ...setupCopyFor(definition, id),
      ...(href ? { href } : {}), ...(browser ? { step: { ...stable.step, browser } } : {}) };
  };
  // `declared` is what the text asks for, as fields of its own: the command to run, or the page to open.
  const instructions = (id, label, text, actor = 'owner', verification = 'host', declared = {}) =>
    action(id, label, { kind: 'instructions', instructions: text, ...declared }, actor, label, verification);
  const install = ctx => {
    const architecture = ctx.architecture ?? process.arch;
    const artifact = ['x64', 'arm64'].includes(architecture)
      ? (ctx.platform === 'darwin' ? artifacts.darwin : artifacts[ctx.platform]?.[architecture])
      : null;
    const instructionsText = 'Install the signed Tailscale app or operating-system package from https://tailscale.com/download. If this host cannot install the artifact, use the platform installer. Reopen setup to check the CLI.';
    if (ctx.mayInstall === false) return action('tailscale-install', 'Install Tailscale', { kind: 'open-url', href: 'https://tailscale.com/download', help: instructionsText },
      'owner', 'Install Tailscale', 'host');
    if (!artifact) return instructions('tailscale-install', 'Install Tailscale', instructionsText, 'owner', 'host', { href: 'https://tailscale.com/download' });
    return action('tailscale-install', 'Install the Tailscale CLI and daemon', {
      kind: 'install-artifact', instructions: instructionsText, artifact: { ...artifact, platform: ctx.platform, architecture },
      effects: { writes: [ctx.platform === 'darwin' ? '/Applications/Tailscale.app and system extension' : 'Tailscale executables and service files'],
        networkOrigins: ['https://pkgs.tailscale.com'], requiresPrivilege: true, restartRequired: ctx.platform === 'darwin' },
    }, 'administrator', 'Install the signed Tailscale distribution for this platform', 'host');
  };
  const helpStep = (ctx, name, label) => {
    const help = localHelp(ctx.platform)[name];
    const step = instructions('tailscale-' + name, label, help.text, 'administrator', 'host',
      help.command ? { command: help.command } : {});
    // The same safe, platform-specific words are what the app renders first.
    return { ...step, ...(step.person ? { person: { ...step.person, obtainHelp: help.text } } : {}) };
  };
  const operator = ctx => helpStep(ctx, 'operator', 'Allow the local user to operate Tailscale');
  const daemon = ctx => helpStep(ctx, 'daemon', 'Start tailscaled');
  const unavailable = instructions('tailscale-status', 'Recheck the Tailscale daemon', 'Check whether tailscaled is responding, then refresh setup. Provider status is unavailable.');

  const admin = (id, label, href, help) => action(id, label, { kind: 'open-url', href, help },
    'administrator', label, 'provider');
  const startLogin = (fingerprint, operationId) => action('tailscale-login', 'Start Tailscale sign-in', {
    kind: 'gozar-runs',
    help: 'Start interactive sign-in. Browser approval can enroll this node. Gozar then shows the account and the node, and asks if they are the intended ones. Gozar retains the node when setup is cancelled. If the local service denies access, ask the administrator to allow the account running Gozar before retrying.',
    effects: { writes: ['Local Tailscale sign-in state'], networkOrigins: ['https://login.tailscale.com'], requiresPrivilege: false, restartRequired: false },
  }, 'machine', 'Start an interactive sign-in', 'provider', 'authorize', [fingerprint, operationId]);

  // Tailscale's own page for what this route needs, one approval in the browser. Without such a page (an older tailscaled,
  // no permission, no answer) the person gets `page`, the administrator page for the one thing that is missing.
  async function allow(ctx, operation, outcome, identity, page, missing) {
    const answer = await approvalFor(ctx, operation, identity.node, funnel ? 'funnel' : 'serve');
    if (answer.url) waits.delete(operation.id);
    if (answer.url) return outcome('pending', action('tailscale-enable', funnel ? 'Allow Funnel in your browser' : 'Allow HTTPS certificates in your browser', {
      kind: 'open-url', href: answer.url,
      browser: { expiresAt: new Date(answer.until).toISOString(), pollAfterMs: 2000 },
      help: `Tailscale’s page turns on what ${funnel ? 'Funnel needs: HTTPS certificates, and Funnel for this node' : 'an HTTPS address needs: certificates for this tailnet'}. An owner or administrator of the tailnet can approve it. Certificate hostnames are published in transparency logs. This opens no address. Gozar checks the daemon independently after the approval.`,
    }, 'owner', funnel ? 'Allow Funnel for this node' : 'Allow HTTPS certificates for this tailnet', 'provider', 'authorize', [identity.node, sha(answer.url)]), missing);
    if (answer.complete && settles(ctx, operation, 'allowed'))
      return outcome('pending', null, 'Tailscale allows it. This node has not received the permission yet.', 'tailscale-enable', 'provider');
    return outcome('blocked', page, missing);
  }

  async function observeSetup(ctx, operation) {
    const outcome = (state, nextAction, summary, stepId = nextAction?.id ?? 'tailscale-ready', source = nextAction?.step.verification ?? 'provider') =>
      ({ state, nextAction, evidence: { operationId: operation.id, stepId, source, observedAt: new Date(ctx.now()).toISOString(), summary } });
    const blocked = (nextAction, summary = nextAction.instructions) => outcome('blocked', nextAction, summary);
    if (operation.cancelled) forget(operation);
    if (operation.cancelled) return outcome('complete', null, 'Setup paused. Tailscale membership and shared settings are retained.', 'tailscale-retained', 'host');
    if (operation.lastActionId === null) return outcome('authorization-required', entry, entry.help);
    if (!supportedPlatform(ctx.platform)) return outcome('blocked', null, 'Tailscale route setup is unavailable on this platform.', 'tailscale-platform', 'host');
    const result = await run(ctx, statusArgs);
    const status = result.doc;
    if (!status?.BackendState) {
      const next = result.problem === 'install' ? install(ctx) : (result.problem === 'operator' ? operator(ctx) : result.problem === 'daemon' ? daemon(ctx) : unavailable);
      return blocked(next);
    }

    if (status.BackendState === 'Running' && result.exitCode !== 0) return blocked(unavailable);
    const configuration = await ctx.configurationPresence();
    const values = configuration?.values;
    const sameAttempt = handoffWindow?.operationId === operation.id && handoffWindow.home === ctx.home &&
      handoffWindow.scopeId === configuration?.scopeId;

    if (status.BackendState === 'NeedsLogin') {
      const href = handoffOf(status);
      const fingerprint = href ? sha(href) : null;
      const next = startLogin(fingerprint, operation.id);
      const rejection = result.authorization ?? (Array.isArray(status.Health) ? authFailure(status.Health.filter(item => typeof item === 'string').join(' ')) : null)
        ?? (sameAttempt ? handoffWindow.failure : null);
      if (rejection) return outcome(rejection, next, rejection === 'denied' ? 'Tailscale reported that authorization was denied.' : 'Tailscale reported that the sign-in link expired.');
      if (loginRunning) return outcome('pending', null, 'The local sign-in command is still running.');
      if (!href) return outcome('authorization-required', next, 'The local daemon requires sign-in.');
      if (!sameAttempt || handoffWindow.fingerprint !== fingerprint)
        return outcome('pending', instructions('tailscale-existing-sign-in', 'Finish the current sign-in in the Tailscale app',
          'Tailscale already has a sign-in in progress. Continue from the original browser window or the Tailscale app. On Linux, use tailscale up in the local terminal to show the pending link. Refresh here to verify the joined node.', 'owner', 'provider', { command: ['tailscale', 'up'] }),
        'This setup cannot verify that it initiated the current sign-in.');
      if (ctx.now() >= handoffWindow.expiresAt)
        return outcome('expired', next, 'Gozar’s display window for this sign-in link elapsed. Ask the daemon for a new link.');
      const browser = { expiresAt: new Date(handoffWindow.expiresAt).toISOString(), pollAfterMs: 2000 };
      const open = action('tailscale-browser', 'Approve Tailscale sign-in in your browser', {
        kind: 'open-url', href, browser, help: 'Sign in with the account you want to use, or create one there. Gozar checks the daemon independently after browser approval.',
      }, 'owner', 'Authorize this node in the tailnet you sign in to', 'provider', 'authorize', fingerprint);
      return outcome('pending', open, 'Tailscale is waiting for sign-in.');
    }
    if (status.BackendState === 'NeedsMachineAuth') return outcome('pending',
      admin('tailscale-node-approval', 'Ask a tailnet administrator to approve this node', adminMachines,
        'In Machines, verify that this device belongs to the intended user and tailnet before approving. Refresh here to verify the node status.'),
      'Tailscale is waiting for machine approval.');
    if (!['Starting', 'Running'].includes(status.BackendState)) waits.delete(operation.id);
    if (status.BackendState === 'Starting' && settles(ctx, operation, 'starting'))
      return outcome('pending', null, 'Tailscale is starting.', 'tailscale-daemon', 'host');
    if (status.BackendState !== 'Running') return blocked(daemon(ctx), 'Tailscale is stopped or starting. Check the service and refresh setup.');

    const identity = joinedIdentity(status);
    if (!identity) {
      if (settles(ctx, operation, 'identity')) return outcome('pending', null, 'Tailscale has not reported this node’s account and name yet.', 'tailscale-identity-mismatch', 'provider');
      return blocked(instructions('tailscale-identity-mismatch', 'Check the Tailscale account, tailnet and node',
        'Tailscale runs, but does not say which user and name this node has. Check in the Tailscale app that this device is signed in to your own user. Gozar needs a current node ID, its DNS name and its matching user record.', 'owner', 'provider'));
    }
    const choice = sha(identity);
    if (values?.['tailscale-node'] !== choice) {
      const next = action('tailscale-node', 'Confirm the observed Tailscale node', { kind: 'provide-value', valueFormat: 'text',
        valueLabel: 'Tailscale node', required: true }, 'owner', 'Select the exact observed node', 'provider', 'authorize', choice);
      waits.delete(operation.id);
      next.step.options = [{ label: `${identity.host} (${identity.account})`, value: choice }];
      return outcome('authorization-required', next, 'The daemon reports a running node. The person confirms that its account and name are the intended ones.');
    }
    if (status.CurrentTailnet.MagicDNSEnabled !== true) return allow(ctx, operation, outcome, identity,
      admin('tailscale-magicdns', 'Enable MagicDNS in the intended tailnet', adminDns,
        'A tailnet administrator can enable MagicDNS on the DNS page. Refresh setup to check the daemon’s DNS settings.'), 'MagicDNS is disabled for the current tailnet.');
    const caps = status.Self.CapMap ?? {};
    if (!Object.hasOwn(caps, 'https') || !status.CertDomains?.includes?.(identity.host)) return allow(ctx, operation, outcome, identity,
      admin('tailscale-https', 'Enable HTTPS certificates for the intended tailnet', adminDns,
        'A tailnet administrator can enable HTTPS Certificates on the DNS page. Certificate hostnames are published in transparency logs. Refresh setup to check this node’s certificate eligibility.'), 'The daemon has not reported HTTPS permission and the node’s exact certificate domain.');
    const allowed = Object.keys(caps).flatMap(key => /^https:\/\/tailscale\.com\/cap\/funnel-ports\?ports=([0-9,]+)$/.exec(key)?.[1].split(',').map(Number) ?? []);
    const candidates = [...new Set([...wrapped.bindings.port.candidates, ...wrapped.durableRecipe.candidatePorts])];
    const ports = funnel ? candidates.filter(port => allowed.includes(port)) : candidates;
    if (funnel && (!Object.hasOwn(caps, 'funnel') || !ports.length)) return allow(ctx, operation, outcome, identity,
      admin('tailscale-funnel-policy', 'Ask an administrator to allow Funnel on this exact node', 'https://login.tailscale.com/admin/acls',
        'In Access controls, grant the funnel node attribute to a selector for this node. Review HTTPS and the supported Funnel ports 443, 8443 and 10000. Refresh here to read current node policy.'), 'The daemon reports no usable Funnel capability for this node.');

    const config = await run(ctx, configArgs);
    if (config.exitCode !== 0 || !config.doc) return blocked(config.problem === 'operator' ? operator(ctx) : unavailable);
    if (ports.every(port => portInUse(config.doc, port))) return blocked(
      instructions('tailscale-allowed-port', 'Make a permitted Tailscale HTTPS port available',
        `All eligible ports are occupied (${ports.join(', ')}). Ask the owner of an existing mapping to release a port or choose another provider. Refresh setup after the owner acts.`, 'administrator', 'provider'));
    const client = funnel ? 'independent public internet client' : 'independent tailnet client';
    forget(operation);
    return outcome('complete', null,
      `The intended node and prerequisites were observed. After route approval, verify the exact HTTPS origin and app challenge from an ${client}.`);
  }

  const entry = action('tailscale-setup', 'Set up Tailscale', {
    kind: 'gozar-runs', help: 'Check the installed CLI, local sign-in, tailnet privileges and available ports.',
  }, 'machine', 'Read Tailscale setup prerequisites', 'host', 'check');
  const proof = instructions('tailscale-client-proof', 'Verify the application from another device',
    funnel
      ? 'After route approval, use an independent public internet client to verify the exact HTTPS origin against the app challenge. Supply the result through Gozar’s trusted verifier.'
      : 'After route approval, use an independent client signed in to the intended tailnet to verify the exact HTTPS origin against the app challenge. Supply the result through Gozar’s trusted verifier.',
    'trusted-client', 'trusted-client');

  // Something is missing that only the person can give: the program, its start, a sign-in, an approval or a permission. Then
  // this setup is offered. When it cannot be told what is missing, or Tailscale is starting, the state stays unknown.
  async function detect(ctx) {
    const seen = await base.detect(ctx);
    if (seen.state !== 'unknown') return seen;
    const { doc, problem } = await run(ctx, statusArgs);
    return ['NeedsLogin', 'NeedsMachineAuth', 'Stopped', 'Running'].includes(doc?.BackendState) || ['install', 'operator', 'daemon'].includes(problem)
      ? { state: 'action-required', facts: { ...seen.facts, detected: false, setupNeeded: true } } : seen;
  }

  return {
    detect,
    configurationActions: () => [entry, proof, ...base.setupActions({ setupNeeded: true })],
    setupActions: facts => facts?.setupNeeded ? [entry, ...base.setupActions(facts)] : [],
    observeSetup,
    async executeSetup(ctx, { action: approved }) {
      if (approved.id !== 'tailscale-login') return { state: 'complete' };
      const operationId = approved.consent?.scope?.operation?.id;
      if (!operationId) throw effectError('setup_required', 'Tailscale sign-in needs an approved setup operation.');
      const operation = { id: operationId, cancelled: false, lastActionId: approved.id };
      const configuration = await ctx.configurationPresence();
      const current = await observeSetup(ctx, operation);
      if (current.nextAction?.digest !== approved.digest || loginRunning) throw effectError('setup_required', 'Tailscale sign-in changed. Refresh and approve the current setup action.');
      loginRunning = true;
      try {
        const result = await run(ctx, loginArgs, 15_000);
        if (result.problem === 'operator') return { state: 'blocked' };
        const href = handoffOf(result.doc);
        const fingerprint = href ? sha(href) : null;
        if (result.authorization || (fingerprint && handoffWindow?.fingerprint !== fingerprint)) {
          handoffWindow = { fingerprint, operationId, home: ctx.home, scopeId: configuration?.scopeId,
            expiresAt: ctx.now() + displayLifetimeMs, failure: result.authorization };
        }
      } finally { loginRunning = false; }
      const { state } = await observeSetup(ctx, operation);
      return { state: state === 'complete' ? 'complete' : state === 'blocked' ? 'blocked' : 'pending' };
    },
  };
}
