// An app like one a developer builds with the installed package: a small web page on this computer, and Gozar for its address.
// The journey plays its screen: one JSON line in for each thing the person does, one JSON line out for each thing the app shows.
import http from 'node:http';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const gozar = await import(pathToFileURL(createRequire(`${process.cwd()}/package.json`).resolve('@tnunamak/gozar')));
const [name, wantedPort] = process.argv.slice(2), verify = gozar.createServiceVerifier();
const show = line => process.stdout.write(`${JSON.stringify(line)}\n`);
const server = http.createServer(async (request, response) => {
  if (verify(request, response)) return;
  let body = '';
  for await (const chunk of request) body += chunk;
  response.end(`${name} ${request.method} ${request.url} ${body} (${gozar.ingress(request).through ?? 'local'})`);
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(Number(wantedPort ?? 0), '127.0.0.1', resolve); });
const app = name, { port } = server.address();
let route;
const does = {
  plan: extra => gozar.plan({ app, port, ...extra }),
  absent: extra => gozar.plan.diagnostics({ app, port, ...extra }),
  start: extra => { route = gozar.forward.start({ app, port, ...extra }); route.on('snapshot', snapshot => show({ snapshot })); return route.snapshot(); },
  answer: ({ step, answer }) => route.answer(step, answer).then(() => true),
  stop: () => route.stop().then(() => route.snapshot()),
  release: () => route.release({ deadlineMs: 5000 }).then(() => true),
  settle: extra => gozar.settle({ app, ...extra }),
  exposure: () => gozar.exposure({ app }),
};
show({ port });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, call, extra } = JSON.parse(line);
  Promise.resolve().then(() => does[call](extra)).then(result => show({ id, result: result ?? null }), error => show({ id, error: { code: error.code, message: error.message } }));
}
process.exit(0);
