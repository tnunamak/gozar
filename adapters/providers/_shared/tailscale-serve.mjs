// The `durable` facet of the Tailscale adapters, built over the LocalAPI client (tailscale-localapi.mjs).
// Core keeps the route state (records, reservation lock, intent, receipt, fences, debt). This file owns provider
// I/O and the listener arithmetic: which ports a listener may take, what a rule is, and how it is written.
// A listener is the TCP handler for the port, the "/" handler of `dnsName:port` and, for Funnel, its AllowFunnel flag.
// Writes are conditional on the ETag of the read; a 412 is a `conflict`, never a retry of the write.
import { isDeepStrictEqual } from 'node:util';
import * as localapi from './tailscale-localapi.mjs';
import { validateBinding } from '../../../packages/gozar-node/plan.mjs';

const { ruleAt, absent, occupied, withListener, without, foreground, rootAt, placeable } = localapi.serveListener;

export const originOf = (dnsName, port) => port === 443 ? `https://${dnsName}` : `https://${dnsName}:${port}`;

// Does this rule forward to target? Any web handler proxying to http://target counts.
const forwardsTo = (rule, target) => Object.values(rule?.web?.Handlers ?? {})
  .some(handler => typeof handler?.Proxy === 'string' && (handler.Proxy === `http://${target}` || handler.Proxy.startsWith(`http://${target}/`)));

const expandRule = (recipe, target) => JSON.parse(JSON.stringify(recipe.listener).replaceAll('{target}', target));

/**
 * `definition` is the adapter's durable recipe definition: { id, addressStability, durableLifetime, providerResource,
 * idleTimeoutMs, durableRecipe: { mode, candidatePorts, portsFromCapability, listener }, durableAdoptOnlyPorts? }. The adopt-only ports
 * sit outside the recipe so that adding one leaves every route's plan digest unchanged.
 * `transport` replaces the LocalAPI module (tests).
 */
export function tailscaleDurable(definition, { transport = localapi } = {}) {
  const recipe = definition.durableRecipe;
  // `identity` is the DNS name a rule was written under; it differs from the node's name after a rename.
  const read = (snapshot, slot, identity = snapshot.dnsName) => {
    const rule = ruleAt(snapshot.config, identity, slot);
    return absent(rule) ? null : rule;
  };
  const checkName = dnsName => { if (!validateBinding('dns-name', dnsName)) throw new Error('Durable DNS name is invalid'); };
  return {
    family: 'tailscale',
    definition,

    async observe(ctx) {
      const account = await transport.getAccount?.(ctx) ?? null;
      const node = await transport.getNode(ctx);
      const { config, etag } = await transport.getServeConfig(ctx);
      // The name and the rules are two answers. Around a switch they can be of two accounts.
      if (account !== null && ![account, null].includes(await transport.getAccount(ctx))) throw transport.accountChanged();
      return { identity: node.dnsName, account, snapshot: { dnsName: node.dnsName, funnelPorts: node.funnelPorts, config }, version: etag };
    },
    // Can the rules of this account still come back? Not once Tailscale has forgotten it. A list that can't be read proves nothing.
    async hasAccount(ctx, account) {
      const accounts = await transport.getAccounts?.(ctx) ?? null;
      return accounts === null || accounts.includes(account);
    },
    // For a rule whose account nobody noted: can another account than `account` have this name for the computer?
    // An account whose network Tailscale doesn't name may be it.
    async hasOtherAccount(ctx, { account, identity }) {
      const networks = await transport.getNetworks?.(ctx);
      if (networks === undefined) return false;
      return networks === null || networks.some(other => other.account !== account && (!other.network || identity.endsWith('.' + other.network)));
    },
    // The recipe's candidate ports, then any adopt-only legacy ports: an existing exact rule there can be adopted,
    // but core never allocates or restores one there.
    slots(snapshot, { target } = {}) {
      const slot = (port, adoptOnly) => ({
        slot: port, origin: originOf(snapshot.dnsName, port), adoptOnly,
        permitted: recipe.portsFromCapability ? snapshot.funnelPorts.includes(port) : true,
        forwards: target !== undefined && forwardsTo(read(snapshot, port), target) });
      return [...recipe.candidatePorts.map(port => slot(port, false)), ...(definition.durableAdoptOnlyPorts ?? []).map(port => slot(port, true))];
    },
    read,
    // A route owns "/" and nothing else on its port. `read` is the whole port, for a first address and for an adoption.
    own: (snapshot, slot, identity = snapshot.dnsName) => rootAt(snapshot.config, identity, slot),
    // The same "/" to the same target, also when somebody changed the port's public switch: it may still be removed.
    sameEntry: (current, rule) => isDeepStrictEqual({ ...current, funnel: null }, { ...rule, funnel: null }),
    // Open to the whole internet. Whoever ends such an address has the last word: it opens again only with a new approval.
    isPublic: rule => rule?.funnel === true,
    placeable: (snapshot, slot, rule) => placeable(snapshot.config, snapshot.dnsName, slot, rule),
    foreign: (snapshot, slot, identity = snapshot.dnsName) => Boolean(foreground(snapshot.config, identity, slot)),
    occupied: (snapshot, slot) => occupied(snapshot.config, snapshot.dnsName, slot),
    expand: target => expandRule(recipe, target),
    async put(ctx, { snapshot, slot, rule, version }) {
      checkName(snapshot.dnsName);
      return await transport.setServeConfig(withListener(snapshot.config, snapshot.dnsName, slot, rule), version,ctx) ? 'written' : 'conflict';
    },
    async delete(ctx, { snapshot, slot, identity = snapshot.dnsName, version }) {
      return await transport.setServeConfig(without(snapshot.config, identity, slot), version,ctx) ? 'written' : 'conflict';
    },

    // Read-only state of the listener at `origin`, for the adapter's own plan and observe (one config read).
    async inspect(request, { transport: override,context } = {}) {
      const { getServeConfig } = override ?? transport;
      const { config, etag } = await getServeConfig(context);
      if (!request.origin) return { present: false, resourceKey: definition.providerResource, identity: null, revision: etag };
      const url = new URL(request.origin), port = url.port || '443', hostPort = `${url.hostname}:${port}`;
      const live = ruleAt(config, url.hostname, port);
      const wanted = expandRule(recipe, request.target);
      const present = isDeepStrictEqual(rootAt(config, url.hostname, port), { tcp: wanted.tcp, web: wanted.web, funnel: wanted.funnel ?? null });
      const held = Object.values(live).some(value => value !== null);
      return { present, resourceKey: `${definition.providerResource}:${port}`, identity: { hostPort, occupied: held, matches: present }, revision: etag };
    },
  };
}
