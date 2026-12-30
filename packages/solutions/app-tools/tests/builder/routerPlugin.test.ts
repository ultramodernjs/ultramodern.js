import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { ROUTE_MANIFEST_FILE } from '@modern-js/utils';
import { type Rspack, rspack } from '@rsbuild/core';
import { RouterPlugin } from '../../src/builder/shared/bundlerPlugins/RouterPlugin';

const tempDirectories: string[] = [];
const cssLoaderPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../node_modules/@rsbuild/core/compiled/css-loader/index.js',
);

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map(directory => fs.rm(directory, { recursive: true, force: true })),
  );
});

const compile = async (context: string, outputPath: string) =>
  new Promise<void>((resolve, reject) => {
    rspack.rspack(
      {
        context,
        entry: { main: './entry.js' },
        experiments: { css: true },
        mode: 'production',
        module: {
          rules: [
            {
              test: /\.css$/u,
              use: [rspack.CssExtractRspackPlugin.loader, cssLoaderPath],
            },
          ],
        },
        optimization: { minimize: false },
        output: {
          chunkFilename: 'static/js/[name].js',
          cssChunkFilename: 'static/css/[name].css',
          cssFilename: 'static/css/[name].css',
          filename: 'static/js/[name].js',
          path: outputPath,
          publicPath: 'auto/',
        },
        plugins: [
          new rspack.CssExtractRspackPlugin({
            chunkFilename: 'static/css/[name].css',
            filename: 'static/css/[name].css',
          }),
          new rspack.HtmlRspackPlugin({
            chunks: ['main'],
            templateContent:
              '<!doctype html><html><head><script src="auto/custom.js"></script></head><body><a href="auto/help">Help</a></body></html>',
          }),
          new RouterPlugin({
            HtmlBundlerPlugin: rspack.HtmlRspackPlugin,
            disableFilenameHash: true,
            enableInlineRouteManifests: false,
          }),
        ],
      },
      (error, stats) => {
        if (error !== null) {
          reject(error);
        } else if (stats === undefined || stats.hasErrors()) {
          reject(
            new Error(
              stats?.toString({ all: false, errors: true }) ??
                'Rspack returned no build stats.',
            ),
          );
        } else {
          resolve();
        }
      },
    );
  });

