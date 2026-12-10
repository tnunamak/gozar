// A real-SDK provider with a two-step setup operation, for the managed forward tests. It is the shipped testing
// fake (fakeRegistry, durable kind) with its session methods wrapped: detection asks for setup until the second
// step ran, and the setup operation offers two approved steps in order. Every executed step is appended to
// `steps.jsonl` beside the module, so a test can count effects across processes.
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fakeRegistry } from '../../packages/gozar-node/testing.mjs';
import { consentReview } from '../../packages/gozar-node/consent-facts.mjs';

const steppedSource = `import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const { default: plain } = await import(new URL('./plain-base.mjs', import.meta.url));
const definition = JSON.parse(readFileSync(new URL('./definition.json', import.meta.url), 'utf8')).adapter;
const done = new URL('./setup-done', import.meta.url);
const steps = new URL('./steps.jsonl', import.meta.url);
const holdFile = new URL('./hold-step', import.meta.url);
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const acts = JSON.parse(readFileSync(new URL('./acts.json', import.meta.url), 'utf8'));
const action = (id, label, purpose) => {
  const body = { id, kind: 'gozar-runs', label, help: 'A fixture setup step.', disclosure: definition.disclosure,
    step: { actor: 'machine', permission: { id, label }, verification: 'host', purpose }, ...acts };
  return { ...body, digest: sha(body) };
};
const entry = action('stepped-entry', 'Start the fixture setup', 'authorize');
const confirm = action('stepped-confirm', 'Confirm the fixture setup', 'configure');
export default {
  ...plain,
  async detect(ctx) { return existsSync(done) ? plain.detect(ctx) : { state: 'action-required', facts: { fake: true, detected: true, setupNeeded: true, missing: [] } }; },
  setupActions: () => existsSync(done) ? [] : [entry],
  configurationActions: () => [entry],
  async observeSetup(ctx, operation) {
    const at = new Date().toISOString();
    const outcome = (state, nextAction) => ({ state, nextAction, evidence: { operationId: operation.id, stepId: nextAction?.id ?? 'stepped-ready', source: 'host', observedAt: at, summary: 'fixture' } });
    if (operation.cancelled) return outcome('complete', null);
    if (operation.lastActionId === null) return outcome('authorization-required', entry);
    if (operation.lastActionId === entry.id) return outcome('authorization-required', confirm);
    if (existsSync(holdFile)) return outcome('reconciling', confirm);
    return outcome('complete', null);
  },
  async executeSetup(ctx, { action: approved }) {
    appendFileSync(steps, JSON.stringify({ step: approved.id, action: approved }) + '\\n');
    if (approved.id === confirm.id) appendFileSync(done, 'done');
    return { state: 'complete' };
  },
};
`;

/**
 * One durable fake provider whose catalog needs a two-step setup operation before it is ready. `acts` are the fields both steps
 * act on (a command, a connection, a listener), merged into each action; `actions()` gives every approved action that ran.
 */
