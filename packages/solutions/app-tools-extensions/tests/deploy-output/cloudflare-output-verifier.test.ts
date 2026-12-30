import { pathToFileURL } from 'node:url';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { applyCloudflareWorkerRspackConfig } from '@modern-js/app-tools-extensions/cloudflare-builder';
import {
  assertCloudflareOutput,
  verifyCloudflareOutput,
  verifyCloudflareOutputMutationPolicy,
} from '@modern-js/app-tools-extensions/cloudflare-output-verifier';
import { fs as files } from '@modern-js/utils';
import { createRsbuild } from '@rsbuild/core';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const JsonRecord = Schema.Record(Schema.String, Schema.Unknown);
const Rest = [JsonRecord] as const;
const decodeRecord = Schema.decodeEffect(Schema.fromJsonString(JsonRecord));
const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        runtime: JsonRecord,
        security: Schema.StructWithRest(
          Schema.Struct({ cors: JsonRecord }),
          Rest,
        ),
      }),
      Rest,
    ),
  ),
);

const prettyJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const writeJson = (filePath: string, value: unknown) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(filePath), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(filePath, prettyJson(value));
  });

const withDispatcher = (source: string) =>
  [
    source,
    'const __modern_create_effect_bff_dispatcher = async () => ({ dispatch: async () => new Response("ok"), dispose: async () => {} });',
    'module.exports = { __modern_create_effect_bff_dispatcher };',
  ].join('\n');

const buildRsbuildWorker = ({
  directory,
  outputDirectory,
}: {
  directory: string;
  outputDirectory: string;
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const packageNodeModules = path.join(__dirname, '../../node_modules');
    const entryNames = { bff: '__modern_bff_effect', route: 'main' };
    const sourceDirectory = path.join(directory, 'rspack-worker-source');
    const workerDirectory = path.join(outputDirectory, 'worker');
    yield* fileSystem.makeDirectory(sourceDirectory, { recursive: true });
    yield* fileSystem.remove(workerDirectory, { force: true, recursive: true });
    const sources: Record<string, string> = {
      'entry.js': [
        "import { injectDataFetchFunctionPlugin } from '@module-federation/modern-js-v3/ssr-inject-data-fetch-function-plugin';",
        "import { loadFirst } from './barrel.js';",
        'export { loadFirst };',
        'export const mfRuntimePlugin = injectDataFetchFunctionPlugin({});',
        'export const __modern_create_effect_bff_dispatcher = async () => ({ dispatch: async () => new Response("ok"), dispose: async () => {} });',
        "export const loadSecond = () => import('./second.js');",
      ].join('\n'),
      'barrel.js': [
        "export { loadFirst } from './safe.js';",
        "export { poison } from './unused-poison.js';",
      ].join('\n'),
      'safe.js': "export const loadFirst = () => import('./first.js');",
      'unused-poison.js':
        "throw new Error('unused worker barrel export was evaluated');\nexport const poison = true;",
      'package.json': yield* encodeJson({ sideEffects: false }),
      'main.js': "export const loadShared = () => import('./first.js');",
      'first.js': [
        'globalThis.__modernWorkerSharedEvaluations = (globalThis.__modernWorkerSharedEvaluations ?? 0) + 1;',
        'export const token = {};',
        'export const evaluations = globalThis.__modernWorkerSharedEvaluations;',
        'export const value = "first";',
      ].join('\n'),
      'second.js': 'export const value = "second";',
    };
    yield* Effect.forEach(
      Object.entries(sources),
      ([name, source]) =>
        fileSystem.writeFileString(
          path.join(sourceDirectory, name),
          `${source}\n`,
        ),
      { concurrency: 'unbounded', discard: true },
    );

    const rsbuild = yield* Effect.promise(() =>
      createRsbuild({
        cwd: sourceDirectory,
        rsbuildConfig: {
          environments: {
            workerSSR: {
              output: {
                cleanDistPath: false,
                distPath: { js: 'worker', root: outputDirectory },
                filename: { js: '[name].js' },
                module: true,
                target: 'web',
              },
              source: {
                entry: {
                  [entryNames.bff]: './entry.js',
                  [entryNames.route]: './main.js',
                },
              },
              tools: {
                bundlerChain(chain) {
                  applyCloudflareWorkerRspackConfig(chain, [
                    entryNames.bff,
                    entryNames.route,
                  ]);
                  // The fixture lives in a temporary directory: resolve its
                  // packages from this package, under the worker condition the
                  // Cloudflare builder adds.
                  chain.resolve.modules
                    .add(packageNodeModules)
                    .add('node_modules');
                  chain.resolve.byDependency.set('esm', {
                    conditionNames: ['worker', 'import', '...'],
                  });
                  chain.optimization.minimize(true);
                  chain.output
                    .module(true)
                    .library({ type: 'module' })
                    .chunkFormat('module')
                    .chunkLoading('import');
                },
                htmlPlugin: false,
              },
            },
          },
          mode: 'production',
        },
      }),
    );

    yield* Effect.promise(() => rsbuild.build());

    return (yield* fileSystem.readDirectory(workerDirectory))
      .filter(entry => entry.endsWith('.js'))
      .sort();
  });

