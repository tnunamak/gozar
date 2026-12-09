import { defaultHome } from './default-home.mjs';
import { createForward, readExposure } from './forward.mjs';

// `forward` is bound to one configured route API, so its registry, secret backend, host capabilities, identity and
// origin-acknowledgment hook are the ones every other call on that API uses. The managed-forward engine is
// constructed on each call: creating a factory starts no provider and touches no disk. forward.mjs is imported
// with this module, not on first use, because `forward.start` returns its route synchronously; that import runs
// no top-level work beyond defining the engine.
// `forward.start` returns the managed route at once; `await forward(request)` is the 0.5 first-result promise.
export function bindForward(api, forwardHome) {
  const engine = () => createForward(api, { home: forwardHome ?? defaultHome() });
  const forward = async (...request) => engine()(...request);
  forward.start = request => engine().start(request);
  forward.settle = request => engine().settle(request);
  forward.plan = request => engine().plan(request);
  forward.plan.diagnostics = request => engine().plan.diagnostics(request);
  return forward;
}
/** `exposure({ app, owner? })`: may any route of this app be reachable now, read from the persisted records alone. */
export function bindExposure(api, forwardHome) {
  return async (request = {}) => readExposure(api, { ...request, home: forwardHome ?? defaultHome() });
}
