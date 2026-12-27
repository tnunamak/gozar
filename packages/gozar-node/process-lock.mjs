import { constants } from 'node:fs';
import { link as linkCallback } from 'node:fs';
import { open, readdir, unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { processIdentity } from './process-identity.mjs';
import { channel } from 'node:diagnostics_channel';

// One exclusive lock for Linux and macOS, with no flock(1) and no native code.
//
// Held means: `<path>.owner` exists and its recorded process is alive, proven by the process identity
// (PID + start time, so a reused PID is not mistaken for the holder). A holder that exits or is killed
// leaves its record behind; the next acquirer sees a dead identity and takes the lock over. A lock is
// never broken while its holder is alive.
//
// Acquire is link(2) of a fully written candidate onto the owner path: it succeeds for exactly one caller
// and the record is never seen half-written.
//
// Taking over a stale record is the hard part: unlink-then-link is unsafe, because two waiters can both
// judge the same stale record dead, one can unlink it and take the lock, and the other can then unlink
// that live lock. So a breaker first claims the right to break THAT record, by exclusively creating
// `<path>.break-<stale token>-<n>`. Names are unique per stale record, so no claim can ever touch another
// record. Claims form a chain: claim n+1 may be created only when the holder of claim n is proven dead, so
// at most one live breaker exists per stale record. The record can only change through such a breaker (its
// holder is dead and cannot release), so a live breaker that re-reads the record and sees its token may
// unlink it, and nothing else can have replaced it in between.
//
// This is the design of lockfile tools that record an owner PID (for example `lockfile(1)`, `proper-lockfile`
// with its mtime staleness replaced by exact identity). It needs a filesystem with hard links.

// The callback form, so that nothing that wraps fs/promises.link (tests that stop a process mid-publication) sees lock traffic.
const filesOnDisk = Object.freeze({ link: promisify(linkCallback), open, readdir, unlink });
const pollMinMs = 5, pollMaxMs = 50;
const breakContentionCapMs = 2000;
// Limits are measured with a clock that nobody can set: a wall clock that goes back would lengthen them.
const steadyNow = () => performance.now();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Every name this lock uses beside others in its folder: the path itself, which callers keep as a private anchor, and the files
// described above. A new kind of file has to be added here too.
const uuidText = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ownSuffix = new RegExp(`^(?:|\\.owner|\\.cand-${uuidText}|\\.break-${uuidText}-(?:0|[1-9][0-9]*))$`);
const busy = message => Object.assign(new Error(message), { code: 'busy' });

async function readRecord(path, files = filesOnDisk) {
  let file;
  try { file = await files.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600)
      throw new Error(`Lock record ${path} is not an owner-owned private regular file`);
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 4096) return { invalid: true };
    try {
      const record = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
      return Number.isSafeInteger(record?.pid) && record.pid > 0 && typeof record.identity === 'string' && record.identity &&
        typeof record.token === 'string' ? record : { invalid: true };
    } catch { return { invalid: true }; }
  } finally { await file.close(); }
}

async function writePrivate(path, value, files) {
  const file = await files.open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(value)); } finally { await file.close(); }
}

const removeQuietly = (path, files) => files.unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });

// Callers in this process queue here first, one queue for each lock path, so only the caller at the
// front looks at the file. Without this, parallel readers in one process each poll the file lock with
// 5 to 50 ms pauses and the list they fill waits seconds for itself. The queue is keyed by this
// process's identity as well as the path: a record left by an earlier process that had this PID is a
// different holder, and taking over its stale record stays the file protocol's job below.
const queues = new Map();
const longestTimer = 2 ** 31 - 1; // Node ends a longer timer at once
// Says that a caller now waits here behind another caller of this process. Nothing listens in normal use.
const queuedHere = channel('gozar.process-lock.queued');

function advanceQueue(key, queue) {
  while (queue.waiters.length) {
    const waiter = queue.waiters.shift();
    if (waiter.settled) continue;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener('abort', waiter.onAbort);
    waiter.resolve();
    return; // the front waiter is now the active caller; the queue stays held
  }
  queue.active = false;
  if (queues.get(key) === queue) queues.delete(key);
}

/**
 * Acquire the lock at `path`. Resolves with a release function. Rejects with code 'busy' when a live holder
 * keeps it for the whole wait. waitMs 0 fails at once while a live holder has it, also in this process.
 * A waiting caller gives up at its own limit (or when `signal` aborts) without blocking the ones behind it.
 * Between two callers of this process the file lock is let go and taken again, so other processes get
 * their turn instead of waiting for a whole queue here.
 */
