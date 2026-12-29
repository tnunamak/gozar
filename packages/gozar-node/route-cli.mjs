// The route-contract commands of the `gozar` CLI. Each one reads the same request an app passes to the matching
// root export, from files, and prints one JSON envelope on stdout (`watch` prints one event per line). Progress and
// prompts go to stderr. A success envelope is the export's own reply; a failure is `{schemaVersion:1,error:{code,
// message,nextAction}}` from the central normaliser. There is no `--yes`: an approval is a private file holding the
// candidate token the app got from the catalog, and the CLI never invents one.
//
// Exit codes: 0 success; 2 requirements, setup or unsupported; 3 missing, stale or unknown approval, or no such route;
// 1 everything else (operational, schema, usage).
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { finished } from 'node:stream';
import { gozarError, instructionAction, normalizeError } from './error-normalizer.mjs';
import { defaultHome } from './default-home.mjs';
import { promptInputRequirement } from './input-requirements.mjs';
import { sleep } from './route-watch.mjs';

export const ROUTE_COMMANDS = ['catalog', 'ensure', 'adopt', 'setup', 'setup-operation', 'configure', 'preference', 'watch', 'suspend','routes','route-status','close','review-consent','approve-consent'];
const MAX_FILE_BYTES = 1 << 20;
const REQUIREMENT_CODES = new Set(['requirements_unsatisfied', 'setup_required', 'unsupported']);
const APPROVAL_CODES = new Set(['consent_required', 'consent_unknown', 'consent_expired', 'consent_mismatch', 'candidate_stale', 'route_not_found']);
export const exitCodeFor = code => REQUIREMENT_CODES.has(code) ? 2 : APPROVAL_CODES.has(code) ? 3 : 1;


// What each command accepts. Anything else is invalid_input: unknown flags never fall back to a bypass.
const specs = {
  catalog: { values: ['query-file', 'route', 'provider-id', 'home'], flags: ['json'] },
  ensure: { values: ['query-file', 'approval-file', 'route', 'provider-id', 'home'], flags: ['json', 'reconsent'] },
  adopt: { values: ['query-file', 'approval-file', 'handover-file', 'route', 'provider-id', 'home'], flags: ['json', 'reconsent'] },
  expose: { values: ['query-file', 'approval-file', 'wait', 'route', 'provider-id', 'home'], flags: ['json'] },
  setup: { values: ['approval-file', 'secret-file', 'value', 'home', 'query-file', 'provider-id'], flags: ['json', 'prompt'], positional: 'action id' },
  'setup-operation': { values: ['request-file', 'secret-file'], flags: ['json', 'browser-handoff'], positional: 'reserve, read, run or cancel' },
  configure: { values: ['query-file', 'provider-id', 'home'], flags: ['json'] },
  preference: { values: ['profile-home', 'expected-revision', 'on-unavailable'], multi: ['prefer'], flags: ['json'], positional: 'show or set' },
  suspend: { values: ['handle-file', 'route', 'home'], flags: ['json'] },
  watch: { values: ['handle-file', 'home', 'interval-ms'], flags: ['json'] },
  routes:{values:['home','owner'],flags:['json']},
  'route-status':{values:['home','handle-file'],flags:['json']},
  close:{values:['home','handle-file'],flags:['json']},
  'review-consent':{values:['home','handle-file'],flags:['json']},
  'approve-consent':{values:['home','handle-file','approval-file'],flags:['json']},
};

function parse(command, argv) {
  const spec = specs[command];
  const options = {}, positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) { positional.push(token); continue; }
    const name = token.slice(2);
    if (spec.flags.includes(name)) options[name] = true;
    else if (spec.values.includes(name) || spec.multi?.includes(name) || ['registry-file', 'registry-root'].includes(name)) {
      const value = argv[index += 1];
      if (value === undefined || value.startsWith('--')) throw gozarError('invalid_input', `Missing value for ${token}`);
      if (spec.multi?.includes(name)) (options[name] ??= []).push(value);
      else if (Object.hasOwn(options, name)) throw gozarError('invalid_input', `${token} was given twice`);
      else options[name] = value;
    } else throw gozarError('invalid_input', `Unknown option ${token} for gozar ${command}`);
  }
  if (positional.length !== (spec.positional ? 1 : 0)) throw gozarError('invalid_input', spec.positional ? `gozar ${command} takes one argument: ${spec.positional}` : `gozar ${command} takes no positional arguments`);
  return { options, positional: positional[0] };
}

