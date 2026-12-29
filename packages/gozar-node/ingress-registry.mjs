// Route marks: how an app tells a request that came through one of its own live routes from one that did not.
//
// The gate (gate.mjs) writes one reserved header on every request it proxies for a marked route, after removing whatever a caller
// put there. The app mints the mark and passes it to `expose`; the route API records every route it starts, observes or closes
// here, and `classifyRequest` answers per request. The answer is provenance only: it says nothing about who the caller is, and a
// request without the mark is never proof that it came from this computer.
//
// The answer fails closed. 'not-a-route' needs the whole inventory: every Gozar home this process has used has been read from its
// saved records, no route start is in flight, and every recorded route that is not confirmed removed passes a gate that writes a
// mark. Anything less, including a route with no mark, a removal that is not confirmed or two disagreeing registrations of one
// route generation, answers 'unknown'.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gozarError } from './error-normalizer.mjs';
import { NORMALISED_HEADER, ROUTE_MARK_HEADER, STRIPPED_FORWARDING_HEADERS, validateRouteMark } from './gate.mjs';

const MAX_MARK_HEADER = 64; // a mark is 43 characters; anything longer cannot match
const INVENTORY_RETRY_MS = 5_000;
// key -> { routeKey, generation, mark, ambiguous }. A route the API records is keyed by home, kind and id; its routeKey (the
// answer an app sees) is kind and id. mark undefined: the route reaches the app without writing a mark.
const entries = new Map();
// canonical home -> { loader, loaded, version, loading, failedAt }: the homes whose saved records make up the inventory.
const homes = new Map();
const starts = new Set(); // route starts in flight: what they leave behind is not known yet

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
 * Records one route generation: with its mark, or without one when the route reaches the app without writing a mark. A later
 * generation replaces an earlier one and an earlier generation is refused. The same generation recorded again with a different
 * mark (or once with and once without) is ambiguous: the route stays recorded without a trusted mark, so unmarked requests and
 * both marks answer 'unknown', and the call is refused.
 */
function record(key, { routeKey, generation, mark, inferred = false }) {
  if (!Number.isSafeInteger(generation) || generation < 0) throw gozarError('invalid_input', 'A route record needs a generation');
  if (mark !== undefined) {
    try { validateRouteMark(mark); } catch { throw gozarError('invalid_input', 'mark must be 32 random bytes as base64url'); }
  }
  const current = entries.get(key);
  if (current && generation < current.generation) throw gozarError('route_conflict', 'A later generation of this route is already registered');
  // A route read from its records before its controller saved its mark is upgraded by the mark its own start passed.
  const upgrade = current?.inferred && !current.ambiguous && current.mark === undefined && mark !== undefined && !inferred;
  if (current && generation === current.generation && !upgrade) {
    const agrees = !current.ambiguous && (current.mark === undefined ? mark === undefined : mark !== undefined && sameMark(current.mark, mark));
    if (agrees) return;
    entries.set(key, { routeKey, generation, mark: undefined, ambiguous: true, inferred: false });
    throw gozarError('route_conflict', 'This route generation is already registered differently');
  }
  if (mark !== undefined) for (const [other, entry] of entries)
    if (other !== key && entry.mark !== undefined && sameMark(entry.mark, mark)) throw gozarError('invalid_input', 'mark is already in use by another route');
  entries.set(key, { routeKey, generation, mark, ambiguous: false, inferred });
}

/** Forgets exactly one route generation. A later generation of the same route stays recorded. */
function forget(key, generation) {
  if (entries.get(key)?.generation === generation) entries.delete(key);
}

/**
 * Records the mark of one live route generation, or says the route reaches the app without the gate (`ungated: true`). The
 * low-level form of what the route API records itself; the generation is required either way.
 */
export function registerRouteMark({ routeKey, generation, mark, ungated: bypassesGate = false } = {}) {
  if (typeof routeKey !== 'string' || !routeKey) throw gozarError('invalid_input', 'A route mark needs a routeKey');
  if (bypassesGate && mark !== undefined) throw gozarError('invalid_input', 'A route that bypasses the gate has no mark');
  if (!bypassesGate && mark === undefined) throw gozarError('invalid_input', 'mark must be 32 random bytes as base64url');
  record(JSON.stringify(['', routeKey]), { routeKey, generation, mark: bypassesGate ? undefined : mark });
}

/** Forgets one route generation: its mark stops matching, and it no longer makes the answer 'unknown'. */
export function unregisterRouteMark(routeKey, generation) {
  if (!Number.isSafeInteger(generation)) throw gozarError('invalid_input', 'A route is forgotten by its exact generation');
  forget(JSON.stringify(['', routeKey]), generation);
}

const gatedKinds = new Set(['attached', 'session']);
const handleOk = handle => handle && typeof handle.kind === 'string' && typeof handle.id === 'string' && handle.id && Number.isSafeInteger(handle.generation);

/**
 * The mark a gated route's controller holds in its private bootstrap, or undefined. Read only to rebuild the inventory after a
 * restart; the file is the route's own (0600) and the handle must name it exactly.
 */
