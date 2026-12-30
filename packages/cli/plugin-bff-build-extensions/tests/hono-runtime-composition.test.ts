import { Effect, Schema } from 'effect';
import 'reflect-metadata';
import os from 'node:os';
import path from 'node:path';
import type { AppTools } from '@modern-js/app-tools';
import type { APIHandlerInfo } from '@modern-js/bff-core';
import {
  type Plugin as BasePlugin,
  type CLIPluginAPI,
  createPluginManager,
} from '@modern-js/plugin';
import { createContext, initPluginAPI } from '@modern-js/plugin/cli';
import { server } from '@modern-js/plugin/server';
import nativeServer, {
  type BffServerPluginOptions,
} from '@modern-js/plugin-bff/server-plugin';
import {
  type APIServerStartInput,
  compatPlugin,
  Hono,
  handleSetupResult,
  type ServerConfig,
  type ServerMiddleware,
  type ServerPlugin,
} from '@modern-js/server-core';
import type { ServerNodeMiddleware } from '@modern-js/server-core/node';
import { buildOperationContractMap } from '@modern-js/server-runtime-extensions/bff-policy/node';
import { fs } from '@modern-js/utils';
import {
  assertParityResult,
  createAdapterParityScenarios,
  createParityApiHandlerInfos,
  createParityBffConfig,
  type ParityHttpResponse,
} from '../../plugin-bff-extensions/tests/helpers/bff-policy-parity/parity';
import { bffPlugin } from '../src';

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

let appDirectory: string;
let options: BffServerPluginOptions;

beforeAll(async () => {
  appDirectory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'hono-runtime-composition-'),
  );
  const apiDirectory = path.join(appDirectory, 'api');
  await fs.ensureDir(apiDirectory);
  await fs.outputJSON(path.join(appDirectory, 'package.json'), {
    name: 'hono-composition-producer',
    version: '1.0.0',
    dependencies: { '@modern-js/plugin-bff-extensions': '3.8.3' },
  });
  const lowerPackage = path.resolve(__dirname, '../../plugin-bff-extensions');
  const installedLower = path.join(
    appDirectory,
    'node_modules/@modern-js/plugin-bff-extensions',
  );
  await fs.ensureDir(path.dirname(installedLower));
  await fs.symlink(
    lowerPackage,
    installedLower,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const manager = createPluginManager<CLIPluginAPI<AppTools>>();
  manager.addPlugins([bffPlugin()]);
  const plugins = manager.getPlugins();
  const config = {
    bff: { runtimeFramework: 'hono' },
    source: {},
    resolve: {},
    output: { distPath: { root: 'dist' } },
    server: {},
  };
  const context = await createContext<AppTools>({
    appContext: {
      appDirectory,
      apiDirectory,
      lambdaDirectory: path.join(apiDirectory, 'lambda'),
      sharedDirectory: path.join(appDirectory, 'shared'),
      distDirectory: appDirectory,
      moduleType: 'commonjs',
      plugins,
    } as never,
    config: config as never,
    normalizedConfig: config as never,
  });
  const api = initPluginAPI<AppTools>({ context, pluginManager: manager });
  for (const plugin of plugins) await plugin.setup?.(api);
  const registered = await api
    .getHooks()
    ._internalServerPlugins.call({ plugins: [] });
  const descriptors = registered.plugins.filter(
    item => item.name === '@modern-js/plugin-bff/server-plugin',
  );
  options = JSON.parse(JSON.stringify(descriptors[0]!.options));
});

afterAll(() =>
  Effect.gen(function* () {
    if (typeof appDirectory === 'string' && appDirectory.length > 0)
      yield* Effect.promise(() => fs.remove(appDirectory));
  }).pipe(Effect.runPromise),
);

