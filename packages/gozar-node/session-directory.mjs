// The command line's view of the sessions in one Gozar home (`port-N` directories). It reads and closes; it never starts.
//   generic sessions      the generic session runtime's own record and controller (attached-route.mjs)
//   earlier-version ones  history only, journal-only recovery (legacy-session-record.mjs)
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { canonicalHome, readRecord } from './service-state.mjs';
import { historyRecords, inventoryReader } from './history-reader.mjs';
import { processEnded } from './process-identity.mjs';
import { releasedView } from './route-view.mjs';
import { sessionTargetCheck } from './target-check.mjs';
import { gozarError } from './error-normalizer.mjs';

const optional = async path => { try { return await readRecord(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

// A controller can save "released" before closing its gate and then record
// "uncertain". Only take the shortcut for an exact, freshly read release
// without a controller that could still answer. All doubts use normal status.
async function endedSession(read, home, directory, bootstrap) {
  const { handle } = bootstrap;
  if (handle?.kind !== 'session' || handle.generation !== 1 || !/^port-[0-9]+:[A-Za-z0-9_-]+$/.test(handle.id) ||
      join(home, handle.id.split(':')[0]) !== directory) return;
  return endedView(read, home, directory, bootstrap, handle);
}

async function endedView(read, home, directory, bootstrap, handle) {
  if (bootstrap.home !== home || typeof bootstrap.owner !== 'string') return;
  let control;
  try { control = read(join(directory, 'control.json')); }
  catch (error) { if (error.code !== 'ENOENT') return; }
  if (control !== undefined && (!Number.isSafeInteger(control?.pid) || !control.startIdentity ||
      control.pid < 1 || !await processEnded(control.pid))) return;
  const state = read(join(directory, 'state.json'));
  const matches = saved => saved?.kind === handle.kind && saved.id === handle.id && saved.generation === handle.generation;
  // The receipt of a finished removal stays in the record: only an unconfirmed cleanup still owes something.
  if (state?.phase === 'released' && state.lastView?.cleanup?.state === 'confirmed' &&
      matches(state.handle) && matches(state.lastView.handle)) return releasedView(state.lastView, handle);
}

// Records name their home by its real path; the caller may have reached it through a link or a relative path.
const realHome = home => canonicalHome(home, false).catch(() => home);

/** One entry per recorded session. Every entry is a read: a running controller is observed, a dead one is history. */
export async function sessionInventory(home, onlyPort) {
  const { observeAttachedRoute } = await import('./attached-route.mjs');
  const entries = [], read = inventoryReader();
  home = await realHome(home);
  let names = [];
  try { names = await readdir(home); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const sessions = names.sort().filter(name => /^port-[0-9]+$/.test(name));
  const inspect = async (name, bootstrap) => {
    const port = Number(name.slice(5)), directory = join(home, name);
    if (bootstrap === undefined) {
      try { bootstrap = read(join(directory, 'bootstrap.json')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (bootstrap?.execution === 'generic-session-v1') {
      try {
        const view = await endedSession(read, home, directory, bootstrap).catch(() => null) ??
          await observeAttachedRoute({ home, handle: bootstrap.handle }, { asStatus: true });
        return { port, handle: bootstrap.handle, state: view.state, origin: view.published ?? null, cleanup: view.cleanup.state, targetCheck: await sessionTargetCheck(port) };
      } catch (error) { return { port, handle: bootstrap.handle, state: 'unknown', origin: null, cleanup: 'unknown', error: error.message }; }
    }
    // An earlier version's record: never presented as current, and a missing journal is not an absence.
    const journal = await optional(join(directory, 'session.json')).catch(() => null);
    const owned = Object.keys(journal?.owned ?? {}).length;
    return { port, earlierVersion: true, state: owned ? 'cleanup-pending' : 'not-running', origin: null, cleanup: owned ? 'unconfirmed' : 'none' };
  };
  if (onlyPort !== undefined) {
    // A malformed bootstrap used to fail even a filtered inventory. Validate
    // new and changed files, but only observe the requested port's controller.
    const files = sessions.map(name => join(name, 'bootstrap.json'));
    const rows = historyRecords(home, files, (bootstrap, file) => ({ bootstrap, name: dirname(file) }), {
      address: String(onlyPort), keyOf: row => String(Number(row.name.slice(5))),
      optional: true, path: join(home, 'summaries', 'sessions.json'),
    });
    for await (const { name, bootstrap } of rows)
      if (Number(name.slice(5)) === onlyPort) entries.push(await inspect(name, bootstrap));
    return entries;
  }
  // Bound concurrent sockets and controller reads while preserving port order.
  for (let i = 0; i < sessions.length; i += 16)
    entries.push(...await Promise.all(sessions.slice(i, i + 16).map(name => inspect(name))));
  return entries;
}

/**
 * One entry per attached address that is not confirmed closed. A program holds each of them; its controller is
 * asked, and nothing is started or changed. One that can't be read is listed as unknown: the address may be open.
 */
export async function attachedInventory(home) {
  const { observeAttachedRoute } = await import('./attached-route.mjs');
  home = await realHome(home);
  const folder = join(home, 'attached'), read = inventoryReader();
  let names = [];
  try { names = await readdir(folder); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const inspect = async id => {
    const handle = { kind: 'attached', id, generation: 1 }, directory = join(folder, id);
    let bootstrap = null;
    try {
      try { bootstrap = read(join(directory, 'bootstrap.json')); }
      catch (error) { throw error.code === 'ENOENT' ? new Error('Missing attached address record') : error; }
      const ended = bootstrap.id === id && await endedView(read, home, directory, bootstrap, handle).catch(() => null);
      if (ended) return null;
      const view = await observeAttachedRoute({ home, handle }, { asStatus: true });
      if (view.state === 'released' && view.cleanup.state === 'confirmed') return null;
      return { handle, provider: bootstrap.adapterId ?? null, owner: bootstrap.owner ?? null, state: view.state, origin: view.published ?? view.origin ?? null,
        target: view.hostConfiguration?.target?.known ? view.hostConfiguration.target.value : null, cleanup: view.cleanup.state };
    } catch (error) {
      return { handle, provider: bootstrap?.adapterId ?? null, owner: bootstrap?.owner ?? null, state: 'unknown', origin: null, target: null, cleanup: 'unknown', error: error.message };
    }
  };
  const entries = [], ids = names.filter(name => /^att_[a-f0-9]{16}$/.test(name)).sort();
  // As for sessions: closed addresses stay recorded, so ask only a few at a time.
  for (let i = 0; i < ids.length; i += 16) entries.push(...await Promise.all(ids.slice(i, i + 16).map(inspect)));
  return entries.filter(Boolean);
}

/** Closes the one session recorded for a port, through the runtime that owns its record. */
export async function stopSessionByPort(home, port) {
  const selected = await canonicalHome(home, false).catch(error => {
    if (error.code === 'ENOENT') throw gozarError('route_not_found', `No recorded session on port ${port}`);
    throw error;
  });
  const directory = join(selected, `port-${port}`);
  const bootstrap = await optional(join(directory, 'bootstrap.json'));
  if (!bootstrap) throw gozarError('route_not_found', `No recorded session on port ${port}`);
  if (bootstrap.execution === 'generic-session-v1') {
    const { closeAttachedRoute } = await import('./attached-route.mjs');
    return { ...await closeAttachedRoute({ home, handle: bootstrap.handle }), port };
  }
  const { closeLegacySession } = await import('./legacy-session-record.mjs');
  const result = await closeLegacySession(directory, null);
  const stopped = result.snapshot?.phase === 'stopped' && !result.localCleanupFailures?.length;
  return { port, earlierVersion: true, state: stopped ? 'released' : 'uncertain', cleanup: { state: stopped ? 'confirmed' : 'unconfirmed' } };
}
