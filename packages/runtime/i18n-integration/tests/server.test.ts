import type { I18nUrlStrategy } from '@modern-js/plugin-i18n/runtime/no-react-i18next';
import { i18nServerPlugin } from '@modern-js/plugin-i18n/server';
import {
  createServerBase,
  Hono,
  type MiddlewareObj,
} from '@modern-js/server-core';
import type { ServerRoute } from '@modern-js/types/server';
import { describe, expect, test } from '@rstest/core';
import { Effect } from 'effect';

function middlewareHarness(
  options: Parameters<typeof i18nServerPlugin>[0],
  routes: ServerRoute[] = [{ entryName: 'main', entryPath: '', urlPath: '/' }],
) {
  const server = createServerBase({
    pwd: process.cwd(),
    appContext: {},
    routes,
    config: {
      output: {},
      source: {},
      tools: {},
      server: {},
      html: {},
      bff: {},
      dev: {},
      security: {},
    },
  });
  const middlewares: MiddlewareObj[] = [];
  server.addPlugins([
    i18nServerPlugin(options),
    {
      name: 'test-middleware-observer',
      setup(api) {
        api.onPrepare(() => {
          middlewares.push(...api.getServerContext().middlewares);
        });
      },
    },
  ]);
  return server.init().then(() => {
    expect(middlewares.map(middleware => middleware.name)).toContain(
      'i18n-server-middleware',
    );
    return middlewares;
  });
}

function invoke(
  middleware: MiddlewareObj | undefined,
  pathname: string,
  next: () => Promise<void> = () => Promise.resolve(),
) {
  if (middleware === undefined || Array.isArray(middleware.handler))
    throw new Error('Expected registered i18n middleware');
  const { handler } = middleware;
  const app = new Hono();
  const results: (Response | void)[] = [];
  app.get('*', context =>
    handler(context, next).then(result => {
      results.push(result);
      return result ?? context.body(null, 204);
    }),
  );
  app.onError(error => {
    throw error;
  });
  return Promise.resolve(app.request(`http://localhost${pathname}`)).then(
    () => {
      expect(results).toHaveLength(1);
      return results[0];
    },
  );
}
const options = {
  localeDetection: {
    fallbackLanguage: 'en',
    languages: ['en', 'cs'],
    localePathRedirect: true,
  },
  staticRoutePrefixes: [],
};
const skipped = [
  '/backend-mf-manifest.json',
  '/backendRemoteEntry.cjs',
  '/mf-manifest.json',
  '/mf-stats.json',
  '/remoteEntry.js',
  '/static/app.js',
  '/upload/avatar.png',
  '/cs/static/app.js',
  '/en/upload/avatar.png',
];

describe('combined i18n server policy', () => {
  test('canonical redirect survives malformed percent-encoding', async () => {
    const middlewares = await middlewareHarness({
      localeDetection: {
        fallbackLanguage: 'en',
        languages: ['en', 'cs'],
        localePathRedirect: true,
        localisedUrls: {
          '/products/:slug': {
            en: '/products/:slug',
            cs: '/produkty/:slug',
          },
        },
      },
      staticRoutePrefixes: [],
    });
    const redirectMiddleware = middlewares.find(
      middleware => middleware.name === 'i18n-server-middleware',
    );
    // Sanity: well-formed non-canonical slugs still redirect.
    const redirected = await invoke(redirectMiddleware, '/cs/products/bota');
    expect(redirected?.status).toBe(302);
    expect(redirected?.headers.get('location')).toBe('/cs/produkty/bota');
    expect(redirected?.headers.get('cache-control')).toBe('private, no-store');
    expect(redirected?.headers.get('vary')).toBe('Accept-Language, Cookie');

    // Malformed encoding must fall through to next() instead of throwing.
    let nextCalls = 0;
    const response = await invoke(
      redirectMiddleware,
      '/cs/produkty/%E0%A4%A',
      async () => {
        nextCalls++;
      },
    );
    expect(response).toBeUndefined();
    expect(nextCalls).toBe(1);
  });

  test('skips ADR-0002 Module Federation and static endpoints on the server', () =>
    Effect.gen(function* () {
      const middlewares = yield* Effect.promise(() =>
        middlewareHarness(options),
      );
      for (const pathname of skipped) {
        for (const middleware of middlewares) {
          const next = rstest
            .fn<() => Promise<void>>()
            .mockResolvedValue(undefined);
          const actual = yield* Effect.promise(() =>
            invoke(middleware, pathname, next),
          );
          expect(actual).toBeUndefined();
          expect(next).toHaveBeenCalledTimes(1);
        }
      }
    }).pipe(Effect.runPromise));
  test('cannot override native API and configured static exclusions', () =>
    Effect.gen(function* () {
      const permissive: I18nUrlStrategy = {
        localizePathname: () => '/wrong',
        canonicalPathname: path => path,
        shouldSkipRedirect: () => false,
      };
      const middlewares = yield* Effect.promise(() =>
        middlewareHarness(
          {
            ...options,
            staticRoutePrefixes: ['/assets'],
            resolveUrlStrategy: () => permissive,
          },
          [
            { entryName: 'main', entryPath: '', urlPath: '/' },
            { isApi: true, entryPath: '', urlPath: '/api' },
          ],
        ),
      );
      for (const pathname of [
        '/api/data',
        '/assets/app.js',
        '/cs/assets/app.js',
      ]) {
        for (const middleware of middlewares) {
          const next = rstest
            .fn<() => Promise<void>>()
            .mockResolvedValue(undefined);
          const actual = yield* Effect.promise(() =>
            invoke(middleware, pathname, next),
          );
          expect(actual).toBeUndefined();
          expect(next).toHaveBeenCalledTimes(1);
        }
      }
    }).pipe(Effect.runPromise));
  test('selects an independent strategy per entry and keeps basename/query/fragment', () =>
    Effect.gen(function* () {
      const middlewares = yield* Effect.promise(() =>
        middlewareHarness(
          {
            ...options,
            localeDetection: {
              ...options.localeDetection,
              localisedUrls: { '/about': { en: '/about', cs: '/o-nas' } },
              localeDetectionByEntry: {
                admin: {
                  localisedUrls: { '/about': { en: '/about', cs: '/sprava' } },
                },
              },
            },
          },
          [
            { entryName: 'main', entryPath: '', urlPath: '/' },
            { entryName: 'admin', entryPath: 'admin', urlPath: '/admin' },
          ],
        ),
      );
      const main = middlewares.find(
        m => m.name === 'i18n-server-middleware' && m.path === '/*',
      );
      const admin = middlewares.find(
        m => m.name === 'i18n-server-middleware' && m.path === '/admin/*',
      );
      expect(
        (yield* Effect.promise(() =>
          invoke(main, '/cs/about?q=1#x'),
        ))?.headers.get('location'),
      ).toBe('/cs/o-nas?q=1#x');
      expect(
        (yield* Effect.promise(() =>
          invoke(admin, '/admin/cs/about?q=1#x'),
        ))?.headers.get('location'),
      ).toBe('/admin/cs/sprava?q=1#x');
    }).pipe(Effect.runPromise));
});
