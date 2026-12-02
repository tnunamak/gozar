import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const require = createRequire(import.meta.url);

export async function compileTypes(args, options) {
  const override = process.env.GOZAR_TSC;
  if (override) return exec(override, args, options);
  const manifest = require.resolve('typescript/package.json');
  const compiler = resolve(dirname(manifest), require(manifest).bin.tsc);
  return exec(process.execPath, [compiler, ...args], options);
}
