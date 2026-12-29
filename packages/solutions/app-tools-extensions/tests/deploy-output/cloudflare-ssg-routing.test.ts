import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { fs, upath } from '@modern-js/utils';
import { Effect } from 'effect';
import {
  bundleWorkerRuntime,
  renderWorkerEntry,
} from '../../src/cloudflare/worker-entry';
import { createWorkerManifest } from '../../src/cloudflare/worker-manifest';
import { getTemplatePath } from '../../src/read-template';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

const origin = 'https://site.example';
const query = '?x=1&tag=a%2Fb&tag=c+d';
const documents = (
  [
    ['/', 'index.html', 'Home'],
    ['/en', 'html/main/en/index.html', 'English home'],
    ['/blog/hello', 'blog/hello/index.html', 'Blog'],
    ['/en/blog/hello', 'html/main/en/blog/hello/index.html', 'English blog'],
    ['/en/v1.2', 'custom/version.html', 'Version'],
    ['/café', 'custom/caf%C3%A9/index.html', 'Coffee'],
  ] as const
).map(([urlPath, entryPath, heading]) => ({
  route: {
    urlPath,
    entryPath,
    entryName: 'main',
    isSPA: true,
    isSSG: true,
    isSSR: false,
  },
  html: `<html><body><h1>${heading}</h1></body></html>`,
}));
const routes = documents.map(({ route }) => route);
const dataHandler = pathToFileURL(
  getTemplatePath('cloudflare-worker-route-data.mjs'),
).href;
const catalog = { binding: 'CATALOG', prefix: '/catalog', service: 'catalog' };
type AssetFetch = (request: Request) => Response | Promise<Response>;
type Worker = {
  fetch(
    request: Request,
    env: Record<string, unknown>,
    context: { waitUntil(task: Promise<unknown>): void },
  ): Promise<Response>;
};
const directories: string[] = [];
let runtime: string;

beforeAll(() =>
  bundleWorkerRuntime().then(code => {
    runtime = code;
  }),
);
afterEach(() => {
  for (const root of directories.splice(0)) {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

function emitWorker(
  input: object[] = routes,
  { mixed = false, localePathRedirect = false } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-ssg-worker-'));
  directories.push(root);
  const files: Record<string, string> = {
    'server/route.json': JSON.stringify({ routes: input }),
    ...(mixed
      ? {
          'worker/package.json': '{"type":"commonjs"}',
          'worker/main.js': `exports.requestHandler = (request) => new Response('SSR ' + request.url);`,
          'worker/main-server-loaders.js': `exports.handleRouteDataRequest = async options => {
            const { createRouteDataRequestHandler } = await import(${JSON.stringify(dataHandler)});
            return createRouteDataRequestHandler([{
              id: 'page', path: 'blog/hello/:id',
              loader: ({ params }) => new Response('Page ' + params.id)
            }])(options);
          };`,
          'worker/__modern_bff_effect.js': `exports.__modern_create_effect_bff_dispatcher = () => ({
            dispatch: request => new Response('API ' + request.url), async dispose() {}
          });`,
          'html/live.html': '<html>live</html>',
        }
      : {}),
  };
  for (const [file, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), contents);
  }
  return createWorkerManifest(
    root,
    {
      deploy: { worker: { ssr: mixed, services: mixed ? [catalog] : [] } },
      ...(mixed
        ? { bff: { prefix: '/api', runtimeFramework: 'effect' as const } }
        : {}),
    },
    {
      apiOnly: false,
      appDirectory: root,
      distDirectory: root,
      serverPlugins: [
        {
          name: '@modern-js/plugin-i18n/server',
          options: {
            localeDetection: {
              localePathRedirect,
              languages: ['en', 'de'],
              fallbackLanguage: 'en',
              localisedUrls: {
                '/products/:id': { en: '/products/:id', de: '/produkte/:id' },
              },
            },
          },
        },
      ],
    },
    undefined,
  ).then(manifest => {
    const entry = path.join(root, 'server/index.mjs');
    fs.writeFileSync(entry, renderWorkerEntry(runtime, manifest));
    return import(pathToFileURL(entry).href).then(
      ({ default: worker }: { default: Worker }) => {
        const fetch = (pathname: string, asset: AssetFetch, method = 'GET') =>
          worker.fetch(
            new Request(`${origin}${pathname}`, {
              method,
              headers: { 'x-client': 'test' },
            }),
            {
              ASSETS: { fetch: asset },
              CATALOG: {
                fetch: (request: Request) =>
                  new Response(`catalog ${request.url}`),
              },
            },
            {
              waitUntil(task) {
                void task;
              },
            },
          );
        return { manifest, fetch };
      },
    );
  });
}

function storedPath(entryPath: string) {
  return `/${entryPath.split('/').map(encodeURIComponent).join('/')}`;
}

function staticAssets(
  mode: 'auto-trailing-slash' | 'none',
  requests: Request[] = [],
): AssetFetch {
  return request => {
    requests.push(request);
    const { pathname, search } = new URL(request.url);
    for (const { route, html } of documents) {
      const file = storedPath(route.entryPath);
      const canonical =
        mode === 'none' ? file : file.replace(/(?:index)?\.html$/u, '');
      if (pathname === file && file !== canonical) {
        return new Response(null, {
          status: 307,
          headers: {
            location: canonical + search,
            'x-intermediate': 'redirect',
          },
        });
      }
      if (pathname === canonical) {
        return new Response(request.method === 'HEAD' ? null : html, {
          headers: { 'content-type': 'text/html', etag: '"final"' },
        });
      }
    }
    return new Response(null, { status: 404 });
  };
}

it.each(['auto-trailing-slash', 'none'] as const)(
  'serves the exact finalized document for both URL spellings with html_handling=%s',
  mode =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { fetch } = yield* Effect.promise(() => emitWorker());
        for (const { route, html } of documents) {
          const { urlPath, entryPath } = route;
          for (const pathname of urlPath === '/'
            ? ['/']
            : [urlPath, `${urlPath}/`]) {
            for (const method of ['GET', 'HEAD']) {
              const reads: Request[] = [];
              const response = yield* Effect.promise(() =>
                fetch(pathname + query, staticAssets(mode, reads), method),
              );
              expect(response.status, `${method} ${pathname}`).toBe(200);
              expect(response.headers.get('location')).toBeNull();
              expect(response.headers.get('x-intermediate')).toBeNull();
              expect(response.headers.get('etag')).toBe('"final"');
              expect(response.headers.get('access-control-allow-origin')).toBe(
                '*',
              );
              expect(response.headers.get('x-content-type-options')).toBe(
                'nosniff',
              );
              expect(
                response.headers.get('content-security-policy-report-only'),
              ).toContain('default-src');
              if (method === 'HEAD') expect(response.body).toBeNull();
              else
                expect(yield* Effect.promise(() => response.text())).toBe(html);
              expect(reads).toHaveLength(mode === 'none' ? 1 : 2);
              expect(reads[0]?.url).toBe(
                origin + storedPath(entryPath) + query,
              );
              for (const read of reads) {
                expect(read.method).toBe(method);
                expect(read.redirect).toBe('manual');
                expect(new URL(read.url).search).toBe(query);
                expect(read.headers.get('x-client')).toBe('test');
              }
            }
          }
        }
      }),
    ),
);

