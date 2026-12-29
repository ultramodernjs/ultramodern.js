import { applyOptionsChain, isProd } from '@modern-js/utils';
import type { DevConfig, ServerConfig } from '@rsbuild/core';
import { merge } from 'ts-deepmerge';

import type { BuilderConfig, ToolsDevServerConfig } from '../types';

// parseCommonConfig removes own undefined keys after merging overrides.
type BeforeNormalization<T> = { [K in keyof T]?: T[K] | undefined };
type MergedDev = BeforeNormalization<DevConfig>;
type MergedServer = BeforeNormalization<Omit<ServerConfig, 'https'>> & {
  https?: true | ServerConfig['https'];
};

const defaultDevConfig = {
  writeToDisk: (file: string) => !file.includes('.hot-update.'),
  hmr: true,
  liveReload: true,
  progressBar: true,
  client: {
    path: '/webpack-hmr',
    overlay: false,
    port: '<port>',
  },
};

export const transformToRsbuildServerOptions = (
  dev: NonNullable<BuilderConfig['dev']>,
  devServer: ToolsDevServerConfig,
  server?: BuilderConfig['server'],
): {
  rsbuildDev: MergedDev;
  rsbuildServer: MergedServer;
} => {
  const {
    host = '0.0.0.0',
    https,
    startUrl,
    beforeStartUrl,
    server: devServerConfig,
    ...devConfig
  } = dev;

  const port = Boolean(process.env['PORT'])
    ? Number(process.env['PORT'])
    : (server?.port ?? 8080);
  const rsbuildDev: MergedDev = merge(defaultDevConfig, devConfig);
  // setupMiddlewares apply by @modern-js/server
  delete rsbuildDev.setupMiddlewares;

  // TODO: why devServer type is config chain?
  const legacyServerConfig = applyOptionsChain({}, devServer, {}, merge);

  // Priority: dev.server > tools.devServer (soft compatibility)
  // Note: watch is not a rsbuild ServerConfig option, so it's not passed to rsbuildServer
  const serverConfig = {
    compress: devServerConfig?.compress ?? legacyServerConfig.compress,
    headers: devServerConfig?.headers ?? legacyServerConfig.headers,
    historyApiFallback:
      devServerConfig?.historyApiFallback ??
      legacyServerConfig.historyApiFallback,
    proxy: devServerConfig?.proxy ?? legacyServerConfig.proxy,
  };

  const rsbuildServer: MergedServer = isProd()
    ? {
        publicDir: false,
        htmlFallback: false,
        printUrls: false,
      }
    : {
        publicDir: false,
        htmlFallback: false,
        printUrls: false,
        compress: serverConfig.compress,
        headers: serverConfig.headers,
        historyApiFallback: serverConfig.historyApiFallback,
        proxy: serverConfig.proxy,
        host,
        port,
        https: https != null && https !== false ? https : undefined,
        middlewareMode: true,
        cors: server?.cors,
      };

  if (!isProd() && startUrl != null && startUrl !== false && startUrl !== '') {
    rsbuildServer.open =
      beforeStartUrl != null
        ? {
            target: startUrl === true ? '//localhost:<port>' : startUrl,
            before: beforeStartUrl,
          }
        : startUrl;
  }

  return { rsbuildDev, rsbuildServer };
};