async function createApp(
  handlerInfos: APIHandlerInfo[] | undefined,
  bff: ServerConfig['bff'],
  onError?: ServerConfig['onError'],
) {
  let getMiddlewares: () => ServerMiddleware[];
  const provider: ServerPlugin = {
    name: 'provide-test-handlers-after-native-discovery',
    setup(api) {
      getMiddlewares = () => api.getServerContext().middlewares;
      api.prepareApiServer(((
        input: APIServerStartInput,
        next: (input: APIServerStartInput) => Promise<ServerNodeMiddleware>,
      ) => {
        api.updateServerContext({
          ...api.getServerContext(),
          apiHandlerInfos: handlerInfos,
        });
        return next(input);
      }) as Parameters<typeof api.prepareApiServer>[0]);
    },
  };
  const { serverContext } = await server.run({
    plugins: [compatPlugin(), nativeServer(options), provider] as BasePlugin[],
    options: {
      appContext: {
        appDirectory,
        apiDirectory: path.join(appDirectory, 'api'),
        bffRuntimeFramework: 'hono',
      },
      pwd: appDirectory,
    },
    config: {
      html: {},
      output: {},
      source: {},
      tools: {},
      server: {},
      bff,
      dev: {},
      security: {},
      onError,
    },
    handleSetupResult,
  });
  await serverContext.pluginAPI!.getHooks().onPrepare.call();
  const routes = getMiddlewares!().filter(item => item.name === 'hono-bff-api');
  const app = new Hono();
  for (const route of routes) {
    const handlers = Array.isArray(route.handler)
      ? route.handler
      : [route.handler];
    for (const handler of handlers) {
      app.on(route.method ?? 'all', route.path!, handler);
    }
  }
  return { app, routes };
}

async function toParityHttpResponse(
  response: Response,
): Promise<ParityHttpResponse> {
  const type = response.headers.get('content-type') || '';
  const text = await response.text();
  let body: unknown;
  if (type.includes('json')) {
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  }
  return { status: response.status, type, body, text };
}

describe('Hono parity through CLI options and the native server plugin', () => {
  for (const scenario of createAdapterParityScenarios()) {
    test(scenario.name, async () => {
      const bff = createParityBffConfig();
      const { app } = await createApp(
        createParityApiHandlerInfos(),
        scenario.policy ? bff : {},
      );
      const { method, path: requestPath, headers, body } = scenario.request;
      const response = await app.request(requestPath, {
        method: method.toUpperCase(),
        ...(headers !== undefined ? { headers } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      assertParityResult(scenario, await toParityHttpResponse(response));
    });
  }

  test('accepts policy-enabled startup before handlers are discovered', () =>
    Effect.gen(function* () {
      const { routes } = yield* Effect.promise(() =>
        createApp(undefined, {
          crossProjectPolicy: { enabled: true },
          isCrossProjectServer: true,
        }),
      );
      expect(routes).toEqual([]);
    }).pipe(Effect.runPromise));

  test('returns safe failure when Retry-After value is invalid', () =>
    Effect.gen(function* () {
      const maintenanceError = Object.assign(new Error('maintenance detail'), {
        status: 503,
        retryAfter: '120\r\nX-Injected: 1',
      });
      const { app, routes } = yield* Effect.promise(() =>
        createApp(
          [
            {
              routePath: '/api/maintenance',
              httpMethod: 'GET',
              handler: async () => {
                throw maintenanceError;
              },
            },
          ] as APIHandlerInfo[],
          {},
          () => {},
        ),
      );
      expect(routes).toHaveLength(1);
      const response = yield* Effect.promise(() =>
        Promise.resolve(app.request('/api/maintenance')),
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBeNull();
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          success: false,
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Service Unavailable',
            status: 503,
          },
        }),
      );
    }).pipe(Effect.runPromise));

  test('binds cross-project policy to the Hono route that actually matched', () =>
    Effect.gen(function* () {
      const requestId = 'crm.producer-a';
      const infos = [
        {
          handler: () => ({ id: 'foo' }),
          routePath: '/api/foo',
          httpMethod: 'GET',
        },
        {
          handler: () => ({ id: 'bar' }),
          routePath: '/api/bar',
          httpMethod: 'POST',
        },
      ] as APIHandlerInfo[];
      const forgedContract = buildOperationContractMap({
        handlers: infos,
        requestId,
      })['POST:/api/bar']!;
      const headers = {
        'x-modernjs-bff-envelope': yield* encodeJson({ requestId }),
        'x-operation-id': forgedContract.operationId,
        'x-modernjs-bff-operation-context': yield* encodeJson({
          requestId,
          operationId: forgedContract.operationId,
          method: forgedContract.method,
          routePath: forgedContract.routePath,
          schemaHash: forgedContract.schemaHash,
          operationVersion: forgedContract.operationVersion,
        }),
      };
      const { app, routes } = yield* Effect.promise(() =>
        createApp(infos, {
          requestId,
          crossProjectPolicy: { enabled: true },
        }),
      );
      expect(routes.find(route => route.path === '/api/foo')).toBeDefined();
      const response = yield* Effect.promise(() =>
        Promise.resolve(app.request('/api/foo', { headers })),
      );
      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBe(403);
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          reason: 'operation_context_mismatch',
        }),
      );
    }).pipe(Effect.runPromise));
});
