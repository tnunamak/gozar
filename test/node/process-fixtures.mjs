// Process facts that tests read from the operating system. Linux reads /proc; macOS has no /proc, so it asks ps.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
  if (process.platform === 'linux') {
    // A signal check succeeds for a zombie too, so read the state letter: /proc/<pid>/stat is "pid (comm) S ...", and comm
    // may itself contain spaces or parentheses, so the state follows the last ')'.
    let stat;
    try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return false; }
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  }
  const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim() !== '' && !result.stdout.trim().startsWith('Z');
}