const createOutputFixture = ({
  bffWorkerSource = 'const __modern_create_effect_bff_dispatcher = async () => ({ dispatch: async () => new Response("ok"), dispose: async () => {} }); module.exports = { __modern_create_effect_bff_dispatcher };\n',
  routeWorker,
  wrangler,
  deliveryUnit,
}: {
  bffWorkerSource?: string | false;
  routeWorker?: string;
  wrangler?: Record<string, unknown>;
  deliveryUnit?: unknown;
} = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'modern-cloudflare-output-verifier-',
    });
    const outputDirectory = path.join(directory, '.output', 'cloudflare');

    yield* fileSystem.makeDirectory(path.join(outputDirectory, 'server'), {
      recursive: true,
    });
    yield* fileSystem.makeDirectory(
      path.join(outputDirectory, 'public/static'),
      {
        recursive: true,
      },
    );
    if (bffWorkerSource !== false) {
      yield* fileSystem.makeDirectory(path.join(outputDirectory, 'worker'), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'worker/__modern_bff_effect.js'),
        bffWorkerSource,
      );
      yield* writeJson(path.join(outputDirectory, 'worker/package.json'), {
        type: 'commonjs',
      });
    }
    yield* fileSystem.writeFileString(
      path.join(outputDirectory, 'public/static/app.js'),
      'app();',
    );
    yield* writeJson(path.join(outputDirectory, 'package.json'), {
      type: 'module',
    });
    const workerManifest = {
      version: 1,
      runtime: {
        type: 'cloudflare-module-worker',
        entry: 'server/index.mjs',
        fetchExport: true,
        nodeListen: false,
      },
      workerBundles: {
        directory: 'worker',
        format: 'commonjs',
        importableFromModuleWorker: true,
        requestHandlerExport: 'requestHandler',
      },
      assets: {
        directory: './public',
        binding: 'ASSETS',
        runWorkerFirst: true,
      },
      routeSpec: {
        file: 'server/route.json',
        routes:
          routeWorker !== undefined && routeWorker !== ''
            ? [
                {
                  urlPath: '/route-worker',
                  entryName: 'main',
                  worker: routeWorker,
                  workerExists: false,
                },
              ]
            : [],
      },
      security: {
        enabled: true,
        headers: {
          referrerPolicy: 'strict-origin-when-cross-origin',
          contentTypeOptions: 'nosniff',
          permissionsPolicy: 'camera=()',
        },
        contentSecurityPolicy: {
          mode: 'report-only',
          directives: { 'default-src': ["'self'"] },
        },
        noindex: { workersDev: true, localhost: true, previewHostnames: [] },
        cors: {
          assets: true,
          allowedOrigins: [],
          allowedMethods: ['GET'],
          allowedHeaders: ['*'],
        },
      },
      ...(bffWorkerSource === false
        ? {}
        : {
            bff: {
              dispatcherExport: '__modern_create_effect_bff_dispatcher',
              runtimeFramework: 'effect',
              prefix: '/api',
              worker: 'worker/__modern_bff_effect.js',
            },
          }),
      ...(deliveryUnit === undefined ? {} : { deliveryUnit }),
    };
    yield* writeJson(
      path.join(outputDirectory, 'server/modern-worker-manifest.json'),
      workerManifest,
    );
    yield* fileSystem.writeFileString(
      path.join(outputDirectory, 'server/index.mjs'),
      `export const modernWorkerManifest = ${yield* encodeJson(workerManifest)};\nexport default { fetch: async () => new Response("ok") };\n`,
    );
    yield* writeJson(path.join(outputDirectory, 'wrangler.json'), {
      name: 'fixture-worker',
      main: 'server/index.mjs',
      compatibility_date: '2026-06-02',
      compatibility_flags: [
        'nodejs_compat',
        'global_fetch_strictly_public',
        'enable_request_signal',
      ],
      assets: {
        binding: 'ASSETS',
        directory: './public',
        html_handling: 'auto-trailing-slash',
        run_worker_first: true,
      },
      ...wrangler,
    });

    return { directory, outputDirectory };
  });

