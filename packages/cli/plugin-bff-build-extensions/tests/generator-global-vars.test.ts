import { runInNewContext } from 'node:vm';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import type { BffCompilation } from '@modern-js/app-tools';
import * as actualEffectLoader from '@modern-js/plugin-bff-extensions/effect-source-loader' with {
  rstest: 'importActual',
};
import { fs } from '@modern-js/utils';
import { Config, Effect, Layer, Option, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as actualServerUtils from '../../../server/utils/src/index' with {
  rstest: 'importActual',
};
import serverBuildPlugin from '../../../solutions/app-tools/src/plugins/serverBuild';
import { bffPlugin } from '../../plugin-bff/src/cli';
import { createBffGenerator } from '../../plugin-bff/src/cli/generator';
import { bffPlugin as extendedBffPlugin } from '../src';
import { registerBffCompilation } from '../src/compile';

type Compile = typeof actualServerUtils.compile;
type BundleEffectEntry =
  typeof actualEffectLoader.bundleBuiltEffectEntryForNode;
const compileCalls: Parameters<Compile>[] = [];
let compileImplementation: Compile = actualServerUtils.compile;
let bundleImplementation: BundleEffectEntry =
  actualEffectLoader.bundleBuiltEffectEntryForNode;

rstest.mock('../../../server/utils/src/index', () => ({
  ...actualServerUtils,
  compile: (...args: Parameters<Compile>) => {
    compileCalls.push(args);
    return compileImplementation(...args);
  },
}));
rstest.mock('@modern-js/plugin-bff-extensions/effect-source-loader', () => ({
  ...actualEffectLoader,
  bundleBuiltEffectEntryForNode: (...args: Parameters<BundleEffectEntry>) =>
    bundleImplementation(...args),
}));

beforeEach(() => {
  compileCalls.length = 0;
  compileImplementation = actualServerUtils.compile;
  bundleImplementation = actualEffectLoader.bundleBuiltEffectEntryForNode;
});

import type {
  BffRuntimeBuildIdentity,
  BffRuntimeBuildIdentityProvider,
} from '../src/runtime-build-identity';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const writeFile = (filename: string, source: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(filename), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(filename, source);
  });

const createRuntimeIdentityFixture = (
  appDirectory: string,
  globalVars: Record<string, unknown>,
  resolveBffRuntimeBuildIdentity?: BffRuntimeBuildIdentityProvider,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const apiDirectory = path.join(appDirectory, 'api');
    const distDirectory = path.join(appDirectory, 'dist');
    const sharedDirectory = path.join(appDirectory, 'shared');
    const tsconfigPath = path.join(appDirectory, 'tsconfig.json');
    yield* writeFile(
      tsconfigPath,
      yield* encodeJson({
        compilerOptions: {
          declaration: false,
          module: 'CommonJS',
          moduleResolution: 'Node',
          noEmitOnError: true,
          target: 'ES2020',
        },
        include: ['api', 'shared'],
      }),
    );
    yield* writeFile(
      path.join(apiDirectory, 'index.ts'),
      [
        'declare const ULTRAMODERN_BUILD_MARKER: string;',
        'declare const ULTRAMODERN_RELEASE_VERSION: string;',
        'declare const ULTRAMODERN_SOURCE_REVISION: string;',
        'declare const OTHER_GLOBAL: { value: string };',
        'export default () => ({',
        '  buildMarker: ULTRAMODERN_BUILD_MARKER,',
        '  markerBranch:',
        "    typeof ULTRAMODERN_BUILD_MARKER === 'string' && ULTRAMODERN_BUILD_MARKER.length === 64",
        "      ? 'finalized' : 'legacy',",
        '  markerType: typeof ULTRAMODERN_BUILD_MARKER,',
        '  other: OTHER_GLOBAL,',
        '  releaseVersion: ULTRAMODERN_RELEASE_VERSION,',
        '  sourceRevision: ULTRAMODERN_SOURCE_REVISION,',
        '});',
        '',
      ].join('\n'),
    );
    const appContext = {
      apiDirectory,
      apiOnly: false,
      appDirectory,
      distDirectory,
      isProd: true,
      moduleType: 'commonjs',
      resolveBffRuntimeBuildIdentity,
      sharedDirectory,
    };
    const config = {
      tools: {},
      resolve: {},
      server: { tsconfigPath },
      source: { globalVars },
    };
    const hooks = bffPlugin().registryHooks;
    const api = {
      getAppContext: () => ({ ...appContext }),
      getHooks: () => hooks,
      getNormalizedConfig: () => config,
      onAfterBffCompile: hooks.onAfterBffCompile.tap,
      onBeforeBffCompile: hooks.onBeforeBffCompile.tap,
    };
    registerBffCompilation(api as never);
    const { compileApi } = createBffGenerator(api as never);
    const compiledEntry = path.join(distDirectory, 'api/index.js');
    return { appContext, compileApi, compiledEntry, config, hooks };
  });

