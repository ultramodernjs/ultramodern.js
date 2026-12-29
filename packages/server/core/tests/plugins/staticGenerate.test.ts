import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { fs, upath } from '@modern-js/utils';
import { createRender } from '../../src/plugins/render/render';
import type { RenderOptions, ServerManifest } from '../../src/types';

const { join } = process.platform === 'win32' ? upath.win32 : upath.posix;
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

function render(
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
  return createRender({
    pwd: '',
    routes: [route],
    staticGenerate: true,
    config: {},
    ...setup,
  }).then(handler =>
    handler(request, {
      serverManifest,
      templates: { 'main-/': shell },
      monitors,
      ...context,
    }),
  );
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
  ])('renders the actual Node namespace for %s', (file, source) => {
    const directory = fs.mkdtempSync(join(tmpdir(), 'modern-ssg-interop-'));
    return Promise.try(() => {
      fs.writeFileSync(join(directory, file), source);
      // Import inside Node, before the test runner can unwrap the namespace.
      const importer = join(directory, 'importer.mjs');
      fs.writeFileSync(
        importer,
        `import * as bundle from './${file}'; export { bundle };`,
      );
      return import(pathToFileURL(importer).href);
    })
      .then(({ bundle }) => {
        if (file === 'wrapped.cjs')
          expect(bundle.requestHandler).toBeUndefined();
        const exported =
          file === 'wrapped.cjs'
            ? bundle.default.requestHandler
            : bundle.requestHandler;
        return expect(Promise.resolve(exported))
          .resolves.toBeTypeOf('function')
          .then(() => render({ renderBundles: { main: bundle } }));
      })
      .then(response => {
        expect(response.status).toBe(200);
        expect(response.headers.get('x-modernjs-render')).toBe('server');
        expect(response.headers.get('content-type')).toBe('text/html');
        return expect(response.text()).resolves.toBe(
          '<h1>/en/blog/hello</h1>true',
        );
      })
      .finally(() => fs.rmSync(directory, { recursive: true, force: true }));
  });

  it('rejects a missing render bundle instead of returning the shell', () =>
    expect(render({})).rejects.toThrow('renderBundle main'));

  it.each([{}, { default: { requestHandler: Promise.resolve(7) } }])(
    'rejects a malformed handler instead of returning the shell: %o',
    main =>
      expect(
        render({ renderBundles: { main } } as ServerManifest),
      ).rejects.toThrow('no callable requestHandler'),
  );

  it('retains a rejected handler export even when a default is present', () => {
    const error = new Error('bootstrap failed');
    return expect(
      render({
        renderBundles: {
          main: {
            requestHandler: Promise.reject(error),
            default: {
              requestHandler: () => Promise.resolve(new Response('wrong')),
            },
          },
        },
      }),
    ).rejects.toBe(error);
  });
});

