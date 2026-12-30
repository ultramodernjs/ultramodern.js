import { ok } from 'node:assert/strict';
import fs from 'node:fs';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { createEffectEndpointContractHash } from '@modern-js/bff-effect/effect';
import type { ServerPluginAPI } from '@modern-js/server-core';
import { disposeServerRuntime } from '@modern-js/server-runtime-extensions/runtime-lifecycle';
import { describe, expect, rs, test } from '@rstest/core';
import { Clock, Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

import effectServerPlugin from '../src/effect-server';

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
// `using` is skipped when a yielded Effect fails, so the scope restores NODE_ENV.
const stubNodeEnv = (mode: 'development' | 'production') =>
  Effect.acquireRelease(
    Effect.sync(() => rs.stubEnv('NODE_ENV', mode)),
    stub => Effect.sync(() => stub[Symbol.dispose]()),
  );
const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

function setupEffectServer(api: ServerPluginAPI) {
  const plugin = effectServerPlugin();
  if (plugin.setup === undefined)
    throw new Error('Missing Effect server setup');
  return plugin.setup(api);
}

function createServerHarness(api: ServerPluginAPI) {
  const serverBase =
    (api.getServerContext() as { serverBase?: object }).serverBase ?? {};
  return {
    async prepare(options: {
      prefix: string | readonly string[];
      enableHandleWeb?: boolean;
    }) {
      let onPrepare: (() => Promise<void>) | undefined;
      const originalConfig = api.getServerConfig();
      setupEffectServer({
        ...api,
        getServerContext: () => ({ ...api.getServerContext(), serverBase }),
        getServerConfig: () => ({
          ...originalConfig,
          bff: { ...originalConfig?.bff, ...options },
        }),
        onPrepare: callback => {
          onPrepare = callback as () => Promise<void>;
        },
      } as ServerPluginAPI);
      if (onPrepare === undefined)
        throw new Error('Effect server did not register onPrepare');
      await onPrepare();
    },
    dispose: () => disposeServerRuntime(serverBase),
  };
}

type Middleware = {
  before?: string[];
  handler: (context: unknown, next: () => Promise<void>) => Promise<unknown>;
  path: string;
};

describe('Effect server runtime ownership', () => {
  test('rejects a Hono runtime instead of installing Effect middleware', () => {
    expect(() =>
      setupEffectServer({
        getServerContext: () => ({
          bffRuntimeFramework: 'hono',
          middlewares: [],
        }),
      } as unknown as ServerPluginAPI),
    ).toThrow('Effect BFF server plugin requires Effect');
  });
  test('shares one public Effect runtime across prefixes and disposes once', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-effect-server-shared-',
      });
      const lifecycleMarker = Symbol.for(
        `modernjs.effect-server.shared.${path.basename(appDirectory)}`,
      );
      const lifecycle = { initialized: 0, disposed: 0 };
      const testGlobal = globalThis as typeof globalThis & {
        [lifecycleMarker]?: typeof lifecycle;
      };
      const serverBase = {};
      const middlewares: Middleware[] = [];
      const entryFile = path.join(appDirectory, 'api', 'effect.mjs');
      const entrySource = `
import {
  defineEffectBff,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  Layer,
  Schema,
  useEffectContext,
} from '@modern-js/bff-effect/effect';

const marker = Symbol.for(${yield* encodeJson(lifecycleMarker.description)});
const api = HttpApi.make('SharedPrefixApi').add(
  HttpApiGroup.make('shared').add(
    HttpApiEndpoint.get('value', '/value', {
      success: Schema.Struct({
        value: Schema.String,
        requestPath: Schema.String,
        middlewarePath: Schema.String,
        method: Schema.String,
        binding: Schema.String,
      }),
    }),
  ),
);
const routes = HttpApiBuilder.group(api, 'shared', handlers =>
  handlers.handle('value', () => Effect.sync(() => {
    const context = useEffectContext();
    return {
      value: 'shared-runtime',
      requestPath: new URL(context.request.url).pathname,
      middlewarePath: context.path,
      method: context.method,
      binding: String(context.env.binding),
    };
  })),
);
const lifecycle = Layer.effectDiscard(
  Effect.acquireRelease(
    Effect.sync(() => { globalThis[marker].initialized += 1; }),
    () => Effect.sync(() => { globalThis[marker].disposed += 1; }),
  ),
);

const runtime = defineEffectBff({
  api,
  layer: Layer.merge(
    HttpApiBuilder.layer(api).pipe(Layer.provide(routes)),
    lifecycle,
  ),
});
export const { api: effectApi, layer: effectLayer } = runtime;
export { effectApi as api, effectLayer as layer };
`;

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          delete testGlobal[lifecycleMarker];
        }),
      );
      testGlobal[lifecycleMarker] = lifecycle;
      yield* Effect.promise(() =>
        fs.promises.symlink(
          path.resolve(__dirname, '../node_modules'),
          path.join(appDirectory, 'node_modules'),
          'dir',
        ),
      );
      yield* fileSystem.makeDirectory(path.dirname(entryFile), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(entryFile, entrySource);
      yield* stubNodeEnv('production');
      const api = {
        getServerContext: () => ({
          appDirectory,
          apiDirectory: path.dirname(entryFile),
          bffRuntimeFramework: 'effect',
          middlewares,
          serverBase,
        }),
        getServerConfig: () => ({
          bff: { effect: { entry: entryFile } },
        }),
      } as unknown as ServerPluginAPI;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const adapter = yield* Effect.acquireRelease(
            Effect.sync(() => createServerHarness(api)),
            server => Effect.promise(server.dispose),
          );
          const invoke = (middleware: Middleware, prefix: string) =>
            Effect.gen(function* () {
              const response = yield* Effect.promise(() =>
                middleware.handler(
                  {
                    env: { binding: 'edge-compatible' },
                    req: {
                      method: 'GET',
                      path: `${prefix}/value`,
                      raw: new Request(`https://example.com${prefix}/value`),
                    },
                  },
                  () => Promise.resolve(),
                ),
              );
              ok(response instanceof Response);
              return yield* Effect.promise(() => response.json());
            });

          yield* Effect.promise(() =>
            adapter.prepare({ prefix: ['/api', '/api/internal'] }),
          );
          expect(yield* invoke(middlewares[0]!, '/api/internal')).toEqual({
            value: 'shared-runtime',
            requestPath: '/value',
            middlewarePath: '/api/internal/value',
            method: 'GET',
            binding: 'edge-compatible',
          });
          expect(yield* invoke(middlewares[1]!, '/api')).toEqual({
            value: 'shared-runtime',
            requestPath: '/value',
            middlewarePath: '/api/value',
            method: 'GET',
            binding: 'edge-compatible',
          });
          expect(lifecycle).toEqual({ initialized: 1, disposed: 0 });

          yield* Effect.promise(() => disposeServerRuntime(serverBase));
          expect(lifecycle).toEqual({ initialized: 1, disposed: 1 });
          yield* Effect.promise(() => disposeServerRuntime(serverBase));
        }),
      );
      expect(lifecycle).toEqual({ initialized: 1, disposed: 1 });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('validates an external built producer and mounted batches using its version after source removal', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-effect-server-policy-',
      });
      const producerDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-effect-producer-',
      });
      const entryFile = path.join(
        producerDirectory,
        'dist',
        'api',
        'effect.mjs',
      );
      const entrySource = `
import {
  defineEffectBff,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  Layer,
  Schema,
} from '@modern-js/bff-effect/effect';

const api = HttpApi.make('MountedPolicyApi').add(
  HttpApiGroup.make('mounted').add(
    HttpApiEndpoint.get('value', '/value', { success: Schema.String }),
  ),
);
const routes = HttpApiBuilder.group(api, 'mounted', handlers =>
  handlers.handle('value', () => Effect.succeed('mounted-policy')),
);
const runtime = defineEffectBff({
  api,
  layer: HttpApiBuilder.layer(api).pipe(Layer.provide(routes)),
});
export const { api: effectApi, layer: effectLayer } = runtime;
export { effectApi as api, effectLayer as layer };
`;

      yield* Effect.promise(() =>
        fs.promises.symlink(
          path.resolve(__dirname, '../node_modules'),
          path.join(producerDirectory, 'node_modules'),
          'dir',
        ),
      );
      yield* fileSystem.makeDirectory(path.dirname(entryFile), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(entryFile, entrySource);
      yield* fileSystem.writeFileString(
        path.join(appDirectory, 'package.json'),
        yield* encodeJson({ name: 'consumer', version: '99.0.0' }),
      );
      yield* fileSystem.writeFileString(
        path.join(producerDirectory, 'package.json'),
        yield* encodeJson({ name: 'producer', version: '7.2.0' }),
      );
      yield* stubNodeEnv('production');

      const createApi = (
        middlewares: Middleware[],
        crossProjectPolicy: Record<string, unknown> = { enabled: true },
      ) =>
        ({
          getServerContext: () => ({
            appDirectory,
            apiDirectory: path.join(appDirectory, 'api'),
            distDirectory: path.join(appDirectory, 'dist'),
            bffRuntimeFramework: 'effect',
            middlewares,
          }),
          getServerConfig: () => ({
            bff: {
              effect: { entry: entryFile },
              requestId: 'crm.producer',
              isCrossProjectServer: true,
              crossProjectPolicy,
            },
          }),
        }) as unknown as ServerPluginAPI;
      const createHeaders = (routePath: string) =>
        Effect.gen(function* () {
          const operationId = 'crm.producer:value';
          return {
            'x-modernjs-bff-envelope': yield* encodeJson({
              requestId: 'crm.producer',
            }),
            'x-operation-id': operationId,
            'x-modernjs-bff-operation-context': yield* encodeJson({
              requestId: 'crm.producer',
              operationId,
              method: 'GET',
              routePath,
              schemaHash: createEffectEndpointContractHash(
                {
                  apiId: 'MountedPolicyApi',
                  groupName: 'mounted',
                  endpointName: 'value',
                  method: 'GET',
                  routePath,
                },
                'crm.producer',
              ),
              operationVersion: 7,
            }),
          };
        });
      const invoke = (
        middleware: Middleware,
        request: Request,
        requestPath: string,
      ) =>
        middleware.handler(
          {
            env: {},
            req: {
              method: request.method,
              path: requestPath,
              raw: request,
            },
          },
          () => Promise.resolve(),
        ) as Promise<Response>;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const defaultMiddlewares: Middleware[] = [];
          const defaultAdapter = yield* Effect.acquireRelease(
            Effect.sync(() =>
              createServerHarness(createApi(defaultMiddlewares)),
            ),
            adapter => Effect.promise(adapter.dispose),
          );
          yield* Effect.promise(() => defaultAdapter.prepare({ prefix: [] }));
          const defaultHeaders = yield* createHeaders('/api/value');
          const defaultResponse = yield* Effect.promise(() =>
            invoke(
              defaultMiddlewares[0]!,
              new Request('https://example.com/api/value', {
                headers: defaultHeaders,
              }),
              '/api/value',
            ),
          );
          expect(defaultResponse.status).toBe(200);
          yield* Effect.promise(() =>
            expect(defaultResponse.json()).resolves.toBe('mounted-policy'),
          );
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const nestedMiddlewares: Middleware[] = [];
          const nestedAdapter = yield* Effect.acquireRelease(
            Effect.sync(() =>
              createServerHarness(createApi(nestedMiddlewares)),
            ),
            adapter => Effect.promise(adapter.dispose),
          );
          yield* Effect.promise(() =>
            nestedAdapter.prepare({
              prefix: ['/api', '/api/internal'],
            }),
          );
          const routePath = '/api/internal/value';
          const body = yield* encodeJson({
            protocolVersion: 2,
            batchId: 'mounted-policy-batch',
            sentAt: yield* Clock.currentTimeMillis,
            items: [
              {
                id: 'mounted-item',
                path: routePath,
                method: 'GET',
                headers: yield* createHeaders(routePath),
              },
            ],
          });
          const batchResponse = yield* Effect.promise(() =>
            invoke(
              nestedMiddlewares[0]!,
              new Request('https://example.com/api/internal/_data/batch', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body,
              }),
              '/api/internal/_data/batch',
            ),
          );
          expect(batchResponse.status).toBe(200);
          yield* Effect.promise(() =>
            expect(batchResponse.json()).resolves.toMatchObject({
              items: [{ id: 'mounted-item', status: 200 }],
            }),
          );
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const wildcardMiddlewares: Middleware[] = [];
          const wildcardAdapter = yield* Effect.acquireRelease(
            Effect.sync(() =>
              createServerHarness(
                createApi(wildcardMiddlewares, {
                  enabled: true,
                  allowUnknownOperations: true,
                }),
              ),
            ),
            adapter => Effect.promise(adapter.dispose),
          );
          yield* Effect.promise(() =>
            wildcardAdapter.prepare({
              prefix: '/api',
              enableHandleWeb: true,
            }),
          );
          let nextCalls = 0;
          const wildcardResult = yield* Effect.promise(() =>
            wildcardMiddlewares[0]!.handler(
              {
                env: {},
                req: {
                  method: 'GET',
                  path: '/page',
                  raw: new Request('https://example.com/page'),
                },
              },
              async () => {
                nextCalls += 1;
              },
            ),
          );
          expect(wildcardResult).toBeUndefined();
          expect(nextCalls).toBe(1);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('applies source.globalVars when it loads a source entry in development', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-effect-server-global-vars-',
      });
      const entryFile = path.join(appDirectory, 'api', 'index.ts');
      const entrySource = `
import {
  defineEffectBff,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  Layer,
  Schema,
} from '@modern-js/bff-effect/effect';

declare const ULTRAMODERN_BUILD_MARKER: string;

const api = HttpApi.make('DevGlobalVarsApi').add(
  HttpApiGroup.make('build').add(
    HttpApiEndpoint.get('marker', '/marker', { success: Schema.String }),
  ),
);
const routes = HttpApiBuilder.group(api, 'build', handlers =>
  handlers.handle('marker', () => Effect.succeed(ULTRAMODERN_BUILD_MARKER)),
);
const runtime = defineEffectBff({
  api,
  layer: HttpApiBuilder.layer(api).pipe(Layer.provide(routes)),
});
export const { api: effectApi, layer: effectLayer } = runtime;
export { effectApi as api, effectLayer as layer };
`;
      const middlewares: Middleware[] = [];
      const serverBase = {};

      yield* fileSystem.makeDirectory(
        path.join(appDirectory, 'node_modules/@modern-js'),
        {
          recursive: true,
        },
      );
      yield* Effect.promise(() =>
        fs.promises.symlink(
          path.resolve(__dirname, '../node_modules/@modern-js/bff-effect'),
          path.join(appDirectory, 'node_modules/@modern-js/bff-effect'),
          'dir',
        ),
      );
      yield* fileSystem.makeDirectory(path.dirname(entryFile), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(entryFile, entrySource);
      yield* stubNodeEnv('development');
      const api = {
        getServerContext: () => ({
          appDirectory,
          apiDirectory: path.dirname(entryFile),
          bffRuntimeFramework: 'effect',
          middlewares,
          serverBase,
        }),
        getServerConfig: () => ({
          bff: { effect: { entry: entryFile } },
          source: {
            globalVars: { ULTRAMODERN_BUILD_MARKER: 'dev-build-marker' },
          },
        }),
      } as unknown as ServerPluginAPI;
      const adapter = yield* Effect.acquireRelease(
        Effect.sync(() => createServerHarness(api)),
        server => Effect.promise(server.dispose),
      );
      yield* Effect.promise(() => adapter.prepare({ prefix: '/api' }));

      const response = (yield* Effect.promise(() =>
        middlewares[0]!.handler(
          {
            env: {},
            req: {
              method: 'GET',
              path: '/api/marker',
              raw: new Request('https://example.com/api/marker'),
            },
          },
          () => Promise.resolve(),
        ),
      )) as Response;
      expect(response.status).toBe(200);
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toBe('dev-build-marker'),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('propagates terminal runtime disposal failures through the server lifecycle', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-effect-server-dispose-',
      });
      const entryFile = path.join(appDirectory, 'api', 'effect.mjs');
      const entrySource = `
import {
  defineEffectBff,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  Layer,
  Schema,
} from '@modern-js/bff-effect/effect';

const api = HttpApi.make('FailingDisposeApi').add(
  HttpApiGroup.make('lifecycle').add(
    HttpApiEndpoint.get('value', '/value', { success: Schema.String }),
  ),
);
const routes = HttpApiBuilder.group(api, 'lifecycle', handlers =>
  handlers.handle('value', () => Effect.succeed('active')),
);
const failingLifecycle = Layer.effectDiscard(
  Effect.acquireRelease(
    Effect.sync(() => undefined),
    () => Effect.fail(new Error('effect runtime dispose failed')),
  ),
);
const runtime = defineEffectBff({
  api,
  layer: Layer.merge(
    HttpApiBuilder.layer(api).pipe(Layer.provide(routes)),
    failingLifecycle,
  ),
});
export const { api: effectApi, layer: effectLayer } = runtime;
export { effectApi as api, effectLayer as layer };
`;
      const middlewares: Middleware[] = [];
      const serverBase = {};

      yield* Effect.promise(() =>
        fs.promises.symlink(
          path.resolve(__dirname, '../node_modules'),
          path.join(appDirectory, 'node_modules'),
          'dir',
        ),
      );
      yield* fileSystem.makeDirectory(path.dirname(entryFile), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(entryFile, entrySource);
      yield* stubNodeEnv('production');
      const api = {
        getServerContext: () => ({
          appDirectory,
          apiDirectory: path.dirname(entryFile),
          bffRuntimeFramework: 'effect',
          middlewares,
          serverBase,
        }),
        getServerConfig: () => ({
          bff: { effect: { entry: entryFile } },
        }),
      } as unknown as ServerPluginAPI;
      const adapter = createServerHarness(api);
      yield* Effect.promise(() => adapter.prepare({ prefix: '/api' }));

      const response = (yield* Effect.promise(() =>
        middlewares[0]!.handler(
          {
            env: {},
            req: {
              method: 'GET',
              path: '/api/value',
              raw: new Request('https://example.com/api/value'),
            },
          },
          () => Promise.resolve(),
        ),
      )) as Response;
      expect(response.status).toBe(200);

      const disposal = disposeServerRuntime(serverBase);
      yield* Effect.promise(() =>
        expect(disposal).rejects.toBeInstanceOf(AggregateError),
      );
      yield* Effect.promise(() =>
        expect(disposal).rejects.toMatchObject({
          errors: [expect.anything()],
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('retires a concurrently loading runtime before publishing middleware', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-effect-server-retire-',
      });
      const gateMarker = Symbol.for(
        `modernjs.effect-server.retire.${path.basename(appDirectory)}`,
      );
      const {
        promise: loadGate,
        resolve: releaseLoad,
      }: { promise: Promise<void>; resolve: () => void } =
        Promise.withResolvers<void>();
      const {
        promise: started,
        resolve: reportStarted,
      }: { promise: Promise<void>; resolve: () => void } =
        Promise.withResolvers<void>();
      const testGlobal = globalThis as typeof globalThis & {
        [gateMarker]?: {
          loadGate: Promise<void>;
          reportStarted: () => void;
        };
      };
      const entryFile = path.join(appDirectory, 'api', 'effect.mjs');
      const entrySource = `
import {
  defineEffectBff,
  Effect,
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  Layer,
  Schema,
} from '@modern-js/bff-effect/effect';

const gate = globalThis[Symbol.for(${yield* encodeJson(gateMarker.description)})];
gate.reportStarted();
await gate.loadGate;
const api = HttpApi.make('RetiredLoadApi').add(
  HttpApiGroup.make('retired').add(
    HttpApiEndpoint.get('value', '/value', { success: Schema.String }),
  ),
);
const routes = HttpApiBuilder.group(api, 'retired', handlers =>
  handlers.handle('value', () => Effect.succeed('must-not-publish')),
);
const runtime = defineEffectBff({
  api,
  layer: HttpApiBuilder.layer(api).pipe(Layer.provide(routes)),
});
export const { api: effectApi, layer: effectLayer } = runtime;
export { effectApi as api, effectLayer as layer };
`;
      const middlewares: Middleware[] = [];

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          releaseLoad();
          delete testGlobal[gateMarker];
        }),
      );
      testGlobal[gateMarker] = { loadGate, reportStarted };
      yield* Effect.promise(() =>
        fs.promises.symlink(
          path.resolve(__dirname, '../node_modules'),
          path.join(appDirectory, 'node_modules'),
          'dir',
        ),
      );
      yield* fileSystem.makeDirectory(path.dirname(entryFile), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(entryFile, entrySource);
      yield* stubNodeEnv('production');
      const adapter = createServerHarness({
        getServerContext: () => ({
          appDirectory,
          apiDirectory: path.dirname(entryFile),
          bffRuntimeFramework: 'effect',
          middlewares,
        }),
        getServerConfig: () => ({
          bff: { effect: { entry: entryFile } },
        }),
      } as unknown as ServerPluginAPI);

      const registering = adapter.prepare({ prefix: '/api' });
      yield* Effect.promise(() => started);
      yield* Effect.promise(() => adapter.dispose());
      releaseLoad();

      yield* Effect.promise(() =>
        expect(registering).rejects.toThrow(
          'Cannot initialize a retired Effect server.',
        ),
      );
      expect(middlewares).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
