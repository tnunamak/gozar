// CLI parity for the route contract: every command takes its request from files, prints one envelope on stdout that
// validates against the frozen schema, sends progress to stderr, and reaches each documented exit code. Spawned runs use
// the real binary against the durable fakes; in-process runs inject a registry-only provider for the attached lease.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import { createRouteApi } from '../../packages/gozar-node/route-api.mjs';
import { exitCodeFor, routeMain } from '../../packages/gozar-node/route-cli.mjs';
import { approvalFrom, cli, durableWorld, exec, fakeRegistry, journeyRoot, network } from './journey-world.mjs';
import { assertShape, fixtures } from './route-schema-check.mjs';

let world;
before(async () => { world = await journeyRoot(); });
after(() => rm(world.root, { recursive: true, force: true }));

/** Runs the real binary once. Resolves with exit code, stdout and stderr; never leaves the child behind. */
function gozar(env, args, { input, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', network, cli, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    let timedOut = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs) : undefined;
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('gozar fixture timed out'));
      else if (signal) reject(new Error('gozar fixture terminated by ' + signal));
      else resolve({ code, stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}
const envelope = result => {
  const lines = result.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `stdout must be one envelope, got: ${result.stdout}`);
  return JSON.parse(lines[0]);
};
const privateFile = async (path, value) => { await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 }); await chmod(path, 0o600); return path; };
const files = async (w, name) => { const dir = join(w.home, '..', 'cli-files'); await mkdir(dir, { recursive: true }); return join(dir, name); };

