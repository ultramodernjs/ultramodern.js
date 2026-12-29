import type { ServerRoute } from '@modern-js/types';
import path from 'path';
import { injectResourcePlugin } from '../../src/adapters/node/plugins';
import { createDefaultPlugins, renderPlugin } from '../../src/plugins';
import { createServerBase } from '../../src/serverBase';
import { getDefaultAppContext, getDefaultConfig } from '../helpers';

const pwd = path.join(__dirname, '../fixtures/render/ssr');

async function createSsgServer(routes: ServerRoute[]) {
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
  await server.init();
  return server;
}

it('serves the root directly and strips only a non-root SSG trailing slash', async () => {
  const routes = ['/', '/en', '/blog/hello', '/en/blog/hello'].map(urlPath => ({
    urlPath,
    entryName: 'main',
    entryPath: urlPath.startsWith('/en') ? 'user.html' : 'index.html',
    isSPA: true,
    isSSG: true,
    isSSR: false,
  }));
  const server = await createSsgServer(routes);
  const query = '?x=1&tag=a%2Fb&tag=c+d';
  for (const { urlPath, entryPath } of routes) {
    const target = `${urlPath}${query}`;
    for (const method of ['GET', 'HEAD']) {
      if (urlPath !== '/') {
        const redirect = await server.request(
          `${urlPath}/${query}`,
          { method },
          {},
        );
        expect(redirect.status).toBe(308);
        expect(redirect.headers.get('location')).toBe(target);
      }
      const page = await server.request(target, { method }, {});
      expect(page.status).toBe(200);
      expect(page.headers.get('location')).toBeNull();
      if (method === 'HEAD') expect(page.body).toBeNull();
      else
        expect(await page.text()).toContain(
          entryPath === 'user.html' ? '<h3>User</h3>' : 'Hello Modern',
        );
    }
  }

  for (const pathname of [
    '/nope',
    '/en/nope/',
    '/en/xyz/abc',
    '/en/blog/nope/',
  ]) {
    const miss = await server.request(pathname, {}, {});
    expect(miss.status).toBe(404);
    expect(miss.headers.get('location')).toBeNull();
  }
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
