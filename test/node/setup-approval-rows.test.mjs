// The rows a setup step shows for what it acts on (packages/gozar-node/setup-approval.mjs), and the command line its words show.
import assert from 'node:assert/strict';
import test from 'node:test';
import { actedOnFacts, shellLine } from '../../packages/gozar-node/setup-approval.mjs';

const rows = approved => Object.fromEntries(actedOnFacts(approved).map(row => [row.id, [row.label, row.value]]));

test('a key with a dot gives its own row id and never reads as a field the step shows apart', () => {
  const facts = actedOnFacts({ id: 'a', record: { 'x.y': 1, x: { y: 2 } }, 'step.options': 'kept' });
  const ids = facts.map(row => row.id);
  assert.equal(new Set(ids).size, ids.length, `ids are distinct: ${ids}`);
  assert.deepEqual(rows({ record: { 'x.y': 1, x: { y: 2 } } }), { 'action.record.x%2Ey': ['Records x%2Ey', 1], 'action.record.x.y': ['Records x.y', 2] });
  assert.ok(facts.some(row => row.value === 'kept'), 'a top-level key named like a shown-apart field is still a row');
});

test('an empty list or group the step acts on is a row that says none', () => {
  assert.deepEqual(rows({ uses: { permissions: [], actions: ['restart'] }, effects: {} }), {
    'action.uses.permissions': ['Uses permission', 'none'], 'action.uses.actions.0': ['Takes action', 'restart'], 'action.effects': ['effects', 'none'] });
});

test('a command line shows control characters escaped, and quotes what a shell would split', () => {
  assert.equal(shellLine(['tailscale', 'up', '--operator=me']), 'tailscale up --operator=me');
  assert.equal(shellLine(['echo', "it's two"]), "echo 'it'\\''s two'");
  assert.equal(shellLine(['echo', 'a\nb', 'tab\there', '\u001b[2J', "q'\\"]), "echo $'a\\nb' $'tab\\there' $'\\x1b[2J' 'q'\\''\\'");
  assert.equal(rows({ command: ['printf', 'line\r\n'] })['action.command'][1], "printf $'line\\r\\n'");
});
