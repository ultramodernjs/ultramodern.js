import type { ServerRoute } from '@modern-js/types';
import { Context } from 'hono';
import { useHonoContext } from '../../src/context';
import { dataHandler } from '../../src/plugins/render/dataHandler';
import type { ServerManifest } from '../../src/types';

describe('dataHandler', () => {
  it('runs server loader bundles inside the request Hono context', async () => {
    const request = new Request('http://localhost/?__loader=page');
    const serverContext = new Context(request);
    const routeInfo = {
      urlPath: '/',
      entryName: 'main',
      entryPath: 'index.html',
      isSPA: true,
      isSSR: true,
    } satisfies ServerRoute;
    const serverManifest = {
      loaderBundles: {
        main: {
          routes: [],
          handleRequest: async () => {
            expect(useHonoContext()).toBe(serverContext);

            return new Response('ok');
          },
        },
      },
    } satisfies ServerManifest;

    const response = await dataHandler(request, {
      pwd: '',
      html: '',
      routeInfo,
      staticGenerate: false,
      config: {},
      serverManifest,
      loaderContext: new Map(),
      serverContext,
      params: {},
      monitors: {
        push() {},
        error() {},
        warn() {},
        debug() {},
        info() {},
        trace() {},
        timing() {},
        counter() {},
      },
      onError() {},
      onTiming() {},
      serverRoutes: [routeInfo],
    });

    expect(await response?.text()).toBe('ok');
  });
});
