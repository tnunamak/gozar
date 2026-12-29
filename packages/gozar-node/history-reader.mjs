// A listing needs the real views. A point lookup only needs to know which files
// could name the same address (including other generations and owners). Store
// just that association, never a view, a receipt or a cleanup decision.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { atomicWrite } from './journal.mjs';
import { privateDirectory, trustedDirectory, validatePrivateFile } from './service-state.mjs';

const limit = 65536;
const summaryLimit = 16 * 1024 * 1024;
const digest = (path, text) => createHash('sha256').update(path).update('\0').update(text).digest('hex');
const stamp = s => [s.dev, s.ino, s.size, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.uid, s.mode].join('/');

// Keep all the checks of readRecord. A scan yields between small batches instead
// of dispatching five separate thread-pool jobs for each small local record.
export function inventoryReader(max = limit) {
  const bytes = Buffer.allocUnsafe(max + 1);
  return (path, identify = false) => {
    let fd;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const before = fstatSync(fd, { bigint: identify });
      validatePrivateFile(before, path, 'record');
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > max) throw new Error('Invalid service record: exceeds size limit');
      const record = JSON.parse(bytes.toString('utf8', 0, length));
      if (!identify) return record;
      const identity = stamp(before);
      return { record, identity: identity === stamp(fstatSync(fd, { bigint: true })) ? identity : null };
    } catch (error) {
      if (['ELOOP', 'EISDIR'].includes(error.code)) validatePrivateFile(null, path, 'record');
      throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  };
}

export async function* batches(entries) {
  let n = 0;
  for (const entry of entries) {
    if (n++ === 64) { await setImmediate(); n = 1; }
    yield entry;
  }
}

async function readIndex(path) {
  try {
    await privateDirectory(dirname(path));
    const size = lstatSync(path).size;
    if (size > summaryLimit) return {};
    const data = inventoryReader(size)(path);
    if (data.version === 1 && data.entries && typeof data.entries === 'object' &&
        data.digest === digest(path, JSON.stringify(data.entries))) return data.entries;
  } catch { /* A missing, stale or damaged index costs a full scan. */ }
  return {};
}

async function saveIndex(path, entries) {
  try {
    const content = JSON.stringify(entries);
    if (Buffer.byteLength(content) + 128 > summaryLimit) return;
    await trustedDirectory(dirname(path), true);
    await privateDirectory(dirname(path));
    await atomicWrite(path, { version: 1, digest: digest(path, content), entries });
  } catch { /* A read-only home still answers from its records. */ }
}

// Names always come from disk. An atomic replacement by any version gives
// the name a new inode. Compare times for equality, never against the clock.
// Each reader publishes its own complete snapshot. A concurrent older snapshot
// can only cause another read. Reopen every match, even on an index hit.
export async function* historyRecords(dir, names, validate, { address, keyOf, optional = false,
  path = join(dirname(dir), 'summaries', basename(dir) + '.json') }) {
  if (!names.length) return;
  const prior = address !== undefined ? await readIndex(path) : {};
  const next = Object.create(null), read = inventoryReader();
  let changed = false;
  for await (const name of batches(names)) {
    const file = join(dir, name);
    if (address === undefined) { yield validate(read(file), name); continue; }
    const cached = prior[name];
    let record, identity;
    try {
      const unrelated = Array.isArray(cached) && typeof cached[1] === 'string' && cached[1] !== address;
      const stat = optional || unrelated ? lstatSync(file, { bigint: true, throwIfNoEntry: false }) : null;
      if (optional && !stat) { yield validate(null, name); continue; }
      if (unrelated && stat && cached[0] === stamp(stat)) {
        next[name] = cached;
        continue;
      }
      ({ record, identity } = read(file, true));
    } catch (error) {
      if (!optional || error.code !== 'ENOENT') throw error;
      yield validate(null, name);
      continue;
    }
    const row = validate(record, name);
    const key = keyOf(row);
    if (identity && typeof key === 'string') {
      next[name] = [identity, key];
      if (cached?.[0] !== identity || cached?.[1] !== key) changed = true;
    }
    yield row;
  }
  if (changed || Object.keys(next).length !== Object.keys(prior).length) await saveIndex(path, next);
}
