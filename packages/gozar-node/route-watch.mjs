// watchRoutes: a polling AsyncIterable of snapshot, changed and terminal events for one handle. It is not an
// audit log: states that come and go between two polls are missed. Abort ends it at once and leaves no timer.
import { gozarError, normalizeError } from './error-normalizer.mjs';
import { routeStatus as defaultStatus, checkRef, releasedView } from './route-view.mjs';

const MIN_INTERVAL_MS = 250;
const LOOK_AGAIN_MS = 1000;

/** The recommended (slow) rhythm is for a healthy route. `misses` counts the polls since the route was last published. */
function pauseAfter(view, misses) {
  const slow = view.limits.recommendedPollIntervalMs ?? LOOK_AGAIN_MS;
  if (view.verification.status !== 'verified') return Math.min(slow, LOOK_AGAIN_MS * 2 ** Math.min(misses, 16));
  // In doubt: the route's controller is looking again by itself, so this only reads what it found.
  return view.verification.failure ? Math.min(slow, LOOK_AGAIN_MS) : slow;
}

// Everything a person would act on. Proof timestamps move on every poll and are not a change.
const fingerprint = view => JSON.stringify([view.handle, view.origin, view.published, view.state, view.ownership, view.properties,
  view.ingress && { ...view.ingress, verifiedAt: undefined, validUntil: undefined }, view.verification.status, view.limits, view.cleanup,
  view.routeState, view.hostConfiguration, view.facts, view.actions, view.reason]);

function abortable(promise, signal) {
  if (signal.aborted) return Promise.resolve({ aborted: true });
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ aborted: true });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', onAbort); resolve({ value }); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); });
  });
}
export function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export function watchRoutes(request, deps = {}) {
  const handle = checkRef(request);
  const { signal } = request;
  if (!(signal instanceof AbortSignal)) throw gozarError('invalid_input', 'watchRoutes needs an AbortSignal');
  if (request.intervalMs !== undefined && !(Number.isFinite(request.intervalMs) && request.intervalMs > 0)) throw gozarError('invalid_input', 'intervalMs must be a positive number');
  const status = deps.routeStatus ?? defaultStatus;
  const floor = deps.minIntervalMs ?? MIN_INTERVAL_MS, pause = deps.sleep ?? sleep;
  return (async function* watch() {
    let sequence = 0, last = null, key = null, intervalMs = null, misses = 0, consentDigest = null;
    while (!signal.aborted) {
      let view, terminal = false;
      try {
        const polled = await abortable(status({ home: request.home, handle }), signal);
        if (polled.aborted) return;
        view = polled.value;
      } catch (cause) {
        const error = normalizeError(cause);
        if (error.code === 'route_not_found') { view = releasedView(last, handle); terminal = true; }
        else if (error.code === 'provider_unavailable' && last) {
          const {reason: _reason, ...withoutReason}=last;
          view = { ...withoutReason, state: 'unknown', routeState: 'unknown', published: null,
            verification: { ...last.verification, status: 'unverified', checks: [], results: [] } };
        }
        else if (error.code !== 'busy') throw error;
      }
      if (view) {
        terminal ||= view.state === 'released';
        const next = fingerprint(view);
        if (terminal) { yield { schemaVersion: 1, sequence: sequence++, type: 'terminal', route: view }; return; }
        if (last === null) yield { schemaVersion: 1, sequence: sequence++, type: 'snapshot', route: view };
        else if (next !== key) yield { schemaVersion: 1, sequence: sequence++, type: 'changed', route: view };
        const consent = view.consentChange;
        if (consent && consent.oldDigest !== consent.newDigest && consent.newDigest !== consentDigest) {
          consentDigest = consent.newDigest;
          yield { schemaVersion: 1, sequence: sequence++, type: 'consent_changed', route: view, ...consent };
        }
        last = view; key = next;
        intervalMs = request.intervalMs ?? pauseAfter(view, misses);
        misses = view.verification.status === 'verified' ? 0 : misses + 1;
      }
      await pause(Math.max(intervalMs ?? request.intervalMs ?? LOOK_AGAIN_MS, floor), signal);
    }
  })();
}
