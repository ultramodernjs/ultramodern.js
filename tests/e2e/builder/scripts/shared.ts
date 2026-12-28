import net from 'node:net';
import type {
  CreateBuilderOptions as _CreateBuilderOptions,
  BuilderConfig,
  BuilderInstance,
} from '@modern-js/builder';
import { getPort, glob, upath } from '@modern-js/utils';
import fs from '@modern-js/utils/fs-extra';
import {
  type ConsoleType,
  logger,
  mergeRsbuildConfig,
  type RsbuildPlugin,
} from '@rsbuild/core';
import assert from 'assert';
import createServer from 'connect';
import serveStatic from 'serve-static';
import { URL } from 'url';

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

// Avoid macOS's blocked ports and Windows's dynamic port range.
function randomStartPort() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return 15000 + (new DataView(bytes.buffer).getUint32(0) % 30001);
}

export function getRandomPort(
  defaultPort = randomStartPort(),
): Promise<number> {
  let port = defaultPort;
  while (reservedPorts.has(port)) {
    port++;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.reject(new Error('No available test port'));
  }
  // Reserve before probing so concurrent callers never select the same port.
  reservedPorts.add(port);
  return isPortAvailable(port).then(available => {
    if (available) {
      return port;
    }
    reservedPorts.delete(port);
    return getRandomPort(port + 1);
  });
}

export function runStaticServer(root: string, options?: StaticServerOptions) {
  const hostname = options?.hostname ?? '127.0.0.1';
  const preferred = options?.port;
  const availablePort =
    preferred === undefined || preferred === 0
      ? getRandomPort().then(value => getPort(value))
      : getPort(preferred);
  return availablePort.then(port => {
    const server = createServer();
    server.use(serveStatic(root));
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const listener = server.listen(port, hostname, () => {
      listener.off('error', reject);
      resolve();
    });
    listener.once('error', reject);
    return promise.then(() => ({
      port,
      hostname,
      close: () => listener.close(),
    }));
  });
}

export const globContentJSON = (
  dir: string,
  options?: GlobContentJSONOptions,
) =>
  glob('**/*', {
    cwd: dir,
    ignore: options?.exclude ?? [],
    nodir: true,
    stat: true,
    withFileTypes: true,
  }).then(entries => {
    const maxSize = 1024 * (options?.maxSize ?? 4096);
    let totalSize = 0;
    const files: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      assert(entry.size !== undefined, 'Expected emitted file size');
      totalSize += entry.size;
      if (maxSize !== 0 && totalSize > maxSize) {
        throw new Error('too large');
      }
      files.push(upath.join(dir, entry.relative()));
    }
    const contents: Record<string, string> = {};
    return files
      .reduce(
        (pending, file) =>
          pending
            .then(() => fs.readFile(file, 'utf-8'))
            .then(text => {
              contents[file] = text;
            }),
        Promise.resolve(),
      )
      .then(() => contents);
  });

export const getHrefByEntryName = (entryName: string, port: number) => {
  const baseUrl = new URL(`http://localhost:${port}`);
  const htmlRoot = new URL('html/', baseUrl);
  const homeUrl = new URL(`${entryName}/index.html`, htmlRoot);

  return homeUrl.href;
};

const noop = () => {};

export const createBuilder = (
  builderOptions: CreateBuilderOptions,
  builderConfig: BuilderConfig = {},
) =>
  import('@modern-js/builder').then(({ createBuilder }) =>
    createBuilder({
      ...builderOptions,
      bundlerType: 'rspack',
      config: builderConfig,
    }),
  );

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

export function dev({
  builderConfig = {},
  entry,
  ...options
}: CreateBuilderOptions & {
  entry: Record<string, string>;
  builderConfig?: BuilderConfig;
}) {
  process.env['NODE_ENV'] = 'development';

  updateConfigForTest(builderConfig, entry);

  return createBuilder(options, builderConfig).then(builder => {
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
  });
}

export function build({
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

  return createBuilder(options, builderConfig).then(builder => {
    if (plugins !== undefined) {
      builder.addPlugins(plugins);
    }
    return builder.build().then(() => buildOutput(builder, runServer));
  });
}

function buildOutput(builder: BuilderInstance, runServer: boolean) {
  const { distPath } = builder.context;
  const clean = () => fs.remove(distPath);

  const unwrapOutputJSON = (ignoreMap = true, maxSize = 4096) =>
    globContentJSON(distPath, {
      maxSize,
      exclude: ignoreMap ? ['**/*.map'] : [],
    });

  const getIndexFile = () =>
    unwrapOutputJSON().then(files => {
      const index = Object.entries(files).find(
        ([file]) => file.includes('index') && file.endsWith('.js'),
      );
      assert(index !== undefined, 'Expected emitted index JavaScript');
      const [, content] = index;

      return {
        content,
        size: content.length / 1024,
      };
    });

  const output = {
    distPath,
    clean,
    unwrapOutputJSON,
    getIndexFile,
    instance: builder,
  };
  return runServer
    ? runStaticServer(distPath).then(({ port, close }) => ({
        ...output,
        port,
        close,
      }))
    : { ...output, port: 0, close: noop };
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
