#!/usr/bin/env node
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { liveRoute } from './live-route.mjs';

const { values } = parseArgs({ options: { 'query-file': { type: 'string' }, 'approval-file': { type: 'string' }, route: { type: 'string' }, 'cli-options': { type: 'string' }, report: { type: 'string' }, 'work-directory': { type: 'string' }, 'executor-id': { type: 'string' }, 'proof-class': { type: 'string', default: 'public-relay' }, 'bind-address': { type: 'string' }, 'firewall-ack': { type: 'string' }, 'independent-ingress': { type: 'boolean' } } });
const relayMode = values['proof-class'] === 'public-relay';
const report = { proofClass: values['proof-class'], remoteExecution: false, route: values.route, result: 'failed',
  realRoute: false, outsideProof: false, commands: [], setupActions: [] };
const reach = values.route === 'tailscale-private' ? 'tailnet' : values.route === 'lan' ? 'lan' : 'internet';
try {
  assert.ok(['public-relay', 'remote-executor'].includes(values['proof-class']));
  assert.ok(['localhost-run', 'tailscale-funnel', 'tailscale-private', 'lan', 'own-address'].includes(values.route), 'choose one of the five drop-1 modes');
  assert.ok(reach === 'internet' || !relayMode, 'tailnet/LAN require a genuine appropriate peer; public relay cannot substitute');
  if (values.route === 'lan') assert.ok(values['bind-address'] && values['firewall-ack'] === values['bind-address'], 'LAN requires the exact interface and matching scoped firewall approval');
  if (values.route === 'own-address') assert.equal(values['independent-ingress'], true, 'own-address harness requires a disposable independently owned ingress');
  if (!relayMode) { assert.ok(values['executor-id'], 'pin the trusted external executor identity'); assert.ok(values['cli-options'], 'remote mode requires the explicit trusted bridge arguments'); }
  const extra = values['cli-options'] ? JSON.parse(await readFile(resolve(values['cli-options']), 'utf8')) : [];
  assert.ok(Array.isArray(extra) && extra.every(value => typeof value === 'string'), 'bridge options must be an array of strings');
  if (relayMode) {
    assert.equal(extra.length, 0, 'bridge options require remote-executor mode');
  } else {
    const options = {
      'probe-directory': { type: 'string' },
      'probe-executor-id': { type: 'string' },
      'probe-wait-ms': { type: 'string' },
    };
    let bridge;
    try { bridge = parseArgs({ args: extra, options, tokens: true }); }
    catch (cause) { throw new Error('Invalid bridge options', { cause }); }
    assert.ok(bridge.tokens.every(token => token.kind === 'option' && !token.inlineValue && token.value &&
      !token.value.startsWith('--')) && new Set(bridge.tokens.map(token => token.name)).size === bridge.tokens.length,
    'bridge options require unique options and separate values');
    assert.equal(bridge.values['probe-executor-id'], values['executor-id'], 'bridge executor identity must match the trusted executor');
    assert.match(bridge.values['probe-executor-id'], /^[A-Za-z0-9_.:-]{1,128}$/, 'invalid bridge executor identity');
    const wait = bridge.values['probe-wait-ms'];
    if (wait !== undefined) assert.ok(/^\d+$/.test(wait) && Number(wait) >= 1000 && Number(wait) <= 600000, '--probe-wait-ms must be 1000..600000');
    assert.ok(bridge.values['probe-directory'], 'Drop1a requires the private UUID/MAC probe-directory channel');
    assert.ok(values['work-directory'], 'remote mode requires a retained work directory');
    const probeDirectory = resolve(bridge.values['probe-directory']);
    assert.equal(probeDirectory, join(resolve(values['work-directory']), 'private-probes'), 'watch only this run’s owned private probe channel');
  }
  assert.ok(relayMode, 'A remote check requires a host with a trusted peer executor. The session CLI has no probe bridge.');
  await liveRoute(values, report);
  report.result = 'passed';
} catch (error) { report.error = error.message; }
try {
  if (values.report) await writeFile(resolve(values.report), JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 });
} finally { console.log(JSON.stringify(report, null, 2)); }
process.exitCode = report.result === 'passed' ? 0 : 1;
