// The command line after the earlier session controller was removed: `status` and `stop --port` read and close sessions through the
// session runtime, the port-form session commands are refused with a pointer to the route-contract commands, and the stop command
// that a failure prints runs on its own from any home, including one with shell metacharacters in its path.
// Replaces the earlier suites for the human renderer, `expose --port`, `detect`, `health`, the daemon and its entrypoint (matrix in the delivery report).
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parseArgs } from '../../bin/gozar.mjs';
import { cliCommand } from '../../packages/gozar-node/cli-command.mjs';
import { loadCatalog } from '../../packages/gozar-node/catalog.mjs';
import { loadCore } from '../../packages/gozar-node/core.mjs';
import { startingRoute } from '../../packages/gozar-node/route-operations.mjs';
import { closeAttachedRoute } from '../../packages/gozar-node/attached-route.mjs';
import { Journal } from '../../packages/gozar-node/journal.mjs';
import { fixture } from './helpers.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = join(root, 'bin/gozar.mjs');

test('the port-form session commands are removed, not redirected, and the kept options are validated', () => {
  for (const command of ['expose', 'detect', 'health', 'update-origin']) assert.throws(() => parseArgs([command, '--port', '3000']), /was removed.*route-contract|was removed.*ensure/s, command);
  assert.equal(parseArgs(['stop', '--port', '3000']).port, 3000);
  assert.equal(parseArgs(['status', '--route', 'abc']).route, 'abc');
  for (const argv of [['stop', '--port', '0'], ['stop', '--port', '2;echo'], ['stop', '--port', '70000'], ['status', '--route', 'Not A Route'], ['stop', '--port', '5', '--route', 'abc'], ['status', '--client-reach', 'internet'], ['status', '--yes', '--bind-address', '10.0.0.1']]) assert.throws(() => parseArgs(argv), undefined, argv.join(' '));
});

test('the removed commands exit non-zero with the removal message and start nothing', async t => {
  const { directory } = await fixture(t, {});
  const env = { ...process.env, GOZAR_HOME: directory, PATH: '/missing-fixture-binaries' };
  for (const command of ['expose', 'detect', 'health']) {
    const plain = spawnSync(process.execPath, [cli, command, '--port', '3000'], { encoding: 'utf8', env });
    assert.notEqual(plain.status, 0, command);
    assert.match(plain.stderr, /was removed/);
    // With --json an error is the one JSON object on stdout, as for every other command.
    const json = spawnSync(process.execPath, [cli, command, '--port', '3000', '--json'], { encoding: 'utf8', env });
    assert.notEqual(json.status, 0, command);
    assert.match(JSON.parse(json.stdout).error, /was removed/);
  }
});

test('catalog excludes wrapped gated definitions; help remains generic and lists no removed command', () => {
  const child = spawnSync(process.execPath, [cli, 'help'], { encoding: 'utf8' });
  assert.equal(child.status, 0);
  assert.doesNotMatch(child.stdout, /Claude|ChatGPT|Anthropic|OpenAI/);
  assert.doesNotMatch(child.stdout, /expose --port|gozar detect|gozar health|update-origin/);
  assert.match(child.stdout, /gozar stop \[--port N \| --route ID\]/);
});
test('the shipped catalog has no wrapped gated definitions', async () => {
  const records = await loadCatalog(root);
  assert.ok(records.length > 0);
  assert.equal(records.every(record => !record.admission && !record.recipes.create), true);
});

