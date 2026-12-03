import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { startIndependentIngress } from '../../harness/independent-ingress.mjs';
import { startDummy } from '../../harness/dummy-server.mjs';
import { probe } from '../../harness/probe.mjs';
import { processIdentity } from '../../packages/gozar-node/journal.mjs';

test('independent ingress retains its own process and target until its owner changes them', async () => {
  // Fixture process only: no provider command, outside observation or TLS evidence.
  const base = process.env.GOZAR_TEST_TMPDIR ?? join(homedir(), '.cache', 'gozar', 'tests');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'independent-ingress-fixture-'));
  const first = await startDummy(), second = await startDummy();
  let ingress, before;
  try {
    ingress = await startIndependentIngress({ directory, target: first.origin, recipe: {
      program: process.execPath, args: ['-e', "console.log('https://fixture.invalid');setInterval(()=>{},1000)"], timeoutMs: 2000, maxOutputBytes: 4096,
      parser: { constraints: { hostnamePattern: '^fixture\\.invalid$' } },
    } });
    before = await ingress.snapshot();
    assert.throws(() => ingress.retarget('http://fixture.invalid'), /127.0.0.1/);
    await probe({ origin: before.localOrigin, nonce: first.nonce });
    assert.deepEqual(await ingress.snapshot(), before);
    ingress.retarget(second.origin);
    await probe({ origin: before.localOrigin, nonce: second.nonce });
    const after = await ingress.snapshot();
    assert.equal(after.target, second.origin); assert.equal(after.pid, before.pid); assert.equal(after.startIdentity, before.startIdentity);
    assert.equal(after.knownHosts, before.knownHosts);
  } finally {
    if (ingress) await ingress.close();
    await first.close(); await second.close();
    await rm(directory, { recursive: true, force: true });
  }
  assert.notEqual(await processIdentity(before.pid), before.startIdentity);
  await assert.rejects(fetch(before.localOrigin, { signal: AbortSignal.timeout(1000) }));
});

test('independent ingress stops its child when output exceeds the byte limit after startup', async t => {
  const base = process.env.GOZAR_TEST_TMPDIR ?? join(homedir(), '.cache', 'gozar', 'tests');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'independent-ingress-excess-'));
  let ingress;
  t.after(async () => {
    try { await ingress?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const flood = join(directory, 'flood');
  ingress = await startIndependentIngress({ directory, target: 'http://127.0.0.1:1', recipe: {
    program: process.execPath,
    args: ['-e', `const { existsSync } = require('node:fs');
      process.on('SIGTERM', () => {});
      console.log('https://fixture.invalid');
      const timer = setInterval(() => {
        if (!existsSync(process.argv[1])) return;
        clearInterval(timer);
        process.stderr.write('é'.repeat(1300));
        setInterval(() => {}, 1000);
      }, 10);`, flood],
    timeoutMs: 2000, maxOutputBytes: 2048,
    parser: { constraints: { hostnamePattern: '^fixture[.]invalid$' } },
  } });
  const { pid, startIdentity } = await ingress.snapshot();
  await writeFile(flood, '');
  const deadline = Date.now() + 5000;
  while (await processIdentity(pid) === startIdentity && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.notEqual(await processIdentity(pid), startIdentity, 'excess-output fixture process was not cleaned up');
  assert.match(ingress.failure()?.message ?? '', /output limit/);
  assert.ok(Buffer.byteLength(ingress.transcript()) <= 2048);
});


test('ingress close does not wait for descendant-inherited pipes', async () => {
  const base = process.env.GOZAR_TEST_TMPDIR ?? join(homedir(), '.cache', 'gozar', 'tests');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'ingress-inherited-'));
  const pidFile = join(directory, 'owned-descendant');
  const target = await startDummy();
  let ingress, stopping, pid, identity, watchdog;
  const source = `
    const {spawn}=require('node:child_process'),fs=require('node:fs');
    const child=spawn(process.execPath,['-e',"process.send('ready');setInterval(()=>{},1000)"],
      {stdio:['ignore',process.stdout,process.stderr,'ipc']});
    child.once('message',()=>{fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));console.log('https://fixture.invalid');});
    setInterval(()=>{},1000);
  `;
  try {
    ingress = await startIndependentIngress({ directory, target: target.origin, recipe: {
      program: process.execPath, args: ['-e', source], timeoutMs: 5000, maxOutputBytes: 4096,
      parser: { constraints: { hostnamePattern: '^fixture\\.invalid$' } },
    } });
    pid = Number(await readFile(pidFile, 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    identity = await processIdentity(pid);
    assert.ok(identity);
    stopping = ingress.close();
    const result = await Promise.race([
      stopping,
      new Promise(resolve => { watchdog = setTimeout(() => resolve('inherited pipes still held'), 1000); }),
    ]);
    assert.notEqual(result, 'inherited pipes still held', 'close must settle after its direct child exits');
    assert.equal(result.processGone, true);
    assert.equal(await processIdentity(pid), identity, 'the inherited-pipe witness must still be alive');
  } finally {
    clearTimeout(watchdog);
    if (identity && await processIdentity(pid) === identity) process.kill(pid, 'SIGKILL');
    if (stopping) await stopping;
    else if (ingress) await ingress.close();
    await target.close();
    await rm(directory, { recursive: true, force: true });
  }
});
