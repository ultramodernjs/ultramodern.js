import { applyRouterServerPrepareResult } from '@modern-js/runtime-extensions/router-state';
import React, { Suspense, use } from 'react';
import { setGlobalContext } from '../../plugin-runtime/src/core/context';
import { getMonitors } from '../../plugin-runtime/src/core/context/monitors';
import { registerPlugin } from '../../plugin-runtime/src/core/plugin';
import { createRequestHandler } from '../../plugin-runtime/src/core/server/requestHandler';
import { renderStreaming } from '../../plugin-runtime/src/core/server/stream';
import { renderString } from '../../plugin-runtime/src/core/server/string';
import { Helmet } from '../../plugin-runtime/src/exports/head';
import { routerPlugin } from '../../plugin-runtime/src/router/runtime/plugin.node';
import { rendererHeadPlugin } from '../src/node';

const template = `<html><head><title>Default</title><link rel="stylesheet" href="/main.css"><script type="application/ld+json">{"name":"author"}</script></head><body><div id="root"><!--<?- html ?>--></div><!--<?- chunksMap.js ?>--><!--<?- SSRDataScript ?>--></body></html>`;
const routeManifest = {
  routeAssets: {
    main: { assets: ['/main.css', '/async.css'] },
    'async-main': {
      assets: ['/async-main.js'],
      referenceCssAssets: ['/async.css'],
    },
    article: {
      assets: ['/article.js', '/article.css'],
      referenceCssAssets: ['/article.css', '/lazy.css'],
    },
  },
  resourceStages: {
    version: 1,
    routeRule: false,
    routes: {
      article: { c: [{ h: '/critical.js', a: 'script' }], s: { visible: [9] } },
    },
  },
};

const requestOptions = (staticGenerate: boolean, hydrate?: boolean) => ({
  staticGenerate,
  resource: Object.freeze({
    entryName: 'main',
    htmlTemplate:
      staticGenerate && hydrate === false
        ? template
        : template.replace(
            '</head>',
            '<script src="/main.js"></script></head>',
          ),
    routeManifest,
    route: {
      urlPath: '/',
      entryPath: 'main.html',
      ...(hydrate === undefined ? {} : { hydrate }),
    },
    moduleFederationCssAssets: ['/article.css', '/remote.css'],
    loadableStats: {
      publicPath: '/',
      outputPath: '/',
      chunks: [],
      namedChunkGroups: {
        main: { assets: [], chunks: [] },
        'async-main': { assets: ['async-main.js', 'async.css'], chunks: [] },
      },
    },
  }),
  config: { ssr: true as const, enableAsyncEntry: true },
  params: {},
  monitors: { ...getMonitors(), push: rs.fn() },
  loaderContext: new Map(),
  onError: rs.fn(),
  onTiming: rs.fn(),
});

const install = (Page: React.ComponentType) => {
  setGlobalContext({ enableRsc: false });
  const terminal = rs.fn();
  registerPlugin([
    routerPlugin({
      createRoutes: () => [
        {
          id: 'article',
          path: '/:page',
          Component: Page,
          loader: () => ({ article: 'route data' }),
        },
      ],
    }),
    rendererHeadPlugin(),
    {
      name: 'test-router-snapshot',
      setup(api) {
        api.onBeforeRender(context => {
          context.initialData = { value: 'server data' };
          applyRouterServerPrepareResult(context, {
            state: { framework: 'react-router' },
            snapshot: {
              matchedRouteIds: ['article'],
              hydrationScripts: [
                '<script>window.routerBootstrap = true</script>',
              ],
            },
          });
        });
        api.onRequestEnd(info => terminal(info.terminal));
      },
    },
  ]);
  return terminal;
};

function documentHandler(mode: string) {
  const render = mode === 'stream' ? renderStreaming : renderString;
  return createRequestHandler((request, Root, options) =>
    render(request, <Root />, options).then(body => new Response(body)),
  );
}

