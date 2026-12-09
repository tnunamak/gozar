import { isAbsolute } from 'node:path';
import { canonicalHome } from './service-state.mjs';
import { defaultHome } from './default-home.mjs';
import { gozarError } from './error-normalizer.mjs';

import { createRouteApi } from './route-api.mjs';
import { createForward, readExposure, mayTreatAsLocal } from './forward.mjs';

// The route API: by requirement, never by provider. See route-contract.d.ts.
const routes = createRouteApi();
// `forward` is bound to one configured route API, so its registry, secret backend, host capabilities, identity and
// origin-acknowledgment hook are the ones every other call on that API uses. The managed-forward engine is
// constructed on each call: creating a factory starts no provider and touches no disk. forward.mjs is imported
// with this module, not on first use, because `forward.start` returns its route synchronously; that import runs
// no top-level work beyond defining the engine.
// `forward.start` returns the managed route at once; `await forward(request)` is the 0.5 first-result promise.
function bindForward(api, forwardHome) {
  const engine = () => createForward(api, { home: forwardHome ?? defaultHome() });
  const forward = async (...request) => engine()(...request);
  forward.start = request => engine().start(request);
  forward.settle = request => engine().settle(request);
  forward.plan = request => engine().plan(request);
  forward.plan.diagnostics = request => engine().plan.diagnostics(request);
  return forward;
}
/** `exposure({ app, owner? })`: may any route of this app be reachable now, read from the persisted records alone. */
function bindExposure(api, forwardHome) {
  return async (request = {}) => readExposure(api, { ...request, home: forwardHome ?? defaultHome() });
}
/**
 * Load a trusted provider registry. Modules execute with the host process authority. `forwardHome` is where `forward` keeps its
 * managed state (an absolute path); without it `forward` uses the default Gozar home. Every other call keeps taking `home` itself.
 */
export function createGozar({ forwardHome, manifest, root, secretBackend, hostCapabilities, identity, acknowledgeOrigin, originAckTimeoutMs, runtimeModules, detectionTtlMs, registryLineage, socketDirectory } = {}) {
  if (forwardHome !== undefined && (typeof forwardHome !== 'string' || !isAbsolute(forwardHome)))
    throw gozarError('invalid_input', 'forwardHome must be an absolute path');
  const api = createRouteApi({ manifest, root, secretBackend, hostCapabilities, identity, acknowledgeOrigin, originAckTimeoutMs, runtimeModules, detectionTtlMs, registryLineage, socketDirectory });
  const bound = bindForward(api, forwardHome);
  return { ...api, forward: bound, plan: bound.plan, settle: bound.settle, exposure: bindExposure(api, forwardHome) };
}
/** Publish an existing loopback listener as a managed public HTTPS route, using the bundled providers and the default Gozar home. */
export const forward = bindForward(routes, undefined);
/** `plan({ app, port, needs, protection, owner?, policy? })`: the ways to reach this app now, recommended first. Read-only. */
export const plan = forward.plan;
/**
 * `settle({ app, owner?, intent? })`: finish what a stopped or interrupted route of this app still owes (a stop cut
 * short, an unconfirmed removal), even with the route turned off. `intent: 'off'` also turns off a route the app left
 * on, without starting it. Starts nothing; resolves with the snapshot.
 */
export const settle = forward.settle;
/** May any route of this app be reachable now, from the persisted records of the default Gozar home. */
export const exposure = bindExposure(routes, undefined);
/** True only for a request that came through no route while nothing of the app is exposed. */
export { mayTreatAsLocal };
export const { catalogRoutes, inspectLegacyRoute, ensureRoute, adoptRoute, routeStatus, closeRoute, suspendRoute, watchRoutes,
  getRoutePreferences, setRoutePreferences, runSetupAction, readSetupOperation, cancelSetupOperation, resolveClientAddress, listProviders, storeSecret, discardSecret,
  beginConfigurationDraft,commitConfigurationDraft,discardConfigurationDraft,discardEarlierConfigurationDraft,readConfigurationDraft,clearConfigurationInput,reviewRouteConsent,approveRouteConsent,listRoutes } = routes;
/** Alias of catalogRoutes. */
export const detect = catalogRoutes;

// Kept service and hand-back exports (also at @tnunamak/gozar/service).
export { addService, statusServices, removeService, createServiceVerifier, releaseRoute, confirmHandBack, cancelHandBack } from './service.mjs';
/**
 * `ingress(req)`: did this request reach the app through one of its routes? `{ through: 'route', routeKey }` |
 * `{ through: 'not-a-route' }` | `{ through: 'unknown' }`. 'unknown' until Gozar has read every route the homes this process
 * uses hold, and whenever one of them may reach the app without writing a mark. Provenance only, never authentication.
 */
export { classifyRequest as ingress, PROXIED_REQUEST as proxiedRequest } from './ingress-registry.mjs';

/**
 * `expose` is the route request (schemaVersion 1). The earlier port-and-flags call started the earlier session controller, which no
 * longer exists: every provider's session now runs through the route API, where approval is a consent token for the exact route.
 */
export function expose(options) {
  if (options?.schemaVersion === 1) return routes.expose(options);
  return Promise.reject(gozarError('invalid_input', 'expose takes a route request with schemaVersion: 1 (catalogRoutes, then expose with the candidate approval). The earlier port-and-flags call was removed in 0.5.2.'));
}
/** Sessions recorded in one Gozar home, by port. A read only: a recorded earlier-version session is history, never a current route. */
export async function status(options = {}) {
  const { sessionInventory } = await import('./session-directory.mjs');
  const home = await canonicalHome(options.home ?? defaultHome(), false);
  const sessions = await sessionInventory(home);
  return { schemaVersion: 1, sessions: options.port === undefined ? sessions : sessions.filter(item => item.port === options.port) };
}
/** Closes the one session recorded for `port`, through the runtime that owns its record. */
export async function stop(options = {}) {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)
    return Promise.reject(gozarError('invalid_input', 'stop needs a session port from 1 to 65535'));
  const { stopSessionByPort } = await import('./session-directory.mjs');
  return { schemaVersion: 1, session: await stopSessionByPort(options.home ?? defaultHome(), options.port) };
}
