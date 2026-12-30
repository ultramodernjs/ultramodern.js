import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { describe, expect, test } from '@rstest/core';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { verifyCloudflareOutputMutationPolicy } from '../../src/cloudflare-output-verifier/mutation-policy';

const serverOutputPath = ['.output', 'cloudflare', 'server', 'index.mjs'].join(
  '/',
);
const workerOutputPath = ['.output', 'cloudflare', 'worker', 'api.mjs'].join(
  '/',
);
const handlerArity = ['handler', 'length'].join('.');
const pathJoin = ['path', 'join'].join('.');
const pathResolve = ['path', 'resolve'].join('.');
const sourceReplace = ['source', 'replaceAll'].join('.');
const drizzleMarker = ['', 'entityKind,entityKind', ''].join(';');
const dispatchProperty = ['runtime', 'dispatchEffectBffRequest'].join('.');
const historicalSource = `writeFileSync('${serverOutputPath}', ${handlerArity} ? patched : source)`;

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const fixture = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'cloudflare-mutation-policy-',
    });
    for (const [relativePath, source] of Object.entries(files)) {
      const filename = path.join(root, relativePath);
      yield* fileSystem.makeDirectory(path.dirname(filename), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(filename, source);
    }
    return root;
  });

describe('Cloudflare output mutation policy', () => {
  test('skips generated output while checking adjacent source and lifecycle scripts', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* fixture({
        [`apps/example/${serverOutputPath}`]: historicalSource,
        'apps/example/.output/cloudflare/server/package.json':
          yield* encodeJson({
            scripts: { postbuild: historicalSource },
          }),
        'apps/example/package.json': yield* encodeJson({
          scripts: { postbuild: historicalSource },
        }),
        'apps/example/server/cleanup.mts': historicalSource,
      });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          scanRoots: [root],
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.issues).toHaveLength(4);
      expect(new Set(result.issues.map(issue => issue.path))).toEqual(
        new Set([
          path.join(root, 'apps/example/server/cleanup.mts'),
          path.join(root, 'apps/example/package.json'),
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('allows historical source and provenance in archival JSON', () =>
    Effect.gen(function* () {
      const root = yield* fixture({
        'artifacts/historical/provenance.json': yield* encodeJson({
          previousImplementation: historicalSource,
        }),
        'artifacts/historical/source.json': yield* encodeJson({
          source: historicalSource,
        }),
        'locales/en/history.json': yield* encodeJson({
          explanation: historicalSource,
        }),
      });
      expect(
        yield* Effect.promise(() =>
          verifyCloudflareOutputMutationPolicy({ scanRoots: [root] }),
        ),
      ).toEqual({ issues: [], ok: true });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test.each(['d.ts', 'd.mts', 'd.cts'])(
    'allows historical path literals in .%s declarations',
    extension =>
      Effect.gen(function* () {
        const root = yield* fixture({
          [`types/historical.${extension}`]: `declare const historical: ${yield* encodeJson(historicalSource)};`,
        });
        expect(
          yield* Effect.promise(() =>
            verifyCloudflareOutputMutationPolicy({ scanRoots: [root] }),
          ),
        ).toEqual({ issues: [], ok: true });
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  test('checks executable cleanup scripts inside artifact directories', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* fixture({
        'artifacts/cleanup.mts': historicalSource,
      });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          scanRoots: [root],
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.issues).toHaveLength(2);
      expect(
        result.issues.every(
          issue => issue.path === path.join(root, 'artifacts/cleanup.mts'),
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('allows descriptive package metadata while checking its safe scripts', () =>
    Effect.gen(function* () {
      const root = yield* fixture({
        'package.json': yield* encodeJson({
          description: historicalSource,
          name: 'safe-package',
          scripts: {
            build: 'modern build',
            postbuild: 'node scripts/verify.mjs',
          },
          ultramodern: { historicalImplementation: historicalSource },
        }),
      });
      expect(
        yield* Effect.promise(() =>
          verifyCloudflareOutputMutationPolicy({ scanRoots: [root] }),
        ),
      ).toEqual({ issues: [], ok: true });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('checks each decoded package script independently', () =>
    Effect.gen(function* () {
      const root = yield* fixture({
        'package.json': yield* encodeJson({
          scripts: { first: 'handler', second: '.length' },
        }),
      });
      expect(
        yield* Effect.promise(() =>
          verifyCloudflareOutputMutationPolicy({ scanRoots: [root] }),
        ),
      ).toEqual({ issues: [], ok: true });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('allows descriptive package metadata without lifecycle scripts', () =>
    Effect.gen(function* () {
      const root = yield* fixture({
        'package.json': yield* encodeJson({
          description: historicalSource,
          name: 'safe-package',
        }),
      });
      expect(
        yield* Effect.promise(() =>
          verifyCloudflareOutputMutationPolicy({ scanRoots: [root] }),
        ),
      ).toEqual({ issues: [], ok: true });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects generated worker rewrites and handler probing in lifecycle scripts', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* fixture({
        'apps/example/package.json': yield* encodeJson({
          scripts: { postbuild: `node -e "${historicalSource}"` },
        }),
      });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          scanRoots: [root],
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.issues).toHaveLength(2);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'forbidden-mutation-pattern',
            path: path.join(root, 'apps/example/package.json'),
          }),
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('decodes JSON escapes before checking executable package scripts', () =>
    Effect.gen(function* () {
      const escapedManifest = (yield* encodeJson({
        scripts: { postbuild: `node rewrite '${serverOutputPath}'` },
      }))
        .replace('.output', '\\u002eoutput')
        .replaceAll('/', '\\u002f');
      const root = yield* fixture({ 'package.json': escapedManifest });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          scanRoots: [root],
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.issues).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test.each(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts'])(
    'checks executable .%s files',
    extension =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const relativePath = `scripts/rewrite.${extension}`;
        const root = yield* fixture({ [relativePath]: historicalSource });
        const result = yield* Effect.promise(() =>
          verifyCloudflareOutputMutationPolicy({
            scanRoots: [root],
          }),
        );
        expect(result.ok).toBe(false);
        expect(result.issues).toHaveLength(2);
        expect(
          result.issues.every(
            issue => issue.path === path.join(root, relativePath),
          ),
        ).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  test.each([
    ['server output literal', `writeFileSync('${serverOutputPath}', patched)`],
    [
      'server output path construction',
      `${pathJoin}('.output', 'cloudflare', 'server', 'index.mjs')`,
    ],
    ['worker output literal', `writeFileSync('${workerOutputPath}', patched)`],
    [
      'worker output path construction',
      `${pathResolve}('.output', 'cloudflare', 'worker', 'api.cjs')`,
    ],
    ['prefixed literal', `patch('apps/inventory/${serverOutputPath}')`],
    [
      'prefixed server path',
      `${pathResolve}(process.cwd(), 'apps', app, '.output', 'cloudflare', 'server', 'index.mjs')`,
    ],
    [
      'prefixed worker path',
      `${pathJoin}(appRoot, '.output', 'cloudflare', 'worker', 'nested', 'api.js')`,
    ],
    [
      'partially joined server path',
      `${pathJoin}('apps/example/.output/cloudflare', 'server/index.mjs')`,
    ],
    [
      'partially resolved worker path',
      `${pathResolve}(appRoot, '.output', 'cloudflare/worker', 'api.mjs')`,
    ],
    ['Drizzle marker rewrite', `${sourceReplace}('${drizzleMarker}', '')`],
    ['dispatch helper probing', `typeof ${dispatchProperty} === 'function'`],
    ['handler arity probing', `if (${handlerArity} === 2) dispatch();`],
  ])('retains detection of %s', (_name, source) =>
    Effect.gen(function* () {
      const root = yield* fixture({ 'scripts/unsafe.mjs': source });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          scanRoots: [root],
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.issues).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  test('does not treat other targets or unscoped paths as Cloudflare output', () =>
    Effect.gen(function* () {
      const root = yield* fixture({
        'scripts/other.mjs': [
          `readFileSync('.output/node/server/index.mjs')`,
          `${pathJoin}(root, '.output', 'node', 'worker', 'index.js')`,
          `${pathResolve}(root, '.output', 'cloudflare', 'worker', 'package.json')`,
          `readFileSync('${serverOutputPath}.map')`,
          `${pathResolve}(root, '.output', 'server', 'index.mjs')`,
          `readFileSync('.output/worker/api.js')`,
          `const parts = ['.output', 'cloudflare', 'server', 'index.mjs'];`,
        ].join('\n'),
      });
      expect(
        yield* Effect.promise(() =>
          verifyCloudflareOutputMutationPolicy({ scanRoots: [root] }),
        ),
      ).toEqual({ issues: [], ok: true });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('honors an exact excluded path and still checks its sibling', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* fixture({
        'scripts/application-rewrite.mjs': historicalSource,
        'scripts/framework-proof.mjs': historicalSource,
      });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          excludePaths: [path.join(root, 'scripts/framework-proof.mjs')],
          scanRoots: [root],
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.issues).toHaveLength(2);
      expect(
        result.issues.every(
          issue =>
            issue.path === path.join(root, 'scripts/application-rewrite.mjs'),
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('fails closed when a package manifest is malformed JSON', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* fixture({ 'package.json': '{"scripts":' });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          scanRoots: [root],
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-package',
          path: path.join(root, 'package.json'),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test.each([
    ['null', null],
    ['array', []],
    ['number', 42],
    ['string', 'package'],
  ])('fails closed for %s package metadata', (_name, manifest) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* fixture({
        'package.json': yield* encodeJson(manifest),
      });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          scanRoots: [root],
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-package',
          path: path.join(root, 'package.json'),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  test.each([
    ['array', [historicalSource]],
    ['scalar', historicalSource],
    ['null', null],
    ['nonstring command', { postbuild: { command: historicalSource } }],
  ])('fails closed for %s package scripts', (_name, scripts) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* fixture({
        'package.json': yield* encodeJson({ scripts }),
      });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          scanRoots: [root],
        }),
      );
      expect(result.ok).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'invalid-package',
          path: path.join(root, 'package.json'),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );
});
