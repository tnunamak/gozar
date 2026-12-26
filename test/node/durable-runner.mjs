// Runs one durable-route operation in a fresh process and prints one JSON reply.
// Each call rehydrates from the record and provider state alone.
import * as durable from '../../packages/gozar-node/durable-route.mjs';
import * as api from '../../packages/gozar-node/api.mjs';
import * as service from '../../packages/gozar-node/service.mjs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

const [operation, input] = process.argv.slice(2);
if (process.env.GOZAR_TEST_FAIL_PUBLICATION === '1' && operation === 'status') {
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (/\/routes\/[a-f0-9]{64}\.json$/.test(to)) {
      const record = JSON.parse(await fs.readFile(from, 'utf8'));
      if (record.state === 'usable' && record.origin)
        throw Object.assign(new Error('synthetic publication write failure'), { code: 'EIO' });
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
}
// The first event of a watch, then two more looks of the same watch.
async function apiWatch(request) {
  const controller = new AbortController(), events = [];
  setTimeout(() => controller.abort(), 1000);
  for await (const event of api.watchRoutes({ ...request, signal: controller.signal, intervalMs: 300 })) events.push(event);
  return events;
}
// Several looks in one process. The app in the test changes how it answers before each look.
async function statusLooks({ modes, target, ...request }) {
  const looks = [];
  for (const mode of modes) {
    await (await fetch(`http://${target}/test-mode/${mode}`)).text();
    looks.push((await durable.statusRoutes(request)).routes[0]);
  }
  return looks;
}
const operations = { statusLooks, apiWatch, apiClose: api.closeRoute, apiStatus: api.routeStatus, apiList: api.listRoutes, apiSuspend: api.suspendRoute, ensure: durable.ensureRoute, suspend: durable.suspendRoute, release: durable.releaseRoute, stop: durable.stopRoute, status: durable.statusRoutes,
  adopt: durable.adoptRoute, confirmHandBack: durable.confirmHandBack, cancelHandBack: durable.cancelHandBack,
  removeService: service.removeService, statusServices: service.statusServices };
try {
  if (typeof operations[operation] !== 'function') throw Object.assign(new Error(`${operation} is not implemented`), { code: 'not_implemented' });
  console.log(JSON.stringify({ result: await operations[operation](JSON.parse(input)) }));
} catch (error) {
  console.log(JSON.stringify({ error: { code: error.code ?? null, message: error.message, provider: error.provider ?? null, nextAction: error.nextAction ?? null, ...(error.reason ? { reason: error.reason } : {}) } }));
}
