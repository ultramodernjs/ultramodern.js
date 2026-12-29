import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import type { AppTools } from '@modern-js/app-tools';
import {
  type Plugin as BasePlugin,
  type CLIPluginAPI,
  createPluginManager,
} from '@modern-js/plugin';
import { createContext, initPluginAPI } from '@modern-js/plugin/cli';
import { server } from '@modern-js/plugin/server';
import {
  type APIServerStartInput,
  compatPlugin,
  handleSetupResult,
  type ServerPlugin,
} from '@modern-js/server-core';
import type { ServerNodeMiddleware } from '@modern-js/server-core/node';
import { fs } from '@modern-js/utils';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Path from 'effect/Path';
import * as Schema from 'effect/Schema';
import { bffPlugin as nativeBffPlugin } from '../../plugin-bff/src/cli';
import effectServerPlugin from '../../plugin-bff-extensions/src/effect-server';
import { bffPlugin } from '../src';

rstest.mock('@modern-js/plugin-bff', () => ({
  bffPlugin: nativeBffPlugin,
  default: nativeBffPlugin,
}));

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const configuredServerOptions = (appDirectory: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const manager = createPluginManager<CLIPluginAPI<AppTools>>();
    manager.addPlugins([bffPlugin()]);
    const plugins = manager.getPlugins();
    const config = { bff: {}, source: {}, output: {}, server: {} };
    const context = yield* Effect.promise(() =>
      createContext<AppTools>({
        appContext: {
          appDirectory,
          apiDirectory: path.join(appDirectory, 'api'),
          lambdaDirectory: path.join(appDirectory, 'api/lambda'),
          plugins,
        } as never,
        config: config as never,
        normalizedConfig: config as never,
      }),
    );
    const api = initPluginAPI<AppTools>({ context, pluginManager: manager });
    for (const item of plugins) {
      const pending = item.setup?.(api);
      if (pending !== undefined) yield* Effect.promise(() => pending);
    }
    const configured = yield* Effect.promise(() =>
      api.getHooks()._internalServerPlugins.call({ plugins: [] }),
    );
    return configured.plugins[0]!;
  });

test('CLI-composed Effect server registers every configured prefix after serializing its options', () =>
  Effect.gen(function* () {
    let effectPaths: string[] = [];
    let apiHandlerInfos: unknown;
    const observer: ServerPlugin = {
      name: 'observe-effect-prefixes',
      setup(api) {
        api.prepareApiServer((async (
          input: APIServerStartInput,
          next: (input: APIServerStartInput) => Promise<ServerNodeMiddleware>,
        ) => {
          apiHandlerInfos = api.getServerContext()['apiHandlerInfos'];
          return next(input);
        }) as never);
        api.onPrepare(() => {
          effectPaths = api
            .getServerContext()
            .middlewares.filter(
              middleware => middleware.name === 'effect-api-handler',
            )
            .map(middleware =>
              'path' in middleware && typeof middleware.path === 'string'
                ? middleware.path
                : '',
            );
        });
      },
    };
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'bff-server-app-',
    });
    yield* fileSystem.writeFileString(
      path.join(appDirectory, 'package.json'),
      yield* encodeJson({
        private: true,
        dependencies: { '@modern-js/plugin-bff-extensions': '3.8.3' },
      }),
    );
    yield* Effect.promise(() =>
      fs.ensureSymlink(
        path.resolve(__dirname, '../../plugin-bff-extensions'),
        path.join(
          appDirectory,
          'node_modules/@modern-js/plugin-bff-extensions',
        ),
        'dir',
      ),
    );
    const descriptor = yield* configuredServerOptions(appDirectory);
    expect(descriptor.name).toBe(
      '@modern-js/plugin-bff-extensions/effect-server',
    );
    const { serverContext } = yield* Effect.promise(() =>
      server.run({
        plugins: [
          compatPlugin(),
          effectServerPlugin(),
          observer,
        ] as BasePlugin[],
        options: {
          appContext: {
            appDirectory,
            apiDirectory: path.resolve(appDirectory, 'missing-api'),
            bffRuntimeFramework: 'effect',
          },
          pwd: process.cwd(),
        },
        config: { bff: { prefix: ['/api', '/rpc'] } },
        handleSetupResult,
      }),
    );
    const hooks = serverContext.pluginAPI!.getHooks();
    expect(apiHandlerInfos).toBeUndefined();
    yield* Effect.promise(() => hooks.onPrepare.call());
    expect(effectPaths).toEqual(['/api/*', '/rpc/*']);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
