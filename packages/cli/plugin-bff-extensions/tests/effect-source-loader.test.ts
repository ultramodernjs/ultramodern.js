import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as JsonSchema from 'effect/Schema';
import { bundleEffectEntryForNode } from '../src/effect-source-loader';
import {
  loadEffectBuiltModule,
  loadEffectSourceModule,
} from '../src/effect-source-loader/loader';

const encodeJson = JsonSchema.encodeEffect(
  JsonSchema.fromJsonString(JsonSchema.Unknown),
);
const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

const writeFile = (filename: string, source: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(filename), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(filename, source);
  });

describe('Effect source loading', () => {
  test.each([
    { format: 'cjs', injected: false },
    { format: 'esm', injected: false },
    { format: 'cjs', injected: true },
    { format: 'esm', injected: true },
  ] as const)(
    'keeps installed Effect schema identity in $format with injected=$injected workspace source',
    ({ format, injected }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const appDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'modern-bff-effect-identity-',
        });
        const contractsDir = path.join(
          appDir,
          injected
            ? 'node_modules/.pnpm/contracts@file+contracts/node_modules/@fixture/contracts'
            : 'contracts',
        );
        const entryPath = path.join(
          appDir,
          format === 'cjs' ? 'entry.cts' : 'entry.mts',
        );
        const fixtureRequire = createRequire(import.meta.url);
        yield* writeFile(
          path.join(contractsDir, 'package.json'),
          yield* encodeJson({
            name: '@fixture/contracts',
            type: 'module',
            exports: './index.ts',
          }),
        );
        yield* writeFile(
          path.join(contractsDir, 'index.ts'),
          `import { Schema } from 'effect';
export const markerSchema = Schema.Struct({
  appId: Schema.String.pipe(Schema.brand('AppId'), Schema.decodeTo(Schema.String)),
});
export const schemaIdentity = Schema.String;`,
        );
        yield* fileSystem.makeDirectory(
          path.join(appDir, 'node_modules/@fixture'),
          {
            recursive: true,
          },
        );
        yield* Effect.promise(() =>
          fs.promises.symlink(
            contractsDir,
            path.join(appDir, 'node_modules/@fixture/contracts'),
            'dir',
          ),
        );
        yield* Effect.promise(() =>
          fs.promises.symlink(
            path.dirname(fixtureRequire.resolve('effect/package.json')),
            path.join(appDir, 'node_modules/effect'),
            'dir',
          ),
        );
        yield* writeFile(
          entryPath,
          `export { markerSchema, schemaIdentity } from '@fixture/contracts';`,
        );
        yield* Effect.promise(() =>
          bundleEffectEntryForNode({ appDir, entryPath, format }),
        );
        const result = (yield* Effect.promise(() =>
          loadEffectBuiltModule(entryPath),
        )) as {
          schemaIdentity: unknown;
          markerSchema: unknown;
        };
        const { Schema } = createRequire(entryPath)('effect');
        expect(result.schemaIdentity).toBe(Schema.String);
        expect(
          Schema.encodeSync(Schema.toCodecJson(result.markerSchema))({
            appId: 'catalog',
          }),
        ).toEqual({ appId: 'catalog' });
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  test('loads built CommonJS and ESM artifacts through their native module boundaries', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-bff-effect-built-',
      });

      const commonJsEntry = path.join(appDir, 'commonjs', 'index.cjs');
      yield* writeFile(
        commonJsEntry,
        `module.exports = { filename: __filename, moduleType: 'commonjs' };`,
      );
      const commonJsFilename = yield* fileSystem.realPath(commonJsEntry);
      yield* Effect.promise(() =>
        expect(loadEffectBuiltModule(commonJsEntry)).resolves.toEqual({
          filename: commonJsFilename,
          moduleType: 'commonjs',
        }),
      );

      const esmEntry = path.join(appDir, 'module', 'index.js');
      yield* writeFile(
        path.join(appDir, 'module', 'package.json'),
        yield* encodeJson({ type: 'module' }),
      );
      yield* writeFile(
        esmEntry,
        `export default { moduleUrl: import.meta.url, moduleType: 'module' };`,
      );
      const esmFilename = yield* fileSystem.realPath(esmEntry);
      yield* Effect.promise(() =>
        expect(loadEffectBuiltModule(esmEntry)).resolves.toMatchObject({
          default: {
            moduleUrl: pathToFileURL(esmFilename).href,
            moduleType: 'module',
          },
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('loads the complete TypeScript source graph and reports watchable inputs', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-bff-effect-source-',
      });

      const entryPath = path.join(appDir, 'api', 'index.ts');
      const helperPath = path.join(appDir, 'api', 'helper.ts');
      const dataPath = path.join(appDir, 'api', 'value.json');
      yield* writeFile(
        path.join(appDir, 'tsconfig.json'),
        yield* encodeJson({ compilerOptions: { resolveJsonModule: true } }),
      );
      yield* writeFile(dataPath, yield* encodeJson({ suffix: 'one' }));
      yield* writeFile(
        helperPath,
        `import value from './value.json'; export const marker: string = 'first-' + value.suffix;`,
      );
      yield* writeFile(
        entryPath,
        `import { marker } from './helper'; export default { marker, sourceUrl: import.meta.url };`,
      );

      const dependencies: string[] = [];
      const first = (yield* Effect.promise(() =>
        loadEffectSourceModule({
          appDir,
          resourcePath: entryPath,
          onDependency: dependency => dependencies.push(dependency),
        }),
      )) as { default: { marker: string; sourceUrl: string } };

      expect(first.default).toEqual({
        marker: 'first-one',
        sourceUrl: pathToFileURL(yield* fileSystem.realPath(entryPath)).href,
      });
      expect(new Set(dependencies)).toEqual(
        new Set([entryPath, helperPath, dataPath]),
      );

      yield* writeFile(helperPath, `export const marker: string = 'second';`);
      const second = (yield* Effect.promise(() =>
        loadEffectSourceModule({
          appDir,
          resourcePath: entryPath,
        }),
      )) as { default: { marker: string } };
      expect(second.default.marker).toBe('second');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('replaces source.globalVars across the loaded source graph', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-bff-effect-global-vars-',
      });

      const entryPath = path.join(appDir, 'api', 'index.ts');
      yield* writeFile(
        path.join(appDir, 'shared', 'build.ts'),
        `declare const ULTRAMODERN_BUILD_MARKER: string;
declare const BUILD_SETTINGS: { origin: string; retries: number };
export const marker = ULTRAMODERN_BUILD_MARKER;
export const settings = BUILD_SETTINGS;
export const shadowed = ((ULTRAMODERN_BUILD_MARKER: string) => ULTRAMODERN_BUILD_MARKER)('local');`,
      );
      yield* writeFile(
        entryPath,
        `export { marker, settings, shadowed } from '../shared/build';`,
      );

      const first = (yield* Effect.promise(() =>
        loadEffectSourceModule({
          appDir,
          resourcePath: entryPath,
          globalVars: [
            { ULTRAMODERN_BUILD_MARKER: 'dev "first"' },
            (config, context) => ({
              ...config,
              BUILD_SETTINGS: { origin: context.env, retries: 2 },
            }),
          ],
        }),
      )) as { marker: string; settings: unknown; shadowed: string };
      expect(first).toMatchObject({
        marker: 'dev "first"',
        settings: { origin: 'server', retries: 2 },
        shadowed: 'local',
      });

      const second = (yield* Effect.promise(() =>
        loadEffectSourceModule({
          appDir,
          resourcePath: entryPath,
          globalVars: {
            ULTRAMODERN_BUILD_MARKER: 'dev-second',
            BUILD_SETTINGS: { origin: 'config', retries: 0 },
          },
        }),
      )) as { marker: string; settings: unknown };
      expect(second).toMatchObject({
        marker: 'dev-second',
        settings: { origin: 'config', retries: 0 },
      });

      yield* Effect.promise(() =>
        expect(
          loadEffectSourceModule({
            appDir,
            resourcePath: entryPath,
            globalVars: { ULTRAMODERN_BUILD_MARKER: undefined },
          }),
        ).rejects.toThrow(
          'source.globalVars["ULTRAMODERN_BUILD_MARKER"] cannot be serialized exactly for BFF server code.',
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('preserves CommonJS globals in bundled workspace dependencies', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixtureDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-bff-effect-workspace-commonjs-',
      });
      const appDir = path.join(fixtureDir, 'app');
      const workspacePackageDir = path.join(fixtureDir, 'workspace-package');

      yield* writeFile(
        path.join(workspacePackageDir, 'package.json'),
        yield* encodeJson({ name: 'workspace-commonjs', main: './index.js' }),
      );
      yield* writeFile(
        path.join(workspacePackageDir, 'index.js'),
        `module.exports = { directory: __dirname, filename: __filename };`,
      );

      const workspaceLink = path.join(
        appDir,
        'node_modules',
        'workspace-commonjs',
      );
      yield* fileSystem.makeDirectory(path.dirname(workspaceLink), {
        recursive: true,
      });
      yield* Effect.promise(() =>
        fs.promises.symlink(
          workspacePackageDir,
          workspaceLink,
          process.platform === 'win32' ? 'junction' : 'dir',
        ),
      );

      const entryPath = path.join(appDir, 'api', 'index.ts');
      yield* writeFile(
        entryPath,
        `import commonjs from 'workspace-commonjs'; export const moduleGlobals = commonjs;`,
      );

      const loaded = (yield* Effect.promise(() =>
        loadEffectSourceModule({
          appDir,
          resourcePath: entryPath,
        }),
      )) as {
        moduleGlobals: { directory: string; filename: string };
      };

      expect(loaded.moduleGlobals).toEqual({
        directory: yield* fileSystem.realPath(workspacePackageDir),
        filename: yield* fileSystem.realPath(
          path.join(workspacePackageDir, 'index.js'),
        ),
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('isolates concurrent revisions when publication completes in reverse order', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-bff-effect-concurrent-source-',
      });
      const entryPath = path.join(appDir, 'api', 'index.ts');
      const originalLink = fs.promises.link.bind(fs.promises);
      const {
        promise: firstPublicationReached,
        resolve: firstPublicationReachedResolve,
      }: { promise: Promise<void>; resolve: () => void } =
        Promise.withResolvers<void>();
      const {
        promise: firstPublicationRelease,
        resolve: releaseFirstPublication,
      }: { promise: Promise<void>; resolve: () => void } =
        Promise.withResolvers<void>();
      let publicationCount = 0;
      const linkSpy = rstest
        .spyOn(fs.promises, 'link')
        .mockImplementation(async (existingPath, newPath) => {
          publicationCount += 1;
          if (publicationCount === 1) {
            firstPublicationReachedResolve();
            await firstPublicationRelease;
          }
          await originalLink(existingPath, newPath);
        });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          linkSpy.mockRestore();
        }),
      );

      yield* writeFile(entryPath, `export default { marker: 'first' };`);
      const firstLoad = loadEffectSourceModule({
        appDir,
        resourcePath: entryPath,
      });
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => {
          releaseFirstPublication();
          return firstLoad.catch(() => undefined);
        }),
      );
      yield* Effect.promise(() => firstPublicationReached);

      yield* writeFile(entryPath, `export default { marker: 'second' };`);
      const second = (yield* Effect.promise(() =>
        loadEffectSourceModule({
          appDir,
          resourcePath: entryPath,
        }),
      )) as { default: { marker: string } };
      expect(second.default.marker).toBe('second');

      releaseFirstPublication();
      const first = (yield* Effect.promise(() => firstLoad)) as {
        default: { marker: string };
      };
      expect(first.default.marker).toBe('first');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('bundles a TypeScript entry into a directly executable Node 26 artifact', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-bff-effect-bundle-',
      });

      const entryPath = path.join(appDir, 'entry.cts');
      yield* writeFile(
        entryPath,
        `const value: string = 'native'; module.exports = { value, sourceUrl: import.meta.url };`,
      );
      yield* Effect.promise(() =>
        bundleEffectEntryForNode({
          appDir,
          entryPath,
          format: 'cjs',
        }),
      );

      const result = createRequire(entryPath)(entryPath) as {
        sourceUrl: string;
        value: string;
      };
      expect(result).toEqual({
        sourceUrl: pathToFileURL(yield* fileSystem.realPath(entryPath)).href,
        value: 'native',
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
