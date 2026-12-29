import * as asyncHooks from 'node:async_hooks';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

describe('canonical worker runtime integration', () => {
  test('worker consumer builds through canonical packages without a direct effect dependency', () =>
    Effect.gen(function* () {
      const { createRsbuild, rspack } = yield* Effect.promise(
        () => import('@rsbuild/core'),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-plugin-bff-effect-edge-consumer-',
      });
      const srcDir = path.join(appDir, 'src');
      yield* fileSystem.makeDirectory(srcDir, { recursive: true });
      const manifest = yield* encodeJson({
        private: true,
        name: 'effect-edge-consumer-no-direct-effect',
        dependencies: {
          '@modern-js/bff-effect': 'workspace:*',
          '@modern-js/plugin-bff-extensions': 'workspace:*',
        },
      });
      yield* fileSystem.writeFileString(
        path.join(appDir, 'package.json'),
        manifest,
      );
      const require = createRequire(import.meta.url);
      const scopeDirectory = path.join(appDir, 'node_modules', '@modern-js');
      yield* fileSystem.makeDirectory(scopeDirectory, { recursive: true });
      for (const packageName of ['bff-effect', 'plugin-bff-extensions']) {
        const installedRoot = path.dirname(
          require.resolve(`@modern-js/${packageName}/package.json`),
        );
        yield* Effect.promise(() =>
          fs.promises.symlink(
            installedRoot,
            path.join(scopeDirectory, packageName),
            process.platform === 'win32' ? 'junction' : 'dir',
          ),
        );
      }
      yield* fileSystem.writeFileString(
        path.join(srcDir, 'worker.ts'),
        `import {
  createEffectBffEdgeHandler,
  defineEffectBff,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  Layer,
  Schema,
} from '@modern-js/bff-effect/effect-edge';
import { loadBackendFederatedEffectApi } from '@modern-js/plugin-bff-extensions/backend-federation/edge';

export const loadBackend = loadBackendFederatedEffectApi;

const api = HttpApi.make('GeneratedEdgeApi').add(
  HttpApiGroup.make('status').add(
    HttpApiEndpoint.get('readiness', '/readiness', {
      success: Schema.Struct({
        ok: Schema.Boolean,
      }),
    }),
  ),
);

const statusLayer = HttpApiBuilder.group(api, 'status', handlers =>
  handlers.handle('readiness', () => Effect.succeed({ ok: true })),
);
const layer = HttpApiBuilder.layer(api).pipe(Layer.provide(statusLayer));
const module = defineEffectBff({ api, layer });

export default {
  async fetch(request: Request) {
    const edge = await createEffectBffEdgeHandler({
      module,
      prefix: '/api',
    });
    return edge.handler(request);
  },
};
`,
      );

      const rsbuild = yield* Effect.promise(() =>
        createRsbuild({
          cwd: appDir,
          rsbuildConfig: {
            source: {
              entry: {
                worker: path.join(srcDir, 'worker.ts'),
              },
            },
            output: {
              distPath: {
                root: path.join(appDir, 'dist'),
              },
              target: 'web-worker',
            },
            performance: {
              chunkSplit: {
                strategy: 'all-in-one',
              },
            },
            tools: {
              htmlPlugin: false,
              rspack: {
                output: {
                  library: { type: 'self', name: 'edgeWorker' },
                },
              },
            },
          },
        }),
      );

      const buildWarnings: string[] = [];
      rsbuild.onAfterBuild(({ stats }) => {
        if (stats === undefined) {
          return;
        }
        const statsJson = stats.toJson({ all: false, warnings: true });
        const warnings = [
          ...(statsJson?.warnings ?? []),
          ...(statsJson?.children ?? []).flatMap(child => child.warnings ?? []),
        ];
        buildWarnings.push(
          ...warnings.map(
            warning => warning.message ?? JSON.stringify(warning),
          ),
        );
      });

      yield* Effect.promise(() =>
        expect(rsbuild.build()).resolves.toBeDefined(),
      );

      expect(buildWarnings).not.toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /critical dependency|dependency is an expression|dynamic (?:import|request).*expression/iu,
          ),
        ]),
      );

      const workerSource = yield* fileSystem.readFileString(
        path.join(appDir, 'dist/static/js/worker.js'),
      );
      // Effect's crypto JSDoc names `node:crypto`; only executable code counts.
      const { code: executableSource } = yield* Effect.promise(() =>
        rspack.experiments.swc.minify(workerSource, {
          compress: false,
          mangle: false,
          format: { comments: false },
        }),
      );

      // Upstream Effect's FindMyWay tries a guarded `new Function` and builds
      // params by assignment when Workers block string code generation; the
      // bff-effect codegen-blocked test proves that path.
      expect(executableSource).not.toContain('allowsEval');
      expect(executableSource).not.toMatch(/\beval\s*\(/u);
      expect(executableSource).not.toContain('node:crypto');
      expect(executableSource).not.toContain(
        'backend-federation-security/node',
      );

      // Run the worker in a realm without `require` or Node globals. Its
      // `process` exposes only workerd's nodejs_compat `getBuiltinModule`, and
      // records every builtin the worker asks for.
      const requestedBuiltins: string[] = [];
      const workerGlobal: Record<string, unknown> = {
        AbortController,
        AbortSignal,
        Blob,
        console,
        crypto: globalThis.crypto,
        Headers,
        ReadableStream,
        Request,
        Response,
        TextDecoder,
        TextEncoder,
        TransformStream,
        URL,
        URLSearchParams,
        WritableStream,
        clearTimeout,
        queueMicrotask,
        setTimeout,
        structuredClone,
        process: {
          getBuiltinModule(id: string) {
            requestedBuiltins.push(id);
            return id === 'node:async_hooks' ? asyncHooks : undefined;
          },
        },
      };
      workerGlobal['self'] = workerGlobal;
      const workerRealm = vm.createContext(workerGlobal);
      vm.runInContext(workerSource, workerRealm, { filename: 'worker.js' });
      const worker = (
        workerRealm['edgeWorker'] as {
          default: { fetch(request: Request): Promise<Response> };
        }
      ).default;
      const response = yield* Effect.promise(() =>
        worker.fetch(new Request('https://edge.test/api/readiness')),
      );

      expect(response.status).toBe(200);
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({ ok: true }),
      );
      expect(new Set(requestedBuiltins)).toEqual(new Set(['node:async_hooks']));
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
