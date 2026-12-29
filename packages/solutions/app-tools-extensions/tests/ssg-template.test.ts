import { tmpdir } from 'node:os';
import { fs, upath } from '@modern-js/utils';
import { createRsbuild, type RsbuildPlugin, type Rspack } from '@rsbuild/core';
import { expect, it, rs } from '@rstest/core';
import { createBuilder } from '../../../cli/builder/src';
import { builderPluginAdapterHtml } from '../../app-tools/src/builder/shared/builderPlugins/adapterHtml';
import { builderPluginAdapterSSR } from '../../app-tools/src/builder/shared/builderPlugins/adapterSSR';
import { ResourceStagesPlugin } from '../../app-tools/src/builder/shared/bundlerPlugins/ResourceStagesPlugin';
import type { BuilderOptions } from '../../app-tools/src/builder/shared/types';
import { html } from '../../app-tools/src/plugins/analyze/templates';

const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = fs;
const { join } = process.platform === 'win32' ? upath.win32 : upath.posix;

it.each(['js', 'native'] as const)(
  'builds a private SSG document alongside hydrated HTML with the %s HTML plugin',
  implementation => {
    const cwd = mkdtempSync(join(tmpdir(), 'modern-ssg-template-'));
    return Promise.try(() => {
      const write = (file: string, value: string) =>
        writeFileSync(join(cwd, file), value);
      write(
        'index.js',
        `import './index.css'; globalThis.load = () => import(/* webpackChunkName: "lazy" */ './lazy.js');`,
      );
      write('lazy.js', `import './lazy.css'; export default 'lazy'`);
      write('index.css', '.index { color: red }');
      write('lazy.css', '.lazy { color: blue }');
      write('live.js', `import './live.css'; globalThis.live = true;`);
      write('live.css', '.live { color: green }');
      write(
        'page.html',
        html({
          top: ['<meta name="author" content="Author">'],
          head: ['<script type="application/ld+json">{"name":"Page"}</script>'],
          body: ['<a href="/live/">Live</a>'],
        }),
      );
      const factory = rs.fn(() => ({ hydrate: false }));
      const entry = {
        index: './index.js',
        live: './live.js',
        generated: './live.js',
      };
      const options = {
        appContext: {
          appDirectory: cwd,
          internalDirectory: join(cwd, '.modern'),
          entrypoints: Object.keys(entry).map(entryName => ({
            entryName,
            nestedRoutesEntry: true,
          })),
          htmlTemplates: {
            '__index-bottom__': '<footer>Authored bottom</footer>',
          },
        },
        normalizedConfig: {
          output: {
            ssg: { hydrate: false },
            ssgByEntries: {
              index: { routes: ['/live', { url: '/static', hydrate: false }] },
              generated: factory,
              live: true,
            },
            enableInlineRouteManifests: implementation === 'js',
          },
          server: { ssr: true },
          source: {},
          deploy: {},
          html: {},
        },
      } as unknown as BuilderOptions;
      return createBuilder({
        cwd,
        bundlerType: 'rspack',
        config: {
          environments: { client: { source: { entry } } },
          output: {
            filenameHash: false,
            // The JS minifier callback is not a native Rspack boolean option.
            minify: implementation === 'js',
            disableTsChecker: true,
            assetsRetry: { inlineScript: implementation === 'js' },
            inlineStyles: implementation === 'native',
            polyfill: 'off',
          },
          html: {
            implementation,
            template: './page.html',
            title: 'Page title',
            mountId: 'app',
            tags: [
              { tag: 'link', attrs: { rel: 'canonical', href: '/page' } },
              {
                tag: 'script',
                attrs: { type: 'application/ld+json' },
                children: '{"name":"Tag"}',
              },
            ],
          },
          performance: {
            preload: true,
            prefetch: true,
            printFileSize: false,
            buildCache: false,
          },
          plugins: [
            {
              name: 'test:entry-metadata',
              setup(api) {
                api.modifyRsbuildConfig(config => {
                  config.mode = 'production';
                });
                api.modifyHTMLTags((tags, { filename, environment }) => {
                  if (!Object.values(environment.htmlPaths).includes(filename))
                    throw new Error(`Unknown React entry ${filename}`);
                  tags.bodyTags.push({
                    tag: 'script',
                    attrs: {
                      id: 'ultramodern-renderer-identity',
                      type: 'application/json',
                    },
                    children: '{}',
                  });
                  tags.headTags.push({
                    tag: 'link',
                    attrs: { rel: 'modulepreload', href: '/mf-runtime.js' },
                  });
                  return tags;
                });
                api.modifyBundlerChain((chain, { HtmlPlugin }) => {
                  chain.plugin('federation-tags').use({
                    apply(compiler: Rspack.Compiler) {
                      compiler.hooks.compilation.tap(
                        'federation-tags',
                        compilation => {
                          HtmlPlugin.getCompilationHooks(
                            compilation,
                          ).afterTemplateExecution.tap(
                            'federation-tags',
                            data => {
                              data.bodyTags.push(
                                HtmlPlugin.createHtmlTagObject('script', {
                                  src: '/mf-runtime.js',
                                }),
                              );
                              return data;
                            },
                          );
                        },
                      );
                    },
                  });
                  chain.plugin('resource-stages').use(ResourceStagesPlugin, [
                    {
                      HtmlBundlerPlugin:
                        HtmlPlugin as unknown as typeof Rspack.HtmlRspackPlugin,
                      appDirectory: cwd,
                      config: {},
                      isServerRendered: () => true,
                    },
                  ]);
                });
              },
            } satisfies RsbuildPlugin,
            builderPluginAdapterSSR(options),
            builderPluginAdapterHtml(options),
          ],
        },
      })
        .then(builder => builder.build())
        .then(() => {
          expect(factory).not.toHaveBeenCalled();
          const dist = join(cwd, 'dist');
          const read = (file: string) => readFileSync(join(dist, file), 'utf8');
          const normal = read('html/index/index.html');
          const privateTemplate = read(
            'server/ssg-templates/html/index/index.html',
          );
          for (const value of [normal, privateTemplate]) {
            for (const content of [
              'Page title',
              'name="author"',
              'rel="canonical"',
              '{"name":"Page"}',
              '{"name":"Tag"}',
              'href="/live/"',
              'Authored bottom',
              'id="app"',
              '<!--<?- html ?>-->',
              '<!--<?- SSRDataScript ?>-->',
            ])
              expect(value).toContain(content);
            expect(value).toContain(
              implementation === 'native' ? '.index' : '/static/css/index.css',
            );
          }
          for (const marker of [
            'data-rsbuild-assets-retry',
            'ultramodern-renderer-identity',
            '__MODERN_RS__',
            implementation === 'js'
              ? '_MODERNJS_ROUTE_MANIFEST'
              : '/static/js/route-manifest-',
            '/mf-runtime.js',
            '/static/js/index.js',
            'rel="preload"',
            'rel="prefetch"',
          ]) {
            expect(normal).toContain(marker);
            expect(privateTemplate).not.toContain(marker);
          }
          if (implementation === 'native') {
            const manifest = normal.match(
              /src="\/(static\/js\/route-manifest-[^"]+)"/u,
            );
            expect(read(manifest![1]!)).toContain('_MODERNJS_ROUTE_MANIFEST');
          }
          expect(privateTemplate.match(/<script\b/gu)).toHaveLength(2);
          expect(privateTemplate).not.toContain('rel="modulepreload"');
          expect(privateTemplate).toContain('/static/css/async/lazy.css');
          expect(privateTemplate).not.toContain('live.css');
          expect(existsSync(join(dist, 'static/css/async/lazy.css'))).toBe(
            true,
          );
          expect(existsSync(join(dist, 'static/js/async/lazy.js'))).toBe(true);
          expect(read('html/live/index.html')).toContain('/static/js/live.js');
          expect(
            existsSync(join(dist, 'server/ssg-templates/html/live/index.html')),
          ).toBe(false);
          expect(
            read('server/ssg-templates/html/generated/index.html'),
          ).not.toContain('lazy.css');
        });
    }).finally(() => {
      rmSync(cwd, { force: true, recursive: true });
    });
  },
);

