import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import type {
  BffGeneration,
  ModifyBffClientArtifactsFn,
  ModifyBffGeneratedEntriesFn,
} from '@modern-js/app-tools';
import { createAsyncHook } from '@modern-js/plugin';
import { buildOperationContractMap } from '@modern-js/server-runtime-extensions/bff-policy/node';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { createBffGenerator } from '../../plugin-bff/src/cli/generator';
import type { APILoaderOptions } from '../../plugin-bff/src/utils/clientGenerator';
import { createProducerClient } from '../../plugin-bff-extensions/src/cross-project-policy/producer-runtime';
import {
  type BffGenerationMetadata,
  registerBffClientArtifacts,
} from '../src/client-artifacts';
import { registerBffGeneratedEntries } from '../src/generated-entries';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function render(
  appDirectory: string,
  moduleType: 'commonjs' | 'module' = 'commonjs',
  runtimeCreateRequest?: string,
) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const modifyBffGeneratedEntries =
      createAsyncHook<ModifyBffGeneratedEntriesFn>();
    const generation: BffGeneration = {
      appDirectory,
      apiDirectory: path.join(appDirectory, 'api'),
      lambdaDirectory: path.join(appDirectory, 'api/lambda'),
      existLambda: false,
      apiFiles: [],
      relativeDistPath: 'dist',
      prefix: '/api',
      requestId: 'runtime-app',
    };
    const metadata = new WeakMap<BffGeneration, BffGenerationMetadata>();
    metadata.set(generation, {
      runtimeFramework: 'hono',
      relativeEffectEntry: '',
      operationContracts: buildOperationContractMap({
        requestId: generation.requestId,
        handlers: [{ name: 'ping', httpMethod: 'GET', routePath: '/api/ping' }],
      }),
    });
    registerBffGeneratedEntries(
      {
        getAppContext: () => ({ moduleType }),
        getNormalizedConfig: () => ({ bff: { runtimeCreateRequest } }),
        modifyBffGeneratedEntries: modifyBffGeneratedEntries.tap,
      } as never,
      metadata,
    );
    const entries = yield* Effect.promise(() =>
      modifyBffGeneratedEntries.call({
        generation,
        plugin: { code: '', declaration: '' },
        runtime: { code: '', declaration: '' },
        packageDependencies: {},
      }),
    );
    if (entries.runtime === null)
      return yield* Effect.die(new Error('Expected generated runtime'));
    return { ...entries, runtime: entries.runtime };
  });
}

function clientGenerator(
  options: APILoaderOptions & { bffRuntimeFramework: 'effect' },
) {
  const modifyBffGeneratedEntries =
    createAsyncHook<ModifyBffGeneratedEntriesFn>();
  const modifyBffClientArtifacts =
    createAsyncHook<ModifyBffClientArtifactsFn>();
  const api = {
    getHooks: () => ({ modifyBffGeneratedEntries, modifyBffClientArtifacts }),
    getAppContext: () => ({
      appDirectory: options.appDir,
      apiDirectory: options.apiDir,
      lambdaDirectory: options.lambdaDir,
      port: options.port,
      bffRuntimeFramework: 'effect',
    }),
    getNormalizedConfig: () => ({
      bff: { runtimeFramework: 'effect' },
      output: { distPath: { root: options.relativeDistPath } },
      source: {},
    }),
    modifyBffClientArtifacts: modifyBffClientArtifacts.tap,
    modifyBffGeneratedEntries: modifyBffGeneratedEntries.tap,
  };
  const metadata = new WeakMap<BffGeneration, BffGenerationMetadata>();
  registerBffClientArtifacts(api as never, metadata);
  registerBffGeneratedEntries(api as never, metadata);
  return createBffGenerator(api as never).generate();
}

