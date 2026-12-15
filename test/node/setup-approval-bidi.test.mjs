import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { actedOnFacts, shellLine } from '../../packages/gozar-node/setup-approval.mjs';

for (const codePoint of [0x202e, 0x2066, 0x200f, 0x061c, 0x00ad, 0xe0001]) {
  test('approval command exposes Unicode format control U+' + codePoint.toString(16), () => {
    const argument = 'before' + String.fromCodePoint(codePoint) + "after's" + '\n' + '\\';
    const line = shellLine(['printf', '%s', argument]);
    assert.doesNotMatch(line, /\p{Cf}/u, 'approval text contains no active format controls');
    assert.equal(actedOnFacts({ command: ['printf', '%s', argument] })[0].value, line);
    const actual = execFileSync('bash', ['--noprofile', '--norc', '-c', line], { env: { ...process.env, LC_ALL: 'C' } });
    assert.deepEqual(actual, Buffer.from(argument), 'escaped display retains the exact argv bytes');
  });
}