describe('RouterPlugin', () => {
  it('normalizes the serialized automatic public path in emitted route assets', async () => {
    const context = await fs.mkdtemp(
      path.join(os.tmpdir(), 'modern-router-plugin-auto-public-path-'),
    );
    tempDirectories.push(context);
    const outputPath = path.join(context, 'dist');

    await Promise.all([
      fs.writeFile(
        path.join(context, 'entry.js'),
        "import './main.css'; globalThis.__loadLazyCss = () => import(/* webpackChunkName: 'lazy' */ './lazy.js');\n",
      ),
      fs.writeFile(
        path.join(context, 'lazy.js'),
        "import './lazy.css'; export default 'lazy';\n",
      ),
      fs.writeFile(path.join(context, 'main.css'), '.main { color: red; }\n'),
      fs.writeFile(path.join(context, 'lazy.css'), '.lazy { color: blue; }\n'),
    ]);

    await compile(context, outputPath);

    const routeManifest = JSON.parse(
      await fs.readFile(path.join(outputPath, ROUTE_MANIFEST_FILE), 'utf8'),
    ) as {
      routeAssets: Record<
        string,
        { assets?: string[]; referenceCssAssets?: string[] }
      >;
    };
    const emittedAssets = Object.values(routeManifest.routeAssets).flatMap(
      route => [...(route.assets ?? []), ...(route.referenceCssAssets ?? [])],
    );

    expect(emittedAssets).toContain('/static/css/main.css');
    expect(emittedAssets).toContain('/static/css/lazy.css');
    expect(emittedAssets.some(asset => asset.includes('auto/'))).toBe(false);
  });

  // Rspack ids are short: a small app can have a chunk whose id is the number
  // 0, and the order of the ids is not the order of the entries.
  it.each(['natural', 'compact-hashed'] as const)(
    'gives every entry its own route manifest with %s chunk ids',
    async chunkIds => {
      const context = await fs.mkdtemp(
        path.join(os.tmpdir(), 'modern-router-plugin-chunk-ids-'),
      );
      tempDirectories.push(context);
      const outputPath = path.join(context, 'dist');
      const names = ['main', 'admin', 'shop', 'blog', 'docs'];
      await Promise.all(
        names.flatMap(name => [
          fs.writeFile(
            path.join(context, `${name}.js`),
            `globalThis.load = () => import(/* webpackChunkName: '${name}_page' */ './${name}-page.js');\n`,
          ),
          fs.writeFile(
            path.join(context, `${name}-page.js`),
            `export default '${name} page';\n`,
          ),
        ]),
      );
      const stats = await new Promise<Rspack.Stats>((resolve, reject) => {
        rspack.rspack(
          {
            context,
            entry: Object.fromEntries(
              names.map(name => [name, `./${name}.js`]),
            ),
            mode: 'production',
            target: 'web',
            optimization: { chunkIds, minimize: false },
            output: {
              chunkFilename: 'static/js/async/[name].js',
              filename: 'static/js/[name].js',
              path: outputPath,
              publicPath: '/',
            },
            plugins: [
              ...names.map(
                name =>
                  new rspack.HtmlRspackPlugin({
                    chunks: [name],
                    filename: `${name}.html`,
                    templateContent:
                      '<!doctype html><html><head><script></script></head><body></body></html>',
                  }),
              ),
              new RouterPlugin({
                HtmlBundlerPlugin: rspack.HtmlRspackPlugin,
                disableFilenameHash: true,
                enableInlineRouteManifests: false,
              }),
            ],
          },
          (error, result) => {
            if (error !== null) reject(error);
            else if (result === undefined || result.hasErrors())
              reject(new Error(result?.toString({ all: false, errors: true })));
            else resolve(result);
          },
        );
      });
      const ids = (stats.toJson({ all: false, chunks: true, ids: true })
        .chunks ?? []) as { id?: string | number }[];
      if (chunkIds === 'natural') {
        expect(ids.map(chunk => chunk.id)).toContain(0);
      }

      for (const name of names) {
        const html = await fs.readFile(
          path.join(outputPath, `${name}.html`),
          'utf8',
        );
        const script = `static/js/route-manifest-${name}.js`;
        expect(html).toContain(`src="/${script}"`);
        const window: {
          _MODERNJS_ROUTE_MANIFEST?: {
            routeAssets: Record<string, { chunkIds: (string | number)[] }>;
          };
        } = {};
        runInNewContext(
          await fs.readFile(path.join(outputPath, script), 'utf8'),
          { window },
        );
        const assets = window._MODERNJS_ROUTE_MANIFEST?.routeAssets ?? {};
        expect(Object.keys(assets).sort()).toEqual([name, `${name}_page`]);

        // Load the route chunk by the manifest's id, as `<Link prefetch>` does,
        // through the bundler runtime of the emitted entry.
        const requested: string[] = [];
        const sandbox: Record<string, unknown> = {
          document: {
            getElementsByTagName: () => [],
            createElement: () => ({ setAttribute: () => {} }),
            head: {
              appendChild: (tag: { src: string }) => requested.push(tag.src),
            },
          },
          setTimeout: () => 0,
          clearTimeout: () => {},
        };
        sandbox['self'] = sandbox;
        sandbox['window'] = sandbox;
        const entry = await fs.readFile(
          path.join(outputPath, `static/js/${name}.js`),
          'utf8',
        );
        runInNewContext(
          `${entry.replace('globalThis.load =', 'globalThis.loadChunk = __webpack_require__.e; globalThis.load =')}`,
          sandbox,
        );
        const loadChunk = sandbox['loadChunk'] as (
          id: string | number,
        ) => Promise<unknown>;
        for (const id of assets[`${name}_page`]?.chunkIds ?? []) {
          void loadChunk(id);
        }
        expect(requested).toEqual([`/static/js/async/${name}_page.js`]);
      }
    },
  );
});