it('emits a private flat template for a static-only entry without request SSR or router injection', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'modern-static-template-'));
  return Promise.try(() => {
    writeFileSync(
      join(cwd, 'app.js'),
      "import './app.css'; globalThis.client = true;",
    );
    writeFileSync(join(cwd, 'app.css'), '.app { color: red }');
    const options = {
      appContext: {
        appDirectory: cwd,
        internalDirectory: join(cwd, '.modern'),
        entrypoints: [{ entryName: 'site' }],
      },
      normalizedConfig: {
        output: { ssg: { hydrate: false } },
        server: { ssr: false },
        source: {},
        deploy: {},
      },
    } as unknown as BuilderOptions;
    return createRsbuild({
      cwd,
      config: {
        mode: 'production',
        environments: { client: { source: { entry: { site: './app.js' } } } },
        output: { distPath: { html: 'pages' }, filenameHash: false },
        html: { outputStructure: 'flat' },
        performance: { printFileSize: false },
        plugins: [builderPluginAdapterSSR(options)],
        tools: {
          bundlerChain(chain, { CHAIN_ID }) {
            // Federated documents use the site root while chunks infer their own origin.
            chain.output.publicPath('auto');
            chain
              .plugin(`${CHAIN_ID.PLUGIN.HTML}-site`)
              .tap(([config]) => [{ ...config, publicPath: '/' }]);
          },
        },
      },
    }).then(builder =>
      builder.build().then(() => {
        const read = (file: string) =>
          readFileSync(join(cwd, 'dist', file), 'utf8');
        const normal = read('pages/site.html');
        const privateTemplate = read('server/ssg-templates/pages/site.html');
        expect(normal).toContain('/static/js/site.js');
        expect(privateTemplate).not.toContain('<script');
        expect(privateTemplate).toContain('href="/static/css/site.css"');
      }),
    );
  }).finally(() => {
    rmSync(cwd, { force: true, recursive: true });
  });
});
