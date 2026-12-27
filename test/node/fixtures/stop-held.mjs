// Runs a real `closeRoute` and stops inside it at one named moment of taking the cleanup lock, prints "there", and waits to be
// killed. argv: the moment, then the request as JSON. The wrappers go in before the library is loaded, because it binds fs once.
//   queued   its candidate file is written, and the lock is not taken yet
//   holding  it has the lock, and its record is not saved yet
//   taking   it has removed the record of a dead holder, and has not put its own in place yet
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const [, , moment, text] = process.argv, { manifest, root, request } = JSON.parse(text);
const lock = '/reference-cleanup/.cleanup-lock';
const stay = () => { process.stdout.write('there\n'); setInterval(() => {}, 1000); };
let claimed = false;
const { link } = fs, { rename } = fsp;
fs.link = (from, to, done) => {
  if (to.includes(`${lock}.break-`)) claimed = true;
  if (to.endsWith(`${lock}.owner`) && (moment === 'queued' || moment === 'taking' && claimed)) return stay();
  return link(from, to, done);
};
fsp.rename = (from, to) => moment === 'holding' && to.includes('/reference-cleanup/') ? new Promise(stay) : rename(from, to);
syncBuiltinESMExports();

const { createRouteApi } = await import('../../../packages/gozar-node/route-api.mjs');
const view = await createRouteApi({ manifest, root }).closeRoute(request);
process.stdout.write(`closed ${JSON.stringify(view.cleanup)}\n`);
