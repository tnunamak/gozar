import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadCore } from '../../packages/gozar-node/core.mjs';
import { SessionAllocation } from '../../packages/gozar-node/session-allocation.mjs';
import { prepareHost } from '../../packages/gozar-node/host.mjs';
import { createGate } from '../../packages/gozar-node/gate.mjs';
import http from 'node:http';
import { fixture } from './helpers.mjs';

// A free localhost.run tunnel keeps ssh up and quietly gets a new name; the old name then answers 502. The allocation must hear the new
// name on the process's later output and end the route like a provider exit. The URL parser is the shipped localhost-run create recipe's
// own; only the program is replaced by a long-running fixture process that prints what the test tells it to.
const shipped = JSON.parse(readFileSync(new URL('../../adapters/localhost-run.definition.json', import.meta.url), 'utf8')).definition;
const SCRIPT = `const {existsSync,readFileSync,unlinkSync}=require("node:fs");const [,,file,first]=process.argv;
console.log(first);setInterval(()=>{if(existsSync(file)){const line=readFileSync(file,"utf8");unlinkSync(file);console.log(line);}},25);`;

async function world(t) {
  const { journal, directory } = await fixture(t, {});
  const app = http.createServer((request, response) => response.end('app-fixture'));
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const gate = await createGate(app.address().port); t.after(() => gate.close());
  const say = join(directory, 'say');
  // Recipe arguments may not hold braces, so the fixture process is a file.
  const script = join(directory, 'tunnel.cjs'); await writeFile(script, SCRIPT);
  const create = { ...structuredClone(shipped.recipes.create), program: process.execPath, args: [script, say, 'ready at https://aaaa.lhr.life'],
    before: [], requires: [], after: [], ledger: {}, process: { mode: 'owned-long-running', stdin: 'closed', lifetimeMs: 60000, collectMs: 100 } };
  const adapter = { ...structuredClone(shipped), bindings: { gatePort: shipped.bindings.gatePort }, recipes: { create, remove: { kind: 'owned-process', signal: 'SIGTERM', thenSignal: 'SIGKILL', graceMs: 100, confirmExit: true, parser: { kind: 'exit-code' } } } };
  const lost = [];
  const controller = new SessionAllocation({ step: await loadCore(), journal, adapters: [adapter], requirements: { clientReach: 'internet', httpsRequired: true },
    targetPort: gate.port, sessionId: 'rotation', onProviderExit: async () => { lost.push(controller.last.snapshot.candidate); } });
  await prepareHost(controller.driver, adapter, { gate });
  controller.driver.host.features.push('client-vantage-probe'); // the core asks for a public-vantage proof; this test never runs it
  t.after(() => controller.shutdown());
  const started = await controller.command({ type: 'start', adapterId: adapter.id, consent: true });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  // The line appears whole (the fixture process could otherwise read the file before it is written), and it has left the file before the
  // next one is written, so the process prints every line, in order.
  const print = async line => {
    await writeFile(say + '.next', line + '\n'); await rename(say + '.next', say);
    for (const end = Date.now() + 20_000; existsSync(say);) { assert.ok(Date.now() < end, 'the fixture process took the line'); await pause(20); }
    await pause(400);
  };
  // For a line that must end the route: wait for the loss, not for a fixed time.
  const lostOnce = async () => { for (const end = Date.now() + 20_000; !lost.length && Date.now() < end;) await pause(20); };
  return { controller, started, lost, print, lostOnce };
}

test('a relay that gives a live tunnel a new name ends the route; the new name is never adopted', async t => {
  const { controller, started, lost, print, lostOnce } = await world(t);
  assert.equal(started.snapshot.candidate, 'https://aaaa.lhr.life', JSON.stringify(started.snapshot));
  await print('Connection established, https://bbbb.lhr.life tunneled with tls termination');
  await lostOnce();
  assert.equal(lost.length, 1, 'the loss reached the session controller once');
  assert.equal(controller.last.snapshot.candidate, 'https://aaaa.lhr.life');
  assert.equal(JSON.stringify([controller.state, controller.last.snapshot]).includes('bbbb'), false, 'the new name is never held, published or probed');
  assert.equal(controller.last.snapshot.published, null);
});

test('printing the same origin again, or a name the recipe refuses, changes nothing', async t => {
  const { controller, lost, print, lostOnce } = await world(t);
  await print('https://aaaa.lhr.life');
  await print('https://evil.example.com');
  await print('https://cccc.lhr.life/extra https://dddd.lhr.life.evil.example');
  assert.deepEqual(lost, []);
  assert.equal(controller.last.snapshot.candidate, 'https://aaaa.lhr.life');
  // The observer was live all along: a real new name still ends the route.
  await print('https://bbbb.lhr.life');
  await lostOnce();
  assert.equal(lost.length, 1);
});
