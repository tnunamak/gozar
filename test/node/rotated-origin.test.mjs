import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadCore } from '../../packages/gozar-node/core.mjs';
import { SessionAllocation } from '../../packages/gozar-node/session-allocation.mjs';
import { prepareHost } from '../../packages/gozar-node/host.mjs';
import { createGate } from '../../packages/gozar-node/gate.mjs';
import http from 'node:http';
import { fixture, until } from './helpers.mjs';

// A free localhost.run tunnel keeps ssh up and quietly gets a new name; the old name then answers 502. The allocation must hear the new
// name on the process's later output and end the route like a provider exit. The URL parser is the shipped localhost-run create recipe's
// own; only the program is replaced by a long-running fixture process that prints what the test tells it to.
const definition = id => JSON.parse(readFileSync(new URL(`../../adapters/${id}.definition.json`, import.meta.url), 'utf8')).definition;
// `first` is printed in one piece; `second`, when there is one, `after` that many milliseconds.
const SCRIPT = `const {existsSync,readFileSync,unlinkSync}=require("node:fs");const [,,file,plan]=process.argv;
const {first,second,after}=JSON.parse(readFileSync(plan,"utf8"));process.stdout.write(first+"\\n");if(second)setTimeout(()=>process.stdout.write(second+"\\n"),after);
setInterval(()=>{if(existsSync(file)){const line=readFileSync(file,"utf8");unlinkSync(file);console.log(line);}},25);`;

async function world(t, { provider = 'localhost-run', first = 'ready at https://aaaa.lhr.life', second, after } = {}) {
  const shipped = definition(provider);
  const { journal, directory } = await fixture(t, {});
  const app = http.createServer((request, response) => response.end('app-fixture'));
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const gate = await createGate(app.address().port); t.after(() => gate.close());
  const say = join(directory, 'say');
  // Recipe arguments may not hold braces, so the fixture process is a file.
  const script = join(directory, 'tunnel.cjs'); await writeFile(script, SCRIPT);
  const plan = join(directory, 'tunnel.json'); await writeFile(plan, JSON.stringify({ first, second, after }));
  const create = { ...structuredClone(shipped.recipes.create), program: process.execPath, args: [script, say, plan],
    before: [], requires: [], after: [], ledger: {}, process: { mode: 'owned-long-running', stdin: 'closed', lifetimeMs: 60000, collectMs: 100 } };
  const adapter = { ...structuredClone(shipped), bindings: { gatePort: shipped.bindings.gatePort }, recipes: { create, remove: { kind: 'owned-process', signal: 'SIGTERM', thenSignal: 'SIGKILL', graceMs: 100, confirmExit: true, parser: { kind: 'exit-code' } } } };
  const lost = [];
  const controller = new SessionAllocation({ step: await loadCore(), journal, adapters: [adapter], requirements: { clientReach: 'internet', httpsRequired: true },
    targetPort: gate.port, sessionId: 'rotation', onProviderExit: async () => { lost.push(controller.last.snapshot.candidate); } });
  await prepareHost(controller.driver, adapter, { gate });
  controller.driver.host.features.push('client-vantage-probe'); // the core asks for a public-vantage proof; this test never runs it
  t.after(() => controller.shutdown());
  const started = await controller.command({ type: 'start', adapterId: adapter.id, consent: true });
  // File consumption is earlier than the driver's line callback. Wait for the actual
  // parser to see this line before checking that an ignored name changed nothing.
  const observe = controller.driver.onProcessOutput;
  let last;
  controller.driver.onProcessOutput = row => {
    observe(row);
    if (row.completeLine) last = row.completeLine;
  };
  const print = async line => {
    last = null;
    await writeFile(say + '.next', line + '\n'); await rename(say + '.next', say);
    await until(() => last === line, 'the driver to process the complete line', { limitMs: 20_000 });
    // providerLost delivers on the next turn, after observeRouteOutput.
    await new Promise(resolve => setImmediate(resolve));
  };
  const lostOnce = () => until(() => lost.length, 'the controller to receive the loss', { limitMs: 20_000 });
  return { controller, started, lost, print, lostOnce, journal };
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

test('two addresses in one piece of output: the start ends without an address, and nothing stays behind', async t => {
  const { controller, started, journal } = await world(t, { first: 'ready at https://aaaa.lhr.life\nready at https://bbbb.lhr.life' });
  assert.equal(started.snapshot.candidate ?? null, null, JSON.stringify(started.snapshot));
  assert.equal(started.snapshot.published ?? null, null);
  assert.equal(controller.heldProbe, null, 'neither address is offered for a check');
  await controller.shutdown();
  assert.deepEqual(journal.value.owned, {}, 'the provider process is gone');
});

// The first output is collected until 100 ms pass without more. The second address comes before, around and after that moment. Which side
// of it a run meets depends on the machine; on both sides the first address must not stand.
for (const after of [1, 60, 95, 100, 105, 140, 250]) test(`a second address ${after} ms after the first: the first one never stays`, async t => {
  const { controller, started, lost, lostOnce } = await world(t, { second: 'ready at https://bbbb.lhr.life', after });
  assert.equal(controller.last.snapshot.published ?? null, null);
  if (!started.snapshot.candidate) return assert.equal(controller.heldProbe, null); // both in the first output, as above
  assert.equal(started.snapshot.candidate, 'https://aaaa.lhr.life');
  await lostOnce();
  assert.equal(lost.length, 1, 'the session controller hears that the first address is gone');
});

test('a relay that announces its addresses in JSON is heard as well', async t => {
  // The line that `ssh random@proxy.tunnl.gg output=json` prints.
  const tunnel = (name, event = 'tunnel') => JSON.stringify({ event, url: `https://${name}.tunnl.gg`, upgrade: 'https://tunnl.gg/pricing' });
  const { controller, started, lost, print, lostOnce } = await world(t, { provider: 'tunnl-gg-temporary', first: tunnel('aaaa') });
  assert.equal(started.snapshot.candidate, 'https://aaaa.tunnl.gg', JSON.stringify(started.snapshot));
  await print(tunnel('aaaa'));
  await print(tunnel('cccc', 'notice'));
  await print('{"event":"tunnel","url":"https://evil.example.com"}');
  assert.deepEqual(lost, []);
  await print(tunnel('bbbb'));
  await lostOnce();
  assert.equal(lost.length, 1, 'the loss reached the session controller once');
  assert.equal(JSON.stringify([controller.state, controller.last.snapshot]).includes('bbbb'), false, 'the new name is never held, published or probed');
});
