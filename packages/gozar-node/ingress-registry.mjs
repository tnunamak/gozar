// Route marks: how an app tells a request that came through one of its own live routes from one that did not.
//
// The gate (gate.mjs) writes one reserved header on every request it proxies for a marked route, after removing whatever a caller
// put there. The app mints the mark, registers it here and asks `classifyRequest` per request. The answer is provenance only:
// it says nothing about who the caller is, and a request without the mark is never proof that it came from this computer.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { gozarError } from './error-normalizer.mjs';
import { NORMALISED_HEADER, ROUTE_MARK_HEADER, STRIPPED_FORWARDING_HEADERS, validateRouteMark } from './gate.mjs';

const MAX_MARK_HEADER = 64; // a mark is 43 characters; anything longer cannot match
const marked = new Map(); // routeKey -> { generation, mark }
const ungated = new Set(); // routeKey of routes that reach the app without passing the gate

/**
 * What the app receives for a request that came through a gated route, as data. The Host header is the one the provider sent
 * (the gate does not rewrite it). `written` names what the gate adds; `stripped` names what it removes from the inbound request
 * first. The mark itself is never part of this description.
 */
export const PROXIED_REQUEST = Object.freeze({
  schemaVersion: 1,
  host: 'as-sent-by-provider',
  stripped: STRIPPED_FORWARDING_HEADERS,
  written: Object.freeze([Object.freeze({ name: NORMALISED_HEADER, value: 'gate-peer-address' })]),
  whenMarked: Object.freeze({
    stripped: Object.freeze([ROUTE_MARK_HEADER]),
    written: Object.freeze([Object.freeze({ name: ROUTE_MARK_HEADER, value: 'route-mark' })]),
  }),
});

/** A fresh mark: 32 random bytes as base64url. Keep it in the app process; pass it to `expose` as `ingress: { mark }`. */
export const newRouteMark = () => randomBytes(32).toString('base64url');

/** Checks the `ingress` field of an `expose` request. Returns the mark, or undefined when the request has none. Never echoes the value. */
export function checkIngressRequest(request) {
  const ingress = request?.ingress;
  if (ingress === undefined) return undefined;
  const plain = ingress !== null && typeof ingress === 'object' && !Array.isArray(ingress) && Object.keys(ingress).every(key => key === 'mark');
  if (!plain || ingress.mark === undefined) throw gozarError('invalid_input', 'ingress must be { mark }');
  try { return validateRouteMark(ingress.mark); }
  catch { throw gozarError('invalid_input', 'ingress.mark must be 32 random bytes as base64url'); }
}

// The length of a mark is public; its content is compared in constant time. Bytes, not characters, must agree in length.
function sameMark(left, right) {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Records the mark of one live route generation, or says the route reaches the app without the gate (`ungated: true`).
 * A later generation of the same route replaces the earlier one; an earlier generation is refused.
 */
export function registerRouteMark({ routeKey, generation, mark, ungated: bypassesGate = false } = {}) {
  if (typeof routeKey !== 'string' || !routeKey) throw gozarError('invalid_input', 'A route mark needs a routeKey');
  if (bypassesGate) {
    if (mark !== undefined) throw gozarError('invalid_input', 'A route that bypasses the gate has no mark');
    marked.delete(routeKey); ungated.add(routeKey); return;
  }
  if (!Number.isSafeInteger(generation) || generation < 0) throw gozarError('invalid_input', 'A route mark needs a generation');
  try { validateRouteMark(mark); } catch { throw gozarError('invalid_input', 'mark must be 32 random bytes as base64url'); }
  const current = marked.get(routeKey);
  if (current && generation < current.generation) throw gozarError('route_conflict', 'A later generation of this route is already registered');
  for (const [key, entry] of marked) if (key !== routeKey && sameMark(entry.mark, mark)) throw gozarError('invalid_input', 'mark is already in use by another route');
  ungated.delete(routeKey);
  marked.set(routeKey, { generation, mark });
}

/** Forgets a route: its mark stops matching, and it no longer makes the answer 'unknown'. */
export function unregisterRouteMark(routeKey) {
  marked.delete(routeKey); ungated.delete(routeKey);
}

// The one mark a request carries, or undefined. Exactly one header line named gozar-route, in any case, with one bounded value.
function presentedMark(request) {
  const lines = Array.isArray(request?.rawHeaders)
    ? request.rawHeaders.filter((item, index) => index % 2 === 0 && String(item).toLowerCase() === ROUTE_MARK_HEADER).length
    : null;
  if (lines !== null && lines !== 1) return undefined;
  const found = Object.entries(request?.headers ?? {}).filter(([name]) => name.toLowerCase() === ROUTE_MARK_HEADER);
  if (found.length !== 1) return undefined;
  const [[, value]] = found;
  return typeof value === 'string' && value.length <= MAX_MARK_HEADER ? value : undefined;
}

/**
 * Where did this request come from, as far as gozar can tell?
 *   { through: 'route', routeKey }  it carries the mark of a live registered route, so it came through that route's gate
 *   { through: 'unknown' }          it does not, but a registered route reaches the app without the gate, so it may have come that way
 *   { through: 'not-a-route' }      it does not, and every registered route passes the gate
 * 'not-a-route' is not 'local': a request without the mark may still come from another computer (a proxy of your own, a port
 * forward). It says only that no gozar route carried it.
 */
export function classifyRequest(request) {
  const presented = presentedMark(request);
  let routeKey;
  // Every registered mark is compared, so the time taken does not depend on which route matched.
  if (presented !== undefined) for (const [key, entry] of marked) if (sameMark(entry.mark, presented)) routeKey = key;
  if (routeKey !== undefined) return { through: 'route', routeKey };
  return { through: ungated.size ? 'unknown' : 'not-a-route' };
}
