import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { upstream } from './reconstruct.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const reference =
  process.env['ROUTER_REFERENCE_REPOSITORY'] ??
  '/Users/satan/workspace/bleedingdev/projects/tanstack-router/code/router';
const source = execFileSync('git', [
  '-C',
  reference,
  'diff',
  upstream.commit,
  upstream.accepted,
  '--',
  'packages/router-core/src',
  'packages/router-core/vite.config.ts',
]);
const destination = path.join(here, 'source.patch');
if (process.argv.includes('--write')) fs.writeFileSync(destination, source);
else
  assert.deepEqual(
    fs.readFileSync(destination),
    source,
    'Source port no longer matches pinned fork behavior',
  );

const forkTests = [
  'commit-location-public-href.test.ts',
  'headers.test-d.ts',
  'mask-inherit-search-navigation.test.ts',
  'mask-inherit-search.test-d.ts',
  'mask-inherit-search.test.ts',
  'server-load-dehydration.test.ts',
  'server-route-lifecycle.test.ts',
  'transformStreamWithRouter.test-d.ts',
  'transformStreamWithRouter.test.ts',
];
const frameworkTests = [
  'dehydration-hook-loads.test.ts',
  'route-path-types.test-d.ts',
  'route-path-types.test.ts',
  'routePathFixtures.ts',
];
const normalizations = new Map([
  [
    'mask-inherit-search.test.ts',
    new Map([
      ['search.page', "search['page']"],
      ['previous.seed', "previous['seed']"],
    ]),
  ],
  [
    'transformStreamWithRouter.test.ts',
    new Map([
      // Cleanup assigns undefined to the existing handle; it never deletes it.
      ['serverSsr?: FakeServerSsr;', 'serverSsr: FakeServerSsr | undefined;'],
      [
        '\n        : activeRecord\n',
        '\n        : activeRecord !== undefined\n',
      ],
      ['\n      if (listener) {\n', '\n      if (listener !== undefined) {\n'],
    ]),
  ],
]);
const root = path.resolve(here, '../../..');
const biome = fileURLToPath(import.meta.resolve('@biomejs/biome/bin/biome'));
const tests = path.join(here, 'tests');
for (const file of forkTests) {
  const raw = execFileSync(
    'git',
    [
      '-C',
      reference,
      'show',
      `${upstream.accepted}:packages/router-core/tests/${file}`,
    ],
    { maxBuffer: 4 * 1024 ** 2 },
  );
  // Only normalize the pinned input, never the tracked bytes under test.
  const target = path.join(tests, file);
  let bytes = execFileSync(
    process.execPath,
    [
      biome,
      'check',
      '--linter-enabled=false',
      '--vcs-enabled=false',
      '--write',
      `--stdin-file-path=${target}`,
    ],
    { cwd: root, input: raw },
  );
  const replacements = normalizations.get(file);
  if (replacements !== undefined) {
    let text = bytes.toString();
    for (const [before, after] of replacements) {
      assert.equal(text.split(before).length, 2, `Expected one ${before}`);
      text = text.replace(before, after);
    }
    bytes = Buffer.from(text);
  }
  if (process.argv.includes('--write')) fs.writeFileSync(target, bytes);
  else
    assert.deepEqual(
      fs.readFileSync(target),
      bytes,
      `Fork test changed: ${file}`,
    );
}
assert.deepEqual(
  fs.readdirSync(tests).sort(),
  [...forkTests, ...frameworkTests].sort(),
  'Unexpected or missing router regression fixtures',
);
console.log(
  'SOURCE_PORT_PASS pinned fork corrections and focused regression fixtures',
);
