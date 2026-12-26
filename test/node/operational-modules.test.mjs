// A provider module can change what a provider does, and an approval is bound to the provider's `operationalRevision` and its declared
// operational scope, not to the module bytes (see operational-scope.mjs). This guard makes sure no module changes unnoticed: any edit
// to a provider module fails here until its author decides one of two things and records it.
//   - The edit changes what the provider does (a command, an address, a port, what it publishes, which secret it uses): raise
//     `operationalRevision` in that provider's definition.json, so every retained route of that provider is asked once.
//     An approvedScopes entry is a second, explicit author/reviewer decision: nobody new can reach or read anything, no new cost, account or secret.
//   - The edit is only words or structure: leave the revision as it is.
// Then run `PIN_OPERATIONAL_MODULES=1 node --test test/node/operational-modules.test.mjs` to record the new hashes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const adapters = fileURLToPath(new URL('../../adapters/', import.meta.url));
const pinFile = new URL('../fixtures/operational-modules.json', import.meta.url);

async function modules(directory = 'providers') {
  const found = {};
  for (const entry of (await readdir(adapters + directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
    const name = directory + '/' + entry.name;
    if (entry.isDirectory()) Object.assign(found, await modules(name));
    else if (entry.isFile() && /\.mjs$/.test(entry.name)) found[name] = createHash('sha256').update(await readFile(adapters + name)).digest('hex');
  }
  return found;
}

// Raising `operationalRevision` when a module edit changes what a provider does is a manual rule for the author and reviewer. This test only catches an unpinned edit.
test('every provider module matches the hash recorded when its operational revision was last decided', async () => {
  const current = await modules();
  if (process.env.PIN_OPERATIONAL_MODULES === '1') {
    await writeFile(pinFile, JSON.stringify({ modules: current }, null, 2) + '\n');
    return;
  }
  const pinned = JSON.parse(await readFile(pinFile, 'utf8')).modules;
  const changed = Object.keys({ ...current, ...pinned }).filter(name => current[name] !== pinned[name]);
  assert.deepEqual(changed, [], 'These provider modules changed. If an edit changes what a provider does, raise `operationalRevision` in its definition.json (raising asks again; an approvedScopes entry is a second decision: nobody new can reach or read anything, no new cost, account or secret). Then run PIN_OPERATIONAL_MODULES=1 node --test test/node/operational-modules.test.mjs');
});
