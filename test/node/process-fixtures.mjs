// Process facts that tests read from the operating system. Linux reads /proc; macOS has no /proc, so it asks ps.
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

/** The argument list of a running process, as one string. Arguments are NUL-separated on Linux and space-separated on macOS. */
export async function processArgv(pid) {
  if (process.platform === 'linux') return readFile(`/proc/${pid}/cmdline`, 'utf8');
  const result = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  if (result.status !== 0) throw Object.assign(new Error(`ps cannot read process ${pid}`), { code: 'ENOENT' });
  return result.stdout;
}

/** True while the process exists and is not a zombie (a zombie has exited and awaits its parent). */
export function processRunning(pid) {
  const result = process.platform === 'linux' ? null : spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  if (result) return result.status === 0 && result.stdout.trim() !== '' && !result.stdout.trim().startsWith('Z');
  try { process.kill(pid, 0); } catch { return false; }
  return true;
}
