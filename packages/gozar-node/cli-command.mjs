import { fileURLToPath } from 'node:url';

const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
// Resolve relative to this installed module, including npm local and one-shot installs.
export const cliCommand = (command, port, home = process.env.GOZAR_HOME) =>
  `${home === undefined ? '' : `GOZAR_HOME=${shellQuote(home)} `}${[
    process.execPath, fileURLToPath(new URL('../../bin/gozar.mjs', import.meta.url)), command,
    ...(port === undefined ? [] : ['--port', String(port)])].map(shellQuote).join(' ')}`;

// Keep the documented command visible. Quote both the selected home and any unexpected saved ID.
export function statusCommand(command, routeId, home) {
  if (command === 'status') return `gozar status --home ${shellQuote(home)}`;
  const id = typeof routeId === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(routeId) ? routeId : shellQuote(routeId);
  const args = command === 'close' ? '--handle-file FILE' : `--route ${id}`;
  return `gozar ${command} ${args} --home ${shellQuote(home)}`;
}