export async function savedRouteMark(home, handle) {
  if (!handleOk(handle) || !gatedKinds.has(handle.kind)) return undefined;
  const port = handle.kind === 'session' ? /^(port-[0-9]+):/.exec(handle.id)?.[1] : null;
  if (handle.kind === 'attached' ? !/^att_[a-f0-9]{16}$/.test(handle.id) : !port) return undefined;
  let bootstrap;
  try { bootstrap = JSON.parse(await readFile(join(home, ...(port ? [port] : ['attached', handle.id]), 'bootstrap.json'), 'utf8')); }
  catch { return undefined; }
  const bound = handle.kind === 'attached' ? bootstrap?.id === handle.id && handle.generation === 1
    : bootstrap?.handle?.id === handle.id && bootstrap.handle.generation === handle.generation;
  if (!bound || bootstrap.home !== home) return undefined;
  const mark = bootstrap.ingressMark ?? bootstrap.ingress?.mark;
  try { return mark === undefined ? undefined : validateRouteMark(mark); } catch { return undefined; }
}

/**
 * Records what one route view of a canonical home says. A route whose removal is confirmed is forgotten, at its exact
 * generation. Any other route is recorded: an attached or session route with the mark its start was given (or, when none is
 * given, the mark its controller holds), every other route without a mark. A disagreement leaves the route ambiguous.
 */
export async function observeRouteView(home, view, { mark } = {}) {
  const handle = view?.handle;
  if (typeof home !== 'string' || !handleOk(handle)) return;
  const key = JSON.stringify([home, handle.kind, handle.id]);
  if (view.cleanup?.state === 'confirmed') { forget(key, handle.generation); return; }
  const current = entries.get(key);
  if (mark === undefined && current && current.generation >= handle.generation) return;
  const routeMark = gatedKinds.has(handle.kind) ? mark ?? await savedRouteMark(home, handle) : undefined;
  try { record(key, { routeKey: JSON.stringify([handle.kind, handle.id]), generation: handle.generation, mark: routeMark, inferred: mark === undefined }); }
  catch { /* an older generation is ignored; a disagreement is now recorded as ambiguous */ }
}

/** A route start is in flight until the returned function is called: until then nothing unmarked is 'not-a-route'. */
export function beginRouteStart() {
  const token = Symbol('route-start');
  starts.add(token);
  return () => { starts.delete(token); };
}

/**
 * Adds a canonical home to the inventory, with the loader that lists every route its saved records hold. The first time, and
 * after a failed read, the records are read in the background; until a read succeeds the answer is 'unknown'.
 */
export function attachInventory(home, loader, { defer = false } = {}) {
  if (typeof home !== 'string' || typeof loader !== 'function') return;
  let state = homes.get(home);
  if (!state) homes.set(home, state = { loader, loaded: false, version: 0, loading: null, failedAt: -Infinity });
  else state.loader = loader;
  // A point read registers this home as unknown without starting a scan.
  // An unfiltered listing can complete that same read after recording all its
  // views, provided no failed start invalidated the inventory in the meantime.
  const version = state.version;
  if (!defer && !state.loaded && !state.loading && Date.now() - state.failedAt >= INVENTORY_RETRY_MS) refreshInventory(home).catch(() => {});
  return () => {
    if (state.version === version) { state.loaded = true; state.failedAt = -Infinity; }
  };
}

/** Something happened in this home whose result is not known (a start that failed without a route): read it again. */
export function inventoryChanged(home) {
  const state = homes.get(home);
  if (!state) return;
  state.version++;
  state.loaded = false;
  if (!state.loading) refreshInventory(home).catch(() => {});
}

/**
 * Reads a home's saved records again and records every route in them. Resolves true once the home's inventory is known. Reads
 * run one after another; a read that overlapped a change in the home does not make it known.
 */
export function refreshInventory(home) {
  const state = homes.get(home);
  if (!state) return Promise.resolve(false);
  const read = async () => {
    const version = state.version;
    try {
      const routes = await state.loader();
      if (!Array.isArray(routes)) throw new Error('The route inventory is unreadable');
      for (const view of routes) await observeRouteView(home, view);
      state.failedAt = -Infinity;
      if (state.version !== version) return refreshAgain();
      state.loaded = true;
      return true;
    } catch {
      state.loaded = false;
      state.failedAt = Date.now();
      return false;
    }
  };
  const refreshAgain = () => read();
  const next = (state.loading ?? Promise.resolve()).then(read);
  state.loading = next;
  next.finally(() => { if (state.loading === next) state.loading = null; }).catch(() => {});
  return next;
}

/** Test seam: forget every route, home and start. */
export function resetIngressRegistry() {
  entries.clear(); homes.clear(); starts.clear();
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

/** True only when every route this process could know about is known, and each of them writes a mark. */
function everyRouteMarked() {
  if (!homes.size || starts.size) return false;
  for (const state of homes.values()) if (!state.loaded) return false;
  for (const entry of entries.values()) if (entry.mark === undefined) return false;
  return true;
}

/**
 * Where did this request come from, as far as gozar can tell?
 *   { through: 'route', routeKey }  it carries the mark of a recorded route, so it came through that route's gate
 *   { through: 'not-a-route' }      it does not, every Gozar home this process used has been read, no start is in flight, and
 *                                   every route recorded there writes a mark
 *   { through: 'unknown' }          anything else: a route may have reached the app without writing a mark
 * 'not-a-route' is not 'local': a request without the mark may still come from another computer (a proxy of your own, a port
 * forward, a route made with another tool or another Gozar home). It says only that no route Gozar knows of carried it.
 */
export function classifyRequest(request) {
  const presented = presentedMark(request);
  let routeKey;
  // Every recorded mark is compared, so the time taken does not depend on which route matched.
  if (presented !== undefined) for (const entry of entries.values()) if (entry.mark !== undefined && sameMark(entry.mark, presented)) routeKey = entry.routeKey;
  if (routeKey !== undefined) return { through: 'route', routeKey };
  return { through: everyRouteMarked() ? 'not-a-route' : 'unknown' };
}