test('an installed symlink runs the entrypoint', async t => {
  const { directory } = await fixture(t, {});
  const executable = join(directory, 'gozar');
  await symlink(cli, executable);
  const result = spawnSync(process.execPath, [executable, 'help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Gozar/);
});

async function recordedSession(home) {
  const directory = join(home, 'port-18765'); await mkdir(directory, { mode: 0o700 });
  const journal = new Journal(directory); await journal.load();
  const step = await loadCore();
  const initial = step({ command: { type: 'status', sessionId: 'earlier-session' } });
  await journal.save({ state: { ...initial.state, stopRequested: true, phase: 'cleanup-pending' }, snapshot: { ...initial.snapshot, phase: 'cleanup-pending' } });
  const { atomicWrite } = await import('../../packages/gozar-node/journal.mjs');
  await atomicWrite(join(directory, 'bootstrap.json'), { targetPort: 18765, adapterId: 'tunnl-gg', sessionId: 'earlier-session' });
  return journal;
}

test('stop names a missing session and gives scripts the route error code', async t => {
  const { directory } = await fixture(t, {});
  const env = { ...process.env, GOZAR_HOME: directory };
  const stop = (...args) => spawnSync(process.execPath, [cli, 'stop', ...args], { encoding: 'utf8', env, timeout: 5000 });
  const plain = stop('--port', '18765');
  assert.match(plain.stderr, /No recorded session on port 18765/);
  assert.equal(plain.status, 3);
  const json = stop('--port', '18765', '--json');
  assert.equal(json.status, 3);
  assert.deepEqual(JSON.parse(json.stdout), { schemaVersion: 1, error: {
    code: 'route_not_found', message: 'No recorded session on port 18765', nextAction: null,
  } });
  for (const args of [[], ['--port', '0']]) {
    const invalid = stop(...args, '--json');
    assert.equal(invalid.status, 1);
    assert.equal(JSON.parse(invalid.stdout).error.code, 'invalid_input');
  }
});

test('status and stop use the selected home, leaving the same port in the default home alone', async t => {
  const { directory } = await fixture(t, {});
  const home = await mkdtemp(join(directory, 'other home '));
  const env = { ...process.env, GOZAR_HOME: directory };
  const selected = await recordedSession(home);
  const command = name => spawnSync(process.execPath, [cli, name, '--home', home, '--port', '18765', '--json'], { encoding: 'utf8', env, timeout: 5000 });
  const status = command('status');
  assert.equal(status.status, 0, status.stdout || status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).sessions.map(item => item.port), [18765]);
  const other = await recordedSession(directory);
  const stop = command('stop');
  assert.equal(stop.status, 0, stop.stdout || stop.stderr);
  await selected.load();
  await other.load();
  assert.equal(selected.value.snapshot.phase, 'stopped');
  assert.equal(other.value.snapshot.phase, 'cleanup-pending');
});

test('the stop command a failure prints runs alone from a home with shell metacharacters and closes the recorded session from its journal', async t => {
  // A control socket path must fit in about 104 bytes, so the homes stay short.
  const base = await mkdtemp(join(process.env.GOZAR_TEST_TMPDIR ?? tmpdir(), 'g-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = await mkdtemp(join(base, "c ' h "));
  const journal = await recordedSession(home);
  const bin = join(home, 'bin'); await mkdir(bin);
  const result = await run('/bin/sh', ['-c', cliCommand('stop', 18765, home)], { env: { PATH: bin, HOME: home, LANG: 'C.UTF-8' }, timeout: 20_000 }).then(reply => ({ ...reply, code: 0 }), error => error);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  await journal.load();
  assert.deepEqual(journal.value.owned, {});
  assert.equal(journal.value.snapshot.phase, 'stopped');
});

test('allow in JSON mode requires explicit approval, even on a TTY', async t => {
  const { directory } = await fixture(t, {});
  const tty = 'data:text/javascript,' + encodeURIComponent("Object.defineProperty(process.stdin, 'isTTY', { value: true });");
  const env = { ...process.env, GOZAR_HOME: directory };
  const before = await readdir(directory);
  assert.deepEqual(before, [], 'approval fixture starts without saved state');
  const denied = spawnSync(process.execPath, ['--import', tty, cli, 'allow', '--route', 'example', '--json'], {
    encoding: 'utf8', env, input: 'n\n', timeout: 5000,
  });
  assert.ifError(denied.error);
  assert.equal(denied.status, 1, denied.stdout);
  assert.match(JSON.parse(denied.stdout).error, /--yes/);
  assert.deepEqual(await readdir(directory), before, 'denied allow --json mutated caller-owned private state');
  const approved = spawnSync(process.execPath, [cli, 'allow', '--route', 'example', '--json', '--yes'], {
    encoding: 'utf8', env, timeout: 5000,
  });
  assert.ifError(approved.error);
  assert.equal(approved.status, 0, approved.stderr);
  assert.ok(JSON.parse(approved.stdout).consent.includes(`gozar stop --route example --home '${directory}'`));
});

test('route-filtered status reports an unreadable home as an inventory error', () => {
  // The CLI itself is a regular file, so an attempted lookup below that path fails even as root.
  const env = { ...process.env, GOZAR_HOME: cli };
  const plain = spawnSync(process.execPath, [cli, 'status', '--json'], { encoding: 'utf8', env, timeout: 5000 });
  const filtered = spawnSync(process.execPath, [cli, 'status', '--route', 'example', '--json'], { encoding: 'utf8', env, timeout: 5000 });
  assert.ifError(plain.error);
  assert.ifError(filtered.error);
  assert.equal(plain.status, 1, plain.stdout);
  assert.equal(filtered.status, 1, filtered.stdout);
  for (const result of [plain, filtered]) {
    const inventory = JSON.parse(result.stdout);
    assert.equal(inventory.schemaVersion, 1);
    assert.equal(typeof inventory.error, 'string');
  }
});

for (const command of ['status', 'stop']) test(`${command} reports a missing home`, async t => {
  const { directory } = await fixture(t, {});
  const home = join(directory, 'missing');
  const result = spawnSync(process.execPath, [cli, command, '--home', home, '--port', '18765', '--json'], { encoding: 'utf8' });
  assert.equal(result.status, command === 'stop' ? 3 : 1);
  const { error } = JSON.parse(result.stdout);
  if (command === 'stop') {
    assert.equal(error.code, 'route_not_found');
    assert.match(error.message, /18765/);
  } else {
    assert.match(error, /folder.*does not exist/i);
    assert.ok(error.includes(home));
  }
  assert.deepEqual(await readdir(directory), []);
});

for (const command of ['status', 'stop', 'allow']) test(`${command} rejects a missing selected folder without creating it`, async t => {
  const { directory } = await fixture(t, {});
  const home = join(directory, 'missing');
  const args = command === 'status' ? [] : ['--route', 'example', '--home', home, '--yes'];
  const result = spawnSync(process.execPath, [cli, command, ...args, '--json'], {
    encoding: 'utf8', env: { ...process.env, GOZAR_HOME: home },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /folder.*does not exist/i);
  assert.deepEqual(await readdir(directory), []);
});

async function attachedHome(t) {
  const { directory } = await fixture(t, {});
  const home = await mkdtemp(join(directory, "other ' $home "));
  const status = (...args) => {
    const result = spawnSync(process.execPath, [cli, 'status', '--home', home, ...args],
      { encoding: 'utf8', env: { ...process.env, GOZAR_HOME: directory } });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return args.includes('--json') ? JSON.parse(result.stdout) : result.stdout;
  };
  const record = async (n, phase) => {
    const id = 'att_' + String(n).padStart(16, '0'), handle = { kind: 'attached', id, generation: 1 };
    const folder = join(home, 'attached', id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const adapterId = 'ngrok-https-edge';
    const lastView = { ...startingRoute(handle, '127.0.0.1:18765', null), origin: 'https://example.test',
      cleanup: { state: phase === 'released' ? 'confirmed' : 'none' } };
    await writeFile(join(folder, 'state.json'), JSON.stringify({ handle, adapterId, phase, lastView, receipt: { generation: 1 } }), { mode: 0o600 });
    if (phase !== 'missing') await writeFile(join(folder, 'bootstrap.json'), phase === 'corrupt' ? '{' :
      JSON.stringify({ home, id, owner: 'sample', adapterId, registryId: 'fixture' }), { mode: 0o600 });
    return handle;
  };
  return { home, status, record };
}

test('status lists attached history and unreadable addresses, but omits confirmed releases', async t => {
  const { status, record } = await attachedHome(t);
  const pending = await record(1, 'allocated');
  await record(2, 'released');
  const corrupt = await record(3, 'corrupt'), missing = await record(4, 'missing');
  const rows = status('--json').attachedRoutes;
  assert.deepEqual(rows.map(r => [r.handle, r.cleanup]), [[pending, 'unconfirmed'], [corrupt, 'unknown'], [missing, 'unknown']]);
  assert.equal(rows[0].owner, 'sample');
  assert.equal(rows[0].origin, 'https://example.test');
  assert.deepEqual(status('--port', '18765', '--json').attachedRoutes.map(r => r.handle), [pending]);
  assert.deepEqual(status('--port', '18766', '--json').attachedRoutes, []);
  assert.deepEqual(status('--route', 'other', '--json').attachedRoutes, []);
});

test('status explains what to do when an attached controller has gone', async t => {
  const { home, status, record } = await attachedHome(t);
  const handle = await record(1, 'allocated');
  const view = await closeAttachedRoute({ home, handle });
  assert.equal(view.cleanup.state, 'unconfirmed');
  const text = status();
  assert.ok(text.includes(handle.id));
  assert.match(text, /controller.*gone.*provider/i);
  assert.match(text, /while the controller.*running/i);
  assert.ok(text.includes("gozar close --handle-file FILE --home '" + home.replaceAll("'", "'\\''") + "'"));
});

test('allow runs in the quoted home printed by status and leaves the default home stopped', async t => {
  const { directory } = await fixture(t, {});
  const home = await mkdtemp(join(directory, "other ' $home "));
  const env = { ...process.env, GOZAR_HOME: directory };
  const command = (...args) => spawnSync(process.execPath, [cli, ...args, '--route', 'sample', '--json'], { encoding: 'utf8', env });
  for (const folder of [home, directory]) command('stop', '--home', folder);
  const listed = (...args) => JSON.parse(command('status', ...args).stdout).stoppedRoutes;
  const [{ allow }] = listed('--home', home);
  const { stdout } = await run('/bin/sh', ['-c', 'gozar() { "$NODE" "$CLI" "$@"; }\n' + allow + ' --yes --json'],
    { env: { ...env, NODE: process.execPath, CLI: cli } });
  assert.equal(JSON.parse(stdout).wasStopped, true);
  assert.deepEqual(listed('--home', home), []);
  assert.equal(listed().length, 1);
});