export async function steppedRegistry({ id, dir, acts = {} }) {
  const registry = await fakeRegistry({ id, kinds: ['durable'], reach: 'internet', transport: 'https', dir });
  const folder = join(dir, 'providers', id);
  await rename(join(folder, 'plain.mjs'), join(folder, 'plain-base.mjs'));
  await writeFile(join(folder, 'plain.mjs'), steppedSource);
  await writeFile(join(folder, 'acts.json'), JSON.stringify(acts));
  const ran = async () => {
    try { return (await readFile(join(folder, 'steps.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const executed = async () => (await ran()).map(line => line.step);
  const actions = async () => (await ran()).map(line => line.action);
  return { ...registry, folder, executed, actions };
}

// --- A scripted SDK stand-in for the managed-route cases the fakes cannot reach -------------------------------
// Orchestration only: catalog rows carry real consent-v1 snapshots, every other answer is scripted per test.

const fixtureTraffic = { tlsTermination: 'provider', providerCanReadPayload: true, readers: ['fixture edge'], metadataVisibleTo: [], evidenceRef: 'fixture' };
export const traffic = fixtureTraffic;

export function candidate({ providerId = 'fixture-run', kind = 'session', registryId = 'reg-test', disclosureRevision = 'disc-1',
    token = 'tok', target = '127.0.0.1:18765', action = null, expiresAt = new Date(Date.now() + 3_600_000).toISOString(), stability = 'ephemeral',
    reach = 'internet', transport = 'https', ownership = 'gozar-owned', needsAccount = false, vantage = 'public', rank = 1, label = `Fixture ${providerId}`,
    requirements = { reach: 'internet', transport: 'https' }, person = null } = {}) {
  const traffic = ownership === 'external-owned' ? { ...fixtureTraffic, tlsTermination: 'unknown', providerCanReadPayload: null } : fixtureTraffic;
  const disclosures = { ownership, reach, transport, traffic,
    address: { stability, scope: 'fixture', conditions: [], ports: null }, cost: { kind: 'free', summary: 'Fixture cost.' },
    lifetimes: [kind === 'durable' ? 'durable' : 'session'], supervision: 'controller', protocols: { sse: true, streamableHttp: true, oauthDcr: true },
    disclosure: { revision: disclosureRevision, text: `Fixture disclosure ${disclosureRevision}.`, links: [] } };
  const review = consentReview({
    scope: { kind: 'route', registryId, providerId, configurationRevision: 'cfg-1', scopeId: 'scope-1',
      query: { usage: kind === 'durable' ? { kind: 'durable', routeId: 'forward-faravan' } : { kind, lifetimeMs: 14_400_000 },
        reach: requirements.reach, transport: requirements.transport, target, expectedOrigin: null } },
    typedDisclosures: disclosures, facts: [] });
  return {
    providerId, ownership, rank, eligible: !action, unmet: [],
    display: { label, description: 'Fixture candidate.', needs: 'Fixture prerequisites.', person },
    properties: { reach, transport, traffic, address: { stability, scope: 'fixture', conditions: [], ports: null },
      cost: { kind: 'free', summary: 'Fixture cost.' }, needsAccount, lifetimes: ['session'], supervision: 'controller',
      protocols: { sse: true, streamableHttp: true, oauthDcr: true }, proof: { vantage, checks: ['tls', 'nonce'] } },
    availability: Object.fromEntries(['durable', 'session', 'attached'].map(name => [name, { state: name === kind ? 'available' : 'unsupported', reason: 'fixture' }])),
    configuration: { revision: 'cfg-1', scopeId: 'scope-1', inputRequirements: [], values: {}, credentials: {}, actions: [] },
    setup: action ? { state: 'action-required', actions: [action] } : { state: 'ready', actions: [] },
    disclosure: { revision: disclosureRevision, text: `Fixture disclosure ${disclosureRevision}.`, links: [] },
    consentFactsDigest: review.consentFactsDigest,
    consent: { scope: review.canonicalInput.scope, consentFactsDigest: review.consentFactsDigest, facts: review.canonicalInput.facts,
      disclosures: review.canonicalInput.typedDisclosures },
    candidateToken: action ? null : token, expiresAt,
  };
}

export function setupAction(over = {}) {
  const body = { id: 'fixture-step', kind: 'gozar-runs', label: 'Run the fixture step', help: 'A fixture step.',
    disclosure: { revision: 'disc-act', text: 'Action disclosure.', links: [] }, digest: 'a1b2c3', ...over };
  const { consent, review, step, href, ...safe } = body;
  const snapshot = consentReview({ scope: { kind: 'setup', registryId: 'reg-test', scopeId: 'scope-1', providerId: 'fixture-run',
    configurationRevision: 'cfg-1', draftId: null, actionId: body.id, disclosureRevision: body.disclosure.revision, actionDigest: body.digest },
    typedDisclosures: { action: safe }, facts: [] });
  return { ...body, consent: { scope: snapshot.canonicalInput.scope, consentFactsDigest: snapshot.consentFactsDigest,
    facts: snapshot.canonicalInput.facts, disclosures: snapshot.canonicalInput.typedDisclosures } };
}

/** A RouteView with a proof: `validUntil` and `vantage` as the real views carry them. */
export function routeView({ handle, url = 'https://one.fixture.example', state = 'usable', target, consentFactsDigest, operationId = null,
    validUntil = new Date(Date.now() + 3_600_000).toISOString(), vantage = 'public', cleanup = { state: 'none' }, expiresAt }) {
  const verified = state === 'usable';
  return { handle, state, ownership: 'gozar-owned', published: verified ? url : null, origin: url, operationId,
    ...(consentFactsDigest ? { consentFactsDigest } : {}),
    verification: { status: verified ? 'verified' : 'unverified', checkedAt: new Date().toISOString(), observedAt: new Date().toISOString(),
      vantage, checks: ['tls', 'nonce', 'sse'], validUntil: validUntil ? { known: true, value: validUntil } : { known: false, reason: 'fixture' } },
    cleanup, hostConfiguration: { target: { known: true, value: target } }, ...(expiresAt ? { expiresAt: { known: true, value: expiresAt } } : {}) };
}