async function readFileChecked(path, label, { privateFile }) {
  let info;
  try { info = await lstat(path); } catch { throw gozarError('invalid_input', `${label} is not readable`); }
  if (!info.isFile()) throw gozarError('invalid_input', `${label} must be a regular file`);
  if (info.size > MAX_FILE_BYTES) throw gozarError('invalid_input', `${label} is too large`);
  // Approvals and secrets are bearer data: a file other users can read is refused, not warned about.
  if (privateFile && ((info.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && info.uid !== process.getuid()))) {
    throw gozarError('invalid_input', `${label} must be owned by you and readable only by you (mode 0600)`);
  }
  return readFile(path, 'utf8');
}
async function readJson(path, label, { privateFile = false } = {}) {
  const text = await readFileChecked(path, label, { privateFile });
  try { return JSON.parse(text); } catch { throw gozarError('invalid_input', `${label} is not valid JSON`); }
}
const required = (options, name) => { if (!options[name]) throw gozarError('invalid_input', `--${name} is required`); return options[name]; };

async function readQuery(options) {
  const query = await readJson(required(options, 'query-file'), 'The query file');
  if (query === null || typeof query !== 'object' || Array.isArray(query)) throw gozarError('invalid_input', 'The query file must hold one JSON object');
  return { ...query, home: query.home ?? options.home ?? defaultHome(), ...(options.route === undefined ? {} : { route: options.route }),
    ...(options['provider-id'] === undefined ? {} : { providerId: options['provider-id'] }) };
}
async function readApproval(options, { needed }) {
  if (!options['approval-file']) {
    if (needed) throw gozarError('consent_required', 'No approval. Ask the catalog for a candidate, show its disclosure to the user, and pass the approval in --approval-file');
    return undefined;
  }
  return readJson(options['approval-file'], 'The approval file', { privateFile: true });
}
async function readRef(options){const file=await readJson(required(options,'handle-file'),'The handle file');return {home:file.home??options.home??defaultHome(),handle:file.handle??file};}

/**
 * Resolves 'ended' when the lease holder (stdin) ends or the process is asked to stop, and 'released' when the
 * route itself ends first, for example closed by another process. Only a terminal watch event counts as released:
 * a failed check, or a route in doubt or down and retrying, keeps the command holding. Whichever way it ends,
 * the watch is aborted and every listener is removed, so nothing keeps the process alive afterwards.
 */
function untilHeldEnds(stdin, api, ref) {
  return new Promise(resolve => {
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const controller = new AbortController();
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      stdin.off('end', ended); stdin.off('close', ended); stdin.off('error', ended);
      for (const signal of signals) process.off(signal, ended);
      stdin.pause?.();
      controller.abort();
      resolve(value);
    };
    const ended = () => done('ended');
    stdin.once('end', ended); stdin.once('close', ended); stdin.once('error', ended);
    for (const signal of signals) process.once(signal, ended);
    stdin.resume();
    if (typeof api.watchRoutes !== 'function') return;
    (async () => {
      while (!controller.signal.aborted) {
        try {
          for await (const event of api.watchRoutes({ ...ref, signal: controller.signal })) {
            if (event?.type === 'terminal' || event?.route?.state === 'released') { done('released'); return; }
          }
          return;
        } catch {
          if (controller.signal.aborted) return;
          // One failed look must not end the command: wait, then watch again.
          await sleep(1000, controller.signal);
        }
      }
    })();
  });
}

// A failed journal check can prevent closeRoute from reaching the controller.
// Ask the exact controller we opened to remove its resource anyway. Only the
// full close can confirm cleanup, and this command must stop holding the lease.
async function closeHeldRoute(api, ref) {
  let closed, failure;
  try {
    closed = await api.closeRoute({ ...ref, mode: 'remove' });
    if (closed.cleanup.state === 'confirmed') return closed;
  } catch (error) { failure = error; }
  const { closeAttachedRoute, freeRouteHost } = await import('./attached-route.mjs');
  try {
    if (failure) await closeAttachedRoute(ref).catch(() => {});
  } finally {
    await freeRouteHost(ref).catch(() => {});
  }
  if (failure) throw failure;
  throw gozarError('cleanup_debt', 'Route cleanup is unconfirmed.', closed.cleanup.nextAction);
}