describe('fork producer generated entries', () => {
  test('Effect producer build emits server entries without generating client code or client exports', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-plugin-bff-client-module-',
      });
      const apiDir = path.join(appDir, 'api');
      const lambdaDir = path.join(apiDir, 'lambda');
      yield* fileSystem.makeDirectory(apiDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(appDir, 'package.json'),
        yield* encodeJson({
          name: 'module-app',
          version: '1.0.0',
          exports: {
            './runtime': {
              import: './.modern-js/runtime/index.js',
              types: './.modern-js/runtime/index.d.ts',
            },
          },
          typesVersions: {
            '*': { runtime: ['./.modern-js/runtime/index.d.ts'] },
          },
        }),
      );
      yield* fileSystem.writeFileString(
        path.join(apiDir, 'index.js'),
        `const {
          HttpApi,
          HttpApiEndpoint,
          HttpApiGroup,
          Layer,
          Schema,
        } = require('@modern-js/bff-effect/effect-client');

const api = HttpApi.make('ModuleApi').add(
  HttpApiGroup.make('greetings').add(
    HttpApiEndpoint.get('ping', '/ping', {
      success: Schema.Struct({
        ok: Schema.Boolean,
      }),
    }),
  ),
);

        module.exports = { api, layer: Layer.empty };
        `,
      );

      yield* fileSystem.makeDirectory(
        path.join(appDir, '.modern-js', 'runtime'),
        {
          recursive: true,
        },
      );
      yield* fileSystem.writeFileString(
        path.join(appDir, '.modern-js', 'runtime', 'index.js'),
        'exports.configure = () => {};',
      );

      yield* Effect.promise(() =>
        clientGenerator({
          prefix: '/api',
          appDir,
          apiDir,
          lambdaDir,
          existLambda: false,
          port: 8080,
          relativeDistPath: '.modern-js',
          relativeApiPath: './api',
          apiFiles: [],
          bffRuntimeFramework: 'effect',
        }),
      );

      expect(
        yield* fileSystem.exists(path.join(appDir, '.modern-js', 'client')),
      ).toBe(false);
      const manifest = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            exports: Schema.Unknown,
            typesVersions: Schema.Struct({ '*': Schema.Unknown }),
          }),
        ),
      )(yield* fileSystem.readFileString(path.join(appDir, 'package.json')));
      expect(manifest.exports).not.toHaveProperty('./api/*');
      expect(manifest.exports).not.toHaveProperty('./runtime');
      expect(manifest.typesVersions['*']).not.toHaveProperty('runtime');
      expect(
        yield* fileSystem.exists(path.join(appDir, '.modern-js', 'runtime')),
      ).toBe(false);
      expect(manifest.typesVersions['*']).not.toHaveProperty('api/*');
      expect(
        yield* fileSystem.exists(
          path.join(appDir, '.modern-js', 'plugin', 'index.js'),
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('emitted bootstrap invokes the owning defaults helper and preserves nested overrides', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'bff-render-',
      });
      yield* fileSystem.writeFileString(
        path.join(appDirectory, 'package.json'),
        yield* encodeJson({
          name: 'runtime-app',
          devDependencies: {
            '@modern-js/plugin-bff-build-extensions': '3.8.3',
            '@modern-js/plugin-bff-extensions': '3.8.3',
          },
        }),
      );
      const entries = yield* render(
        appDirectory,
        'commonjs',
        '@fixture/request',
      );
      const imported: string[] = [];
      const exports: Record<string, any> = {};
      const load = (name: string) => {
        imported.push(name);
        if (name === '@fixture/request')
          return { configure: (options: unknown) => options };
        if (name === '@modern-js/plugin-bff-extensions/producer-runtime')
          return { createProducerClient };
        throw new Error(`Unexpected generated import ${name}`);
      };
      new Function('require', 'exports', entries.runtime.code)(load, exports);
      expect(imported).toEqual([
        '@fixture/request',
        '@modern-js/plugin-bff-extensions/producer-runtime',
      ]);
      expect(exports['configure']).toBe(exports['initProducerClient']);
      expect(
        exports['configure']({
          requestId: 'override',
          identityBinding: { strict: false },
          operationContract: { requireSchemaHash: false },
        }),
      ).toEqual({
        requestId: 'override',
        requireEnvelope: true,
        identityBinding: { enabled: true, strict: false },
        operationContract: {
          enabled: true,
          strict: true,
          requireSchemaHash: false,
          requireOperationVersion: true,
        },
      });
      expect(entries.packageDependencies).toEqual({
        '@modern-js/plugin-bff-build-extensions': '3.8.3',
        '@modern-js/plugin-bff-extensions': '3.8.3',
      });
      expect(entries.plugin.code).not.toContain('crossProjectPolicy');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test.each(['commonjs', 'module'] as const)(
    'published %s producer modules load with actual package exports',
    moduleType =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'bff-published-',
        });
        yield* fileSystem.writeFileString(
          path.join(appDirectory, 'package.json'),
          yield* encodeJson({ name: 'runtime-app', type: moduleType }),
        );
        for (const name of [
          'plugin-bff-build-extensions',
          'plugin-bff-extensions',
        ]) {
          const target = path.join(
            appDirectory,
            'node_modules/@modern-js',
            name,
          );
          yield* fileSystem.makeDirectory(path.dirname(target), {
            recursive: true,
          });
          yield* Effect.promise(() =>
            fs.promises.symlink(
              path.resolve(__dirname, '../..', name),
              target,
              process.platform === 'win32' ? 'junction' : 'dir',
            ),
          );
        }
        const requestModule = path.join(appDirectory, 'request.mjs');
        yield* fileSystem.writeFileString(
          requestModule,
          'export const configure = options => options;',
        );
        const entries = yield* render(appDirectory, moduleType, requestModule);
        if (moduleType === 'module')
          expect(entries.runtime.code).toContain(
            yield* encodeJson(pathToFileURL(requestModule).href),
          );
        const runtimeFile = path.join(appDirectory, 'runtime.js');
        const pluginFile = path.join(appDirectory, 'plugin.js');
        yield* fileSystem.writeFileString(runtimeFile, entries.runtime.code);
        yield* fileSystem.writeFileString(pluginFile, entries.plugin.code);
        const runtime = yield* Effect.promise(
          () =>
            import(/* webpackIgnore: true */ pathToFileURL(runtimeFile).href),
        );
        const plugin = yield* Effect.promise(
          () =>
            import(/* webpackIgnore: true */ pathToFileURL(pluginFile).href),
        );
        expect(runtime.configure).toBe(runtime.initProducerClient);
        expect(runtime.configure()).toMatchObject({
          requestId: 'runtime-app',
          requireEnvelope: true,
        });
        expect(plugin.crossProjectApiPlugin().name).toBe(
          '@modern-js/plugin-independent-bff',
        );
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );
});
