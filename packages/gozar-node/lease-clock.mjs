// The owner lease counts awake time on one boot. Node's monotonic clock cannot do that alone: libuv reads
// CLOCK_MONOTONIC on Linux, which stops during suspend, but mach_continuous_time on macOS, which keeps
// counting through sleep (libuv src/unix/linux.c and src/unix/darwin.c uv__hrtime). So a sleep shows up
// either as the wall clock moving without the monotonic clock (Linux) or as a sample gap far past the
// monitor tick (macOS). Both are a resume: that interval is not owner absence, and proof taken before it
// is stale. The same rule treats a stalled controller (SIGSTOP, heavy swapping) as asleep, never as an
// absent owner. Nothing here is persisted; only the boot identity leaves the process.
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';

/**
 * `sample()` advances the clock and returns { awake, resumed }. Call it at least once per `tickMs`.
 * `awake` grows by the monotonic time between samples; a sample that ends a resume adds at most one tick,
 * so a sleep never counts as absence. `jumpMs` (default two ticks) is how far the clocks may move apart, or a
 * sample come late, before it is a resume; the managed route's monitor uses the same rule with its own margin.
 */
export function awakeClock({ now = Date.now, monotonicNow = () => performance.now(), tickMs, jumpMs = 2 * tickMs }) {
  if (!(Number.isFinite(tickMs) && tickMs > 0)) throw new TypeError('awakeClock needs a positive tickMs');
  if (!(Number.isFinite(jumpMs) && jumpMs > 0)) throw new TypeError('awakeClock needs a positive jumpMs');
  const jump = jumpMs;
  let lastWall = now(), lastMono = monotonicNow(), awake = 0, resumes = 0;
  return {
    sample() {
      const wall = now(), mono = monotonicNow();
      const wallStep = wall - lastWall, monoStep = mono - lastMono;
      lastWall = wall; lastMono = mono;
      const resumed = !Number.isFinite(wallStep) || !Number.isFinite(monoStep) || monoStep < 0 ||
        Math.abs(wallStep - monoStep) > jump || monoStep > tickMs + jump;
      if (resumed) resumes++;
      awake += resumed ? Math.min(Math.max(Number.isFinite(monoStep) ? monoStep : 0, 0), tickMs) : monoStep;
      return { awake, resumed };
    },
    /** How many resumes the clock has seen; a proof attempt that spans a change is stale. */
    get resumes() { return resumes; },
  };
}

function sysctl(name) {
  return new Promise(resolve => execFile('/usr/sbin/sysctl', ['-n', name], { timeout: 5_000, maxBuffer: 4096, env: { LC_ALL: 'C' } },
    (error, stdout) => resolve(error ? null : String(stdout).trim() || null)));
}

/**
 * This boot's identity, or null when it cannot be read. Only a value the kernel fixes for the whole boot counts:
 * linux: /proc/sys/kernel/random/boot_id. darwin: kern.bootsessionuuid. kern.boottime is not used: macOS derives it
 * from the wall clock, so it moves when the clock is set. other: null.
 * The result names its source (`linux:` or `darwin:`); bootEnded compares only identities from the same source.
 * deps is a test seam: { platform, readProc(path, encoding), sysctl(name) }.
 */
export async function bootIdentity(deps = {}) {
  const platform = deps.platform ?? process.platform;
  try {
    if (platform === 'linux') {
      const id = (await (deps.readProc ?? readFile)('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      return uuid.test(id) ? `linux:${id.toLowerCase()}` : null;
    }
    if (platform === 'darwin') {
      const session = await (deps.sysctl ?? sysctl)('kern.bootsessionuuid');
      return session && uuid.test(session) ? `darwin:${session.toLowerCase()}` : null;
    }
  } catch { /* unreadable: unknown */ }
  return null;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let thisBoot;
/** bootIdentity for this process, read once: a process never outlives its boot. */
export const currentBoot = () => (thisBoot ??= bootIdentity().then(id => { if (id === null) thisBoot = undefined; return id; }));

// The source an identity came from: the text before its first ':' ('' when there is none).
const sourceOf = id => id.includes(':') ? id.slice(0, id.indexOf(':')) : '';

/**
 * True only when `recorded` and this boot are both known, come from the same source, and differ: then every process
 * recorded on that boot ended with it, whatever its PID now names. Anything else is unknown, and unknown is false:
 * a missing, unreadable or differently sourced identity never counts as another boot.
 * `bootId` is a test seam (default: this boot).
 */
export async function bootEnded(recorded, bootId = currentBoot) {
  if (typeof recorded !== 'string' || !recorded) return false;
  const current = await bootId();
  return typeof current === 'string' && current !== '' && sourceOf(current) === sourceOf(recorded) && current !== recorded;
}
