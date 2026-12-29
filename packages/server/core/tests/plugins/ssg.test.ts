import type { ServerRoute } from '@modern-js/types';
import path from 'path';
import { injectResourcePlugin } from '../../src/adapters/node/plugins';
import { createDefaultPlugins, renderPlugin } from '../../src/plugins';
import { createServerBase } from '../../src/serverBase';
import { getDefaultAppContext, getDefaultConfig } from '../helpers';

const pwd = path.join(__dirname, '../fixtures/render/ssr');

function createSsgServer(routes: ServerRoute[]) {
  const server = createServerBase({
    pwd,
    routes,
    config: getDefaultConfig(),
    appContext: getDefaultAppContext(),
  });
  server.addPlugins([
    ...createDefaultPlugins({ logger: false }),
    injectResourcePlugin(),
    renderPlugin(),
  ]);
  return server.init().then(() => server);
}

describe('exact localized SSG documents', () => {
  const routes = ['/', '/en', '/blog/hello', '/en/blog/hello'].map(urlPath => ({
    urlPath,
    entryName: 'main',
    entryPath: urlPath.startsWith('/en') ? 'user.html' : 'index.html',
    isSPA: true,
    isSSG: true,
    isSSR: false,
  }));
  const query = '?x=1&tag=a%2Fb&tag=c+d';
  let server: Awaited<ReturnType<typeof createSsgServer>>;
  beforeAll(() =>
    createSsgServer(routes).then(instance => {
      server = instance;
    }),
  );

  for (const method of ['GET', 'HEAD']) {
    it.each(routes)(
      `${method} serves $urlPath directly`,
      ({ urlPath, entryPath }) =>
        Promise.resolve(
          server.request(`${urlPath}${query}`, { method }, {}),
        ).then(page => {
          expect(page.status).toBe(200);
          expect(page.headers.get('location')).toBeNull();
          if (method === 'HEAD') {
            expect(page.body).toBeNull();
            return;
          }
          return expect(page.text()).resolves.toContain(
            entryPath === 'user.html' ? '<h3>User</h3>' : 'Hello Modern',
          );
        }),
    );
    it.each(routes.filter(route => route.urlPath !== '/'))(
      `${method} strips a trailing slash from $urlPath/ without changing the query`,
      ({ urlPath }) =>
        Promise.resolve(
          server.request(`${urlPath}/${query}`, { method }, {}),
        ).then(redirect => {
          expect(redirect.status).toBe(308);
          expect(redirect.headers.get('location')).toBe(`${urlPath}${query}`);
        }),
    );
  }
  it.each(['/nope', '/en/nope/', '/en/xyz/abc', '/en/blog/nope/'])(
    'does not serve a prefix match for %s',
    pathname =>
      Promise.resolve(server.request(pathname, {}, {})).then(miss => {
        expect(miss.status).toBe(404);
        expect(miss.headers.get('location')).toBeNull();
      }),
  );
});

it.each([false, true, undefined])(
  'matches SSG paths exactly with entry SSR=%s',
  async isSSR => {
    const [entry, page]: [ServerRoute, ServerRoute] = require(
      path.join(pwd, 'route.json'),
    );
    const routes = [
      ...(isSSR === undefined ? [] : [{ ...entry, isSSR }]),
      { ...page, urlPath: '/blog', isSSR: false, isSSG: true },
    ];
    const server = await createSsgServer(routes);

    const pageResponse = await server.request('/blog', {}, {});
    expect(pageResponse.status).toBe(200);
    expect(await pageResponse.text()).toContain('<h3>User</h3>');

    for (const search of ['', '?preview=1&tag=a%2Fb&tag=c+d']) {
      const redirect = await server.request(`/blog/${search}`, {}, {});
      expect(redirect.status).toBe(308);
      const location = redirect.headers.get('location');
      expect(location).toBe(`/blog${search}`);
      const redirectedPage = await server.request(location!, {}, {});
      expect(redirectedPage.status).toBe(200);
      expect(await redirectedPage.text()).toContain('<h3>User</h3>');
    }

    const response = await server.request('/blog/does-not-exist', {}, {});
    expect(response.status).toBe(isSSR === undefined ? 404 : 200);
    if (isSSR !== undefined) {
      expect(await response.text()).toContain(
        isSSR ? 'SSR Render' : 'Hello Modern',
      );
    }
  },
);
