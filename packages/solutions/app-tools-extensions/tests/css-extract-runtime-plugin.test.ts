import vm from 'node:vm';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { rspack } from '@rsbuild/core';
import { Effect, Layer } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import {
  CssExtractRuntimePlugin,
  normalizeCssExtractRuntimeStylesheetLookup,
} from '../src/css-extract-runtime-plugin';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

const compile = (context: string, outputPath: string, cssLoaderPath: string) =>
  Effect.callback<void>(resume => {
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
          publicPath: 'auto',
        },
        plugins: [
          new rspack.CssExtractRspackPlugin({
            chunkFilename: 'static/css/[name].css',
            filename: 'static/css/[name].css',
          }),
          new CssExtractRuntimePlugin(),
        ],
      },
      (error, stats) => {
        if (error !== null) {
          resume(Effect.die(error));
        } else if (stats === undefined || stats.hasErrors()) {
          resume(
            Effect.die(
              new Error(
                stats?.toString({ all: false, errors: true }) ??
                  'Rspack returned no build stats.',
              ),
            ),
          );
        } else {
          resume(Effect.void);
        }
      },
    );
  });

interface BrowserSandbox {
  __loadLazyCss?: () => Promise<unknown>;
  clearTimeout: () => undefined;
  document: object;
  globalThis: unknown;
  self: unknown;
  setTimeout: () => number;
  URL: typeof URL;
}

