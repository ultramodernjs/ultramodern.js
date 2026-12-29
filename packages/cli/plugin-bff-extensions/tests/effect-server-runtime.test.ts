import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEffectEndpointContractHash } from '@modern-js/bff-effect/effect';
import type { ServerPluginAPI } from '@modern-js/server-core';
import { disposeServerRuntime } from '@modern-js/server-runtime-extensions/runtime-lifecycle';
import { describe, expect, test } from '@rstest/core';

import effectServerPlugin from '../src/effect-server';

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
  test('shares one public Effect runtime across prefixes and disposes once', async () => {
    const appDirectory = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-effect-server-shared-'),
    );
    const lifecycleMarker = Symbol.for(
      `modernjs.effect-server.shared.${path.basename(appDirectory)}`,
    );
    const lifecycle = { initialized: 0, disposed: 0 };
    const testGlobal = globalThis as typeof globalThis & {
      [lifecycleMarker]?: typeof lifecycle;
    };
    const originalNodeEnv = process.env['NODE_ENV'];
    testGlobal[lifecycleMarker] = lifecycle;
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

const marker = Symbol.for(${JSON.stringify(lifecycleMarker.description)});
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

    try {
      await fs.promises.symlink(
        path.resolve(__dirname, '../node_modules'),
        path.join(appDirectory, 'node_modules'),
        'dir',
      );
      await fs.promises.mkdir(path.dirname(entryFile), { recursive: true });
      await fs.promises.writeFile(entryFile, entrySource);
      process.env['NODE_ENV'] = 'production';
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
      const invoke = async (middleware: Middleware, prefix: string) => {
        const response = (await middleware.handler(
          {
            env: { binding: 'edge-compatible' },
            req: {
              method: 'GET',
              path: `${prefix}/value`,
              raw: new Request(`https://example.com${prefix}/value`),
            },
          },
          () => Promise.resolve(),
        )) as Response;
        return response.json();
      };

      await adapter.prepare({ prefix: ['/api', '/api/internal'] });
      await expect(invoke(middlewares[0]!, '/api/internal')).resolves.toEqual({
        value: 'shared-runtime',
        requestPath: '/value',
        middlewarePath: '/api/internal/value',
        method: 'GET',
        binding: 'edge-compatible',
      });
      await expect(invoke(middlewares[1]!, '/api')).resolves.toEqual({
        value: 'shared-runtime',
        requestPath: '/value',
        middlewarePath: '/api/value',
        method: 'GET',
        binding: 'edge-compatible',
      });
      expect(lifecycle).toEqual({ initialized: 1, disposed: 0 });

      await disposeServerRuntime(serverBase);
      await disposeServerRuntime(serverBase);
      await adapter.dispose();
      expect(lifecycle).toEqual({ initialized: 1, disposed: 1 });
    } finally {
      process.env['NODE_ENV'] = originalNodeEnv;
      delete testGlobal[lifecycleMarker];
      await fs.promises.rm(appDirectory, { recursive: true, force: true });
    }
  });

  test('validates an external built producer and mounted batches using its version after source removal', async () => {
    const appDirectory = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-effect-server-policy-'),
    );
    const producerDirectory = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-effect-producer-'),
    );
    const originalNodeEnv = process.env['NODE_ENV'];
    const entryFile = path.join(producerDirectory, 'dist', 'api', 'effect.mjs');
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

    try {
      await fs.promises.symlink(
        path.resolve(__dirname, '../node_modules'),
        path.join(producerDirectory, 'node_modules'),
        'dir',
      );
      await fs.promises.mkdir(path.dirname(entryFile), { recursive: true });
      await fs.promises.writeFile(entryFile, entrySource);
      await fs.promises.writeFile(
        path.join(appDirectory, 'package.json'),
        JSON.stringify({ name: 'consumer', version: '99.0.0' }),
      );
      await fs.promises.writeFile(
        path.join(producerDirectory, 'package.json'),
        JSON.stringify({ name: 'producer', version: '7.2.0' }),
      );
      process.env['NODE_ENV'] = 'production';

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
      const createHeaders = (routePath: string) => {
        const operationId = 'crm.producer:value';
        return {
          'x-modernjs-bff-envelope': JSON.stringify({
            requestId: 'crm.producer',
          }),
          'x-operation-id': operationId,
          'x-modernjs-bff-operation-context': JSON.stringify({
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
      };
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

      const defaultMiddlewares: Middleware[] = [];
      const defaultAdapter = createServerHarness(createApi(defaultMiddlewares));
      await defaultAdapter.prepare({ prefix: [] });
      const defaultResponse = await invoke(
        defaultMiddlewares[0]!,
        new Request('https://example.com/api/value', {
          headers: createHeaders('/api/value'),
        }),
        '/api/value',
      );
      expect(defaultResponse.status).toBe(200);
      await expect(defaultResponse.json()).resolves.toBe('mounted-policy');
      await defaultAdapter.dispose();

      const nestedMiddlewares: Middleware[] = [];
      const nestedAdapter = createServerHarness(createApi(nestedMiddlewares));
      await nestedAdapter.prepare({
        prefix: ['/api', '/api/internal'],
      });
      const routePath = '/api/internal/value';
      const batchResponse = await invoke(
        nestedMiddlewares[0]!,
        new Request('https://example.com/api/internal/_data/batch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            protocolVersion: 2,
            batchId: 'mounted-policy-batch',
            sentAt: Date.now(),
            items: [
              {
                id: 'mounted-item',
                path: routePath,
                method: 'GET',
                headers: createHeaders(routePath),
              },
            ],
          }),
        }),
        '/api/internal/_data/batch',
      );
      expect(batchResponse.status).toBe(200);
      await expect(batchResponse.json()).resolves.toMatchObject({
        items: [{ id: 'mounted-item', status: 200 }],
      });
      await nestedAdapter.dispose();

      const wildcardMiddlewares: Middleware[] = [];
      const wildcardAdapter = createServerHarness(
        createApi(wildcardMiddlewares, {
          enabled: true,
          allowUnknownOperations: true,
        }),
      );
      await wildcardAdapter.prepare({
        prefix: '/api',
        enableHandleWeb: true,
      });
      let nextCalls = 0;
      const wildcardResult = await wildcardMiddlewares[0]!.handler(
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
      );
      expect(wildcardResult).toBeUndefined();
      expect(nextCalls).toBe(1);
      await wildcardAdapter.dispose();
    } finally {
      process.env['NODE_ENV'] = originalNodeEnv;
      await fs.promises.rm(appDirectory, { recursive: true, force: true });
      await fs.promises.rm(producerDirectory, { recursive: true, force: true });
    }
  });

  test('applies source.globalVars when it loads a source entry in development', async () => {
    const appDirectory = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-effect-server-global-vars-'),
    );
    const originalNodeEnv = process.env['NODE_ENV'];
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

    try {
      await fs.promises.mkdir(
        path.join(appDirectory, 'node_modules/@modern-js'),
        {
          recursive: true,
        },
      );
      await fs.promises.symlink(
        path.resolve(__dirname, '../node_modules/@modern-js/bff-effect'),
        path.join(appDirectory, 'node_modules/@modern-js/bff-effect'),
        'dir',
      );
      await fs.promises.mkdir(path.dirname(entryFile), { recursive: true });
      await fs.promises.writeFile(entryFile, entrySource);
      process.env['NODE_ENV'] = 'development';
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
      const adapter = createServerHarness(api);
      await adapter.prepare({ prefix: '/api' });

      const response = (await middlewares[0]!.handler(
        {
          env: {},
          req: {
            method: 'GET',
            path: '/api/marker',
            raw: new Request('https://example.com/api/marker'),
          },
        },
        () => Promise.resolve(),
      )) as Response;
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toBe('dev-build-marker');
      await adapter.dispose();
    } finally {
      process.env['NODE_ENV'] = originalNodeEnv;
      await fs.promises.rm(appDirectory, { recursive: true, force: true });
    }
  });

  test('propagates terminal runtime disposal failures through the server lifecycle', async () => {
    const appDirectory = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-effect-server-dispose-'),
    );
    const originalNodeEnv = process.env['NODE_ENV'];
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

    try {
      await fs.promises.symlink(
        path.resolve(__dirname, '../node_modules'),
        path.join(appDirectory, 'node_modules'),
        'dir',
      );
      await fs.promises.mkdir(path.dirname(entryFile), { recursive: true });
      await fs.promises.writeFile(entryFile, entrySource);
      process.env['NODE_ENV'] = 'production';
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
      await adapter.prepare({ prefix: '/api' });

      const response = (await middlewares[0]!.handler(
        {
          env: {},
          req: {
            method: 'GET',
            path: '/api/value',
            raw: new Request('https://example.com/api/value'),
          },
        },
        () => Promise.resolve(),
      )) as Response;
      expect(response.status).toBe(200);

      const disposal = disposeServerRuntime(serverBase);
      await expect(disposal).rejects.toBeInstanceOf(AggregateError);
      await expect(disposal).rejects.toMatchObject({
        errors: [expect.anything()],
      });
    } finally {
      process.env['NODE_ENV'] = originalNodeEnv;
      await fs.promises.rm(appDirectory, { recursive: true, force: true });
    }
  });

  test('retires a concurrently loading runtime before publishing middleware', async () => {
    const appDirectory = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'modern-effect-server-retire-'),
    );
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
    testGlobal[gateMarker] = { loadGate, reportStarted };
    const originalNodeEnv = process.env['NODE_ENV'];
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

const gate = globalThis[Symbol.for(${JSON.stringify(gateMarker.description)})];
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

    try {
      await fs.promises.symlink(
        path.resolve(__dirname, '../node_modules'),
        path.join(appDirectory, 'node_modules'),
        'dir',
      );
      await fs.promises.mkdir(path.dirname(entryFile), { recursive: true });
      await fs.promises.writeFile(entryFile, entrySource);
      process.env['NODE_ENV'] = 'production';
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
      await started;
      await adapter.dispose();
      releaseLoad();

      await expect(registering).rejects.toThrow(
        'Cannot initialize a retired Effect server.',
      );
      expect(middlewares).toEqual([]);
    } finally {
      releaseLoad();
      process.env['NODE_ENV'] = originalNodeEnv;
      delete testGlobal[gateMarker];
      await fs.promises.rm(appDirectory, { recursive: true, force: true });
    }
  });
});