const commandsRun = {
  async routes({options,api,out}){out(await api.listRoutes({home:options.home??defaultHome(),...(options.owner?{owner:options.owner}:{})}));return 0;},
  async 'route-status'({options,api,out}){out(await api.routeStatus(await readRef(options)));return 0;},
  async close({options,api,out}){const result=await api.closeRoute({...await readRef(options),mode:'remove'});out(result);return result.cleanup.state==='confirmed'?0:1;},
  async 'review-consent'({options,api,out}){out(await api.reviewRouteConsent(await readRef(options)));return 0;},
  async 'approve-consent'({options,api,out}){const approval=await readApproval(options,{needed:true});out(await api.approveRouteConsent({...await readRef(options),approvalToken:approval.approvalToken,consentFactsDigest:approval.consentFactsDigest}));return 0;},
  async configure({ options, api, out, err, prompt, storeSecret }) {
    const query = await readQuery(options), home = options.home ?? query.home ?? defaultHome();
    const catalog = await api.catalogRoutes({ ...query, home });
    if (catalog.candidates.length !== 1) throw gozarError('invalid_input', 'Select one catalog choice with --provider-id before configuring inputs');
    const candidate = catalog.candidates[0];
    err(`Input requirements: ${candidate.display.label}`);
    for (const fact of candidate.facts) if (fact.affectsConsent) err(`${fact.label}: ${fact.known ? JSON.stringify(fact.value) : `unknown (${fact.reason})`}`);
    for (const descriptor of candidate.configuration.inputRequirements) {
      const selected=(await api.catalogRoutes({...query,home})).candidates[0];
      const configuration=selected.configuration;
      const action=configuration.actions.find(action=>action.id===descriptor.actionId);
      if(!action?.consent)throw gozarError('internal_error','The input action has no current consent snapshot');
      err(action.disclosure.text);
      for(const fact of action.consent.facts)err(`${fact.label}: ${fact.known?JSON.stringify(fact.value):`unknown (${fact.reason})`}`);
      const input=await prompt(descriptor);
      if(!input.trim()&&!descriptor.required)continue;
      if(!input.trim())throw gozarError('invalid_input',`Required input is missing: ${descriptor.id}`);
      const scope={home,owner:query.owner,providerId:selected.providerId,expectedConfigurationRevision:configuration.revision};
      const approval={kind:'setup',digest:action.digest,disclosureRevision:action.disclosure.revision,consentFactsDigest:action.consent.consentFactsDigest};
      const request=descriptor.secret?{secretHandle:(await storeSecret({...scope,inputId:descriptor.id,scopeId:configuration.scopeId,bytes:new TextEncoder().encode(input)})).handle}:{value:input};
      await api.runSetupAction({...scope,actionId:action.id,approval,...request});
    }
    const current = await api.catalogRoutes({ ...query, home }), selected = current.candidates[0];
    const complete = selected.setup.state === 'ready';
    out({ schemaVersion: 1, state: complete ? 'complete' : 'pending', nextAction: selected.setup.actions[0] ?? null, catalogRevision: current.catalogRevision });
    return complete ? 0 : 2;
  },
  async catalog({ options, api, out, err }) {
    err('Asking the catalog (read-only; nothing is exposed)');
    const catalog = await api.catalogRoutes(await readQuery(options));
    out(catalog);
    return catalog.noMatch ? 2 : 0;
  },

  async ensure({ options, api, out, err }) {
    const request = { ...await readQuery(options), ...(options.reconsent ? { reconsent: true } : {}) };
    const approval = await readApproval(options, { needed: false });
    err('Ensuring the durable route');
    out(await api.ensureRoute({ ...request, ...(approval ? { approval } : {}) }));
    return 0;
  },

  async adopt({ options, api, out, err }) {
    const request = { ...await readQuery(options), ...(options.reconsent ? { reconsent: true } : {}) };
    const approval = await readApproval(options, { needed: true });
    const handover = await readJson(required(options, 'handover-file'), 'The handover file');
    err('Adopting the existing route');
    out(await api.adoptRoute({ ...request, approval, handover }));
    return 0;
  },

  async expose({ options, api, out, err, stdin }) {
    const wait = options.wait ?? 'verified';
    if (!['allocated', 'verified'].includes(wait)) throw gozarError('invalid_input', '--wait must be allocated or verified');
    const request = await readQuery(options);
    // Start reading before the approval file so an empty pipe or /dev/null can report EOF
    // before we spend the token. An open pipe need never send a byte to hold the route.
    const attached = request.usage?.kind === 'attached';
    const noHolder = () => gozarError('invalid_input', 'Stdin closed before the attached route was ready. Keep stdin open while you use the route.');
    let ended = false;
    const stop = attached && finished(stdin, { writable: false }, () => { ended = true; });
    let view;
    try {
      if (attached) stdin.resume();
      const approval = await readApproval(options, { needed: true });
      if (ended) throw noHolder();
      err('Opening the route');
      view = await api.expose({ ...request, approval, wait });
    } finally {
      if (attached) { stop(); stdin.pause(); }
    }
    if (view.handle.kind !== 'attached') { out(view); return 0; }
    // A saved record must name the same folder from every working directory.
    const ref = { home: resolve(request.home), handle: view.handle };
    if (ended) {
      let closed;
      try { closed = await closeHeldRoute(api, ref); }
      catch (cause) {
        const { recoveryHistory } = await import('./route-view.mjs');
        const message = 'Stdin closed during startup. Route cleanup is unconfirmed.';
        // readRef accepts { home, handle }. Keep the path in the file so the
        // command needs no shell quoting, even when the home contains spaces.
        const customHome = ref.home !== defaultHome();
        const retry = instructionAction('retry-close', 'Retry route cleanup', customHome && !options.json
          ? `Save the following JSON in FILE, then run the command below.\n${JSON.stringify(ref)}\ngozar close --handle-file FILE`
          : `Save this handle in FILE and run gozar close --handle-file FILE in the same home.\n${JSON.stringify(view.handle)}`);
        if (customHome && options.json) retry.record = ref;
        const error = gozarError('cleanup_debt', message, retry, cause);
        error.route = recoveryHistory(view, message);
        throw error;
      }
      const error = noHolder();
      error.route = closed;
      if (!options.json) err(`Closed route ${JSON.stringify(view.handle)}`);
      throw error;
    }
    out(view);
    err('The route is held by this process. Close stdin to end it.');
    const ending = await untilHeldEnds(stdin, api, ref);
    try {
      await closeHeldRoute(api, ref);
      if (ending === 'released') err('The route has ended.');
    } catch (error) {
      const normalized = normalizeError(error);
      err(normalized.code === 'cleanup_debt' ? 'Route cleanup is unconfirmed. Check the route before trying again.' : `Closing the route failed: ${normalized.code}`);
      return exitCodeFor(normalized.code);
    }
    return 0;
  },

  async setup({ options, positional, api, out, err, storeSecret, prompt }) {
    if (options.value !== undefined && options['secret-file'] !== undefined) throw gozarError('invalid_input', '--value and --secret-file cannot be used together');
    const home = options.home ?? defaultHome();
    const approval = await readApproval(options, { needed: true });
    const query=await readQuery({...options,home});
    const catalog=await api.catalogRoutes(query);
    const matches=catalog.candidates.filter(c=>(options['provider-id']??query.providerId)===c.providerId&&c.configuration.actions.some(a=>a.id===positional));
    const candidate=matches.length===1?matches[0]:null;
    if(!candidate)throw gozarError('candidate_stale','Select exactly one provider and current offered action');
    const configuration=candidate.configuration,action=configuration.actions.find(a=>a.id===positional);
    const descriptor=configuration.inputRequirements.find(i=>i.actionId===positional);
    if(approval.kind!=='setup'||approval.consentFactsDigest!==action.consent?.consentFactsDigest||approval.digest!==action.digest||approval.disclosureRevision!==action.disclosure.revision)throw gozarError('consent_mismatch','Setup approval changed; review the current action');
    let secretHandle,value=options.value;
    const scope={home,owner:query.owner,providerId:candidate.providerId,expectedConfigurationRevision:configuration.revision};
    const intake=async input=>(await storeSecret({...scope,inputId:descriptor.id,scopeId:configuration.scopeId,bytes:new TextEncoder().encode(input)})).handle;
    if(options.prompt){
      if(options.value!==undefined||options['secret-file'])throw gozarError('invalid_input','Prompt takes input interactively; omit --value and --secret-file');
      if(!descriptor)throw gozarError('invalid_input','This action has no input requirement');
      const input=await prompt(descriptor);if(descriptor.required&&!input.trim())throw gozarError('invalid_input',`Required input is missing: ${descriptor.id}`);
      if(descriptor.secret)secretHandle=await intake(input);else value=input;
    }
    if(options['secret-file']){
      if(!descriptor?.secret)throw gozarError('invalid_input','This action does not accept a secret');
      secretHandle=await intake((await readFileChecked(options['secret-file'],'The secret file',{privateFile:true})).replace(/\r?\n$/,''));
      err("The secret is in Gozar's configured private backend");
    }
    const result=await api.runSetupAction({...scope,actionId:action.id,approval,...(secretHandle?{secretHandle}:{}),...(value===undefined?{}:{value})});
    out(result);
    return result.state === 'complete' ? 0 : 2;
  },

  async 'setup-operation'({ options, positional, api, out, err, storeSecret }) {
    if (!['reserve', 'read', 'run', 'cancel'].includes(positional)) throw gozarError('invalid_input', 'Choose reserve, read, run or cancel');
    if (options['browser-handoff'] && positional !== 'read') throw gozarError('invalid_input', 'Browser handoff is available only on read');
    if (options['secret-file'] && positional !== 'run') throw gozarError('invalid_input', 'Secret input is available only on run');
    const request = await readJson(required(options, 'request-file'), 'The setup operation request', { privateFile: true });
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw gozarError('invalid_input', 'The request file must hold one object');
    const { home, owner, providerId, operationId } = request;
    const ref = { home, owner, providerId, operationId };
    let view;
    if (positional === 'read') view = await api.readSetupOperation({ ...ref, includeBrowserHandoff: options['browser-handoff'] === true });
    else if (positional === 'cancel') view = await api.cancelSetupOperation(ref);
    else {
      if ((request.expectedSetupRevision === 0) !== (positional === 'reserve')) throw gozarError('invalid_input', 'Use reserve at revision zero and run at a positive revision');
      if (options['secret-file']) {
        if (request.secretHandle !== undefined || request.value !== undefined) throw gozarError('invalid_input', 'Supply one setup input');
        const current = await api.readSetupOperation(ref);
        const action = current.nextAction;
        if (action?.kind !== 'provide-secret' || current.revision !== request.expectedSetupRevision ||
            current.scope.draftId !== (request.draftId ?? null) || current.scope.configurationRevision !== request.expectedConfigurationRevision ||
            action.id !== request.actionId || request.approval?.kind !== 'setup' || request.approval.digest !== action.digest ||
            request.approval.disclosureRevision !== action.disclosure.revision ||
            request.approval.consentFactsDigest !== action.consent.consentFactsDigest) {
          throw gozarError('consent_mismatch', 'Review the current operation offer before entering a secret');
        }
        const descriptor = action.inputId ?? action.id;
        const bytes = new TextEncoder().encode((await readFileChecked(options['secret-file'], 'The secret file', { privateFile: true })).replace(/\r?\n$/, ''));
        try {
          const intake = await storeSecret({ ...ref, inputId: descriptor, draftId: request.draftId,
            expectedConfigurationRevision: request.expectedConfigurationRevision, scopeId: current.scope.scopeId, bytes });
          request.secretHandle = intake.handle;
        } finally { bytes.fill(0); }
      }
      view = await api.runSetupAction(request);
    }
    if (options.json) out(view);
    else {
      const action = view.nextAction;
      err(`Setup ${view.operationId} · revision ${view.revision} · ${view.state}`);
      if (action) {
        err(`${action.label} (${action.kind}, ${action.step.actor})`);
        for (const line of [action.instructions, action.help, action.href, action.obtainUrl]) if (line) err(line);
        for (const choice of action.step.options ?? []) err(`  ${choice.value}  ${choice.label}`);
        if (action.step.browser && !action.href) err('Use an explicit interactive read to open the browser handoff.');
      }
      for (const resource of view.resources) err(`${resource.label} · ${resource.ownership} · removal ${resource.removal}`);
    }
    return 0;
  },

  async preference({ options, positional, api, out }) {
    if (!['show', 'set'].includes(positional)) throw gozarError('invalid_input', 'Use gozar preference show or gozar preference set');
    const profileHome = options['profile-home'] ?? defaultHome();
    if (positional === 'show') { out(await api.getRoutePreferences({ profileHome })); return 0; }
    const revision = options['expected-revision'];
    if (!/^\d+$/.test(revision ?? '')) throw gozarError('invalid_input', '--expected-revision must be the revision you read, a whole number');
    out(await api.setRoutePreferences({ profileHome, expectedRevision: Number(revision), adapterPreference: options.prefer ?? [], onUnavailable: options['on-unavailable'] ?? 'ask' }));
    return 0;
  },

  async suspend({ options, api, out, err }) {
    if (Boolean(options.route) === Boolean(options['handle-file'])) throw gozarError('invalid_input', 'Supply exactly one of --route or --handle-file');
    const home = options.home ?? defaultHome();
    let ref;
    if (options['handle-file']) {
      const file = await readJson(options['handle-file'], 'The handle file');
      ref = file?.handle ? { home: file.home ?? home, handle: file.handle } : { home, handle: file };
    } else {
      const { statusRoutes } = await import('./durable-route.mjs');
      const route = (await statusRoutes({ home, routeId: options.route })).routes[0];
      if (!route) throw gozarError('route_not_found', 'No durable route has this ID');
      ref = { home, handle: { kind: 'durable', id: route.routeId, generation: route.generation } };
    }
    err('Suspending the durable route');
    out(await api.suspendRoute(ref));
    return 0;
  },

  async watch({ options, api, outLine, err }) {
    const file = await readJson(required(options, 'handle-file'), 'The handle file');
    const ref = file?.handle ? { home: file.home ?? options.home ?? defaultHome(), handle: file.handle } : { home: options.home ?? defaultHome(), handle: file };
    const intervalMs = options['interval-ms'] === undefined ? {} : { intervalMs: Number(options['interval-ms']) };
    if ('intervalMs' in intervalMs && !(Number.isFinite(intervalMs.intervalMs) && intervalMs.intervalMs > 0)) throw gozarError('invalid_input', '--interval-ms must be a positive number');
    const controller = new AbortController();
    const stop = () => controller.abort();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
    try {
      err('Watching the route (one JSON event per line)');
      for await (const event of api.watchRoutes({ ...ref, ...intervalMs, signal: controller.signal })) outLine(event);
    } finally { for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, stop); }
    return 0;
  },
};

