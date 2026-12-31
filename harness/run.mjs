#!/usr/bin/env node
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { networkInterfaces } from 'node:os';
import { runFakeEffects } from './core-fixtures.mjs';
import { command } from './process.mjs';
import { liveRoute } from './live-route.mjs';

const { values } = parseArgs({ options: {
  'query-file': { type: 'string' }, 'approval-file': { type: 'string' }, 'work-directory': { type: 'string' },
  'fake-effects': { type: 'boolean' }, inspect: { type: 'boolean' }, live: { type: 'boolean' },
  'firstdrop-funnel': { type: 'boolean' }, tailnet: { type: 'boolean' }, 'localhost-run': { type: 'boolean' }, lan: { type: 'boolean' }, 'own-address': { type: 'boolean' }, ngrok: { type: 'boolean' }, 'named-cloudflare': { type: 'boolean' },
  transport: { type: 'string' }, 'client-profile': { type: 'string' },
  'adapter-id': { type: 'string' }, origin: { type: 'string' }, 'bind-address': { type: 'string' },
  'route-port': { type: 'string' }, port: { type: 'string' }, 'outside-executor': { type: 'string' }, 'outside-receipt': { type: 'string' }, 'outside-executor-id': { type: 'string' }, 'outside-request': { type: 'string' },
} });
const report = { evidence: 'read-only-prerequisites', realRoute: false, outsideProof: false, commands: [] };
async function baseline() {
  const results = await Promise.all(['serve', 'funnel'].map(kind => command('tailscale', [kind, 'status', '--json'], { timeoutMs: 5000 }).catch(error => ({ code: -1, stderr: error.message }))));
  return Object.fromEntries(results.map((result, i) => [[ 'serve', 'funnel' ][i], result.code === 0 ? JSON.parse(result.stdout) : { unavailable: result.stderr }]));
}
async function inspect() {
  const [routes, versions] = await Promise.all([baseline(), Promise.all([['tailscale', ['version']], ['ssh', ['-V']], ['cloudflared', ['--version']], ['ngrok', ['version']]].map(async ([program, args]) => {
    try { const output = await command(program, args, { timeoutMs: 5000 }); return { program, available: output.code === 0, output: (output.stdout + output.stderr).trim() }; }
    catch (error) { return { program, available: false, detail: error.message }; }
  }))]);
  return { routes, versions, interfaces: networkInterfaces(), limitations: ['Binary presence does not prove an authorized named Cloudflare tunnel or ngrok route.', 'No route mutation performed by inspect.', 'The public relay check runs on this computer. A separate peer check needs a trusted remote executor.'] };
}
async function live() {
  const modes = ['firstdrop-funnel', 'tailnet', 'localhost-run', 'lan', 'own-address', 'ngrok', 'named-cloudflare'].filter(key => values[key]);
  assert.equal(modes.length, 1, 'select exactly one explicit live mode');
  assert.ok(values['adapter-id'], '--adapter-id must name the admitted catalog record');
  const mode = modes[0];
  const modeAdapters = { 'firstdrop-funnel': ['tailscale-funnel'], tailnet: ['tailscale-private'], 'localhost-run': ['localhost-run'], lan: ['lan'], 'own-address': ['own-address'], ngrok: ['ngrok-https-edge', 'ngrok-tls-passthrough', 'ngrok-tcp-passthrough'], 'named-cloudflare': ['cloudflare-named'] };
  assert.ok(modeAdapters[mode].includes(values['adapter-id']), 'adapter ID must match explicit mode safety policy');
  const unsupported = ['transport', 'client-profile', 'origin', 'bind-address', 'route-port', 'port',
    'outside-executor', 'outside-receipt', 'outside-request', 'outside-executor-id'].filter(key => values[key] !== undefined);
  assert.equal(unsupported.length, 0, 'Use the reviewed query file. Legacy options are unsupported: ' + unsupported.join(', '));
  report.evidence = 'public-relay';
  await liveRoute({ ...values, route: values['adapter-id'] }, report);
  report.result = 'passed';
}
try {
  if (values['fake-effects']) { Object.assign(report, await runFakeEffects(), { result: 'passed' }); }
  else if (values.live) await live();
  else { report.prerequisites = await inspect(); report.result = 'needs-validation'; report.missingPrecondition = 'Select --live with an explicit mode and admitted --adapter-id to check a live route.'; }
} catch (error) { report.result = 'failed'; report.error = error.message; }
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.result === 'passed' ? 0 : report.result === 'needs-validation' ? 2 : 1;