const normalizedRuntimeGlobals = Object.freeze({
  OTHER_GLOBAL: Object.freeze({ value: 'original-global' }),
  ULTRAMODERN_BUILD_MARKER: '0123456789abcdef',
  ULTRAMODERN_RELEASE_VERSION: '1.2.3-release.4',
  ULTRAMODERN_SOURCE_REVISION: 'normalized-revision',
});

function executeRuntimeIdentityFixture(compiledEntry: string) {
  const runtime = require(compiledEntry) as {
    default: () => {
      buildMarker: string;
      markerBranch: 'finalized' | 'legacy';
      markerType: string;
      other: { value: string };
      releaseVersion: string;
      sourceRevision: string;
    };
  };
  return runtime.default();
}

describe('BFF compiler global variables', () => {
  it('uses the finalized identity from the fresh app context in the emitted API', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const appDirectory = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'plugin-bff-finalized-identity-',
        }),
      );
      const fixture = yield* createRuntimeIdentityFixture(
        appDirectory,
        normalizedRuntimeGlobals,
      );
      const identity = Object.freeze({
        buildMarker: 'a'.repeat(64),
        sourceRevision: 'finalized/source@1234',
      });
      let beforeCompilation: BffCompilation | undefined;
      let providerCompilation: BffCompilation | undefined;
      fixture.hooks.onBeforeBffCompile.tap(compilation => {
        beforeCompilation = compilation;
        fixture.appContext.resolveBffRuntimeBuildIdentity = async actual => {
          providerCompilation = actual;
          await Promise.resolve();
          return identity;
        };
      });

      yield* Effect.promise(() => fixture.compileApi('build'));

      expect(providerCompilation).toBe(beforeCompilation);
      expect(providerCompilation?.appDirectory).toBe(appDirectory);
      expect(executeRuntimeIdentityFixture(fixture.compiledEntry)).toEqual({
        ...identity,
        markerBranch: 'finalized',
        markerType: 'string',
        other: normalizedRuntimeGlobals.OTHER_GLOBAL,
        releaseVersion: normalizedRuntimeGlobals.ULTRAMODERN_RELEASE_VERSION,
      });
      expect(fixture.config.source.globalVars).toBe(normalizedRuntimeGlobals);
      expect(fixture.config.source.globalVars).toEqual({
        OTHER_GLOBAL: { value: 'original-global' },
        ULTRAMODERN_BUILD_MARKER: '0123456789abcdef',
        ULTRAMODERN_RELEASE_VERSION: '1.2.3-release.4',
        ULTRAMODERN_SOURCE_REVISION: 'normalized-revision',
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('keeps runtime identity providers isolated between two applications', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const workspaceDirectory = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'plugin-bff-isolated-identity-',
        }),
      );
      const applications = ['catalog', 'checkout'];
      const seenCompilations: BffCompilation[] = [];
      const fixtures = yield* Effect.forEach(
        applications,
        (appId, index) =>
          createRuntimeIdentityFixture(
            path.join(workspaceDirectory, appId),
            normalizedRuntimeGlobals,
            async compilation => {
              seenCompilations.push(compilation);
              return Object.freeze({
                buildMarker: (index === 0 ? 'a' : 'b').repeat(64),
                sourceRevision: `${appId}-revision`,
              });
            },
          ),
        { concurrency: 'unbounded' },
      );
      for (const fixture of fixtures)
        yield* Effect.promise(() => fixture.compileApi('build'));
      fixtures.forEach((fixture, index) => {
        expect(executeRuntimeIdentityFixture(fixture.compiledEntry)).toEqual({
          buildMarker: (index === 0 ? 'a' : 'b').repeat(64),
          markerBranch: 'finalized',
          markerType: 'string',
          other: normalizedRuntimeGlobals.OTHER_GLOBAL,
          releaseVersion: normalizedRuntimeGlobals.ULTRAMODERN_RELEASE_VERSION,
          sourceRevision: `${applications[index]}-revision`,
        });
        expect(seenCompilations[index]?.appDirectory).toBe(
          fixture.appContext.appDirectory,
        );
        expect(fixture.config.source.globalVars).toBe(normalizedRuntimeGlobals);
      });
      expect(seenCompilations[0]).not.toBe(seenCompilations[1]);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('preserves API-only identity when a provider was registered before classification', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const appDirectory = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'plugin-bff-api-only-identity-',
        }),
      );
      const provider = rstest
        .fn<BffRuntimeBuildIdentityProvider>()
        .mockRejectedValue(
          new Error('UI identity must not be requested for API-only apps.'),
        );
      const fixture = yield* createRuntimeIdentityFixture(
        appDirectory,
        normalizedRuntimeGlobals,
        provider,
      );
      fixture.hooks.onBeforeBffCompile.tap(() => {
        fixture.appContext.apiOnly = true;
      });

      yield* Effect.promise(() => fixture.compileApi('build'));

      expect(provider).not.toHaveBeenCalled();
      expect(executeRuntimeIdentityFixture(fixture.compiledEntry)).toEqual({
        buildMarker: normalizedRuntimeGlobals.ULTRAMODERN_BUILD_MARKER,
        markerBranch: 'legacy',
        markerType: 'string',
        other: normalizedRuntimeGlobals.OTHER_GLOBAL,
        releaseVersion: normalizedRuntimeGlobals.ULTRAMODERN_RELEASE_VERSION,
        sourceRevision: normalizedRuntimeGlobals.ULTRAMODERN_SOURCE_REVISION,
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each<{
    identity: BffRuntimeBuildIdentity;
    message: string;
    name: string;
  }>([
    {
      identity: Object.freeze({
        buildMarker: '0123456789abcdef',
        sourceRevision: 'finalized-revision',
      }),
      message: 'BFF runtime build identity is not finalized.',
      name: 'short marker',
    },
    {
      identity: Object.freeze({
        buildMarker: 'a'.repeat(64),
        sourceRevision: '',
      }),
      message: 'BFF runtime build identity is not finalized.',
      name: 'empty revision',
    },
    {
      identity: {
        buildMarker: 'a'.repeat(64),
        sourceRevision: 'mutable-revision',
      },
      message: 'BFF runtime build identity must be immutable.',
      name: 'mutable identity',
    },
  ])('rejects $name before replacing globals', ({ identity, message }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const appDirectory = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'plugin-bff-invalid-identity-',
        }),
      );
      const provider = rstest
        .fn<BffRuntimeBuildIdentityProvider>()
        .mockResolvedValue(identity);
      const fixture = yield* createRuntimeIdentityFixture(
        appDirectory,
        normalizedRuntimeGlobals,
        provider,
      );
      let beforeCompilation: BffCompilation | undefined;
      fixture.hooks.onBeforeBffCompile.tap(compilation => {
        beforeCompilation = compilation;
      });

      yield* Effect.promise(() =>
        expect(fixture.compileApi('build')).rejects.toThrow(message),
      );
      expect(provider).toHaveBeenCalledTimes(1);
      expect(beforeCompilation?.appDirectory).toBe(appDirectory);
      expect(provider.mock.calls[0]?.[0]).toBe(beforeCompilation);

      const compiledSource = yield* fileSystem.readFileString(
        fixture.compiledEntry,
      );
      expect(compiledSource).toContain('ULTRAMODERN_BUILD_MARKER');
      expect(compiledSource).toContain('ULTRAMODERN_SOURCE_REVISION');
      expect(fixture.config.source.globalVars).toBe(normalizedRuntimeGlobals);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('propagates an unready registered provider before replacing globals', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const appDirectory = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'plugin-bff-unready-identity-',
        }),
      );
      const failure = new Error('Finalized UI build identity is not ready.');
      const provider = rstest
        .fn<BffRuntimeBuildIdentityProvider>()
        .mockRejectedValue(failure);
      const fixture = yield* createRuntimeIdentityFixture(
        appDirectory,
        normalizedRuntimeGlobals,
        provider,
      );
      let beforeCompilation: BffCompilation | undefined;
      fixture.hooks.onBeforeBffCompile.tap(compilation => {
        beforeCompilation = compilation;
      });

      const build = fixture.compileApi('build');
      yield* Effect.promise(() =>
        expect(build).rejects.toThrow(
          'Finalized UI build identity is not ready.',
        ),
      );
      yield* Effect.promise(() => expect(build).rejects.toBe(failure));
      expect(provider).toHaveBeenCalledTimes(1);
      expect(beforeCompilation?.appDirectory).toBe(appDirectory);
      expect(provider.mock.calls[0]?.[0]).toBe(beforeCompilation);

      const compiledSource = yield* fileSystem.readFileString(
        fixture.compiledEntry,
      );
      expect(compiledSource).toContain('ULTRAMODERN_BUILD_MARKER');
      expect(compiledSource).toContain('ULTRAMODERN_SOURCE_REVISION');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects a provider from a different app context before replacing globals', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const appDirectory = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'plugin-bff-wrong-app-identity-',
        }),
      );
      const provider = rstest
        .fn<BffRuntimeBuildIdentityProvider>()
        .mockResolvedValue(
          Object.freeze({
            buildMarker: 'a'.repeat(64),
            sourceRevision: 'finalized-revision',
          }),
        );
      const fixture = yield* createRuntimeIdentityFixture(
        appDirectory,
        normalizedRuntimeGlobals,
        provider,
      );
      fixture.hooks.onBeforeBffCompile.tap(() => {
        fixture.appContext.appDirectory = path.join(appDirectory, 'other-app');
      });

      yield* Effect.promise(() =>
        expect(fixture.compileApi('build')).rejects.toThrow(
          'BFF runtime build identity provider does not belong to this application.',
        ),
      );

      expect(provider).not.toHaveBeenCalled();
      expect(yield* fileSystem.readFileString(fixture.compiledEntry)).toContain(
        'ULTRAMODERN_BUILD_MARKER',
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('emits a Node-executable Effect entry when it imports raw TypeScript from a workspace package', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const workspaceDirectory = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'plugin-bff-workspace-typescript-',
        }),
      );
      const appDirectory = path.join(
        workspaceDirectory,
        'verticals',
        'catalog',
      );
      const apiDirectory = path.join(appDirectory, 'api');
      const sharedDirectory = path.join(appDirectory, 'shared');
      const distDirectory = path.join(appDirectory, 'dist');
      const packageDirectory = path.join(
        workspaceDirectory,
        'packages',
        'raw-contract',
      );
      const packageLink = path.join(
        appDirectory,
        'node_modules',
        '@fixture',
        'raw-contract',
      );
      const esmDependencyDirectory = path.join(
        appDirectory,
        'node_modules',
        '@fixture',
        'esm-runtime',
      );
      const tsconfigPath = path.join(appDirectory, 'tsconfig.json');

      yield* writeFile(
        path.join(packageDirectory, 'package.json'),
        yield* encodeJson({
          name: '@fixture/raw-contract',
          version: '1.0.0',
          type: 'module',
          exports: {
            '.': './src/index.ts',
          },
        }),
      );
      yield* writeFile(
        path.join(packageDirectory, 'src/index.ts'),
        "export const workspaceValue: string = 'raw-workspace-typescript';\n",
      );
      yield* fileSystem.makeDirectory(path.dirname(packageLink), {
        recursive: true,
      });
      yield* Effect.promise(() =>
        fs.symlink(
          packageDirectory,
          packageLink,
          process.platform === 'win32' ? 'junction' : 'dir',
        ),
      );
      yield* writeFile(
        path.join(esmDependencyDirectory, 'package.json'),
        yield* encodeJson({
          name: '@fixture/esm-runtime',
          version: '1.0.0',
          type: 'module',
          exports: {
            types: './index.d.ts',
            default: './index.js',
          },
        }),
      );
      yield* writeFile(
        path.join(esmDependencyDirectory, 'index.d.ts'),
        'export declare const runtimeValue: string;\n',
      );
      yield* writeFile(
        path.join(esmDependencyDirectory, 'index.js'),
        "export const runtimeValue = 'esm-runtime';\n",
      );
      yield* writeFile(
        tsconfigPath,
        yield* encodeJson({
          compilerOptions: {
            declaration: false,
            module: 'CommonJS',
            moduleResolution: 'Node',
            noEmitOnError: true,
            target: 'ES2020',
          },
          include: ['api', 'shared'],
        }),
      );
      yield* writeFile(
        path.join(apiDirectory, 'index.ts'),
        [
          "import { workspaceValue } from '@fixture/raw-contract';",
          "import { runtimeValue } from '@fixture/esm-runtime';",
          "export default () => workspaceValue + ':' + runtimeValue;",
          '',
        ].join('\n'),
      );

      const api = {
        getAppContext: () => ({
          appDirectory,
          apiDirectory,
          bffRuntimeFramework: 'effect',
          distDirectory,
          isProd: true,
          moduleType: 'commonjs',
          sharedDirectory,
        }),
        getNormalizedConfig: () => ({
          tools: {},
          bff: {
            runtimeFramework: 'effect',
          },
          resolve: {},
          server: {
            tsconfigPath,
          },
          source: {},
        }),
      };

      const hooks = bffPlugin().registryHooks;
      const compilationApi = {
        ...api,
        getHooks: () => hooks,
        onBeforeBffCompile: hooks.onBeforeBffCompile.tap,
        onAfterBffCompile: hooks.onAfterBffCompile.tap,
      };
      registerBffCompilation(compilationApi as never);
      const { compileApi } = createBffGenerator(compilationApi as never);
      yield* Effect.promise(() => compileApi('build'));

      const compiledEntry = path.join(distDirectory, 'api/index.js');
      yield* fileSystem.remove(packageDirectory, { recursive: true });
      const runtime = require(compiledEntry) as {
        default: () => string;
      };
      expect(runtime.default()).toBe('raw-workspace-typescript:esm-runtime');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('embeds exact release identity without replacing literal tokens', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const appDirectory = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'plugin-bff-global-vars-',
        }),
      );
      const sharedDirectory = path.join(appDirectory, 'shared');
      const apiDirectory = path.join(appDirectory, 'api');
      const distDirectory = path.join(appDirectory, 'dist');
      const tsconfigPath = path.join(appDirectory, 'tsconfig.json');
      const buildMarker = 'catalog-build-2026.07.18+exact';
      const releaseVersion = '1.2.3-release.4';
      const sourceRevision = 'release/erp-10@4f2a9c7';

      yield* writeFile(
        tsconfigPath,
        yield* encodeJson({
          compilerOptions: {
            declaration: false,
            module: 'CommonJS',
            moduleResolution: 'Node',
            noEmitOnError: true,
            target: 'ES2020',
          },
          include: ['api', 'shared'],
        }),
      );
      yield* writeFile(
        path.join(sharedDirectory, 'ultramodern-build.ts'),
        [
          'declare const ULTRAMODERN_BUILD_MARKER: string;',
          'declare const ULTRAMODERN_SOURCE_REVISION: string;',
          'declare const ULTRAMODERN_BUILD_MARKER_NEAR_MATCH: string;',
          '',
          '// ULTRAMODERN_BUILD_MARKER must remain a comment token.',
          "const markerTokenText = 'ULTRAMODERN_BUILD_MARKER';",
          'export const ultramodernApiMarker = {',
          '  buildMarker: ULTRAMODERN_BUILD_MARKER,',
          '  sourceRevision: ULTRAMODERN_SOURCE_REVISION,',
          '  markerTokenText,',
          '  nearMatchType:',
          "    typeof ULTRAMODERN_BUILD_MARKER_NEAR_MATCH === 'undefined'",
          "      ? 'undefined'",
          "      : 'defined',",
          '} as const;',
          '',
        ].join('\n'),
      );
      yield* writeFile(
        path.join(apiDirectory, 'backend-federation.ts'),
        [
          'declare const ULTRAMODERN_BUILD_MARKER: string;',
          'declare const ULTRAMODERN_RELEASE_VERSION: string;',
          'declare const ULTRAMODERN_SOURCE_REVISION: string;',
          'export const backendFederationContract = {',
          '  buildMarker: ULTRAMODERN_BUILD_MARKER,',
          '  releaseVersion: ULTRAMODERN_RELEASE_VERSION,',
          '  sourceRevision: ULTRAMODERN_SOURCE_REVISION,',
          '};',
        ].join('\n'),
      );
      const api = {
        getAppContext: () => ({
          appDirectory,
          apiDirectory,
          distDirectory,
          isProd: true,
          moduleType: 'commonjs',
          sharedDirectory,
        }),
        getNormalizedConfig: () => ({
          tools: {},
          resolve: {},
          server: {
            tsconfigPath,
          },
          source: {
            globalVars: {
              ULTRAMODERN_BUILD_MARKER: buildMarker,
              ULTRAMODERN_RELEASE_VERSION: releaseVersion,
              ULTRAMODERN_SOURCE_REVISION: sourceRevision,
            },
          },
        }),
      };

      const hooks = bffPlugin().registryHooks;
      const compilationApi = {
        ...api,
        getHooks: () => hooks,
        onBeforeBffCompile: hooks.onBeforeBffCompile.tap,
        onAfterBffCompile: hooks.onAfterBffCompile.tap,
      };
      registerBffCompilation(compilationApi as never);
      const { compileApi } = createBffGenerator(compilationApi as never);
      yield* Effect.promise(() => compileApi('build'));

      const compiledPath = path.join(
        distDirectory,
        'shared/ultramodern-build.js',
      );
      const runtime = require(compiledPath) as {
        ultramodernApiMarker: {
          buildMarker: string;
          markerTokenText: string;
          nearMatchType: string;
          sourceRevision: string;
        };
      };
      expect(runtime.ultramodernApiMarker).toEqual({
        buildMarker,
        sourceRevision,
        markerTokenText: 'ULTRAMODERN_BUILD_MARKER',
        nearMatchType: 'undefined',
      });

      const compiledBackendFederation = require(
        path.join(distDirectory, 'api/backend-federation.js'),
      ) as {
        backendFederationContract: {
          buildMarker: string;
          releaseVersion: string;
          sourceRevision: string;
        };
      };
      expect(compiledBackendFederation.backendFederationContract).toEqual({
        buildMarker,
        releaseVersion,
        sourceRevision,
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});

