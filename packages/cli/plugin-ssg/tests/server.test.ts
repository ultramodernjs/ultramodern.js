import { createProdServer } from '@modern-js/prod-server';
import { logger } from '@modern-js/utils';
import { createServer } from '../src/server';
import type { SsgRoute } from '../src/types';

rstest.mock('@modern-js/prod-server', () => ({
  createProdServer: rstest.fn(),
  loadServerPlugins: () => Promise.resolve([]),
}));

const close = rstest.fn();
const requestHandler =
  rstest.fn<(request: Request, bindings: unknown) => Promise<Response>>();
const page = {
  entryName: 'main',
  urlPath: '/',
  entryPath: 'html/main/index.html',
  isSSR: false,
};
const article: SsgRoute = {
  ...page,
  urlPath: '/en/blog/hello',
  output: 'html/main/en/blog/hello/index.html',
};
const serverHeaders = {
  'content-type': 'text/html; charset=UTF-8',
  'x-modernjs-render': 'server',
};
const render = (routes = [article], metaName = 'modern-js') =>
  createServer(
    {
      distDirectory: __dirname,
      metaName,
      serverPlugins: [],
    } as unknown as Parameters<typeof createServer>[0],
    routes,
    [page],
    [],
    {} as Parameters<typeof createServer>[4],
  );

beforeEach(() => {
  requestHandler.mockReset();
  close.mockReset();
  rstest.mocked(createProdServer).mockResolvedValue({
    getRequestHandler: () => requestHandler,
    close,
  } as unknown as Awaited<ReturnType<typeof createProdServer>>);
});
afterEach(() => {
  rstest.restoreAllMocks();
});

it('renders through an SSR-only view, keeping the published route and server bytes intact', () => {
  const html = '<h1>Hello! 🌍</h1><p>A page about x-modern-ssr-fallback</p>';
  requestHandler.mockResolvedValue(
    new Response(html, { headers: serverHeaders }),
  );
  return expect(render())
    .resolves.toEqual([html])
    .then(() => {
      expect(createProdServer).toHaveBeenCalledWith(
        expect.objectContaining({
          staticGenerate: true,
          routes: [{ ...page, isSSR: true, bundle: 'bundles/main.js' }],
        }),
      );
      expect(page.isSSR).toBe(false);
      expect(article.isSSR).toBe(false);
      expect(requestHandler.mock.calls[0]?.[0].url).toBe(
        'http://localhost/en/blog/hello',
      );
      expect(requestHandler.mock.calls[0]?.[1]).toMatchObject({
        node: {
          req: {
            method: 'GET',
            url: article.urlPath,
            headers: { host: 'localhost', 'x-modern-ssg-render': 'true' },
          },
          prerender: {
            entryPath: page.entryPath,
            entryName: page.entryName,
            hydrate: true,
          },
        },
      });
      expect(close).toHaveBeenCalledTimes(1);
    });
});

it.each([
  ['client', { 'x-modernjs-render': 'client' }],
  ['missing marker', { 'content-type': 'text/html' }],
  ['data', { ...serverHeaders, 'content-type': 'application/json' }],
  ['fallback', { ...serverHeaders, 'x-modern-ssr-fallback': '1;reason=error' }],
  ['empty fallback header', { ...serverHeaders, 'x-modern-ssr-fallback': '' }],
] as const)(
  'rejects a 200 %s before publication and cancels its body',
  (_, headers) => {
    const cancel = rstest.fn();
    requestHandler.mockResolvedValue(
      new Response(new ReadableStream({ cancel }), { headers }),
    );
    return expect(render())
      .rejects.toThrow(/\/en\/blog\/hello: Expected server-rendered HTML/)
      .then(() => {
        expect(cancel).toHaveBeenCalledTimes(1);
      });
  },
);

it('uses the same custom framework fallback header as the renderer', () => {
  requestHandler.mockResolvedValue(
    new Response('shell', {
      headers: { ...serverHeaders, 'x-site-ssr-fallback': '1;reason=header' },
    }),
  );
  return expect(render([article], 'site-js')).rejects.toThrow(
    'SSR fallback: 1;reason=header',
  );
});

it('rejects a server marker without a document body', () => {
  requestHandler.mockResolvedValue(
    new Response(null, { headers: serverHeaders }),
  );
  return expect(render()).rejects.toThrow('/en/blog/hello');
});

it.each(['request', 'stream'])(
  'retains the URL and underlying %s failure',
  stage => {
    const cause = new Error('article failed');
    if (stage === 'request') {
      requestHandler.mockRejectedValue(cause);
    } else {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('<html>partial'));
        },
        pull(controller) {
          controller.error(cause);
        },
      });
      requestHandler.mockResolvedValue(
        new Response(body, { headers: serverHeaders }),
      );
    }
    return expect(render()).rejects.toMatchObject({
      message: 'SSG render failed for /en/blog/hello: article failed',
      cause,
    });
  },
);

it('warns and skips intentional HTTP errors and redirects without shifting later documents', () => {
  const warn = rstest.spyOn(logger, 'warn').mockImplementation(() => {});
  const statuses = [307, 404, 500];
  const cancel = rstest.fn();
  for (const status of statuses) {
    requestHandler.mockResolvedValueOnce(
      new Response(new ReadableStream({ cancel }), { status }),
    );
  }
  requestHandler.mockResolvedValueOnce(
    new Response('<h1>Article</h1>', { headers: serverHeaders }),
  );
  const skipped = statuses.map(status => ({
    ...article,
    urlPath: `/skip/${status}`,
  }));
  return expect(render([...skipped, article]))
    .resolves.toEqual([undefined, undefined, undefined, '<h1>Article</h1>'])
    .then(() => {
      expect(cancel).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls).toEqual(
        statuses.map(status => [
          `Skipping SSG route /skip/${status}: received HTTP ${status}.`,
        ]),
      );
    });
});

it('drains in-flight siblings on failure without starting another batch', () => {
  const events: string[] = [];
  close.mockImplementation(() => {
    events.push('closed');
  });
  requestHandler.mockRejectedValueOnce(new Error('broken page'));
  requestHandler.mockImplementation(request =>
    Promise.resolve(
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              return new Response(request.url).text().then(url => {
                events.push(url);
                controller.close();
              });
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: serverHeaders },
      ),
    ),
  );
  const routes = Array.from({ length: 11 }, (_, index) => ({
    ...article,
    urlPath: `/article/${index}`,
  }));
  return expect(render(routes))
    .rejects.toThrow('/article/0: broken page')
    .then(() => {
      expect(requestHandler).toHaveBeenCalledTimes(10);
      expect(events.pop()).toBe('closed');
      expect(events.sort()).toEqual(
        routes.slice(1, 10).map(route => `http://localhost${route.urlPath}`),
      );
    });
});