it('does not use a prefix document, an encoded separator or a platform SPA shell to answer a miss', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { fetch } = yield* Effect.promise(() => emitWorker());
      for (const pathname of [
        '/nope',
        '/en/nope/',
        '/en/xyz/abc',
        '/en/blog/nope/',
        '/en%2Fblog/hello',
        '/en/blog%2Fhello',
      ]) {
        for (const method of ['GET', 'HEAD']) {
          const miss = yield* Effect.promise(() =>
            fetch(pathname + query, () => new Response('wrong shell'), method),
          );
          expect(miss.status, `${method} ${pathname}`).toBe(404);
          expect(miss.headers.get('location')).toBeNull();
          if (method === 'HEAD') expect(miss.body).toBeNull();
        }
      }
      const missing = yield* Effect.promise(() =>
        fetch('/en', request =>
          new URL(request.url).pathname === '/html/main/en/index.html'
            ? new Response(null, { status: 404 })
            : new Response('wrong shell'),
        ),
      );
      expect(missing.status).toBe(404);
      const asset = yield* Effect.promise(() =>
        fetch('/static/main.1234abcd.css', () => new Response('body{}')),
      );
      expect(yield* Effect.promise(() => asset.text())).toBe('body{}');
      expect(asset.headers.get('cache-control')).toContain('immutable');
    }),
  ));

it('keeps canonical redirects inside ASSETS, preserving the original query even on a relative second hop', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { fetch } = yield* Effect.promise(() => emitWorker());
      const reads: string[] = [];
      const response = yield* Effect.promise(() =>
        fetch(`/en/${query}`, request => {
          reads.push(request.url);
          if (reads.length === 1)
            return Response.redirect(`${origin}/html/main/en`, 308);
          if (reads.length === 2)
            return new Response(null, {
              status: 301,
              headers: { location: 'en/' },
            });
          return new Response('English home');
        }),
      );
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.text())).toBe('English home');
      const directory = `${origin}/html/main/en`;
      expect(reads).toEqual([
        `${directory}/index.html${query}`,
        `${directory}${query}`,
        `${directory}/${query}`,
      ]);
    }),
  ));

