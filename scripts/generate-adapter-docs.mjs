// Generates docs/providers.md from the adapter registry (adapters/manifest.json `providers` and each
// definition). `--check` fails when the committed file differs. Nothing in the table is typed by hand.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const adapters = new URL('../adapters/', import.meta.url);
let manifest;
try { manifest = JSON.parse(await readFile(new URL('manifest.json', adapters), 'utf8')); }
catch (error) {
  const reason = error.code === 'ENOENT' ? 'missing' : error instanceof SyntaxError ? 'invalid JSON' : 'unreadable';
  console.error(`adapters/manifest.json is ${reason}`);
  process.exit(1);
}
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
if (!Array.isArray(manifest?.providers)) {
  console.error('adapters/manifest.json providers must be an array');
  process.exit(1);
}
const problems = [];
for (const [index, provider] of manifest.providers.entries()) {
  if (!isRecord(provider)) problems.push(`provider at index ${index} is not an object`);
}
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
const cell = value => String(value).replaceAll('|', '\\|').replace(/\r\n?|\n/g, ' ');
const flag = value => (value ? 'yes' : 'no');
const rows = [];
for (const provider of manifest.providers) {
  let source;
  try { source = await readFile(new URL(provider.definition, adapters), 'utf8'); }
  catch (error) {
    console.error(`${provider.id}: definition ${provider.definition} is ${error.code === 'ENOENT' ? 'missing' : 'unreadable'}`);
    process.exit(1);
  }
  let adapter;
  try { adapter = JSON.parse(source)?.adapter; } catch { /* diagnosed below */ }
  const c = adapter?.capabilities;
  if (!isRecord(adapter) || !isRecord(c) || !Array.isArray(adapter.supportedKinds) ||
      ![c.address, c.traffic, c.protocols, c.cost].every(isRecord)) {
    console.error(`${provider.id}: invalid definition ${provider.definition}`);
    process.exit(1);
  }
  const invalid = [];
  const validPorts = value => value == null || (Array.isArray(value) &&
    value.every(port => Number.isInteger(port) && port >= 1 && port <= 65535));
  if (!['internet', 'tailnet', 'lan', 'this-device', 'unknown'].includes(c.reach)) invalid.push('capabilities.reach');
  if (!['stable', 'ephemeral', 'unknown'].includes(c.address.stability)) invalid.push('capabilities.address.stability');
  if (!validPorts(c.address.ports)) invalid.push('capabilities.address.ports');
  if (typeof c.cost.summary !== 'string' || !c.cost.summary.trim()) invalid.push('capabilities.cost.summary');
  if (Object.hasOwn(c, "proof")) {
    if (!isRecord(c.proof)) invalid.push('capabilities.proof');
    else {
      if (!['public', 'tailnet', 'lan', 'this-device', 'none'].includes(c.proof.vantage)) invalid.push('capabilities.proof.vantage');
      if (!Array.isArray(c.proof.checks) || !c.proof.checks.every(check => ['tls', 'nonce', 'sse'].includes(check)))
        invalid.push('capabilities.proof.checks');
    }
  }
  if (adapter.byUsage != null) {
    if (!isRecord(adapter.byUsage)) invalid.push('byUsage');
    else for (const [kind, facts] of Object.entries(adapter.byUsage)) {
      if (!isRecord(facts)) invalid.push(`byUsage.${kind}`);
      else {
        if (!validPorts(facts.ports)) invalid.push(`byUsage.${kind}.ports`);
        if (Object.hasOwn(facts, 'needs') && typeof facts.needs !== 'string') invalid.push(`byUsage.${kind}.needs`);
      }
    }
  }
  if (invalid.length) {
    console.error(`${provider.id ?? adapter.id}: invalid definition field(s): ${invalid.join(', ')}`);
    process.exit(1);
  }
  const list = value => (value?.length ? value.join(', ') : 'provider assigns');
  // A usage kind with its own ports or needs (adapter.byUsage) follows the default, after its kind's name.
  const byKind = (field, shown) => Object.entries(adapter.byUsage ?? {}).filter(([, facts]) => Object.hasOwn(facts, field)).map(([kind, facts]) => `${kind}: ${shown(facts[field])}`);
  const ports = [list(c.address.ports), ...byKind('ports', list)].join('; ');
  const needs = [adapter.needs ?? '', ...byKind('needs', String)].join(' ');
  const usages = adapter.supportedKinds.map(kind => {
    const state = adapter.availability?.[kind]?.state;
    return state && state !== 'available' ? `${kind} (${state})` : kind;
  }).join(', ') || 'none yet';
  const proof = c.proof ? `${c.proof.vantage}: ${c.proof.checks.join(', ') || 'no checks'}` : 'none';
  const readability = c.reach === 'lan' && c.transport === 'http' ? 'unencrypted (local network)'
    : c.traffic.providerCanReadPayload === null ? 'unknown' : c.traffic.providerCanReadPayload ? 'provider can read' : 'endpoint only';
  rows.push(`| \`${adapter.id}\` | ${cell(adapter.label)} | ${cell(needs)} | ${usages} | ${c.reach} | ${c.address.stability} | ${ports} | ${proof} | ${readability} | ${flag(c.protocols.sse)} / ${flag(c.protocols.streamableHttp)} / ${flag(c.protocols.oauthDcr)} | ${cell(c.cost.summary)} |`);
}
const text = `<!-- Generated by scripts/generate-adapter-docs.mjs from adapters/manifest.json. Do not edit by hand. -->
# Route providers

Apps never name a provider. They state requirements and Gozar's catalog returns the providers that meet them.
This table lists what the registry ships. Each row is read from the provider's definition, so it is exactly
what \`catalogRoutes\` reports. The Id column is the value \`Query.providerId\` takes. Ports are the public
ports Gozar tries, in order; where a durable route tries other ports, they follow \`durable:\`, and the
catalog reports them, with the durable Needs line, for a durable query.
Usage kinds describe the declared interfaces. A non-executing availability state appears in parentheses;
for example, \`attached (detect-only)\` does not offer route execution. Use the catalog for current eligibility.
The Proof column is the provider's declared profile, not live verification: it is the vantage and checks
the provider's definition declares. The checks a particular observation actually ran are recorded per
route in \`RouteView.verification.checks\`. These rows are declarations, not evidence from a real deployment.

Gozar supports Linux and macOS. On any other platform (for example Windows) every candidate answers
\`unsupported\`.

| Id | Name | Needs | Usage kinds | Reach | Address | Ports | Proof (vantage: checks) | Payload | SSE / streamable HTTP / OAuth DCR | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
${rows.join('\n')}
`;
const path = fileURLToPath(new URL('../docs/providers.md', import.meta.url));
if (process.argv.includes('--check')) {
  if (await readFile(path, 'utf8').catch(() => '') !== text) { console.error('docs/providers.md is stale: run node scripts/generate-adapter-docs.mjs'); process.exit(1); }
} else await writeFile(path, text);