const PROOF_SOURCE = 'module.exports = PROOF_GLOBAL;';

/**
 * Emits each root plus `src/aliased.ts`, which roots reach through an alias,
 * and reports exactly those files, like the server compiler.
 */
const aliasReachingCompile: Compile = (appDirectory, _config, options) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;

    const rootFiles: string[] = [];
    for (const directory of options.sourceDirs)
      for (const name of yield* fileSystem.readDirectory(directory))
        rootFiles.push(path.join(directory, name));
    const emittedFiles: string[] = [];
    for (const file of [
      ...rootFiles,
      path.join(appDirectory, 'src/aliased.ts'),
    ]) {
      const output = path.join(
        options.distDir,
        path.relative(appDirectory, file).replace(/\.ts$/u, '.js'),
      );
      yield* writeFile(output, PROOF_SOURCE);
      emittedFiles.push(output);
    }
    return {
      rootFiles: emittedFiles.slice(0, rootFiles.length),
      emittedFiles,
    };
  }).pipe(Effect.provide(services), Effect.runPromise);

type LifecycleMode = {
  runtimeFramework?: 'hono' | 'effect';
  apiOnly?: boolean;
  api?: boolean;
};

const createLifecycleApp = (mode: LifecycleMode) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const owned = yield* Config.option(Config.String('OWNED_TEMP_DIR'));
    const appDirectory = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'bff-one-writer-',
        ...(Option.isSome(owned)
          ? { directory: path.resolve(owned.value) }
          : {}),
      }),
    );
    if (mode.api !== false)
      yield* writeFile(path.join(appDirectory, 'api/index.ts'), '');
    yield* writeFile(path.join(appDirectory, 'shared/schema.ts'), '');
    yield* writeFile(path.join(appDirectory, 'server/modern.server.ts'), '');
    yield* writeFile(path.join(appDirectory, 'src/aliased.ts'), '');
    // Not emitted by this compilation, so finalization must not touch it.
    yield* writeFile(
      path.join(appDirectory, 'dist/src/stale.js'),
      PROOF_SOURCE,
    );
    yield* writeFile(
      path.join(appDirectory, 'tsconfig.json'),
      yield* encodeJson({}),
    );
    let context: Record<string, unknown> = {
      appDirectory,
      apiDirectory: path.join(appDirectory, 'api'),
      lambdaDirectory: path.join(appDirectory, 'api/lambda'),
      distDirectory: path.join(appDirectory, 'dist'),
      sharedDirectory: path.join(appDirectory, 'shared'),
      metaName: 'modern-js',
      moduleType: 'commonjs',
      apiOnly: mode.apiOnly ?? false,
    };
    const config = {
      source: { alias: {}, globalVars: { PROOF_GLOBAL: 'final' } },
      resolve: { alias: {} },
      server: {},
      output: {},
      tools: {},
      bff: { runtimeFramework: mode.runtimeFramework },
    };
    const hooks = bffPlugin().registryHooks;
    const afterBuild: (() => Promise<void>)[] = [];
    const api = new Proxy(
      {},
      {
        get: (_target, name) => {
          switch (name) {
            case 'getAppContext':
              return () => context;
            case 'updateAppContext':
              return (update: Record<string, unknown>) => {
                context = { ...context, ...update };
              };
            case 'getConfig':
            case 'getNormalizedConfig':
              return () => config;
            case 'getHooks':
              return () => hooks;
            case 'onAfterBuild':
              return (callback: () => Promise<void>) =>
                afterBuild.push(callback);
            case 'onBeforeBffCompile':
              return hooks.onBeforeBffCompile.tap;
            case 'onAfterBffCompile':
              return hooks.onAfterBffCompile.tap;
            default:
              return () => undefined;
          }
        },
      },
    );
    const read = (file: string) =>
      fileSystem.readFileString(path.join(appDirectory, 'dist', file));
    const evaluate = (file: string) =>
      Effect.gen(function* () {
        const module: { exports: unknown } = { exports: undefined };
        runInNewContext(yield* read(file), { module });
        return module.exports;
      });
    return { api, afterBuild, read, evaluate };
  });