afterEach(() => {
  rs.unstubAllEnvs();
});

test.each(['stream', 'string'])(
  'static-only %s rendering waits for the full page without affecting a hydrated sibling or live request',
  mode => {
    rs.stubEnv('MODERN_RESOURCE_STAGES', 'true');
    const started = Promise.withResolvers<void>();
    const content = Promise.withResolvers<string>();
    const body =
      'Long enough to cross the React progressive chunk threshold. '.repeat(
        512,
      );
    const Article = () => {
      started.resolve();
      const title = use(content.promise);
      return (
        <>
          <Helmet>
            <title>{title}</title>
            <meta name="description" content="delayed" />
          </Helmet>
          <main>
            <h1>{title}</h1>
            <p>{body}</p>
            <a href="/interactive">Visit</a>
          </main>
        </>
      );
    };
    const terminal = install(() => (
      <article>
        <Suspense fallback="waiting">
          <Article />
        </Suspense>
      </article>
    ));
    return documentHandler(mode)
      .then(handler => {
        const staticPage = handler(
          new Request('http://localhost/article'),
          requestOptions(true, false),
        );
        return started.promise
          .then(() => {
            const sibling = handler(
              new Request('http://localhost/interactive'),
              requestOptions(true),
            );
            content.resolve('Final article');
            return Promise.all([
              staticPage.then(response => response.text()),
              sibling,
            ]);
          })
          .then(([html, sibling]) => {
            expect(html).toContain('<h1>Final article</h1>');
            expect(html).toContain(body);
            expect(html).toContain('href="/interactive"');
            expect(html).toContain('>Final article</title>');
            expect(html).toContain('name="description" content="delayed"');
            expect(html).toContain(
              '<script type="application/ld+json">{"name":"author"}</script>',
            );
            expect(html.match(/<script\b/g)).toHaveLength(1);
            expect(html).not.toMatch(
              /waiting|hidden|\$_TSR|_SSR_DATA|_ROUTER_DATA|routerBootstrap|\.js\b|\b(?:modulepreload|preload|prefetch)\b|<!--<\?-/,
            );
            for (const style of [
              'main',
              'async',
              'article',
              'lazy',
              'remote',
            ]) {
              expect(html.split(`href="/${style}.css"`)).toHaveLength(2);
            }
            if (mode === 'stream') {
              expect(html.indexOf('/lazy.css')).toBeLessThan(
                html.indexOf('/async.css'),
              );
            }
            const live = handler(
              new Request('http://localhost/live', {
                headers: { 'x-modern-ssg-render': 'true' },
              }),
              requestOptions(false, false),
            );
            return Promise.all([
              sibling.text(),
              live.then(response => response.text()),
            ]);
          });
      })
      .then(documents => {
        for (const hydrated of documents) {
          expect(hydrated).toContain('window._SSR_DATA');
          expect(hydrated).toContain('window._ROUTER_DATA');
          expect(hydrated).toContain('window.routerBootstrap');
          expect(hydrated).toContain('/main.js');
          expect(hydrated).toContain('/article.js');
          expect(hydrated).toContain('as="script" href="/critical.js"');
        }
        expect(terminal.mock.calls).toEqual(
          Array.from({ length: 3 }, () => [{ status: 'complete' }]),
        );
      });
  },
);

test.each(['stream', 'string'])(
  'static-only %s rendering rejects a failed Suspense boundary without a client retry',
  mode => {
    const error = new Error('article unavailable');
    const Broken = (): never => {
      throw error;
    };
    const terminal = install(() => (
      <Suspense fallback="retry">
        <Broken />
      </Suspense>
    ));
    return documentHandler(mode)
      .then(handler =>
        expect(
          handler(
            new Request('http://localhost/article'),
            requestOptions(true, false),
          ),
        ).rejects.toBe(error),
      )
      .then(() => {
        expect(terminal).toHaveBeenCalledExactlyOnceWith({
          status: 'error',
          error,
        });
      });
  },
);
