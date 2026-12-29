import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRender } from '../../src/plugins/render/render';
import type { RenderOptions, ServerManifest } from '../../src/types';

const route = {
  entryName: 'main',
  urlPath: '/',
  entryPath: 'index.html',
  isSSR: true,
};
const shell = '<html><head></head><body>client</body></html>';
const monitors = {
  push: rstest.fn(),
  error: rstest.fn(),
  warn: rstest.fn(),
  debug: rstest.fn(),
  info: rstest.fn(),
  trace: rstest.fn(),
  timing: rstest.fn(),
  counter: rstest.fn(),
};

async function render(
  serverManifest: ServerManifest,
  {
    request = new Request('http://localhost/en/blog/hello'),
    setup,
    context,
  }: {
    request?: Request;
    setup?: Partial<Parameters<typeof createRender>[0]>;
    context?: Partial<RenderOptions>;
  } = {},
) {
  const handler = await createRender({
    pwd: '',
    routes: [route],
    staticGenerate: true,
    config: {},
    ...setup,
  });
  return handler(request, {
    serverManifest,
    templates: { 'main-/': shell },
    monitors,
    ...context,
  });
}

describe('render bundle interop', () => {
  const handler = `async (request, options) => new Response(
    '<h1>' + new URL(request.url).pathname + '</h1>' + options.staticGenerate,
    { headers: { 'content-type': 'text/html' } }
  )`;
  it.each([
    // Rspack exposes getters on the object it assigns to module.exports.
    // Node cannot discover a named export from this shape.
    [
      'wrapped.cjs',
      `const api = {}; Object.defineProperty(api, 'requestHandler', { get: () => Promise.resolve(${handler}) }); module.exports = api;`,
    ],
    ['named.cjs', `exports.requestHandler = ${handler};`],
    [
      'named.mjs',
      `export const requestHandler = Promise.resolve(${handler}); export default { requestHandler: () => { throw Error('wrong handler'); } };`,
    ],
  ])('renders the actual Node namespace for %s', async (file, source) => {
    const directory = await mkdtemp(join(tmpdir(), 'modern-ssg-interop-'));
    try {
      await writeFile(join(directory, file), source);
      // Import inside Node, before the test runner can unwrap the namespace.
      const importer = join(directory, 'importer.mjs');
      await writeFile(
        importer,
        `import * as bundle from './${file}'; export { bundle };`,
      );
      const { bundle } = await import(pathToFileURL(importer).href);
      if (file === 'wrapped.cjs') {
        expect(bundle.requestHandler).toBeUndefined();
        expect(await bundle.default.requestHandler).toBeTypeOf('function');
      } else {
        expect(await bundle.requestHandler).toBeTypeOf('function');
      }
      const response = await render({ renderBundles: { main: bundle } });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-modernjs-render')).toBe('server');
      expect(response.headers.get('content-type')).toBe('text/html');
      expect(await response.text()).toBe('<h1>/en/blog/hello</h1>true');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects missing and malformed handlers instead of returning the shell', async () => {
    await expect(render({})).rejects.toThrow('renderBundle main');
    for (const main of [
      {},
      { default: { requestHandler: Promise.resolve(7) } },
    ]) {
      await expect(
        render({ renderBundles: { main } } as ServerManifest),
      ).rejects.toThrow('no callable requestHandler');
    }
  });

  it('retains a rejected handler export even when a default is present', async () => {
    const error = new Error('bootstrap failed');
    await expect(
      render({
        renderBundles: {
          main: {
            requestHandler: Promise.reject(error),
            default: { requestHandler: async () => new Response('wrong') },
          },
        },
      }),
    ).rejects.toBe(error);
  });
});

describe('trusted prerender policy', () => {
  it.each([false, true])(
    'does not select a private template or disable hydration from headers (staticGenerate: %s)',
    async staticGenerate => {
      const response = await render(
        {
          renderBundles: {
            main: {
              requestHandler: async (_, { resource }) => {
                expect(resource.route).toBe(route);
                expect(resource.route.hydrate).toBeUndefined();
                return new Response(resource.htmlTemplate);
              },
            },
          },
        },
        {
          setup: { staticGenerate },
          request: new Request('http://localhost/news', {
            headers: {
              'x-modern-ssg-render': 'true',
              'x-modern-ssg-hydrate': 'false',
            },
          }),
        },
      );
      expect(response.headers.get('x-modernjs-render')).toBe('server');
      expect(await response.text()).toBe(shell);
    },
  );

  it('propagates thrown SSR errors, but keeps live fallback under a spoofed SSG header', async () => {
    const error = new Error('render failed');
    const main = {
      requestHandler: () => {
        throw error;
      },
    };
    const manifest = { renderBundles: { main } };
    await expect(render(manifest)).rejects.toBe(error);
    const response = await render(manifest, {
      setup: { staticGenerate: false },
      request: new Request('http://localhost/', {
        headers: { 'x-modern-ssg-render': 'true' },
      }),
    });
    expect(response.headers.get('x-modernjs-render')).toBe('client');
    expect(response.headers.get('x-modern-ssr-fallback')).toBe(
      '1;reason=error',
    );
    expect(await response.text()).toContain('<body>client</body>');
  });

  it('rejects an absent route or template rather than synthesizing an application 404', async () => {
    await expect(render({}, { setup: { routes: [] } })).rejects.toThrow(
      'No render route',
    );
    await expect(render({}, { context: { templates: {} } })).rejects.toThrow(
      'No HTML template',
    );
  });

  it('rejects explicit client rendering from config, query or middleware', async () => {
    const requestHandler = rstest.fn(async () => new Response('unused'));
    const manifest = { renderBundles: { main: { requestHandler } } };
    await expect(
      render(manifest, { setup: { routes: [{ ...route, isSSR: false }] } }),
    ).rejects.toThrow('client rendering');
    await expect(
      render(manifest, {
        setup: { forceCSR: true },
        request: new Request('http://localhost/?csr=1'),
      }),
    ).rejects.toThrow('client rendering');
    await expect(
      render(manifest, { context: { contextForceCSR: 'yes' } }),
    ).rejects.toThrow('client rendering');
    expect(requestHandler).not.toHaveBeenCalled();
  });

  it.each(['/not-matched', '/en/blog/hello'])(
    'rejects ssrByRouteIds exclusion for %s only during generation',
    async path => {
      const manifest = {
        nestedRoutesJson: { main: [{ path: '/en/blog/hello', id: 'article' }] },
      };
      const request = new Request(`http://localhost${path}`);
      const setup = { config: { server: { ssrByRouteIds: ['home'] } } };
      await expect(render(manifest, { setup, request })).rejects.toThrow(
        'ssrByRouteIds',
      );
      const live = await render(manifest, {
        request,
        setup: { ...setup, staticGenerate: false },
      });
      expect(live.headers.get('x-modernjs-render')).toBe('client');
      expect(await live.text()).toBe(shell);
    },
  );

  it('executes a live RSC client fallback once, never during prerender', async () => {
    const renderRscStreamHandler = rstest.fn(async () => new Response(shell));
    const manifest = {
      nestedRoutesJson: { main: [{ path: '/en/blog/hello', id: 'article' }] },
      renderBundles: { main: { renderRscStreamHandler } },
    };
    const setup = {
      routes: [{ ...route, isRSC: true }],
      config: { server: { ssrByRouteIds: ['home'] } },
    };
    await expect(render(manifest, { setup })).rejects.toThrow('ssrByRouteIds');
    expect(renderRscStreamHandler).not.toHaveBeenCalled();
    const live = await render(manifest, {
      setup: { ...setup, staticGenerate: false },
    });
    expect(await live.text()).toBe(shell);
    expect(renderRscStreamHandler).toHaveBeenCalledTimes(1);
  });

  it('does not relabel client results or application redirects as server HTML', async () => {
    for (const result of [
      new Response(shell, { headers: { 'x-modernjs-render': 'client' } }),
      Response.redirect('http://localhost/target', 307),
    ]) {
      const main = { requestHandler: async () => result };
      const response = await render({ renderBundles: { main } });
      expect(response.status).toBe(result.status);
      expect(response.headers.get('x-modernjs-render')).toBe(
        result.ok ? 'client' : null,
      );
    }
  });

  it('uses the handler for the current build, not a request-time cache', async () => {
    const strategy = rstest.fn(() => false as const);
    const main = { requestHandler: async () => new Response('<p>current</p>') };
    const response = await render(
      { renderBundles: { main } },
      {
        setup: { cacheConfig: { strategy } },
      },
    );
    expect(strategy).not.toHaveBeenCalled();
    expect(await response.text()).toBe('<p>current</p>');
  });

  it('keeps loader data distinct from a document', async () => {
    const response = await render(
      {
        loaderBundles: {
          main: {
            routes: [],
            handleRequest: async () => Response.json({ article: 'hello' }),
          },
        },
      },
      { request: new Request('http://localhost/?__loader=page') },
    );
    expect(response.headers.has('x-modernjs-render')).toBe(false);
    expect(await response.json()).toEqual({ article: 'hello' });
  });

  it('does not overwrite an explicit data content type from a custom handler during generation', async () => {
    const main = {
      requestHandler: async () => Response.json({ article: 'hello' }),
    };
    const response = await render({ renderBundles: { main } });
    expect(response.headers.get('content-type')).toBe('application/json');
  });
});