describe('Cloudflare output verifier', () => {
  it('accepts framework-owned Cloudflare output contract', () =>
    Effect.gen(function* () {
      const { outputDirectory } = yield* createOutputFixture();

      yield* Effect.promise(() =>
        expect(
          assertCloudflareOutput({ outputDirectory }),
        ).resolves.toBeUndefined(),
      );
      yield* Effect.promise(() =>
        expect(
          verifyCloudflareOutput({ outputDirectory, importWorker: false }),
        ).resolves.toEqual({ ok: true, issues: [] }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('preserves custom security policy while rejecting missing output security and deployment identity', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { outputDirectory } = yield* createOutputFixture();
      const manifestPath = path.join(
        outputDirectory,
        'server/modern-worker-manifest.json',
      );
      const wranglerPath = path.join(outputDirectory, 'wrangler.json');
      const manifest = yield* decodeManifest(
        yield* fileSystem.readFileString(manifestPath),
      );
      yield* writeJson(manifestPath, {
        ...manifest,
        security: {
          ...manifest.security,
          contentSecurityPolicy: {
            mode: 'enforce',
            directives: {
              'default-src': ["'none'"],
              'connect-src': ['https://api.example'],
            },
          },
        },
      });
      yield* Effect.promise(() =>
        expect(
          verifyCloudflareOutput({ outputDirectory, importWorker: false }),
        ).resolves.toEqual({ ok: true, issues: [] }),
      );

      yield* writeJson(manifestPath, {
        ...manifest,
        security: { enabled: false, cors: manifest.security.cors },
      });
      yield* Effect.promise(() =>
        expect(
          verifyCloudflareOutput({ outputDirectory, importWorker: false }),
        ).resolves.toEqual({ ok: true, issues: [] }),
      );

      const { security: _security, ...unsecured } = manifest;
      yield* writeJson(manifestPath, unsecured);
      const { name: _name, ...unnamed } = yield* decodeRecord(
        yield* fileSystem.readFileString(wranglerPath),
      );
      yield* writeJson(wranglerPath, {
        ...unnamed,
        compatibility_date: 'invalid',
      });
      const result = yield* Effect.promise(() =>
        verifyCloudflareOutput({
          outputDirectory,
          importWorker: false,
        }),
      );
      expect(result.issues.map(issue => issue.message)).toEqual(
        expect.arrayContaining([
          'Cloudflare output manifest security.enabled must be a boolean.',
          'wrangler.json name must be a non-empty worker name.',
          'wrangler.json compatibility_date must use YYYY-MM-DD.',
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects a worker whose runtime manifest differs from its verified manifest artifact', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { outputDirectory } = yield* createOutputFixture();
      const manifestPath = path.join(
        outputDirectory,
        'server/modern-worker-manifest.json',
      );
      const manifest = yield* decodeManifest(
        yield* fileSystem.readFileString(manifestPath),
      );
      yield* writeJson(manifestPath, {
        ...manifest,
        runtime: { ...manifest.runtime, entry: 'server/drifted.mjs' },
      });

      const result = yield* Effect.promise(() =>
        verifyCloudflareOutput({ outputDirectory }),
      );

      expect(result.ok).toBe(false);
      expect(result.issues).toContainEqual({
        code: 'worker-import-failed',
        message:
          'Cloudflare server entry runtime manifest must exactly match modern-worker-manifest.json.',
        path: path.join(outputDirectory, 'server/index.mjs'),
      });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('fails closed when the stamped delivery-unit build marker drifts from the topology record', () =>
    Effect.gen(function* () {
      const topologyRecord = {
        unitId: 'acme/checkout',
        buildMarker: '0123456789abcdef',
        sourceRevision: 'workspace',
      };
      const stamp = { ...topologyRecord, buildMarker: 'deadbeefdeadbeef' };
      const { outputDirectory } = yield* createOutputFixture({
        deliveryUnit: {
          ...stamp,
          surfaces: {
            ui: { ...stamp, surface: 'ui' },
            api: { ...stamp, surface: 'api' },
          },
        },
      });

      const result = yield* Effect.promise(() =>
        verifyCloudflareOutput({
          outputDirectory,
          importWorker: false,
          deliveryUnit: topologyRecord,
        }),
      );

      expect(result.ok).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: 'delivery-unit-drift',
          message:
            'Cloudflare worker manifest deliveryUnit.buildMarker must match the topology delivery-unit record (expected 0123456789abcdef, received deadbeefdeadbeef).',
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('does not reinterpret a Worker with a missing main as an assets-only site', () =>
    Effect.gen(function* () {
      const { outputDirectory } = yield* createOutputFixture({
        wrangler: { main: undefined },
      });
      yield* Effect.promise(() =>
        expect(assertCloudflareOutput({ outputDirectory })).rejects.toThrow(
          'wrangler.json main must be server/index.mjs.',
        ),
      );
      yield* Effect.promise(() =>
        expect(
          assertCloudflareOutput({ outputDirectory, mode: 'assets-only' }),
        ).rejects.toThrow(/must not contain server\/index\.mjs/u),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('checks named Worker overrides without requiring inherited values to be duplicated', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { outputDirectory } = yield* createOutputFixture({
        wrangler: { env: { preview: { name: 'preview' } } },
      });
      yield* Effect.promise(() =>
        expect(
          assertCloudflareOutput({ outputDirectory, mode: 'worker' }),
        ).resolves.toBeUndefined(),
      );
      const file = path.join(outputDirectory, 'wrangler.json');
      const config = files.readJSONSync(file);
      config.env.preview = {
        name: '',
        assets: { ...config.assets, run_worker_first: false },
        compatibility_date: '2026-06-01',
        compatibility_flags: ['nodejs_compat'],
      };
      yield* writeJson(file, config);
      const { issues } = yield* Effect.promise(() =>
        verifyCloudflareOutput({ outputDirectory }),
      );
      const messages = issues.map(issue => issue.message);
      for (const field of [
        'name',
        'assets.run_worker_first',
        'compatibility_date',
        'compatibility_flags',
      ]) {
        expect(messages).toContainEqual(
          expect.stringContaining(`env.preview.${field}`),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('reports invalid Wrangler static asset invariants', () =>
    Effect.gen(function* () {
      const { outputDirectory } = yield* createOutputFixture({
        wrangler: {
          main: 'custom-entry.mjs',
          compatibility_flags: ['nodejs_compat'],
          assets: {
            binding: 'CUSTOM_ASSETS',
            directory: './static-assets',
            run_worker_first: false,
          },
        },
      });

      const result = yield* Effect.promise(() =>
        verifyCloudflareOutput({
          outputDirectory,
          importWorker: false,
        }),
      );

      expect(result.ok).toBe(false);
      expect(result.issues.map(issue => issue.message)).toEqual(
        expect.arrayContaining([
          'wrangler.json main must be server/index.mjs.',
          'wrangler.json assets.binding must be ASSETS.',
          'wrangler.json assets.directory must be ./public.',
          'wrangler.json assets.run_worker_first must be true.',
          'wrangler.json compatibility_flags must include global_fetch_strictly_public.',
          'wrangler.json compatibility_flags must include enable_request_signal.',
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each([
    {
      name: 'a route worker bundle the manifest promises is missing',
      fixture: { routeWorker: 'worker/routes/page.js' },
      code: 'missing-worker-bundle',
      message:
        'Cloudflare route worker manifest points to a missing worker bundle.',
    },
    {
      name: 'a manifest worker reference escaping worker/',
      fixture: { bffWorkerSource: false as const, routeWorker: '../out.js' },
      code: 'invalid-manifest',
      message:
        'Cloudflare output manifest worker bundle references must stay under worker/.',
    },
    {
      name: 'an emitted bundle importing outside worker/',
      fixture: { bffWorkerSource: "import '../server/index.mjs';\n" },
      code: 'invalid-worker-bundle',
      message:
        'Cloudflare worker bundles must not resolve outside the staged worker directory.',
    },
    {
      name: 'an Effect BFF bundle missing its dispatcher export',
      fixture: { bffWorkerSource: 'module.exports = {};\n' },
      code: 'invalid-worker-bundle',
      message:
        'Cloudflare Effect BFF worker bundle must expose its manifest dispatcherExport.',
    },
    {
      name: 'an import no worker dependency provides',
      fixture: {
        bffWorkerSource: withDispatcher(
          "require('@modern-js/bff-effect/effect-edge');",
        ),
      },
      code: 'invalid-worker-bundle',
      message:
        'Cloudflare worker bundle import "@modern-js/bff-effect/effect-edge" is not provided by worker/package.json dependencies.',
    },
  ])('fails closed on $name', ({ fixture, code, message }) =>
    Effect.gen(function* () {
      const { outputDirectory } = yield* createOutputFixture(fixture);

      const result = yield* Effect.promise(() =>
        verifyCloudflareOutput({
          outputDirectory,
          importWorker: false,
        }),
      );

      expect(result.ok).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({ code, message }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it.each([
    {
      name: 'accepts a supported Worker node builtin',
      source: "require('node:async_hooks');",
      expectedOk: true,
    },
    {
      name: 'accepts https in the supported nodejs_compat mode',
      source: "require('node:https');",
      expectedOk: true,
    },
    {
      name: 'accepts a declared bare dependency',
      source: "require('@acme/worker-runtime');",
      dependencies: { '@acme/worker-runtime': '1.0.0' },
      expectedOk: true,
    },
    {
      name: 'rejects unsupported node builtins',
      source: "require('node:not_a_worker_builtin');",
      expectedOk: false,
    },
    {
      name: 'rejects ambient loader aliases',
      source: "const load = require; load('node:child_process');",
      expectedOk: false,
    },
    {
      name: 'rejects ambient require calls with a bound specifier',
      source: "const target = '@evil/worker-runtime'; require(target);",
      expectedOk: false,
    },
    {
      name: 'rejects dynamic imports that resemble the chunk loader',
      source:
        "const runtime = { u: () => '../server/index.mjs' }; import('./' + runtime.u());",
      expectedOk: false,
    },
    {
      name: 'ignores loader mentions in comments and strings',
      source:
        "// require('node:child_process')\nconst text = \"import('node:child_process')\";",
      expectedOk: true,
    },
  ])(
    'enforces worker import grammar: $name',
    ({ source, dependencies, expectedOk }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { outputDirectory } = yield* createOutputFixture({
          bffWorkerSource: withDispatcher(source),
        });
        yield* writeJson(path.join(outputDirectory, 'worker/package.json'), {
          dependencies,
          type: 'commonjs',
        });

        const result = yield* Effect.promise(() =>
          verifyCloudflareOutput({
            outputDirectory,
            importWorker: false,
          }),
        );

        expect(result.ok).toBe(expectedOk);
        if (!expectedOk) {
          expect(result.issues).toContainEqual(
            expect.objectContaining({ code: 'invalid-worker-bundle' }),
          );
        }
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('eagerly lowers local imports across real Rspack worker entries', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { directory, outputDirectory } = yield* createOutputFixture({
        routeWorker: 'worker/main.js',
      });
      const assets = yield* buildRsbuildWorker({ directory, outputDirectory });

      expect(assets).toEqual([
        '__modern_bff_effect.js',
        '__modern_worker_runtime.js',
        '__modern_worker_shared.js',
        'main.js',
      ]);
      yield* writeJson(path.join(outputDirectory, 'worker/package.json'), {
        type: 'commonjs',
      });
      yield* Effect.promise(() =>
        expect(
          verifyCloudflareOutput({ outputDirectory, importWorker: false }),
        ).resolves.toEqual({ ok: true, issues: [] }),
      );

      yield* writeJson(path.join(outputDirectory, 'worker/package.json'), {
        type: 'module',
      });
      const worker = yield* Effect.promise(
        () =>
          import(
            pathToFileURL(
              path.join(outputDirectory, 'worker/__modern_bff_effect.js'),
            ).href
          ),
      );
      // The worker condition selects Module Federation's no-op SSR runtime
      // plugin: no data-fetch hooks reach workerd.
      expect(worker.mfRuntimePlugin).toEqual({
        name: '@module-federation/inject-data-fetch-function-plugin',
      });
      (globalThis as any).__modernWorkerSharedEvaluations = 0;
      const first = yield* Effect.promise(() => worker.loadFirst());
      expect(first).toMatchObject({ value: 'first', evaluations: 1 });
      yield* Effect.promise(() =>
        expect(worker.loadSecond()).resolves.toMatchObject({
          value: 'second',
        }),
      );
      const mainWorker = yield* Effect.promise(
        () =>
          import(
            pathToFileURL(path.join(outputDirectory, 'worker/main.js')).href
          ),
      );
      const shared = yield* Effect.promise(() => mainWorker.loadShared());
      expect(shared).toBe(first);
      expect((globalThis as any).__modernWorkerSharedEvaluations).toBe(1);
      const dispatcher = yield* Effect.promise<{
        dispatch: () => Promise<Response>;
      }>(() => worker.__modern_create_effect_bff_dispatcher());
      yield* Effect.promise(() =>
        expect(dispatcher.dispatch()).resolves.toBeInstanceOf(Response),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('reports generated output leaks and post-build mutation patterns', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { directory, outputDirectory } = yield* createOutputFixture({
        bffWorkerSource: 'const entityKind = true; entityKind; ;entityKind;\n',
      });
      yield* fileSystem.makeDirectory(
        path.join(outputDirectory, 'public/worker'),
        {
          recursive: true,
        },
      );
      yield* fileSystem.makeDirectory(path.join(directory, 'scripts'), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(directory, 'scripts/patch-output.mjs'),
        "server = '.output/cloudflare/server/index.mjs'; bundle = '.output/cloudflare/worker/__modern_bff_effect.js'; source.replaceAll(';entityKind;', ';');\n",
      );
      // Listed by the walk but gone before the read, like a sibling build's
      // transient tsgo config.
      yield* fileSystem.symlink(
        path.join(directory, 'deleted.json'),
        path.join(directory, 'scripts/.tsgo.1.0.resolved.json'),
      );

      const outputResult = yield* Effect.promise(() =>
        verifyCloudflareOutput({
          outputDirectory,
          importWorker: false,
        }),
      );
      const policyResult = yield* Effect.promise(() =>
        verifyCloudflareOutputMutationPolicy({
          scanRoots: [path.join(directory, 'scripts')],
        }),
      );

      expect(outputResult.ok).toBe(false);
      expect(outputResult.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'public-output-leak' }),
          expect.objectContaining({ code: 'invalid-worker-bundle' }),
        ]),
      );
      expect(policyResult.ok).toBe(false);
      expect(policyResult.issues.map(issue => issue.code)).toEqual([
        'forbidden-mutation-pattern',
        'forbidden-mutation-pattern',
        'forbidden-mutation-pattern',
      ]);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