test('real binary journey: catalog -> ensure -> watch (NDJSON) -> stop, with the legacy status and stop still working', async t => {
  const w = await durableWorld(world, t);
  const queryFile = await privateFile(await files(w, 'query.json'), w.query());

  const catalog = await gozar(w.env, ['catalog', '--query-file', queryFile, '--json']);
  assert.equal(catalog.code, 0, catalog.stderr);
  assertShape('Catalog', envelope(catalog));
  assert.match(catalog.stderr, /catalog/i, 'progress is on stderr');
  const { approval } = approvalFrom(envelope(catalog));
  const approvalFile = await privateFile(await files(w, 'approval.json'), approval);

  const ensured = await gozar(w.env, ['ensure', '--query-file', queryFile, '--approval-file', approvalFile, '--json']);
  assert.equal(ensured.code, 0, ensured.stderr + ensured.stdout);
  const view = envelope(ensured);
  assertShape('RouteView', view);
  assert.equal(view.state, 'usable');
  assert.deepEqual(await w.cliCalls(), [], 'the durable path makes no provider CLI call');

  const again = await gozar(w.env, ['ensure', '--query-file', queryFile, '--json']);
  assert.equal(again.code, 0, again.stderr + again.stdout);
  assert.equal(envelope(again).handle.id, view.handle.id, 'a later identical ensure needs no approval');

  // watch: NDJSON until the route is stopped from outside.
  const handleFile = await files(w, 'handle.json');
  await writeFile(handleFile, JSON.stringify({ home: w.home, handle: view.handle }));
  const child = spawn(process.execPath, ['--import', network, cli, 'watch', '--handle-file', handleFile, '--interval-ms', '250', '--json'], { env: w.env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  const closed = new Promise(resolve => child.once('close', code => resolve(code)));
  const firstLine = async () => { for (let waited = 0; waited < 20_000; waited += 50) { if (out.includes('\n')) return out.split('\n')[0]; await new Promise(r => setTimeout(r, 50)); } throw new Error('no event'); };
  const snapshot = JSON.parse(await firstLine());
  assertShape('WatchEvent', snapshot);
  assert.equal(snapshot.type, 'snapshot');

  const stopped = await gozar(w.env, ['stop', '--route', view.handle.id, '--json']);
  assert.equal(stopped.code, 0, stopped.stderr + stopped.stdout);
  assert.equal(await closed, 0, 'watch ends on the terminal event');
  const events = out.split('\n').filter(Boolean).map(line => JSON.parse(line));
  for (const event of events) assertShape('WatchEvent', event);
  assert.equal(events.at(-1).type, 'terminal');
  assert.equal(events.at(-1).route.state, 'released');
  assert.deepEqual(events.map(event => event.sequence), events.map((_, index) => index));
});

test('exit codes: 0 ok, 2 requirements, 3 missing or stale approval, 1 operational or usage — each reachable through the binary', async t => {
  const w = await durableWorld(world, t);
  const queryFile = await privateFile(await files(w, 'query.json'), w.query());
  const run = args => gozar(w.env, [...args, '--json']);
  const failure = (result, code) => {
    const body = envelope(result);
    assertShape('GozarError', body);
    assert.equal(body.error.code, code, JSON.stringify(body));
    return body;
  };

  assert.equal((await run(['catalog', '--query-file', queryFile])).code, 0);

  // 2: nothing meets the requirement. The catalog still prints its answer; the code says it is unmet.
  const impossible = await privateFile(await files(w, 'impossible.json'), w.query({ requirements: { ...w.query().requirements, reach: 'lan' } }));
  const unmet = await run(['catalog', '--query-file', impossible]);
  assert.equal(unmet.code, 2);
  assert.equal(envelope(unmet).noMatch.code, 'requirements_unsatisfied');

  // 3: no approval for a first allocation.
  const missing = await run(['ensure', '--query-file', queryFile]);
  assert.equal(missing.code, 3);
  failure(missing, 'consent_required');
  // 3: a token that is not one the catalog issued.
  const forged = await privateFile(await files(w, 'forged.json'), { candidateToken: 'tok_not_real', disclosureRevision: 'disc-none' });
  const stale = await run(['ensure', '--query-file', queryFile, '--approval-file', forged]);
  assert.equal(stale.code, 3);
  assert.ok(['consent_unknown', 'candidate_stale', 'consent_mismatch'].includes(envelope(stale).error.code));
  // 3: adopt and expose need an approval; there is no flag to skip it.
  const handover = await privateFile(await files(w, 'handover.json'), { from: 'example-app', generation: 1 });
  const noApproval = await run(['adopt', '--query-file', queryFile, '--handover-file', handover]);
  assert.equal(noApproval.code, 3);
  failure(noApproval, 'consent_required');

  // 1: usage and schema errors, including an attempt at a bypass flag.
  for (const args of [['ensure', '--query-file', queryFile, '--yes'], ['catalog'], ['catalog', '--query-file', join(w.home, 'nope.json')], ['preference', 'frobnicate']]) {
    const result = await run(args);
    assert.equal(result.code, 1, args.join(' '));
    failure(result, 'invalid_input');
  }
  // 1: an approval another user could read is refused before it is used.
  const open = await files(w, 'open-approval.json');
  await writeFile(open, JSON.stringify({ candidateToken: 'tok', disclosureRevision: 'd' }), { mode: 0o644 }); await chmod(open, 0o644);
  const loose = await run(['ensure', '--query-file', queryFile, '--approval-file', open]);
  assert.equal(loose.code, 1);
  assert.match(envelope(loose).error.message, /0600/);
  assert.deepEqual(w.state.writes, [], 'none of these touched the provider');
});

test('preference show and set round-trip, and a stale revision is a conflict', async t => {
  const w = await durableWorld(world, t);
  const profile = join(w.home, '..', 'profile');
  await mkdir(profile, { mode: 0o700, recursive: true });
  const run = args => gozar(w.env, [...args, '--json']);
  const shown = await run(['preference', 'show', '--profile-home', profile]);
  assert.equal(shown.code, 0, shown.stderr + shown.stdout);
  assertShape('PreferenceRecord', envelope(shown));
  assert.equal(envelope(shown).revision, 0);
  const queryFile = await privateFile(await files(w, 'query.json'), w.query());
  const { candidate } = approvalFrom(envelope(await run(['catalog', '--query-file', queryFile])));
  const set = await run(['preference', 'set', '--profile-home', profile, '--expected-revision', '0', '--prefer', candidate.preferenceRef]);
  assert.equal(set.code, 0, set.stderr + set.stdout);
  assert.deepEqual(envelope(set).adapterPreference, [candidate.preferenceRef]);
  const conflict = await run(['preference', 'set', '--profile-home', profile, '--expected-revision', '0', '--prefer', candidate.preferenceRef]);
  assert.equal(conflict.code, 1);
  assert.equal(envelope(conflict).error.code, 'preference_conflict');
});

test('setup refuses a world-readable secret file and never prints the secret', async t => {
  const w = await durableWorld(world, t);
  const approval = await privateFile(await files(w, 'setup-approval.json'), {kind:'setup',consentFactsDigest:'current-facts', digest: 'sha256:current', disclosureRevision: 'disc-current' });
  const queryFile=await privateFile(await files(w,'setup-query.json'),w.query());
  const action={id:'some-action',kind:'provide-secret',digest:'sha256:current',disclosure:{revision:'disc-current'},consent:{consentFactsDigest:'current-facts'}};
  const api={catalogRoutes:async()=>({candidates:[{providerId:'opaque',configuration:{revision:'current-config',scopeId:'current-scope',actions:[action],inputRequirements:[{id:'input',actionId:action.id,secret:true}]}}]}),storeSecret:async()=>assert.fail('invalid input must not enter custody'),runSetupAction:async()=>assert.fail('invalid input must not execute')};
  const run=async()=>{let stdout='',stderr='';const code=await routeMain(['setup','some-action','--approval-file',approval,'--secret-file',secret,'--query-file',queryFile,'--provider-id','opaque','--home',w.home,'--json'],{api,stdout:{write:chunk=>stdout+=chunk},stderr:{write:chunk=>stderr+=chunk}});return {code,stdout,stderr};};
  const secret = await files(w, 'secret.txt');
  await writeFile(secret, 'synthetic-secret-value\n', { mode: 0o644 }); await chmod(secret, 0o644);
  const loose = await run();
  assert.equal(loose.code, 1);
  assert.match(loose.stdout,/0600/);
  assert.doesNotMatch(loose.stdout + loose.stderr, /synthetic-secret-value/);
  // A stale action approval with a private secret still cannot enter custody or echo it.
  await chmod(secret, 0o600);
  await privateFile(approval,{kind:'setup',consentFactsDigest:'stale',digest:'old',disclosureRevision:'old'});
  const stale = await run();
  assert.equal(stale.code, 3, stale.stdout + stale.stderr);
  assertShape('GozarError', envelope(stale));
  assert.doesNotMatch(stale.stdout + stale.stderr, /synthetic-secret-value/);
});

test('red: setup --value answers a provide-value action, and --value with --secret-file is refused', async t => {
  const w = await durableWorld(world, t);
  const approval = await privateFile(await files(w, 'value-approval.json'), {kind:'setup',consentFactsDigest:'facts', digest: 'sha256:current', disclosureRevision: 'disc-current' });
  const queryFile=await privateFile(await files(w,'value-query.json'),w.query());
  const seen = [];
  const action={id:'origin',kind:'provide-value',digest:'sha256:current',disclosure:{revision:'disc-current'},consent:{consentFactsDigest:'facts'}};
  const api = {catalogRoutes:async()=>({candidates:[{providerId:'opaque',configuration:{revision:'config',scopeId:'scope',actions:[action],inputRequirements:[{id:'address',actionId:action.id,secret:false}]}}]}),runSetupAction: async request => { seen.push(request); return { schemaVersion: 1, state: 'complete' }; } };
  const run = args => routeMain(['setup', 'origin', '--approval-file', approval, '--home', w.home,'--query-file',queryFile,'--provider-id','opaque', ...args, '--json'], { api, stdout: { write() {} }, stderr: { write() {} } });
  assert.equal(await run(['--value', 'https://app.example.test']), 0);
  assert.equal(seen[0].value, 'https://app.example.test');
  assert.equal(seen[0].secretHandle, undefined);
  const secret = await privateFile(await files(w, 'value-secret.txt'), 'synthetic-secret-value');
  assert.equal(await run(['--value', 'https://app.example.test', '--secret-file', secret]), 1);
  assert.equal(seen.length, 1, 'nothing ran');
});

test('every frozen error code has one exit code, and every failure envelope validates', async t => {
  const expected = { requirements_unsatisfied: 2, setup_required: 2, unsupported: 2, consent_required: 3, consent_unknown: 3, consent_expired: 3, consent_mismatch: 3,
    candidate_stale: 3, route_not_found: 3 };
  const w = await fakeRegistry(world, t);
  const queryFile = await privateFile(join(w.root, 'query.json'), w.attached());
  for (const code of fixtures.frozenErrorCodes) {
    const lines = [];
    const api = { catalogRoutes: async () => { throw Object.assign(new Error(`${code} happened`), { code }); } };
    const exit = await routeMain(['catalog', '--query-file', queryFile, '--json'], { api, stdout: { write: line => lines.push(line) }, stderr: { write() {} } });
    assert.equal(exit, expected[code] ?? 1, code);
    assert.equal(exitCodeFor(code), exit);
    const body = JSON.parse(lines.join(''));
    assertShape('GozarError', body);
    assert.equal(body.error.code, code);
  }
});

test('expose of an attached route is held by the CLI process: stdin closing ends it', async t => {
  const w = await fakeRegistry(world, t);
  const api = createRouteApi({ manifest: w.manifest, root: w.root, expose: { controllerModule: w.controller } });
  const lines = [], errors = [];
  const stdout = { write: line => lines.push(line) }, stderr = { write: line => errors.push(line) };
  const queryFile = await privateFile(join(w.root, 'query.json'), w.attached());
  const { result: catalog } = { result: await api.catalogRoutes(w.attached()) };
  const approvalFile = await privateFile(join(w.root, 'approval.json'), approvalFrom(catalog).approval);

  const stdin = new PassThrough();
  const running = routeMain(['expose', '--query-file', queryFile, '--approval-file', approvalFile, '--wait', 'verified', '--json'], { api, stdin, stdout, stderr });
  for (let waited = 0; waited < 20_000 && !lines.length; waited += 50) await new Promise(r => setTimeout(r, 50));
  assert.equal(lines.length, 1, 'one envelope while the route is held');
  const view = JSON.parse(lines[0]);
  assertShape('RouteView', view);
  assert.equal(view.handle.kind, 'attached');
  assert.deepEqual(await w.writesSeen(), ['create']);
  assert.match(errors.join(''), /Close stdin/);
  const status = await api.routeStatus({ home: w.home, handle: view.handle });
  assert.equal(status.state, 'usable', 'the route is up while the lease is held');

  stdin.end();
  assert.equal(await running, 0);
  assert.equal(lines.length, 1, 'ending the lease prints no second envelope');
  assert.deepEqual(await w.writesSeen(), ['create', 'remove'], 'the route was removed when the lease ended');
  const after = await api.routeStatus({ home: w.home, handle: view.handle }).catch(error => error);
  assert.ok(after.code === 'route_not_found' || after.state === 'released', 'the route is gone after the lease ends');
});

test('attached expose exits unsuccessfully when stdin closes and removal is unconfirmed', async () => {
  const view = { handle: { kind: 'attached', id: 'fixture', generation: 1 } };
  const home = world.root;
  const query = fixtures.valid.find(item => item.shape === 'Query').value;
  const queryFile = await privateFile(join(home, 'cleanup-query.json'), { ...query, home });
  const approvalFile = await privateFile(join(home, 'cleanup-approval.json'), {
    kind: 'route', candidateToken: 'fixture', disclosureRevision: 'fixture', consentFactsDigest: 'fixture',
  });
  const lines = [], errors = [];
  const stdin = new PassThrough();
  const api = {
    expose: async () => view,
    closeRoute: async request => {
      assert.deepEqual(request, { home, handle: view.handle, mode: 'remove' });
      return { ...view, cleanup: { state: 'unconfirmed' } };
    },
  };
  const code = await routeMain(['expose', '--query-file', queryFile, '--approval-file', approvalFile, '--json'], {
    api, stdin, stdout: { write: line => lines.push(line) },
    stderr: { write: line => { errors.push(line); if (line.includes('Close stdin')) stdin.end(); } },
  });
  assert.deepEqual(lines.map(line => JSON.parse(line)), [view]);
  assert.equal(code, 1);
  assert.match(errors.join(''), /cleanup.*unconfirmed/i);
});


/** Starts an attached expose in-process against the fake provider; resolves once its envelope is printed. */
async function heldExpose(t) {
  const w = await fakeRegistry(world, t);
  const api = createRouteApi({ manifest: w.manifest, root: w.root, expose: { controllerModule: w.controller } });
  const lines = [], errors = [];
  const queryFile = await privateFile(join(w.root, 'query.json'), w.attached());
  const approvalFile = await privateFile(join(w.root, 'approval.json'), approvalFrom(await api.catalogRoutes(w.attached())).approval);
  const stdin = new PassThrough();
  const running = routeMain(['expose', '--query-file', queryFile, '--approval-file', approvalFile, '--wait', 'verified', '--json'],
    { api, stdin, stdout: { write: line => lines.push(line) }, stderr: { write: line => errors.push(line) } });
  t.after(() => stdin.end());
  for (let waited = 0; waited < 20_000 && !lines.length; waited += 50) await new Promise(r => setTimeout(r, 50));
  assert.equal(lines.length, 1, 'one envelope while the route is held');
  const view = JSON.parse(lines[0]);
  assert.equal(view.handle.kind, 'attached');
  // A second API instance over the same home stands in for `gozar close` in another process.
  const elsewhere = createRouteApi({ manifest: w.manifest, root: w.root, expose: { controllerModule: w.controller } });
  const closeElsewhere = () => elsewhere.closeRoute({ home: w.home, handle: view.handle, mode: 'remove' });
  return { w, stdin, running, lines, errors, view, closeElsewhere };
}
const heldCode = running => Promise.race([running, new Promise((_, reject) => {
  const timer = setTimeout(() => reject(new Error('expose did not end')), 20_000); timer.unref?.();
})]);

test('expose ends by itself when the route is closed elsewhere', async t => {
  const { w, running, lines, errors, closeElsewhere } = await heldExpose(t);
  await closeElsewhere();
  assert.equal(await heldCode(running), 0, 'a route that ended without a fault exits 0');
  assert.match(errors.join(''), /The route has ended\./);
  assert.equal(lines.length, 1, 'ending elsewhere prints no second envelope');
  assert.deepEqual(await w.writesSeen(), ['create', 'remove'], 'the held route is not closed a second time');
});

async function spawnAttached(t, input, flags, { damageCleanup = false, customHome = false } = {}) {
  const w = await fakeRegistry(world, t);
  const home = customHome ? join(w.root, "app's home") : w.home;
  if (customHome) await mkdir(home, { mode: 0o700 });
  const api = createRouteApi({ manifest: w.manifest, root: w.root, expose: { controllerModule: w.controller } });
  const queryFile = await privateFile(join(w.root, 'query.json'), w.attached({ home: undefined }));
  const approvalFile = await privateFile(join(w.root, 'approval.json'), approvalFrom(await api.catalogRoutes(w.attached({ home }))).approval);
  const module = name => JSON.stringify(new URL(`../../packages/gozar-node/${name}`, import.meta.url).href);
  const child = spawn(process.execPath, ['--import', network, '--input-type=module', '-e', `
    import { createRouteApi } from ${module('route-api.mjs')};
    import { routeMain } from ${module('route-cli.mjs')};
    const { manifest, root, controllerModule } = JSON.parse(process.env.GOZAR_TEST_REGISTRY);
    const api = createRouteApi({ manifest, root, expose: { controllerModule } });
    if (${damageCleanup}) {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const { once } = await import('node:events');
      const open = api.expose;
      api.expose = async request => {
        const view = await open(request);
        const dir = request.home + '/reference-cleanup';
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(dir + '/damaged', 'bad', { mode: 0o600 });
        const closed = once(process.stdin, 'close');
        process.stdin.destroy();
        await closed;
        return view;
      };
    }
    process.exitCode = await routeMain(process.argv.slice(1), { api });`,
  'expose', '--query-file', queryFile, '--approval-file', approvalFile, '--wait', 'verified', ...flags,
  ...(customHome ? ['--home', home] : [])], { env: { ...w.env, GOZAR_HOME: w.home }, stdio: [input, 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return { w, api, child, home };
}

for (const flags of [[], ['--json']]) {
  test(`attached expose with closed stdin refuses to publish an address (${flags[0] ?? 'text'})`, async t => {
    // 'ignore' connects the child to /dev/null, as in a scheduled command.
    const { w, child } = await spawnAttached(t, 'ignore', flags);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await heldCode(new Promise(resolve => child.once('close', resolve)));
    assert.equal(code, 1, stderr);
    if (flags.length) {
      const body = envelope({ stdout });
      assertShape('GozarError', body);
      assert.equal(body.error.code, 'invalid_input');
      assert.match(body.error.message, /keep stdin open/i);
    } else {
      assert.equal(stdout, '');
      assert.match(stderr, /keep stdin open/i);
    }
    assert.deepEqual(await w.writesSeen(), []);
  });
}

for (const customHome of [false, true]) for (const flags of [[], ['--json']]) {
  test(`attached startup with damaged cleanup tries removal, reports the handle and exits (${flags[0] ?? 'text'}, ${customHome ? '--home' : 'default'})`, async t => {
    const { w, api, child, home } = await spawnAttached(t, 'pipe', flags, { damageCleanup: true, customHome });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    const code = await new Promise(resolve => child.once('close', resolve));
    clearTimeout(timer);
    const id = (await readdir(join(home, 'attached'))).find(name => name.startsWith('att_'));
    const handle = { kind: 'attached', id, generation: 1 };
    const damage = join(home, 'reference-cleanup', 'damaged');
    try {
      assert.deepEqual(await w.writesSeen(), ['create', 'remove']);
      assert.equal(code, 1, stderr);
      const original = `Save this handle in FILE and run gozar close --handle-file FILE in the same home.\n${JSON.stringify(handle)}`;
      let record, command;
      if (flags.length) {
        const body = envelope({ stdout });
        assertShape('GozarError', body);
        assert.equal(body.error.code, 'cleanup_debt');
        assert.deepEqual(body.route.handle, handle);
        assert.equal(body.route.published, null);
        assert.equal(body.error.nextAction.instructions, original);
        record = body.error.nextAction.record;
        command = body.error.nextAction.instructions.match(/gozar close --handle-file FILE/)?.[0];
      } else {
        assert.equal(stdout, '');
        if (!customHome) assert.ok(stderr.includes(original), stderr);
        else {
          const lines = stderr.split('\n');
          record = JSON.parse(lines.find(line => line.startsWith('{')));
          command = lines.find(line => line.startsWith('gozar close '));
        }
      }
      if (customHome) {
        assert.deepEqual(record, { home, handle });
        assert.ok(command);
        await privateFile(join(w.root, 'FILE'), record);
        await privateFile(join(w.root, 'registry.json'), w.manifest);
        await rm(damage);
        // Run the printed command unchanged with the test registry and a different default home.
        const { stdout } = await exec('/bin/sh', ['-c', `gozar() { "$CLI" "$@" --registry-file registry.json --registry-root "$PWD"; }\n${command}`],
          { cwd: w.root, env: { ...w.env, CLI: cli, GOZAR_HOME: w.home }, timeout: 10000 });
        const closed = JSON.parse(stdout);
        assert.deepEqual(closed.handle, handle);
        assert.equal(closed.cleanup.state, 'confirmed');
      } else assert.equal(record, undefined);
    } finally {
      await rm(damage, { force: true });
      await api.closeRoute({ home, handle, mode: 'remove' });
    }
  });
}

for (const state of ['confirmed', 'unconfirmed']) {
  test(`attached expose never advertises a route if stdin ends during startup (cleanup ${state})`, async t => {
    const w = await fakeRegistry(world, t);
    const query = await privateFile(join(w.root, 'query.json'), w.attached());
    const approval = await privateFile(join(w.root, 'approval.json'), { kind: 'route' });
    const stdin = new PassThrough();
    const handle = { kind: 'attached', id: 'fixture', generation: 1 };
    const closes = [];
    const api = {
      expose: async () => {
        stdin.end();
        await new Promise(resolve => setImmediate(resolve));
        return { handle };
      },
      closeRoute: async request => { closes.push(request); return { handle, cleanup: { state } }; },
    };
    let stdout = '';
    const code = await heldCode(routeMain(['expose', '--query-file', query, '--approval-file', approval, '--json'], {
      api, stdin, stdout: { write: line => { stdout += line; } }, stderr: { write() {} },
    }));
    assert.equal(code, 1);
    const body = envelope({ stdout });
    assert.equal(body.error.code, state === 'confirmed' ? 'invalid_input' : 'cleanup_debt');
    assert.deepEqual(body.route.handle, handle);
    assert.deepEqual(closes, [{ home: w.home, handle, mode: 'remove' }]);
  });
}

// The process itself must end, not only the command in it: what it held for the route would keep it alive. Its input stays open.
test('the process that holds a route ends after the route was closed elsewhere', async t => {
  const { w, api, child } = await spawnAttached(t, 'pipe', ['--json']);
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
  const ended = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const envelope = await new Promise((resolve, reject) => {
    let text = ''; child.stdout.on('data', chunk => { text += chunk; if (text.includes('\n')) resolve(text); });
    child.once('close', () => reject(new Error('expose ended early: ' + errors)));
  });
  await api.closeRoute({ home: w.home, handle: JSON.parse(envelope).handle, mode: 'remove' });
  assert.deepEqual(await heldCode(ended), { code: 0, signal: null });
  assert.match(errors, /The route has ended\./);
});

test('expose ends when stdin ends after the route was closed elsewhere', async t => {
  const { w, stdin, running, errors, closeElsewhere } = await heldExpose(t);
  await closeElsewhere();
  stdin.end();
  assert.equal(await heldCode(running), 0);
  assert.doesNotMatch(errors.join(''), /failed|unconfirmed/);
  assert.deepEqual(await w.writesSeen(), ['create', 'remove'], 'the provider is not asked to remove it twice');
});

test('one signal ends expose after the route was closed elsewhere', async () => {
  const view = { handle: { kind: 'attached', id: 'fixture', generation: 1 } };
  const home = world.root;
  const query = fixtures.valid.find(item => item.shape === 'Query').value;
  const queryFile = await privateFile(join(home, 'signal-query.json'), { ...query, home });
  const approvalFile = await privateFile(join(home, 'signal-approval.json'), {
    kind: 'route', candidateToken: 'fixture', disclosureRevision: 'fixture', consentFactsDigest: 'fixture',
  });
  const errors = [], closes = [];
  let held;
  const holding = new Promise(resolve => { held = resolve; });
  const api = {
    expose: async () => view,
    // The watch look is still running when the signal arrives.
    closeRoute: async request => { closes.push(request); return { ...view, cleanup: { state: 'confirmed' } }; },
    watchRoutes: async function* ({ signal }) {
      yield { type: 'snapshot', route: { ...view, state: 'usable' } };
      held();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  };
  const running = routeMain(['expose', '--query-file', queryFile, '--approval-file', approvalFile, '--json'], {
    api, stdin: new PassThrough(), stdout: { write() {} }, stderr: { write: line => errors.push(line) },
  });
  await holding;
  process.emit('SIGINT');
  assert.equal(await heldCode(running), 0, 'one signal is enough');
  assert.equal(closes.length, 1);
});

test('a route that cannot be found is not reported as closed elsewhere', async () => {
  const view = { handle: { kind: 'attached', id: 'fixture', generation: 1 } };
  const home = world.root, errors = [];
  const query = fixtures.valid.find(item => item.shape === 'Query').value;
  const queryFile = await privateFile(join(home, 'missing-query.json'), { ...query, home });
  const approvalFile = await privateFile(join(home, 'missing-approval.json'), {
    kind: 'route', candidateToken: 'fixture', disclosureRevision: 'fixture', consentFactsDigest: 'fixture',
  });
  const api = {
    expose: async () => view,
    watchRoutes: async function* () { yield { type: 'terminal', route: { ...view, state: 'released', cleanup: { state: 'confirmed' } } }; },
    closeRoute: async () => { throw Object.assign(new Error('No such route'), { code: 'route_not_found' }); },
  };
  const code = await heldCode(routeMain(['expose', '--query-file', queryFile, '--approval-file', approvalFile, '--json'], {
    api, stdin: new PassThrough(), stdout: { write() {} }, stderr: { write: line => errors.push(line) },
  }));
  assert.equal(code, 3);
  assert.match(errors.join(''), /Closing the route failed: route_not_found/);
  assert.doesNotMatch(errors.join(''), /The route has ended/);
});

test('a failed route check does not end expose; only a released route does', async () => {
  const view = { handle: { kind: 'attached', id: 'fixture', generation: 1 } };
  const home = world.root;
  const query = fixtures.valid.find(item => item.shape === 'Query').value;
  const queryFile = await privateFile(join(home, 'failed-check-query.json'), { ...query, home });
  const approvalFile = await privateFile(join(home, 'failed-check-approval.json'), {
    kind: 'route', candidateToken: 'fixture', disclosureRevision: 'fixture', consentFactsDigest: 'fixture',
  });
  const lines = [], errors = [], closes = [];
  let looks = 0, doubted;
  const inDoubt = new Promise(resolve => { doubted = resolve; });
  const api = {
    expose: async () => view,
    routeStatus: async () => ({ ...view, state: 'usable' }),
    closeRoute: async request => { closes.push(request); return { ...view, cleanup: { state: 'confirmed' } }; },
    watchRoutes: async function* ({ signal }) {
      looks += 1;
      if (looks === 1) throw Object.assign(new Error('the check got no answer'), { code: 'provider_unavailable' });
      yield { type: 'snapshot', route: { ...view, state: 'unknown', verification: { status: 'unverified', failure: { reason: 'no-answer' } } } };
      doubted();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  };
  const stdin = new PassThrough();
  const running = routeMain(['expose', '--query-file', queryFile, '--approval-file', approvalFile, '--json'], {
    api, stdin, stdout: { write: line => lines.push(line) }, stderr: { write: line => errors.push(line) },
  });
  await inDoubt;
  assert.equal(await Promise.race([running.then(() => 'ended'), Promise.resolve('held')]), 'held',
    'a failed check and a route in doubt keep the command holding');
  stdin.end();
  assert.equal(await heldCode(running), 0);
  assert.deepEqual(closes, [{ home, handle: view.handle, mode: 'remove' }], 'stdin ending still closes the route once');
  assert.doesNotMatch(errors.join(''), /The route has ended/);
});

test('red: expose without an approval file cannot publish, whatever else is passed', async t => {
  const w = await fakeRegistry(world, t);
  const api = createRouteApi({ manifest: w.manifest, root: w.root, expose: { controllerModule: w.controller } });
  const queryFile = await privateFile(join(w.root, 'query.json'), w.attached());
  const lines = [];
  const exit = await routeMain(['expose', '--query-file', queryFile, '--json'], { api, stdin: new PassThrough(), stdout: { write: line => lines.push(line) }, stderr: { write() {} } });
  assert.equal(exit, 3);
  assert.equal(JSON.parse(lines.join('')).error.code, 'consent_required');
  assert.deepEqual(await w.writesSeen(), []);
});

test('--provider-id sets query.providerId for catalog, and a query file value is replaced by the flag', async t => {
  const w = await durableWorld(world, t);
  const queryFile = await privateFile(await files(w, 'provider-query.json'), { ...w.query(), providerId: 'from-file' });
  const seen = [];
  const api = { catalogRoutes: async query => { seen.push(query.providerId); return { schemaVersion: 1, candidates: [], ranking: { order: [], reasons: [] } }; } };
  const run = args => routeMain(['catalog', '--query-file', queryFile, ...args, '--json'], { api, stdout: { write() {} }, stderr: { write() {} } });
  await run(['--provider-id', 'example-provider']);
  await run([]);
  assert.deepEqual(seen, ['example-provider', 'from-file']);
  assert.equal(await routeMain(['setup', 'x', '--provider-id', 'a', '--json'], { api, stdout: { write() {} }, stderr: { write() {} } }), 3, 'a provider selection still needs an explicit current setup approval');
});

// This observes the test subprocess's Node child_process boundary, not every possible OS effect.
async function routesObserver(root, env, label) {
  const log = join(root, label + '-child-calls.txt');
  const observer = join(root, label + '-child-observer.mjs');
  await writeFile(log, '');
  await writeFile(observer, `
    import cp from 'node:child_process';
    import { appendFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    for (const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) {
      const original = cp[name];
      cp[name] = function (...args) {
        appendFileSync(process.env.GOZAR_TEST_CHILD_LOG, name + '\\n');
        return original.apply(this, args);
      };
    }
    syncBuiltinESMExports();
  `);
  const opts = [env.NODE_OPTIONS, '--import=' + pathToFileURL(observer).href].filter(Boolean).join(' ');
  return {log, env: {...env, NODE_OPTIONS: opts, GOZAR_TEST_CHILD_LOG: log}};
}

test('real routes binary lists a fresh private home without provider commands or state writes', { timeout: 12000 }, async t => {
  const w = await durableWorld(world, t);
  const home = join(world.root, 'empty real routes home');
  await mkdir(home, { mode: 0o700 });
  const {env, log} = await routesObserver(world.root, w.env, 'empty-routes');
  const owner = w.query().owner;
  const result = await gozar(env,
    ['routes', '--home', home, '--owner', owner, '--json'], { timeoutMs: 10000 });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(envelope(result).routes, []);
  assert.deepEqual(await readdir(home), []);
  assert.equal(await readFile(log, 'utf8'), '');
  assert.deepEqual(w.state.writes, []);
});

test('real routes binary selects exact rows in a nonempty home and optional owner', {timeout:60000}, async t => {
  const primary = await durableWorld(world, t);
  const decoy = await durableWorld(world, t);
  primary.state.funnelPorts = [8443,10000]; // Admit separate provider slots for the two owned listeners.
  async function seed(w, owner, routeId, target = w.target) {
    const query = w.query({owner, target, usage:{kind:'durable', routeId}});
    const queryFile = await privateFile(await files(w, 'routes-' + routeId + '-query.json'), query);
    const catalog = await gozar(w.env, ['catalog', '--query-file', queryFile, '--json'], {timeoutMs:10000});
    assert.equal(catalog.code, 0, catalog.stderr);
    const {approval} = approvalFrom(envelope(catalog));
    const approvalFile = await privateFile(await files(w, 'routes-' + routeId + '-approval.json'), approval);
    const ensured = await gozar(w.env, [
      'ensure', '--query-file', queryFile, '--approval-file', approvalFile, '--json',
    ], {timeoutMs:10000});
    assert.equal(ensured.code, 0, ensured.stderr + ensured.stdout);
    const view = envelope(ensured);
    assert.equal(view.state, 'usable');
    assert.equal(view.handle.kind, 'durable');
    return view.handle;
  }
  const alice = await seed(primary, 'fixture-alice', 'alpha');
  const bob = await seed(primary, 'fixture-bob', 'beta', decoy.target);
  const other = await seed(decoy, 'fixture-alice', 'decoy');
  assert.equal(new Set([alice.id, bob.id, other.id]).size, 3, 'positive fixtures must be distinguishable');

  async function snapshot(home, relative = '') {
    const dir = relative ? join(home, relative) : home;
    const entries = await readdir(dir, {withFileTypes:true});
    const rows = [];
    for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
      const path = join(relative, entry.name);
      if (entry.isDirectory()) rows.push([path+'/', null], ...await snapshot(home, path));
      else {
        assert.ok(entry.isFile(), 'unexpected fixture node: ' + path);
        rows.push([path, await readFile(join(home, path))]);
      }
    }
    return rows;
  }
  const initial = {
    primary: await snapshot(primary.home), decoy: await snapshot(decoy.home),
    primaryWrites: structuredClone(primary.state.writes), decoyWrites: structuredClone(decoy.state.writes),
    primaryConfig: structuredClone(primary.state.config), decoyConfig: structuredClone(decoy.state.config),
  };
  const mask = handles => handles.map(h => [h.kind, h.id, h.generation]).sort((a,b) => a[1].localeCompare(b[1]));
  const scopes = [
    [primary, decoy, 'fixture-alice', [alice]],
    [primary, decoy, 'fixture-bob', [bob]],
    [primary, decoy, undefined, [alice,bob]],
    [primary, decoy, 'missing-owner', []],
    [decoy, primary, 'fixture-alice', [other]],
  ];
  for (const [w, fallback, owner, expected] of scopes) {
    const {env, log} = await routesObserver(world.root, {...w.env, GOZAR_HOME:fallback.home}, 'nonempty-routes');
    const result = await gozar(env, ['routes', '--home', w.home,
      ...(owner === undefined ? [] : ['--owner', owner]), '--json'], {timeoutMs:10000});
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(mask(envelope(result).routes.map(row => row.handle)), mask(expected));
    assert.equal(await readFile(log, 'utf8'), '', 'listing made a Node child_process call');
    assert.deepEqual(await snapshot(primary.home), initial.primary);
    assert.deepEqual(await snapshot(decoy.home), initial.decoy);
    assert.deepEqual(primary.state.writes, initial.primaryWrites);
    assert.deepEqual(decoy.state.writes, initial.decoyWrites);
    assert.deepEqual(primary.state.config, initial.primaryConfig);
    assert.deepEqual(decoy.state.config, initial.decoyConfig);
  }
});

test('routes help advertises syntax accepted by the real route parser', async () => {
  const help = await gozar(process.env, ['help']);
  assert.equal(help.code, 0, help.stderr);
  const advertised = help.stdout.split('\n').filter(line => /^\s*gozar routes\s/.test(line));
  assert.equal(advertised.length, 1, 'exactly one routes command is advertised');
  const syntax = advertised[0].trim().replace(/\s+\(.*$/, '');
  assert.equal(syntax, 'gozar routes --home DIR [--owner OWNER] --json');
  const home = join(world.root, 'advertised routes home');
  const owner = 'help-example-owner';
  for (const includeOwner of [false, true]) {
    const command = syntax.replace('[--owner OWNER]', includeOwner ? '--owner OWNER' : '');
    const argv = command.split(/\s+/).filter(Boolean).slice(1).map(part => part === 'DIR' ? home : part === 'OWNER' ? owner : part);
    const seen = [], lines = [];
    const reply = { schemaVersion: 1, routes: [] };
    const api = { listRoutes: async request => { seen.push(request); return reply; } };
    const code = await routeMain(argv, { api, stdout: { write: line => lines.push(line) }, stderr: { write() {} } });
    assert.equal(code, 0);
    assert.deepEqual(seen, [{ home, ...(includeOwner ? { owner } : {}) }]);
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), reply);
  }
  const lines = [];
  const code = await routeMain(['routes', '--query-file', 'unused.json', '--json'], {
    api: { listRoutes: async () => assert.fail('rejected syntax must not call listRoutes') },
    stdout: { write: line => lines.push(line) }, stderr: { write() {} },
  });
  assert.equal(code, 1);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).error.code, 'invalid_input');
  assert.match(JSON.parse(lines[0]).error.message, /Unknown option --query-file/);
});