describe('one writer finalizes every emitted server file', () => {
  beforeEach(() => {
    compileImplementation = aliasReachingCompile;
  });

  it.each([
    ['Effect', {}],
    ['Hono', { runtimeFramework: 'hono' }],
    ['API-only', { apiOnly: true }],
    ['BFF server-only', { api: false }],
  ] as [string, LifecycleMode][])(
    'finalizes server, shared and aliased src output for %s in every order',
    (_name, mode) =>
      Effect.gen(function* () {
        for (const serverBuildFirst of [true, false]) {
          for (const reverseCallbacks of [false, true]) {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const app = yield* createLifecycleApp(mode);
                compileCalls.length = 0;
                const bundled: unknown[] = [];
                const context = yield* Effect.context();
                bundleImplementation = () =>
                  Effect.runPromiseWith(context)(
                    Effect.gen(function* () {
                      // The Effect entry bundle runs only after global finalization.
                      bundled.push(yield* app.evaluate('shared/schema.js'));
                    }),
                  );
                const plugins = [
                  serverBuildPlugin(),
                  bffPlugin(),
                  extendedBffPlugin(),
                ];
                if (!serverBuildFirst) plugins.push(plugins.shift()!);
                for (const plugin of plugins) {
                  const pending = plugin.setup!(app.api as never);
                  if (pending !== undefined)
                    yield* Effect.promise(() => pending);
                }
                const callbacks = [...app.afterBuild];
                if (reverseCallbacks) callbacks.reverse();
                for (const callback of callbacks)
                  yield* Effect.promise(() => callback());

                expect(compileCalls).toHaveLength(1);
                const outputs = [
                  ...(mode.api === false ? [] : ['api/index.js']),
                  'server/modern.server.js',
                  'shared/schema.js',
                  'src/aliased.js',
                ];
                for (const output of outputs)
                  expect(yield* app.evaluate(output)).toBe('final');
                expect(yield* app.read('src/stale.js')).toBe(PROOF_SOURCE);
                expect(bundled).toEqual(
                  mode.runtimeFramework === 'hono' ? [] : ['final'],
                );
              }),
            );
          }
        }
      }).pipe(Effect.provide(services), Effect.runPromise),
  );
});