export async function acquireProcessLock(path, { waitMs = 0, identity = processIdentity, files = filesOnDisk, signal } = {}) {
  const deadline = steadyNow() + waitMs;
  const self = await identity(process.pid);
  // A process that cannot identify itself cannot be told apart from a dead one by others: fail closed.
  if (!self) throw new Error('Cannot verify this process identity for lock ownership');
  if (signal?.aborted) throw signal.reason;
  const key = `${path}\0${self}`;
  let queue = queues.get(key);
  if (!queue) queues.set(key, queue = { active: false, waiters: [] });
  let promoted = false;
  if (queue.active || queue.waiters.length) {
    if (waitMs <= 0) throw busy('Lock is held by a running process');
    await new Promise((resolve, reject) => {
      const waiter = { settled: false, resolve, signal, timer: null, onAbort: null };
      const giveUp = error => {
        if (waiter.settled) return;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        signal?.removeEventListener('abort', waiter.onAbort);
        const at = queue.waiters.indexOf(waiter);
        if (at >= 0) queue.waiters.splice(at, 1);
        reject(error);
      };
      waiter.onAbort = () => giveUp(signal.reason);
      // A limit past the longest timer, also one without an end, is waited out in parts.
      const watchLimit = () => {
        const left = deadline - steadyNow();
        if (left <= 0) return giveUp(busy('Lock is held by a running process'));
        waiter.timer = setTimeout(watchLimit, left < longestTimer ? left : longestTimer);
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      queue.waiters.push(waiter);
      watchLimit();
      if (!waiter.settled) queuedHere.publish({ path });
    });
    promoted = true; // this caller is the active one now, even if it then gives up or fails
  } else queue.active = true;
  let release;
  const queued = queue.waiters.length > 0 || promoted;
  try {
    if (signal?.aborted) throw signal.reason;
    // A queued caller may be promoted after its timer's deadline but before the timer runs.
    // Only an immediate, unqueued caller retains the single zero-wait try.
    if (promoted && deadline <= steadyNow()) throw busy('Lock is held by a running process');
    release = await acquireFileLock(path, { deadline, identity, files, self, signal, queued });
    // An abort while the file was being taken: the caller has stopped waiting, so let it go again.
    if (signal?.aborted) { await release(); throw signal.reason; }
  } catch (error) {
    advanceQueue(key, queue);
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try { await release(); } finally { advanceQueue(key, queue); }
  };
}

async function acquireFileLock(path, { deadline, identity, files, self, signal, queued }) {
  // The optional file operations let the lock protocol be tested without a real filesystem.
  const read = name => readRecord(name, files);
  const remove = name => removeQuietly(name, files);
  const ownerPath = `${path}.owner`;
  const directory = dirname(path), prefix = `${basename(path)}.break-`;
  const token = randomUUID();
  const record = { version: 1, token, pid: process.pid, identity: self };
  const candidatePath = `${path}.cand-${token}`;
  let contentionDeadline = null;
  const turnPause = pollMaxMs + 5;
  if (queued && !(deadline - steadyNow() < 10 * turnPause)) {
    // A caller in another process that is waiting on the file has its candidate file in place the
    // whole wait. If one is there, pause once past its longest poll pause before looking at the
    // file, so a long queue here cannot slip past it turn after turn. With nobody waiting there,
    // this costs one directory listing and no pause. A caller near its own limit does not pause: it
    // must not lose a lock that is free now.
    const names = await files.readdir(directory).catch(() => []);
    for (const name of names) {
      if (!name.startsWith(`${basename(path)}.cand-`)) continue;
      const other = await read(join(directory, name)).catch(() => null);
      if (other && !other.invalid && other.identity !== self &&
          await identity(other.pid).then(current => current === other.identity).catch(() => false)) {
        await sleep(turnPause);
        break;
      }
    }
  }
  await writePrivate(candidatePath, record, files);
  const alive = value => identity(value.pid).then(current => current === value.identity);
  let delay = pollMinMs, retries = 0;
  try {
    for (;;) {
      const outcome = await attempt();
      if (outcome === 'held') {
        // Publication is the acquisition. Leftovers are token-scoped housekeeping, never another condition to own it.
        remove(candidatePath).catch(() => {});
        sweep().catch(() => {});
        return release;
      }
      if (outcome === 'retry' && ++retries < 100) continue; // the record changed under us: look again at once
      // A live holder stops a non-blocking caller at once. A break in progress is brief: wait it out.
      if (outcome === 'contended') contentionDeadline ??= steadyNow() + breakContentionCapMs;
      else contentionDeadline = null;
      const limit = outcome === 'contended' ? Math.max(deadline, contentionDeadline) : deadline;
      if (signal?.aborted) throw signal.reason;
      if (steadyNow() >= limit) throw busy(outcome === 'invalid' ? `Lock record ${ownerPath} is unreadable; remove it if no process holds the lock` : 'Lock is held by a running process');
      await sleep(Math.min(delay, Math.max(1, limit - steadyNow())));
      delay = Math.min(pollMaxMs, delay * 2);
    }
  } catch (error) {
    await remove(candidatePath);
    throw error;
  }

  async function attempt() {
    try { await files.link(candidatePath, ownerPath); return 'held'; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const holder = await read(ownerPath);
    if (holder === null) return 'retry'; // released between our link and our read
    if (holder.invalid) return 'invalid';
    if (await alive(holder)) return 'live';
    return breakStale(holder);
  }

  async function claims(stale) {
    const stem = `${prefix}${stale.token}-`;
    const names = (await files.readdir(directory)).filter(name => name.startsWith(stem));
    return names.map(name => ({ name, n: Number(name.slice(stem.length)) })).filter(entry => Number.isSafeInteger(entry.n)).sort((a, b) => a.n - b.n);
  }

  async function breakStale(stale) {
    const existing = await claims(stale);
    let n = 0;
    if (existing.length) {
      const last = existing.at(-1);
      const claimant = await read(join(directory, last.name));
      if (claimant === null) return 'retry'; // cleared while we looked
      if (claimant.invalid) return 'invalid';
      if (await alive(claimant)) return 'contended';
      n = last.n + 1;
    }
    const claimPath = join(directory, `${prefix}${stale.token}-${n}`);
    // Linking the finished candidate makes the claim appear complete, so a dead creator never leaves half a claim.
    try { await files.link(candidatePath, claimPath); }
    catch (error) { if (error.code === 'EEXIST') return 'contended'; throw error; }
    let published = false;
    const tidyClaims = async () => {
      await remove(claimPath);
      const current = await read(ownerPath).catch(() => null);
      if (!current || current.token !== stale.token) for (const entry of await claims(stale)) await remove(join(directory, entry.name));
    };
    try {
      // We are the only live breaker of this record. Confirm it is still the record we judged dead.
      const current = await read(ownerPath);
      if (!current || current.invalid || current.token !== stale.token) return 'retry';
      await remove(ownerPath);
      try { await files.link(candidatePath, ownerPath); published = true; return 'held'; }
      catch (error) { if (error.code === 'EEXIST') return 'retry'; throw error; } // an ordinary acquirer won the gap
    } finally {
      // After publication these claims can only refer to the obsolete, distinct token.
      if (published) tidyClaims().catch(() => {});
      else await tidyClaims();
    }
  }

  // Leftovers of holders that died mid-protocol. Every name carries a unique token, so removing one
  // that belongs to a dead process (or to a record that is gone for good) can never touch anything live.
  async function sweep() {
    const names = await files.readdir(directory);
    const stem = basename(path);
    for (const name of names) {
      if (name.startsWith(`${stem}.cand-`) && name !== basename(candidatePath)) {
        const other = await read(join(directory, name)).catch(() => null);
        if (other && !other.invalid && !await alive(other)) await remove(join(directory, name));
      } else if (name.startsWith(prefix)) {
        const stale = /^(.+)-\d+$/.exec(name.slice(prefix.length))?.[1];
        const current = await read(ownerPath).catch(() => null);
        if (stale && current && !current.invalid && current.token !== stale) {
          const claimant = await read(join(directory, name)).catch(() => null);
          if (claimant && !claimant.invalid && !await alive(claimant)) await remove(join(directory, name));
        }
      }
    }
  }

  async function release() {
    const current = await read(ownerPath).catch(() => null);
    if (current?.token === token) await remove(ownerPath);
  }
}

export async function withProcessLock(path, action, options) {
  const release = await acquireProcessLock(path, options);
  try { return await action(); } finally { await release(); }
}

/**
 * Whether `name` is one of the names that the lock at `path` uses in its own folder. For a reader of a folder that also holds a
 * lock: these files say who holds it and nothing about the folder's records, and a killed holder leaves them behind. It judges the
 * name only; the reader still checks that the entry is a regular file.
 */
export const isProcessLockName = (path, name) => name.startsWith(basename(path)) && ownSuffix.test(name.slice(basename(path).length));

/**
 * Whether a live process holds the lock at `path`, read without taking it: true (a live holder), false (no
 * record, or its holder is dead), or null (the record is unreadable, so nothing can be concluded).
 */
export async function processLockHeld(path, { identity = processIdentity } = {}) {
  let holder;
  try { holder = await readRecord(`${path}.owner`); } catch { return null; }
  if (holder === null) return false;
  if (holder.invalid) return null;
  return (await identity(holder.pid)) === holder.identity;
}