describe('CssExtractRuntimePlugin', () => {
  it('rejects an unsupported CSS extraction runtime instead of skipping normalization', () => {
    expect(() =>
      normalizeCssExtractRuntimeStylesheetLookup(
        'var href = __webpack_require__.miniCssF(chunkId);',
      ),
    ).toThrow(
      'Unsupported CssExtractRspackPlugin runtime shape: expected one stylesheet lookup, found 0.',
    );
  });

  it('reuses HMR-tagged links without merging distinct query versions', () => {
    // Link lookup emitted by the Rspack 2.3.6 extract-CSS runtime.
    const source = `
var __webpack_require__ = { miniCssF: () => 'static/css/lazy.css' };
function findStylesheet(href, fullhref) {
	var matches = function (dataHref) {
		if (dataHref === href || dataHref === fullhref) return true;
		var query = dataHref.lastIndexOf('?');
		if (query < 0) return false;
		dataHref = dataHref.slice(0, query);
		return dataHref === href || dataHref === fullhref;
	};
	var existingLinkTags = document.getElementsByTagName("link");
	for (var i = 0; i < existingLinkTags.length; i++) {
		var tag = existingLinkTags[i];
		var dataHref = tag.getAttribute("data-href") || tag.getAttribute("href");
		if (tag.rel === "stylesheet" && dataHref && matches(dataHref)) return tag;
	}
}
findStylesheet(__webpack_require__.miniCssF(), fullhref);
`;
    const runtime = normalizeCssExtractRuntimeStylesheetLookup(source);
    const baseURI = 'https://inventory.example/';
    const lookup = (attributeHref: string, version = '') => {
      const tag = {
        getAttribute: (name: string) =>
          name === 'href' ? attributeHref : undefined,
        href: new URL(attributeHref, baseURI).href,
        rel: 'stylesheet',
      };
      return (
        vm.runInNewContext(runtime, {
          document: { baseURI, getElementsByTagName: () => [tag] },
          fullhref: `/static/js/../../static/css/lazy.css${version}`,
          URL,
        }) === tag
      );
    };

    const stylesheet = '/static/css/lazy.css';
    const hmr = '?1796278200123';
    expect(lookup(`${stylesheet}${hmr}`)).toBe(true);
    expect(lookup(`/static/js/../../static/css/lazy.css${hmr}`)).toBe(true);
    expect(lookup(`${stylesheet}?version=2${hmr}`, '?version=2')).toBe(true);
    expect(lookup(`${stylesheet}?version=1${hmr}`, '?version=2')).toBe(false);
    expect(lookup('/static/js/../../static/css/lazy.css?version=1')).toBe(
      false,
    );
    expect(lookup(`${stylesheet}?version=1`)).toBe(false);
  });

  it('reuses the equivalent SSR stylesheet without crossing runtime origins', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const context = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'modern-css-extract-runtime-',
      });
      const outputPath = path.join(context, 'dist');

      yield* Effect.all(
        [
          fileSystem.writeFileString(
            path.join(context, 'entry.js'),
            "globalThis.__loadLazyCss = () => import(/* webpackChunkName: 'lazy' */ './lazy.js');\n",
          ),
          fileSystem.writeFileString(
            path.join(context, 'lazy.js'),
            "import './lazy.css'; export default 'lazy';\n",
          ),
          fileSystem.writeFileString(
            path.join(context, 'lazy.css'),
            '.lazy { color: blue; }\n',
          ),
        ],
        { concurrency: 'unbounded' },
      );

      yield* compile(
        context,
        outputPath,
        path.resolve(
          __dirname,
          '../node_modules/@rsbuild/core/compiled/css-loader/index.js',
        ),
      );
      const runtime = yield* fileSystem.readFileString(
        path.join(outputPath, 'static/js/main.js'),
      );

      const executeWithStylesheet = (attributeHref: string) => {
        const appendedStylesheets: Array<{ href?: string }> = [];
        const currentScript = {
          getAttribute: (name: string) =>
            name === 'src'
              ? 'https://inventory.example/static/js/main.js'
              : undefined,
          src: 'https://inventory.example/static/js/main.js',
          tagName: 'SCRIPT',
        };
        const existingStylesheet = {
          getAttribute: (name: string) =>
            name === 'href' ? attributeHref : undefined,
          href: new URL(attributeHref, 'https://inventory.example/').href,
          rel: 'stylesheet',
        };
        const document = {
          baseURI: 'https://inventory.example/',
          createElement: (tagName: string) => {
            const attributes = new Map<string, string>();
            return {
              getAttribute: (name: string) => attributes.get(name),
              parentNode: { removeChild: () => undefined },
              setAttribute: (name: string, value: string) =>
                attributes.set(name, value),
              tagName: tagName.toUpperCase(),
            };
          },
          currentScript,
          getElementsByTagName: (tagName: string) => {
            if (tagName === 'link') {
              return [existingStylesheet];
            }
            if (tagName === 'script') {
              return [currentScript];
            }
            return [];
          },
          head: {
            appendChild: (element: { href?: string; rel?: string }) => {
              if (element.rel === 'stylesheet') {
                appendedStylesheets.push(element);
              }
            },
          },
        };
        const browser: BrowserSandbox = {
          clearTimeout: () => undefined,
          document,
          globalThis: undefined,
          self: undefined,
          setTimeout: () => 1,
          URL,
        };
        browser.globalThis = browser;
        browser.self = browser;

        vm.runInNewContext(runtime, browser);
        if (browser.__loadLazyCss === undefined) {
          throw new Error(
            'Compiled runtime did not expose the lazy CSS loader.',
          );
        }
        browser.__loadLazyCss().catch(() => undefined);

        return appendedStylesheets;
      };

      expect(executeWithStylesheet('/static/css/lazy.css')).toEqual([]);
      expect(
        executeWithStylesheet('https://inventory.example/static/css/lazy.css'),
      ).toEqual([]);
      expect(executeWithStylesheet('/static/css/./lazy.css')).toEqual([]);
      expect(
        executeWithStylesheet('https://other.example/static/css/lazy.css'),
      ).toHaveLength(1);
      expect(
        executeWithStylesheet('http://inventory.example/static/css/lazy.css'),
      ).toHaveLength(1);
      expect(
        executeWithStylesheet(
          'https://inventory.example:444/static/css/lazy.css',
        ),
      ).toHaveLength(1);
      expect(
        executeWithStylesheet('/static/css/lazy.css?version=stale'),
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
