import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AppTools,
  AppToolsUserConfig,
  CliPlugin,
  Rspack,
} from '@modern-js/app-tools';
import {
  type PluginImageOptions as BuilderPluginImageOptions,
  pluginImage as builderPluginImage,
  type ExtendedIPXOptions,
} from '@rsbuild-image/core';
import type { createIPXNodeHandler, IPXStorage } from 'ipx';

export interface ImagePluginOptions
  extends Omit<BuilderPluginImageOptions, 'ipx'> {
  /** Options for the dev server's IPX route, `/_modern/ipx` by default. */
  ipx?: ExtendedIPXOptions;
}

export const imagePlugin = (
  options: ImagePluginOptions = {},
): CliPlugin<AppTools> => ({
  name: '@modern-js/image',
  setup: api => {
    const { ipx = {}, ...builderPluginOptions } = options;
    const { assetPrefix = '/_modern/ipx', ...ipxOptions } = ipx;
    const route = `${assetPrefix.replace(/\/+$/, '')}/`;
    // Dev output may live only in memory (`dev.writeToDisk: false`).
    let web: Rspack.Compiler | undefined;
    api.onAfterCreateCompiler(({ compiler }) => {
      const all = 'compilers' in compiler ? compiler.compilers : [compiler];
      web = all.find(item => item.name === 'web') ?? all[0];
    });
    const output = (method: 'stat' | 'readFile', id: string) => {
      const fs = web?.outputFileSystem;
      if (web === undefined || typeof fs?.[method] !== 'function') {
        throw new Error('No web compiler output');
      }
      const file = path.resolve(web.outputPath, `.${path.sep}${id}`);
      const inside = path.relative(web.outputPath, file);
      if (
        inside === '..' ||
        inside.startsWith(`..${path.sep}`) ||
        path.isAbsolute(inside)
      ) {
        throw new Error(`IPX source outside the dev output: ${id}`);
      }
      return { fs, file };
    };
    const storage: IPXStorage = {
      name: '@modern-js/image:dev-output',
      getMeta: id =>
        Promise.resolve()
          .then(() => {
            const { fs, file } = output('stat', id);
            return promisify(fs.stat.bind(fs))(file);
          })
          .then(stats => {
            if (stats === undefined)
              throw new Error(`Missing output stats: ${id}`);
            return { mtime: stats.mtime };
          }),
      getData: id =>
        Promise.resolve()
          .then(() => {
            const { fs, file } = output('readFile', id);
            return promisify(fs.readFile.bind(fs))(file);
          })
          .then(data => (typeof data === 'string' ? Buffer.from(data) : data)),
    };
    let handler: Promise<ReturnType<typeof createIPXNodeHandler>> | undefined;
    const serveIPX = () =>
      (handler ??= import('ipx').then(({ createIPX, createIPXNodeHandler }) =>
        createIPXNodeHandler(
          createIPX({
            storage,
            ...ipxOptions,
          }),
        ),
      ));

    api.config(() => ({
      source: {
        define: {
          __RSBUILD_IMAGE_IPX_ASSET_PREFIX__: JSON.stringify(assetPrefix),
        },
      },
      dev: {
        setupMiddlewares: [
          middlewares => {
            middlewares.push((req, res, next) => {
              if (req.url?.startsWith(route) !== true) return next();
              req.url = req.url.slice(route.length - 1);
              // srvx types an HTTP/1 or HTTP/2 handler; it serves either.
              serveIPX()
                .then(serve =>
                  serve(
                    req as IncomingMessage & Http2ServerRequest,
                    res as ServerResponse & Http2ServerResponse,
                  ),
                )
                .catch(next);
            });
          },
        ] satisfies NonNullable<AppToolsUserConfig['dev']>['setupMiddlewares'],
      },
      builderPlugins: [
        builderPluginImage({
          ...builderPluginOptions,
          // rsbuild-image would mount IPX with ipx 3; the dev server serves
          // ipx 4 itself. Builds still require a custom loader.
          ...(builderPluginOptions.loader === undefined &&
          api.getAppContext().command === 'dev'
            ? { loader: require.resolve('@rsbuild-image/core/image-loader') }
            : {}),
        }),
      ],
    }));
  },
});

export default imagePlugin;
