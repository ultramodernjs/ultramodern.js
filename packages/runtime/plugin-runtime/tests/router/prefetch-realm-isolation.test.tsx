import { createRouterPrefetchPolicy } from '@modern-js/runtime-extensions/router-prefetch-policy';
import {
  createMemoryRouter,
  type RouteObject,
  RouterProvider,
} from '@modern-js/runtime-utils/router';
import { render, waitFor } from '@testing-library/react';
import React, { act } from 'react';
import {
  getInitialContext,
  InternalRuntimeContext,
  type TInternalRuntimeContext,
} from '../../src/core/context';
import { Link } from '../../src/router';
import type { RouteAssets } from '../../src/router/runtime/types';

declare let __webpack_public_path__: string;
const originalPublicPath = __webpack_public_path__;

const createRoutes = (id: string): RouteObject[] => [
  {
    id: `root-${id}`,
    path: '/',
    element: <Link to={id}>Warm route</Link>,
  },
  { id, path: id, element: <h1>{id}</h1> },
];

const renderRealm = (
  routes: RouteObject[],
  realm: TInternalRuntimeContext,
  chunkLoader: (chunkId: string) => Promise<void>,
  publicPath: string,
) => {
  rstest.stubGlobal('__webpack_chunk_load_test__', chunkLoader);
  __webpack_public_path__ = publicPath;
  const router = createMemoryRouter(routes);
  return render(
    <InternalRuntimeContext.Provider value={realm}>
      <RouterProvider router={router} />
    </InternalRuntimeContext.Provider>,
  );
};

const createRealm = (routes: RouteObject[], routeAssets: RouteAssets) => ({
  ...getInitialContext(true, { routeAssets }),
  linkPrefetchPolicy: createRouterPrefetchPolicy(),
  routes,
});

describe('route prefetch cache realms', () => {
  afterEach(() => {
    __webpack_public_path__ = originalPublicPath;
    rstest.unstubAllGlobals();
  });

  test('does not share identical route chunks across app runtime realms', async () => {
    const routeId = 'realm-route';
    const routes = createRoutes(routeId);
    const loader = rstest.fn(() => Promise.resolve());
    const first = renderRealm(
      routes,
      createRealm(routes, { [routeId]: { assets: [], chunkIds: ['shared'] } }),
      loader,
      '/',
    );
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
    first.unmount();

    const second = renderRealm(
      routes,
      createRealm(routes, { [routeId]: { assets: [], chunkIds: ['shared'] } }),
      loader,
      '/',
    );
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
    second.unmount();
  });

  test('warms changed route module inputs in the same runtime realm', async () => {
    const routeId = 'mutated-assets-route';
    let rerenderLink = () => {};
    const WarmupLink = () => {
      const [, setGeneration] = React.useState(0);
      rerenderLink = () => setGeneration(generation => generation + 1);
      return <Link to={routeId}>Warm route</Link>;
    };
    const routes = createRoutes(routeId);
    const root = routes[0];
    if (root === undefined) throw new Error('Missing root route');
    root.element = <WarmupLink />;
    const routeAssets: RouteAssets = {
      [routeId]: { assets: [], chunkIds: ['chunk-v1'] },
    };
    const realm = createRealm(routes, routeAssets);
    const loader = rstest.fn(() => Promise.resolve());
    const rendered = renderRealm(routes, realm, loader, '/same/');

    await waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(1);
      expect(loader).toHaveBeenNthCalledWith(1, 'chunk-v1');
    });

    routeAssets[routeId] = {
      assets: [],
      chunkIds: ['chunk-v2'],
    };
    act(() => rerenderLink());

    await waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(2);
      expect(loader).toHaveBeenNthCalledWith(2, 'chunk-v2');
    });

    const nextLoader = rstest.fn(() => Promise.resolve());
    rstest.stubGlobal('__webpack_chunk_load_test__', nextLoader);
    act(() => rerenderLink());

    await waitFor(() => {
      expect(nextLoader).toHaveBeenCalledTimes(1);
      expect(nextLoader).toHaveBeenCalledWith('chunk-v2');
    });

    __webpack_public_path__ = '/next/';
    act(() => rerenderLink());

    await waitFor(() => {
      expect(nextLoader).toHaveBeenCalledTimes(2);
      expect(nextLoader).toHaveBeenNthCalledWith(2, 'chunk-v2');
    });
    rendered.unmount();
  });

  test('drops a queued stale asset generation before a slot opens', async () => {
    const blockerIds = Array.from(
      { length: 4 },
      (_, index) => `queued-blocker-${index}`,
    );
    const routeId = 'queued-target';
    let rerenderTarget = () => {};
    const TargetLink = () => {
      const [, setGeneration] = React.useState(0);
      rerenderTarget = () => setGeneration(generation => generation + 1);
      return <Link to={routeId}>Target</Link>;
    };
    const routes: RouteObject[] = [
      {
        id: 'queued-root',
        path: '/',
        element: (
          <>
            {blockerIds.map(id => (
              <Link key={id} to={id}>
                {id}
              </Link>
            ))}
            <TargetLink />
          </>
        ),
      },
      ...blockerIds.map(id => ({ id, path: id, element: <h1>{id}</h1> })),
      { id: routeId, path: routeId, element: <h1>{routeId}</h1> },
    ];
    const routeAssets: RouteAssets = Object.fromEntries([
      ...blockerIds.map(id => [id, { assets: [], chunkIds: [`${id}-chunk`] }]),
      [routeId, { assets: [], chunkIds: ['stale-target-chunk'] }],
    ]);
    const realm = createRealm(routes, routeAssets);
    const resolvers: Array<() => void> = [];
    const loader = rstest.fn(
      () =>
        new Promise<void>(resolve => {
          resolvers.push(resolve);
        }),
    );
    const rendered = renderRealm(routes, realm, loader, '/queued/');

    await waitFor(() => expect(loader).toHaveBeenCalledTimes(4));
    expect(loader).not.toHaveBeenCalledWith('stale-target-chunk');

    routeAssets[routeId] = {
      assets: [],
      chunkIds: ['fresh-target-chunk'],
    };
    act(() => rerenderTarget());
    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(5);
      expect(loader).toHaveBeenNthCalledWith(5, 'fresh-target-chunk');
      expect(loader).not.toHaveBeenCalledWith('stale-target-chunk');
    });

    await act(async () => {
      resolvers.splice(0).forEach(resolve => resolve());
      await Promise.resolve();
      await Promise.resolve();
    });
    rendered.unmount();
  });
});
