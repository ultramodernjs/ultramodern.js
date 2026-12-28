import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

/** @type {{scripts: {'build:required': string, 'prepare-build': string, 'prepare-build:local': string}}} */
const { scripts } = JSON.parse(
  fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
);

test('required CI builds execute the complete compiler-backed graph without depending on remote cache availability', () => {
  const required = scripts['build:required'].split(' ');
  const ordinary = scripts['prepare-build'].split(' ');
  // Both CI build entrypoints skip the remote cache: a 500 from the remote
  // cache endpoint failed Native Compatibility after Nx had already built all
  // 49 projects, so `prepare-build` carries the flag too and the two commands
  // are now identical.
  assert.equal(required.filter(arg => arg === '--skipRemoteCache').length, 1);
  assert.equal(ordinary.filter(arg => arg === '--skipRemoteCache').length, 1);
  assert.deepEqual(required, ordinary);
  assert.equal(required.includes('--skipNxCache'), false);
  assert.deepEqual(required.slice(0, 5), [
    'node',
    './scripts/with-effect-tsrs.mjs',
    'nx',
    'run-many',
    '-t',
  ]);
  assert.equal(
    scripts['prepare-build:local'].includes('--skipRemoteCache'),
    false,
  );
});
