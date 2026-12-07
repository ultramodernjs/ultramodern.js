import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';

const compiler = new URL('../../compiler/', import.meta.url);
const patch = fs.readFileSync(new URL('effect-tsrs.patch', compiler));
const source = JSON.parse(
  fs.readFileSync(new URL('source.json', compiler), 'utf8'),
);

test('owned compiler pins the full Effect overlay on the released tsrs and TypeScript RCs', () => {
  assert.deepEqual(source.effect, {
    baseVersion: '0.74.2',
    baseCommit: '088533ae2dd30d074f76a4f137b780d878c257ac',
  });
  assert.deepEqual(source.tsrs, {
    version: '7.1.0-rc.1',
    sourceCommit: '5132f4ea1fa84d7c40b3321047634847a26983d2',
  });
  assert.deepEqual(source.typescript, {
    version: '7.1.1-rc',
    sourceCommit: '75280642094620aaa7fa01077be1f456d0178655',
  });
  assert.equal(source.rustToolchain, '1.100.1');
  assert.equal(source.optimization, 'none');
  assert.deepEqual(source.targets, [
    'darwin-arm64',
    'linux-x64',
    'linux-arm64',
    'win32-x64',
  ]);
  assert.equal(
    createHash('sha256').update(patch).digest('hex'),
    source.patchSha256,
  );
  // Constraint semantics are supplied by tsrs RC and tested by the hosted retained-checker matrix.
  assert.doesNotMatch(
    patch.toString('utf8'),
    /^[+-][^+-].*\brepeats_in_base_constraint_walk\b/mu,
  );
});
