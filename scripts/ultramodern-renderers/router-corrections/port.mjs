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
  'routerTestUtils.ts',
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
/** @type {Map<string, [before: string, after: string, count?: number][]>} */
const normalizations = new Map([
  [
    'mask-inherit-search-navigation.test.ts',
    [
      ['routeMasks: configuredMask\n', '...(configuredMask\n'],
      ['? [\n          {\n', '? { routeMasks: [\n          {\n'],
      ['        ]\n      : undefined,', '        ] }\n      : {}),'],
    ],
  ],
  [
    'mask-inherit-search.test-d.ts',
    [
      [
        'defaults?: { from?: FromPathOption',
        'defaults: { from: FromPathOption',
      ],
      ['options.from ?? defaults?.from', 'options.from ?? defaults.from'],
      ['{ from: defaults?.from,', '{ from: defaults.from,'],
    ],
  ],
  [
    'mask-inherit-search.test.ts',
    [
      ['search.page', "search['page']"],
      ['previous.seed', "previous['seed']"],
      [
        'routeMasks: configuredMask ? [routeMask] : undefined,',
        '...(configuredMask ? { routeMasks: [routeMask] } : {}),',
      ],
      [
        `routeMasks: configuredMask
          ? [{ routeTree, from: '/items', ...mask }]
          : undefined,`,
        `...(configuredMask
          ? { routeMasks: [{ routeTree, from: '/items', ...mask }] }
          : {}),`,
        2,
      ],
    ],
  ],
  [
    'routerTestUtils.ts',
    [
      ['if (!route.init) {', 'if (route.init === undefined) {'],
      ['if (prefix) {', "if (prefix !== undefined && prefix !== '') {"],
      ['if (suffix) {', "if (suffix !== undefined && suffix !== '') {"],
      [
        `): string => {
    return router.buildLocation({ to: options.path, params: options.params })
      .pathname;
  };`,
        `): string =>
    router.buildLocation({ to: options.path, params: options.params }).pathname;`,
      ],
      ['{ signal }),', '{ signal: signal ?? null }),'],
      ['context.self', "context['self']"],
      ['expect(context.$_TSR)', "expect(context['$_TSR'])"],
      ['return context.$_TSR;', "return context['$_TSR'];"],
    ],
  ],
  [
    'server-load-dehydration.test.ts',
    [
      [
        "    dehydrate:\n      phase === 'dehydrate'\n        ? async () => {",
        "    ...(phase === 'dehydrate'\n        ? { dehydrate: async () => {",
      ],
      ['          }\n        : undefined,', '          } }\n        : {}),'],
    ],
  ],
  [
    'server-route-lifecycle.test.ts',
    [
      [
        `onEnter: phase === 'onEnter' ? throwOnce : undefined,
        onStay: phase === 'onStay' ? throwOnce : undefined,`,
        `...(phase === 'onEnter' ? { onEnter: throwOnce } : {}),
        ...(phase === 'onStay' ? { onStay: throwOnce } : {}),`,
      ],
    ],
  ],
  [
    'transformStreamWithRouter.test.ts',
    [
      // Cleanup assigns undefined to the existing handle; it never deletes it.
      ['serverSsr?: FakeServerSsr;', 'serverSsr: FakeServerSsr | undefined;'],
      [
        '\n        : activeRecord\n',
        '\n        : activeRecord !== undefined\n',
      ],
      ['\n      if (listener) {\n', '\n      if (listener !== undefined) {\n'],
      ['` id="${attrs.id}"` : \'\'', "` id=\"${attrs['id']}\"` : ''"],
      ['const id = attrs.id ?', "const id = attrs['id'] !== undefined ?"],
      ['class="${attrs.className}"', 'class="${attrs[\'className\']}"'],
      [
        'const className = attrs.className ?',
        "const className = attrs['className'] !== undefined ?",
      ],
      ['nonce="${attrs.nonce}"', 'nonce="${attrs[\'nonce\']}"'],
      [
        'const nonce = attrs.nonce ?',
        "const nonce = attrs['nonce'] !== undefined ?",
      ],
      [
        `if (done) {
        break;
      }
      rest += Buffer.from(value)`,
        `if (done === true) {
        break;
      }
      rest += Buffer.from(value)`,
        2,
      ],
      [
        `// Drain to completion.
    const reader = (out as any).getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) {`,
        `// Drain to completion.
    const reader = (out as any).getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done === true) {`,
      ],
      [
        `await iterator.next();
      if (done) {
        break;
      }
      chunks.push(Buffer.from(value));`,
        `await iterator.next();
      if (done === true) {
        break;
      }
      chunks.push(Buffer.from(value));`,
      ],
    ],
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
  /** @param {string | Buffer} input */
  const format = input =>
    execFileSync(
      process.execPath,
      [
        biome,
        'check',
        '--linter-enabled=false',
        '--vcs-enabled=false',
        '--write',
        `--stdin-file-path=${target}`,
      ],
      { cwd: root, input },
    );
  // The type check maps `../src/*` to the installed patched release, and a bare
  // directory import has no name to map.
  let text = format(raw)
    .toString()
    .replaceAll("from '../src';", "from '../src/index';");
  for (const [before, after, count = 1] of normalizations.get(file) ?? []) {
    assert.equal(text.split(before).length - 1, count, `Unexpected ${before}`);
    text = text.replaceAll(before, () => after);
  }
  const bytes = format(text);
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
