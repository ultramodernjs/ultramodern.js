import { glob } from 'node:fs/promises';
import net from 'node:net';
import type {
  CreateBuilderOptions as _CreateBuilderOptions,
  BuilderConfig,
} from '@modern-js/builder';
import { getPort, upath } from '@modern-js/utils';
import fs from '@modern-js/utils/fs-extra';
import {
  type ConsoleType,
  logger,
  mergeRsbuildConfig,
  type RsbuildPlugin,
} from '@rsbuild/core';
import assert from 'assert';
import createServer from 'connect';
import { URL } from 'url';
import serveStaticMiddle from './static.js';

logger.level = 'error';

type CreateBuilderOptions = Omit<
  _CreateBuilderOptions,
  'bundlerType' | 'config'
>;

export interface GlobContentJSONOptions {
  maxSize?: number;
  exclude?: string[];
}

export interface StaticServerOptions {
  hostname?: string;
  port?: number;
}

function isPortAvailable(port: number) {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const server = net.createServer();
  server.once('error', () => resolve(false));
  try {
    server.listen(port, () => {
      server.close(error => resolve(error === undefined));
    });
  } catch {
    resolve(false);
  }
  return promise;
}

const reservedPorts = new Set<number>();

/**
 * Get a random port
 * Available port ranges: 1024 ～ 65535
 * `10080` is not available on macOS CI, `> 50000` get 'permission denied' on Windows.
 * so we use `15000` ~ `45000`.
 */
export async function getRandomPort(
  defaultPort = Math.ceil(Math.random() * 30000) + 15000,
) {
  let port = defaultPort;
  while (true) {
    if (!reservedPorts.has(port) && (await isPortAvailable(port))) {
      reservedPorts.add(port);
      return port;
    }
    port++;
  }
}

export async function runStaticServer(
  root: string,
  options?: StaticServerOptions,
) {
  const server = createServer();

  server.use(serveStaticMiddle(root));

  const port = await getPort(options?.port || (await getRandomPort()));
  const hostname = options?.hostname ?? '127.0.0.1';
  const listener = server.listen(port, hostname);

  return { port, hostname, close: () => listener.close() };
}

export const globContentJSON = async (
  dir: string,
  options?: GlobContentJSONOptions,
) => {
  let totalSize = 0;
  const maxSize = 1024 * (options?.maxSize ?? 4096);
  const ret: Record<string, string> = {};
  for await (const entry of glob('**/*', {
    cwd: dir,
    exclude: options?.exclude,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) {
      continue;
    }
    const file = upath.join(entry.parentPath, entry.name);
    const { size } = await fs.stat(file);
    totalSize += size;
    if (maxSize !== 0 && totalSize > maxSize) {
      throw new Error('too large');
    }
    ret[file] = await fs.readFile(file, 'utf-8');
  }
  return ret;
};

export const getHrefByEntryName = (entryName: string, port: number) => {
  const baseUrl = new URL(`http://localhost:${port}`);
  const htmlRoot = new URL('html/', baseUrl);
  const homeUrl = new URL(`${entryName}/index.html`, htmlRoot);

  return homeUrl.href;
};

const noop = () => {};

export const createBuilder = async (
  builderOptions: CreateBuilderOptions,
  builderConfig: BuilderConfig = {},
) => {
  const { createBuilder } = await import('@modern-js/builder');

  const builder = await createBuilder({
    ...builderOptions,
    bundlerType: 'rspack',
    config: builderConfig,
  });

  return builder;
};

const updateConfigForTest = (
  config: BuilderConfig,
  entry?: Record<string, string>,
) => {
  config.dev = { ...config.dev, progressBar: config.dev?.progressBar ?? false };
  config.source ??= {};
  if (entry === undefined) {
    delete config.source.entry;
  } else {
    config.source.entry = entry;
  }

  config.performance ??= {};
  config.performance.buildCache ??= false;
  config.performance.printFileSize = false;

  // disable ts checker to make the tests faster
  if (config.output?.disableTsChecker !== false) {
    config.output = {
      ...(config.output || {}),
      disableTsChecker: true,
    };
  }

  // disable polyfill to make the tests faster
  if (config.output?.polyfill === undefined) {
    config.output = {
      ...(config.output || {}),
      polyfill: 'off',
    };
  }
};

export async function dev({
  builderConfig = {},
  entry,
  ...options
}: CreateBuilderOptions & {
  entry: Record<string, string>;
  builderConfig?: BuilderConfig;
}) {
  process.env['NODE_ENV'] = 'development';

  updateConfigForTest(builderConfig, entry);

  const builder = await createBuilder(options, builderConfig);
  builder.addPlugins([
    {
      name: 'builder-test-dev-server',
      setup(api) {
        api.modifyRsbuildConfig(config =>
          mergeRsbuildConfig(config, {
            server: {
              middlewareMode: false,
            },
          }),
        );
      },
    },
  ]);
  return builder.startDevServer();
}

export async function build({
  plugins,
  runServer = false,
  builderConfig = {},
  entry,
  ...options
}: CreateBuilderOptions & {
  entry?: Record<string, string>;
  plugins?: RsbuildPlugin[];
  runServer?: boolean;
  builderConfig?: BuilderConfig;
}) {
  process.env['NODE_ENV'] = 'production';

  updateConfigForTest(builderConfig, entry);

  const builder = await createBuilder(options, builderConfig);

  if (plugins !== undefined) {
    builder.addPlugins(plugins);
  }

  await builder.build();

  const { distPath } = builder.context;

  const { port, close } = runServer
    ? await runStaticServer(distPath, {})
    : { port: 0, close: noop };

  const clean = async () => await fs.remove(distPath);

  const unwrapOutputJSON = (ignoreMap = true, maxSize = 4096) =>
    globContentJSON(distPath, {
      maxSize,
      exclude: ignoreMap ? ['**/*.map'] : [],
    });

  const getIndexFile = async () => {
    const files = await unwrapOutputJSON();
    const index = Object.entries(files).find(
      ([file]) => file.includes('index') && file.endsWith('.js'),
    );
    assert(index !== undefined, 'Expected emitted index JavaScript');
    const [, content] = index;

    return {
      content,
      size: content.length / 1024,
    };
  };

  return {
    distPath,
    port,
    clean,
    close,
    unwrapOutputJSON,
    getIndexFile,
    instance: builder,
  };
}

export const proxyConsole = (
  types: ConsoleType | ConsoleType[] = ['log', 'warn', 'info', 'error'],
  _keepAnsi = false,
) => {
  const logs: string[] = [];
  const restores: Array<() => void> = [];

  for (const type of Array.isArray(types) ? types : [types]) {
    const method = console[type];

    restores.push(() => {
      console[type] = method;
    });

    console[type] = log => {
      logs.push(log);
    };
  }

  return {
    logs,
    restore: () => {
      for (const restore of restores) {
        restore();
      }
    },
  };
};
