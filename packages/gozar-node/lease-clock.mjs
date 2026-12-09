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
 * so a sleep never counts as absence.
 */
export function awakeClock({ now = Date.now, monotonicNow = () => performance.now(), tickMs }) {
  if (!(Number.isFinite(tickMs) && tickMs > 0)) throw new TypeError('awakeClock needs a positive tickMs');
  const jump = 2 * tickMs;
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
 * This boot's identity, or null when it cannot be read (then any recorded lease counts as gone).
 * linux: /proc/sys/kernel/random/boot_id. darwin: kern.bootsessionuuid; kern.boottime only when that is
 * missing, since boottime moves when the wall clock is stepped. other: null.
 * deps is a test seam: { platform, readProc(path, encoding), sysctl(name) }.
 */
export async function bootIdentity(deps = {}) {
  const platform = deps.platform ?? process.platform;
  try {
    if (platform === 'linux') {
      const id = (await (deps.readProc ?? readFile)('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      return /^[0-9a-f-]{32,36}$/i.test(id) ? `linux:${id.toLowerCase()}` : null;
    }
    if (platform === 'darwin') {
      const read = deps.sysctl ?? sysctl;
      const session = await read('kern.bootsessionuuid');
      if (session && /^[0-9A-F-]{32,36}$/i.test(session)) return `darwin:${session.toLowerCase()}`;
      const boot = /sec = (\d+), usec = (\d+)/.exec(await read('kern.boottime') ?? '');
      return boot ? `darwin-boottime:${boot[1]}.${boot[2]}` : null;
    }
  } catch { /* unreadable: unknown */ }
  return null;
}

let thisBoot;
/** bootIdentity for this process, read once: a process never outlives its boot. */
export const currentBoot = () => (thisBoot ??= bootIdentity().then(id => { if (id === null) thisBoot = undefined; return id; }));

/**
 * True when `recorded` names a boot and this machine is now on a different, known one: every process recorded on that
 * boot ended with it, whatever its PID now names. An unrecorded or unreadable boot proves nothing, so it is false.
 * `bootId` is a test seam (default: this boot).
 */
export async function bootEnded(recorded, bootId = currentBoot) {
  if (typeof recorded !== 'string' || !recorded) return false;
  const current = await bootId();
  return typeof current === 'string' && current !== recorded;
}