describe('trusted prerender policy', () => {
  it.each([false, true])(
    'does not select a private template or disable hydration from headers (staticGenerate: %s)',
    staticGenerate =>
      render(
        {
          renderBundles: {
            main: {
              requestHandler: (_, { resource }) => {
                expect(resource.route).toBe(route);
                expect(resource.route.hydrate).toBeUndefined();
                return Promise.resolve(new Response(resource.htmlTemplate));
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
      ).then(response => {
        expect(response.headers.get('x-modernjs-render')).toBe('server');
        return expect(response.text()).resolves.toBe(shell);
      }),
  );

  it('propagates thrown SSR errors, but keeps live fallback under a spoofed SSG header', () => {
    const error = new Error('render failed');
    const main = {
      requestHandler: () => {
        throw error;
      },
    };
    const manifest = { renderBundles: { main } };
    return expect(render(manifest))
      .rejects.toBe(error)
      .then(() =>
        render(manifest, {
          setup: { staticGenerate: false },
          request: new Request('http://localhost/', {
            headers: { 'x-modern-ssg-render': 'true' },
          }),
        }),
      )
      .then(response => {
        expect(response.headers.get('x-modernjs-render')).toBe('client');
        expect(response.headers.get('x-modern-ssr-fallback')).toBe(
          '1;reason=error',
        );
        return expect(response.text()).resolves.toContain(
          '<body>client</body>',
        );
      });
  });

  it('rejects an absent route or template rather than synthesizing an application 404', () =>
    expect(render({}, { setup: { routes: [] } }))
      .rejects.toThrow('No render route')
      .then(() =>
        expect(render({}, { context: { templates: {} } })).rejects.toThrow(
          'No HTML template',
        ),
      ));

  it('rejects explicit client rendering from config, query or middleware', () => {
    const requestHandler = rstest.fn(() =>
      Promise.resolve(new Response('unused')),
    );
    const manifest = { renderBundles: { main: { requestHandler } } };
    return expect(
      render(manifest, { setup: { routes: [{ ...route, isSSR: false }] } }),
    )
      .rejects.toThrow('client rendering')
      .then(() =>
        expect(
          render(manifest, {
            setup: { forceCSR: true },
            request: new Request('http://localhost/?csr=1'),
          }),
        ).rejects.toThrow('client rendering'),
      )
      .then(() =>
        expect(
          render(manifest, { context: { contextForceCSR: 'yes' } }),
        ).rejects.toThrow('client rendering'),
      )
      .then(() => {
        expect(requestHandler).not.toHaveBeenCalled();
      });
  });

  it.each(['/not-matched', '/en/blog/hello'])(
    'rejects ssrByRouteIds exclusion for %s only during generation',
    path => {
      const manifest = {
        nestedRoutesJson: { main: [{ path: '/en/blog/hello', id: 'article' }] },
      };
      const request = new Request(`http://localhost${path}`);
      const setup = { config: { server: { ssrByRouteIds: ['home'] } } };
      return expect(render(manifest, { setup, request }))
        .rejects.toThrow('ssrByRouteIds')
        .then(() =>
          render(manifest, {
            request,
            setup: { ...setup, staticGenerate: false },
          }),
        )
        .then(live => {
          expect(live.headers.get('x-modernjs-render')).toBe('client');
          return expect(live.text()).resolves.toBe(shell);
        });
    },
  );

  it('executes a live RSC client fallback once, never during prerender', () => {
    const renderRscStreamHandler = rstest.fn(() =>
      Promise.resolve(new Response(shell)),
    );
    const manifest = {
      nestedRoutesJson: { main: [{ path: '/en/blog/hello', id: 'article' }] },
      renderBundles: { main: { renderRscStreamHandler } },
    };
    const setup = {
      routes: [{ ...route, isRSC: true }],
      config: { server: { ssrByRouteIds: ['home'] } },
    };
    return expect(render(manifest, { setup }))
      .rejects.toThrow('ssrByRouteIds')
      .then(() => {
        expect(renderRscStreamHandler).not.toHaveBeenCalled();
        return render(manifest, { setup: { ...setup, staticGenerate: false } });
      })
      .then(live => live.text())
      .then(html => {
        expect(html).toBe(shell);
        expect(renderRscStreamHandler).toHaveBeenCalledTimes(1);
      });
  });

  it.each([
    new Response(shell, { headers: { 'x-modernjs-render': 'client' } }),
    Response.redirect('http://localhost/target', 307),
  ])(
    'does not relabel a $status client result or application redirect as server HTML',
    result => {
      const main = { requestHandler: () => Promise.resolve(result) };
      return render({ renderBundles: { main } }).then(response => {
        expect(response.status).toBe(result.status);
        expect(response.headers.get('x-modernjs-render')).toBe(
          result.ok ? 'client' : null,
        );
      });
    },
  );

  it('uses the handler for the current build, not a request-time cache', () => {
    const strategy = rstest.fn(() => false as const);
    const main = {
      requestHandler: () => Promise.resolve(new Response('<p>current</p>')),
    };
    return render(
      { renderBundles: { main } },
      {
        setup: { cacheConfig: { strategy } },
      },
    ).then(response => {
      expect(strategy).not.toHaveBeenCalled();
      return expect(response.text()).resolves.toBe('<p>current</p>');
    });
  });

  it('keeps loader data distinct from a document', () =>
    render(
      {
        loaderBundles: {
          main: {
            routes: [],
            handleRequest: () =>
              Promise.resolve(Response.json({ article: 'hello' })),
          },
        },
      },
      { request: new Request('http://localhost/?__loader=page') },
    ).then(response => {
      expect(response.headers.has('x-modernjs-render')).toBe(false);
      return expect(response.json()).resolves.toEqual({ article: 'hello' });
    }));

  it('does not overwrite an explicit data content type from a custom handler during generation', () => {
    const main = {
      requestHandler: () =>
        Promise.resolve(Response.json({ article: 'hello' })),
    };
    return render({ renderBundles: { main } }).then(response => {
      expect(response.headers.get('content-type')).toBe('application/json');
    });
  });
});
