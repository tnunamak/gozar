// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Install: npm install @tnunamak/gozar@^0.6.0
// Run in a terminal: node examples/forward-start.mjs

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { createServiceVerifier, forward } from '@tnunamak/gozar';

if (!stdin.isTTY || !stdout.isTTY) throw new Error('Run this example in an interactive terminal.');

const verify = createServiceVerifier();
const listener = createServer((request, response) => {
  if (verify(request, response)) return;
  response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end('Hello from the local app.\n');
});

function render(step) {
  for (const words of [step.words.title, step.words.body, step.words.help]) {
    if (words) console.log(words);
  }
  for (const fact of step.facts)
    console.log(`  ${fact.label}: ${fact.known === false ? 'unknown' : JSON.stringify(fact.value) ?? 'unknown'}`);
}

async function question(terminal, step, signal) {
  if (step.kind === 'wait') return null;
  if (step.kind === 'secret') {
    console.log('This example does not collect secrets, so it stops here. An app with a private input can finish this setup.');
    return null;
  }
  if (step.kind === 'value') {
    const value = await terminal.question(`${step.words.field ?? 'Value'}: `, { signal });
    return { value };
  }
  if (step.kind === 'choice') {
    const options = step.options ?? [];
    for (const [index, option] of options.entries()) console.log(`  ${index + 1}. ${option.label}`);
    const raw = await terminal.question('Choose a number (blank to decline): ', { signal });
    if (raw.trim() === '') return { approve: false };
    const choice = options[Number(raw) - 1];
    return choice ? { choice: choice.value } : { retry: true };
  }
  if (step.kind === 'open') {
    console.log('This example does not open sign-in links, so it stops here. An app can open this link and continue.');
    return null;
  }
  if (step.kind === 'approve') {
    const value = await terminal.question('Approve this step? [y/N] ', { signal });
    return { approve: /^y(?:es)?$/i.test(value.trim()) };
  }
  console.error('This example does not handle that setup step.');
  return null;
}

const interruption = new AbortController();
const cancelled = Promise.withResolvers();
function interrupt() {
  interruption.abort();
  cancelled.resolve();
}

let terminal;
let route;
let unsubscribe;
try {
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  terminal = createInterface({ input: stdin, output: stdout });
  terminal.on('SIGINT', interrupt);
  terminal.on('close', interrupt);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);

  // Use a fresh name so this demo never reuses an approval from an earlier run.
  const app = `gozar-example-${randomUUID()}`;
  const { port } = listener.address();
  console.log(`Local app: 127.0.0.1:${port}. Approval name: ${app}. Press Ctrl-C to stop.`);
  route = forward.start({ app, port });
  let snapshot = route.snapshot();
  let next = Promise.withResolvers();
  unsubscribe = route.on('snapshot', current => {
    snapshot = current;
    next.resolve();
    next = Promise.withResolvers();
  });
  let displayed, published;

  while (!interruption.signal.aborted) {
    const { status, error, step, address } = snapshot;
    const updated = next.promise;
    const url = status === 'on' ? address?.url : undefined;
    if (url && url !== published) console.log('Verified address:', url);
    published = url;
    if (error && (status === 'off' || status === 'cleanup-unconfirmed')) {
      console.error(error.message);
      process.exitCode = 1;
      break;
    }

    const key = step && `${step.id}:${step.revision}:${step.generation}`;
    if (!step || key === displayed) {
      await Promise.race([updated, cancelled.promise]);
      continue;
    }
    displayed = key;
    render(step);
    const answer = await question(terminal, step, interruption.signal);
    if (step.kind === 'wait') continue;
    if (!answer || interruption.signal.aborted) break;
    if (answer.retry) {
      console.log('Choose one of the listed numbers.');
      displayed = undefined;
      continue;
    }
    try {
      await route.answer(step, answer);
    } catch (error) {
      if (error.code !== 'step_changed' && error.code !== 'invalid_input') throw error;
      console.log(error.code === 'step_changed' ? 'The step changed; check the current prompt.' : error.message);
      displayed = undefined;
    }
    if (answer.approve === false) break;
  }
} catch (error) {
  if (!interruption.signal.aborted) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  unsubscribe?.();
  if (route) {
    try { await route.stop(); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
    console.log('Cleanup:', route.snapshot().cleanup.state);
  }
  terminal?.close();
  if (listener.listening) {
    await new Promise(resolve => {
      listener.close(resolve);
      listener.closeAllConnections();
    });
  }
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
}
