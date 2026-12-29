import type { Server as NodeServer } from 'node:http';
import type { Http2SecureServer } from 'node:http2';
import {
  createDefaultPlugins,
  createErrorHtml,
  ErrorDigest,
  faviconPlugin,
  injectConfigMiddlewarePlugin,
  onError,
  renderPlugin,
  type ServerBase,
} from '@modern-js/server-core';
import {
  injectNodeSeverPlugin,
  injectResourcePlugin,
  injectRscManifestPlugin,
  loadCacheConfig,
  serverStaticPlugin,
} from '@modern-js/server-core/node';
import { createLogger, isProd, logger } from '@modern-js/utils';
import type { ProdServerOptions } from './types';

function getLogger() {
  const debug = Boolean(process.env['DEBUG']);
  if (debug || isProd()) {
    return createLogger({
      level:
        (process.env['MODERN_SERVER_LOG_LEVEL'] as any) ||
        (debug ? 'verbose' : 'info'),
    });
  } else {
    return createLogger();
  }
}

export type ApplyPlugins = typeof applyPlugins;

export async function applyPlugins(
  serverBase: ServerBase,
  options: ProdServerOptions,
  nodeServer?: NodeServer | Http2SecureServer,
) {
  const { pwd, appContext, config, logger: optLogger, serverConfig } = options;
  const loggerOptions = config.server.logger;

  const enableRsc = Boolean(
    config.server?.rsc ?? serverConfig?.server?.rsc ?? false,
  );

  const serverErrorHandler = options.serverConfig?.onError;
  const appDirectory = isProd() ? undefined : appContext.appDirectory;
  const loadCachePwd =
    typeof appDirectory === 'string' && appDirectory !== ''
      ? appDirectory
      : pwd;
  const cacheConfig = await loadCacheConfig(loadCachePwd);

  serverBase.notFound(c => {
    const monitors = c.get('monitors');
    onError(
      ErrorDigest.ENOTF,
      '404 not found',
      monitors,
      c.req.raw,
      loggerOptions,
    );
    return c.html(createErrorHtml(404), 404);
  });

  serverBase.onError(async (err, c) => {
    // A thrown build-time failure is not an application HTTP 500 to skip.
    if (options.staticGenerate === true) throw err;
    const monitors = c.get('monitors');
    onError(ErrorDigest.EINTER, err, monitors, c.req.raw, loggerOptions);

    if (typeof serverErrorHandler === 'function') {
      try {
        const result = await serverErrorHandler(err, c);
        if (result instanceof Response) {
          return result;
        }
      } catch (configError) {
        logger.error(`Error in serverConfig.onError handler: ${configError}`);
      }
    }
    try {
      const result = await serverBase.hooks.handleError.call({
        error: err,
        context: c,
      });
      if (result.response instanceof Response) {
        return result.response;
      }
    } catch (pluginError) {
      logger.error('Error in server handleError hook', pluginError);
    }
    const bffPrefix = config.bff?.prefix || '/api';
    const bffPrefixList = Array.isArray(bffPrefix) ? bffPrefix : [bffPrefix];
    const isApiPath = bffPrefixList.some(prefix =>
      c.req.path.startsWith(prefix),
    );

    if (isApiPath) {
      return c.json({ message: '[BFF] Internal Server Error' }, 500);
    } else {
      return c.html(createErrorHtml(500), 500);
    }
  });

  const { middlewares, renderMiddlewares } = options.serverConfig || {};

  const plugins = [
    ...(typeof nodeServer === 'object' && nodeServer !== null
      ? [injectNodeSeverPlugin({ nodeServer })]
      : []),
    ...createDefaultPlugins({
      cacheConfig,
      staticGenerate: options.staticGenerate,
      logger:
        loggerOptions === false
          ? false
          : typeof optLogger === 'object' && optLogger !== null
            ? optLogger
            : getLogger(),
    }),
    injectConfigMiddlewarePlugin(middlewares, renderMiddlewares),
    ...(options.plugins || []),
    injectResourcePlugin(),
    injectRscManifestPlugin(enableRsc),
    serverStaticPlugin(),
    faviconPlugin(),
    renderPlugin(),
  ];
  serverBase.addPlugins(plugins);
}
