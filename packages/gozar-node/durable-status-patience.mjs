// Status-only memory. No operation receives this proof as authority to publish or write.
import { inconclusive, proofPatience } from './proof-patience.mjs';
import { uptime } from 'node:os';
import { isDeepStrictEqual } from 'node:util';

const identity = record => [record.home, record.routeId, record.generation, record.origin, record.target, record.owner, record.consentDigest];
const keyOf = record => JSON.stringify(identity(record).slice(0,3));

// The longest a proof counts, whatever the clocks say.
const LONGEST_MS = 15_000;
// The time since the computer started, sleep included. On Linux the steady clock stands still while the computer sleeps, and this one
// (/proc/uptime) goes on; on macOS both go on. A computer that can't say it keeps no proof.
const sinceStart = () => { try { return uptime() * 1000; } catch { return NaN; } };

export function durableStatusPatience({ now = Date.now, monotonicNow = () => performance.now(), upNow = sinceStart } = {}) {
  const entries = new Map();
  // A proof ends at the time it names, and at the latest when the time it had left has really passed: a clock that is set back
  // does not lengthen it, and neither does a sleep.
  const current = entry => Date.parse(entry.proof.validUntil) > now() && monotonicNow() < entry.endsAt && upNow() < entry.endsUp;
  const forget = (home, routeId, generation) => {
    for (const [key, entry] of entries) if (entry.identity[0]===home && entry.identity[1]===routeId &&
      (generation === undefined || entry.identity[2]===generation)) entries.delete(key);
  };
  const prune = () => {
    for (const [key, entry] of entries) if (!current(entry)) entries.delete(key);
  };
  function answer(record, strict, eligible) {
    prune();
    const key=keyOf(record), at=monotonicNow();
    for(const [held,entry] of entries) if(entry.identity[0]===record.home&&entry.identity[1]===record.routeId&&held!==key)entries.delete(held);
    const clear=()=>{entries.delete(key);return strict;};
    if(!eligible || !record.origin) return clear();
    const old=entries.get(key), expected=identity(record);
    if(strict.state==='usable'&&strict.verification?.status==='verified'){
      const proof=strict.verification;
      const subject=proof.subject;
      const leftMs=Math.min(LONGEST_MS,Date.parse(proof.validUntil)-now());
      if(!(leftMs>0)||(subject&&(subject.origin!==record.origin||
        subject.target!==record.target||subject.handleGeneration!==record.generation))) return clear();
      entries.set(key,{identity:expected,proof:structuredClone(proof),endsAt:at+leftMs,endsUp:upNow()+leftMs,patience:proofPatience()});
      return strict;
    }
    const failure=strict.verification?.failure;
    if(!old || !isDeepStrictEqual(old.identity,expected) || !inconclusive(failure) || failure?.reason === "WRONG_IDENTITY" ||
      strict.state!=='unverified' || strict.consentChange || strict.cleanupDebt) return clear();
    // Frequent status readers cannot consume all planned retries at once. Every new strict
    // answer still withdraws immediately on a wrong identity. A kept proof NEVER gets a new end.
    const due=old.patience.tick(at);
    if(due==='withdraw') return clear();
    if(!old.patience.waiting || due==='check'){
      if(!old.patience.failed(failure,at)) return clear();
    }
    return {...strict,state:'usable',verification:{...structuredClone(old.proof),failure:structuredClone(failure)}};
  }
  return {answer,forget,prune,get size(){return entries.size;}};
}