/**
 * Runs one route-contract command and returns its exit code. `deps` replaces the API, the output streams and the
 * lease holder for tests; the binary passes nothing.
 */
export async function routeMain(argv, deps = {}) {
  const stdout = deps.stdout ?? process.stdout, stderr = deps.stderr ?? process.stderr;
  const json = argv.includes('--json');
  const outLine = value => { stdout.write(`${JSON.stringify(value)}\n`); };
  const out = value => (json ? outLine(value) : stdout.write(`${JSON.stringify(value, null, 2)}\n`));
  const err = message => { stderr.write(`${message}\n`); };
  const [command, ...rest] = argv;
  try {
    if (!Object.hasOwn(commandsRun, command)) throw gozarError('invalid_input', `Unknown command ${command}`);
    const { options, positional } = parse(command, rest);
    const rootApi = deps.api ?? await import('./api.mjs');
    const api = deps.api&&!options['registry-file']?rootApi:rootApi.createGozar({...(options['registry-file']?{manifest:options['registry-file'],root:options['registry-root']}:{}),
      hostCapabilities:{'runtime.attached':{known:true,value:true},'runtime.durable':{known:true,value:true},'secrets.backend':{known:true,value:true},'installer.execute':{known:true,value:false}}});
    const storeSecret = deps.storeSecret ?? api.storeSecret;
    const stdin = deps.stdin ?? process.stdin;
    const prompt = deps.prompt ?? (descriptor => promptInputRequirement(descriptor, { stdin, stderr }));
    return await commandsRun[command]({ options, positional, api, out, outLine, err, stdin, storeSecret, prompt });
  } catch (cause) {
    const error = normalizeError(cause);
    const envelope = { schemaVersion: 1, error: { code: error.code, message: error.message, nextAction: error.nextAction ?? null },...(error.route?{route:error.route}:{}) };
    if (json) outLine(envelope);
    else err(`Gozar: ${error.message}${error.nextAction?.instructions ? `\nNext: ${error.nextAction.instructions}` : ''}`);
    return exitCodeFor(error.code);
  }
}