it('rejects cyclic, invalid, cross-origin and wrong-page document lookups without exposing a redirect', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { fetch } = yield* Effect.promise(() => emitWorker());
      for (const location of [
        'index.html',
        'https://external.example/html/main/en/',
        'https://[',
        '/',
        '/html/main/',
      ]) {
        const reads: string[] = [];
        const response = yield* Effect.promise(() =>
          fetch('/en', request => {
            reads.push(request.url);
            return new Response(null, { status: 302, headers: { location } });
          }),
        );
        expect(response.status).toBe(404);
        expect(response.headers.get('location')).toBeNull();
        expect(reads).toEqual([`${origin}/html/main/en/index.html`]);
      }
      for (const suffixes of [
        ['/', '', '/'],
        ['', '/', '//'],
      ]) {
        let count = 0;
        const loop = yield* Effect.promise(() =>
          fetch('/en', () => {
            const suffix = suffixes[count++];
            if (suffix === undefined)
              throw new Error('Exceeded two redirect hops');
            return Response.redirect(`${origin}/html/main/en${suffix}`, 307);
          }),
        );
        expect(loop.status).toBe(404);
        expect(count).toBe(3);
      }
    }),
  ));

const live = {
  entryName: 'main',
  entryPath: 'html/live.html',
  worker: 'worker/main.js',
  isSSR: true,
};

it('prioritizes SSG over a stale worker and a matching mount while keeping SSR, data, SPA, BFF and service dispatch', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { manifest, fetch } = yield* Effect.promise(() =>
        emitWorker(
          [
            { ...live, urlPath: '/en/' },
            { ...live, urlPath: '/' },
            {
              urlPath: '/app',
              entryName: 'app',
              entryPath: 'app.html',
              isSPA: true,
              isSSR: false,
            },
            ...routes.map(route =>
              route.urlPath === '/en'
                ? { ...route, worker: live.worker, isSSR: true }
                : route,
            ),
          ],
          { mixed: true },
        ),
      );
      for (const route of manifest.routeSpec.routes.slice(3)) {
        expect(route).toMatchObject({
          isSSG: true,
          isSSR: false,
          workerExists: false,
        });
        expect(route.worker).toBeUndefined();
        expect(route.routeDataWorker).toBeUndefined();
      }
      const asset = staticAssets('none');
      expect(
        yield* Effect.promise(() =>
          fetch('/en/?__loader=page', asset).then(response => response.text()),
        ),
      ).toContain('English home');
      expect(
        yield* Effect.promise(() =>
          fetch('/', asset).then(response => response.text()),
        ),
      ).toContain('<h1>Home</h1>');
      for (const [pathname, kind] of [
        ['/en/detail', 'SSR'],
        ['/other', 'SSR'],
        ['/api/items', 'API'],
        ['/catalog/items', 'catalog'],
      ] as const) {
        expect(
          yield* Effect.promise(() =>
            fetch(pathname, asset).then(response => response.text()),
          ),
        ).toBe(`${kind} ${origin}${pathname}`);
      }
      const data = yield* Effect.promise(() =>
        fetch('/blog/hello/123?__loader=page', asset),
      );
      expect(data.status).toBe(200);
      expect(data.headers.get('x-modernjs-response')).toBe('yes');
      expect(yield* Effect.promise(() => data.text())).toBe('Page 123');
      const spa = yield* Effect.promise(() =>
        fetch('/app/settings', request => new Response(request.url)),
      );
      expect(yield* Effect.promise(() => spa.text())).toBe(
        `${origin}/app.html`,
      );
    }),
  ));

it('preserves intentional locale redirects but never identifies a localized SSG page as another mount', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { fetch } = yield* Effect.promise(() =>
        emitWorker([...routes, { ...live, urlPath: '/shop' }], {
          mixed: true,
          localePathRedirect: true,
        }),
      );
      const asset = staticAssets('auto-trailing-slash');
      const home = yield* Effect.promise(() => fetch(`/${query}`, asset));
      expect(home.status).toBe(302);
      expect(home.headers.get('location')).toBe(`/en${query}`);
      for (const pathname of ['/en', '/en/']) {
        const english = yield* Effect.promise(() =>
          fetch(pathname + query, asset),
        );
        expect(english.status).toBe(200);
        expect(yield* Effect.promise(() => english.text())).toContain(
          'English home',
        );
      }
      const unavailable = yield* Effect.promise(() =>
        fetch('/blog/hello?lng=de', asset),
      );
      expect(unavailable.status).toBe(200);
      expect(yield* Effect.promise(() => unavailable.text())).toContain(
        '<h1>Blog</h1>',
      );
      const product = yield* Effect.promise(() =>
        fetch('/shop/products/a%2Fb?lng=de', asset),
      );
      const location = '/shop/de/produkte/a%2Fb?lng=de';
      expect(product.status).toBe(302);
      expect(product.headers.get('location')).toBe(location);
      expect(product.headers.get('vary')).toContain('Accept-Language');
      expect(product.headers.get('cache-control')).toBe('private, no-store');
      const localized = yield* Effect.promise(() => fetch(location, asset));
      expect(yield* Effect.promise(() => localized.text())).toBe(
        `SSR ${origin}${location}`,
      );
      expect(
        (yield* Effect.promise(() => fetch('/en/nope/', asset))).status,
      ).toBe(404);
    }),
  ));
