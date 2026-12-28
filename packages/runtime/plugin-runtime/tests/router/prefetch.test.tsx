import { createRouterPrefetchPolicy } from '@modern-js/runtime-extensions/router-prefetch-policy';
import {
  createMemoryRouter,
  type LoaderFunctionArgs,
  type RouteObject,
  RouterProvider,
} from '@modern-js/runtime-utils/router';
import { fireEvent, render, waitFor } from '@testing-library/react';
import React, { act } from 'react';
import { RenderLevel } from '../../src/core/constants';
import { InternalRuntimeContext } from '../../src/core/context';
import { Link, NavLink } from '../../src/router';

declare global {
  var __webpack_chunk_load_test__:
    | ((chunkId: string) => Promise<void>)
    | undefined;
  var __webpack_public_path_test__: string | undefined;
}

let mockRoutes: RouteObject[] = [];
let mockRouteManifest: ReturnType<typeof createRouteAssets> = {
  routeAssets: {},
};
const mockRuntimeContext: {
  linkPrefetchPolicy: ReturnType<typeof createRouterPrefetchPolicy> | undefined;
  routes: RouteObject[];
  routeManifest: typeof mockRouteManifest;
} = {
  linkPrefetchPolicy: undefined,
  get routes() {
    return mockRoutes;
  },
  get routeManifest() {
    return mockRouteManifest;
  },
};

type IntersectionCallback = (
  entries: Pick<IntersectionObserverEntry, 'isIntersecting'>[],
) => void;

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];

  private callback: IntersectionCallback;

  constructor(callback: IntersectionCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }

  observe = rstest.fn();
  disconnect = rstest.fn();
  unobserve = rstest.fn();
  takeRecords = () => [];

  trigger(isIntersecting = true) {
    this.callback([{ isIntersecting }]);
  }
}

rstest.mock('react', () => {
  const originalModule = rstest.requireActual<typeof React>('react');
  const originContext = originalModule.useContext;
  const mockedUseContext = (context: React.Context<unknown>) => {
    if (context === InternalRuntimeContext) {
      return mockRuntimeContext;
    }

    return originContext(context);
  };
  return {
    ...originalModule,
    useContext: mockedUseContext,
    default: {
      ...originalModule,
      useContext: mockedUseContext,
    },
  };
});

const createRouteAssets = (routes: RouteObject[]) => {
  const routeAssets: Record<string, { chunkIds: string[]; assets: string[] }> =
    {};

  for (const route of routes) {
    if (route.id !== undefined && route.id !== '') {
      routeAssets[route.id] = {
        chunkIds: [route.id],
        assets: [route.id],
      };
    }
  }

  return {
    routeAssets,
  };
};

const setRoutes = (routes: RouteObject[]) => {
  mockRoutes = routes;
  mockRouteManifest = createRouteAssets(routes);
};

const renderRouter = (routes: RouteObject[]) => {
  setRoutes(routes);

  const router = createMemoryRouter(routes);
  return render(<RouterProvider router={router} />);
};

const createTargetRoute = (
  id: string,
  options: Partial<RouteObject> = {},
): RouteObject => ({
  id,
  path: id,
  loader: (_args: LoaderFunctionArgs) => null,
  element: <h1>{id}</h1>,
  ...options,
});

const removePrefetchLinks = () => {
  document
    .querySelectorAll('link[rel="prefetch"][as="fetch"]')
    .forEach(link => link.remove());
};

const setConnection = (connection: unknown) => {
  Object.defineProperty(global.navigator, 'connection', {
    configurable: true,
    value: connection,
  });
};

describe('prefetch', () => {
  const intentEvents: Array<'focus' | 'mouseEnter' | 'touchStart'> = [
    'focus',
    'mouseEnter',
    'touchStart',
  ];
  const preserve = (target: object, key: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    return () => {
      if (descriptor === undefined) {
        Reflect.deleteProperty(target, key);
      } else {
        Object.defineProperty(target, key, descriptor);
      }
      expect(Object.getOwnPropertyDescriptor(target, key)).toEqual(descriptor);
    };
  };
  let restore: Array<() => void>;
  beforeEach(() => {
    restore = [
      preserve(window, '_SSR_DATA'),
      preserve(global, '__webpack_chunk_load_test__'),
      preserve(global, '__webpack_public_path_test__'),
      preserve(global, 'IntersectionObserver'),
      preserve(navigator, 'connection'),
    ];
    mockRuntimeContext.linkPrefetchPolicy = createRouterPrefetchPolicy();
    rstest.useFakeTimers();
    rstest.resetModules();
    rstest.clearAllMocks();
    removePrefetchLinks();
    MockIntersectionObserver.instances = [];
    Object.defineProperty(global, 'IntersectionObserver', {
      configurable: true,
      value: MockIntersectionObserver,
    });
    setConnection(undefined);
    global.__webpack_chunk_load_test__ = rstest.fn(() => Promise.resolve());
    global.__webpack_public_path_test__ = '';
    window._SSR_DATA = {
      renderLevel: RenderLevel.SERVER_RENDER,
      mode: 'string',
    };
  });

  afterEach(() => {
    removePrefetchLinks();
    for (const reset of restore) reset();
    rstest.useRealTimers();
  });

  intentEvents.forEach(event => {
    test(`support intent on ${event}`, () => {
      const id = `intent-${event}`;
      const routes = [
        {
          id: `root-${id}`,
          path: '/',
          element: <Link {...{ to: id, prefetch: 'intent' }} />,
        },
        createTargetRoute(id, {
          handle: {
            navigationWarmup: {
              data: true,
            },
          },
        }),
      ];

      const { container, unmount } = renderRouter(routes);

      const anchor = container.querySelector('a');
      if (anchor === null) throw new Error('Missing intent link');
      fireEvent[event](anchor);

      act(() => {
        rstest.runAllTimers();
      });

      expect(MockIntersectionObserver.instances).toHaveLength(0);
      expect(global.__webpack_chunk_load_test__).toBeCalledTimes(1);
      const dataHref = document.head
        .querySelector('link[rel="prefetch"][as="fetch"]')
        ?.getAttribute('href');
      expect(
        dataHref?.includes(`${id}?__loader=${id}&__ssrDirect=true`),
      ).toBeTruthy();
      unmount();
    });
  });

  test('loads code by default and loader data once the link is hovered', () => {
    const id = 'default-link';
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: <Link to={id}>Default</Link>,
      },
      createTargetRoute(id),
    ];
    const getDataLink = () =>
      document.head.querySelector('link[rel="prefetch"][as="fetch"]');

    const { getByText, unmount } = renderRouter(routes);
    act(() => {
      rstest.runAllTimers();
    });
    expect(global.__webpack_chunk_load_test__).toBeCalledTimes(1);
    expect(getDataLink()).toBeNull();

    fireEvent.mouseEnter(getByText('Default'));
    act(() => {
      rstest.runAllTimers();
    });
    expect(getDataLink()?.getAttribute('href')).toContain(
      `${id}?__loader=${id}&__ssrDirect=true`,
    );
    expect(global.__webpack_chunk_load_test__).toBeCalledTimes(1);

    unmount();
  });

  test.each(['client-only', 'client-loader'])(
    'warms only code for %s',
    scenario => {
      if (scenario === 'client-only') delete window._SSR_DATA;
      const { unmount } = renderRouter([
        {
          id: 'root',
          path: '/',
          element: <Link to={scenario} prefetch="render" />,
        },
        createTargetRoute(
          scenario,
          scenario === 'client-loader' ? { loader: () => null } : {},
        ),
      ]);
      act(() => rstest.runAllTimers());
      expect(global.__webpack_chunk_load_test__).toHaveBeenCalledWith(scenario);
      expect(
        document.head.querySelector('link[rel="prefetch"][as="fetch"]'),
      ).toBeNull();
      unmount();
    },
  );

  test('prefetches loader data with the query of the link', async () => {
    const id = 'with-query';
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: (
          <Link to={`${id}?tab=2`} prefetch="render">
            With query
          </Link>
        ),
      },
      createTargetRoute(id),
    ];

    const { unmount } = renderRouter(routes);
    rstest.useRealTimers();

    await waitFor(() => {
      const dataHref = document.head
        .querySelector('link[rel="prefetch"][as="fetch"]')
        ?.getAttribute('href');
      expect(dataHref).toContain(`${id}?tab=2&__loader=${id}&__ssrDirect=true`);
    });

    unmount();
  });

  test('keeps data prefetch working without webpack runtime globals', async () => {
    const id = 'missing-chunk-loader';
    Reflect.deleteProperty(global, '__webpack_chunk_load_test__');
    Reflect.deleteProperty(global, '__webpack_public_path_test__');
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: (
          <Link to={id} prefetch="render">
            No chunk loader
          </Link>
        ),
      },
      createTargetRoute(id),
    ];

    const { unmount } = renderRouter(routes);
    rstest.useRealTimers();

    await waitFor(() => {
      expect(
        document.head.querySelector('link[rel="prefetch"][as="fetch"]'),
      ).not.toBeNull();
    });
    unmount();
  });

  test('retries route module warmup after a rejected chunk load', async () => {
    const id = 'chunk-load-retry';
    const failure = new Error('transient chunk failure');
    const consoleError = rstest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    global.__webpack_chunk_load_test__ = rstest
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: <Link to={id}>Retry chunk</Link>,
      },
      createTargetRoute(id),
    ];

    const firstRender = renderRouter(routes);
    rstest.useRealTimers();
    await waitFor(() => {
      expect(consoleError).toHaveBeenCalledWith(failure);
    });
    firstRender.unmount();

    const secondRender = renderRouter(routes);
    await waitFor(() => {
      expect(global.__webpack_chunk_load_test__).toHaveBeenCalledTimes(2);
    });
    await act(async () => {
      await Promise.resolve();
    });
    secondRender.unmount();
    consoleError.mockRestore();
  });

  test('skips data prefetch when the route opts out', async () => {
    const id = 'render-data-opt-out';
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: (
          <Link to={id} prefetch="render">
            Opted out
          </Link>
        ),
      },
      createTargetRoute(id, {
        handle: {
          navigationWarmup: {
            data: false,
          },
        },
      }),
    ];

    const { unmount } = renderRouter(routes);
    rstest.useRealTimers();

    await waitFor(() => {
      expect(global.__webpack_chunk_load_test__).toBeCalledTimes(1);
    });

    expect(
      document.head.querySelector('link[rel="prefetch"][as="fetch"]'),
    ).toBeNull();
    unmount();
  });

  test('supports render data prefetch when the route opts in', async () => {
    const id = 'render-data';
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: <Link {...{ to: id, prefetch: 'render' }} />,
      },
      createTargetRoute(id, {
        handle: {
          navigationWarmup: {
            data: true,
          },
        },
      }),
    ];

    const { unmount } = renderRouter(routes);

    act(() => {
      rstest.runAllTimers();
    });

    rstest.useRealTimers();

    await waitFor(() => {
      expect(global.__webpack_chunk_load_test__).toBeCalledTimes(1);
      const dataHref = document.head
        .querySelector('link[rel="prefetch"][as="fetch"]')
        ?.getAttribute('href');
      expect(
        dataHref?.includes(`${id}?__loader=${id}&__ssrDirect=true`),
      ).toBeTruthy();
    });
    unmount();
  });

  test('supports viewport preload without data prefetch', async () => {
    const id = 'viewport-preload';
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: (
          <Link to={id} prefetch="none" preload="viewport">
            Viewport
          </Link>
        ),
      },
      createTargetRoute(id, {
        handle: {
          navigationWarmup: {
            data: true,
          },
        },
      }),
    ];

    const { unmount } = renderRouter(routes);

    expect(global.__webpack_chunk_load_test__).toBeCalledTimes(0);
    expect(MockIntersectionObserver.instances).toHaveLength(1);

    act(() => {
      const [observer] = MockIntersectionObserver.instances;
      if (observer === undefined) throw new Error('Missing viewport observer');
      observer.trigger();
    });
    rstest.useRealTimers();

    await waitFor(() => {
      expect(global.__webpack_chunk_load_test__).toBeCalledTimes(1);
    });
    expect(
      document.head.querySelector('link[rel="prefetch"][as="fetch"]'),
    ).toBeNull();
    unmount();
  });

  test('prefetch none disables default render and viewport warmup', () => {
    const id = 'no-prefetch';
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: (
          <Link to={id} prefetch="none">
            No prefetch
          </Link>
        ),
      },
      createTargetRoute(id),
    ];

    const { unmount } = renderRouter(routes);

    act(() => {
      rstest.runAllTimers();
    });

    expect(global.__webpack_chunk_load_test__).toBeCalledTimes(0);
    expect(MockIntersectionObserver.instances).toHaveLength(0);
    unmount();
  });

  test('skips warmup for external absolute URLs', () => {
    const id = 'external-link';
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: (
          <Link to="https://example.com/settings">External settings</Link>
        ),
      },
      createTargetRoute(id),
    ];

    const { unmount } = renderRouter(routes);

    act(() => {
      rstest.runAllTimers();
    });

    expect(global.__webpack_chunk_load_test__).toBeCalledTimes(0);
    unmount();
  });

  test('skips warmup when Save-Data is enabled', () => {
    const id = 'save-data';
    setConnection({
      saveData: true,
    });

    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: <Link to={id}>Save data</Link>,
      },
      createTargetRoute(id),
    ];

    const { unmount } = renderRouter(routes);

    act(() => {
      rstest.runAllTimers();
    });

    expect(global.__webpack_chunk_load_test__).toBeCalledTimes(0);
    unmount();
  });

  test('skips warmup on slow effective connection types', () => {
    const id = 'slow-network';
    setConnection({
      effectiveType: '2g',
    });

    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: <Link to={id}>Slow network</Link>,
      },
      createTargetRoute(id),
    ];

    const { unmount } = renderRouter(routes);

    act(() => {
      rstest.runAllTimers();
    });

    expect(global.__webpack_chunk_load_test__).toBeCalledTimes(0);
    unmount();
  });

  test('caps concurrent warmups and retries cancelled queued work', async () => {
    const ids = Array.from({ length: 6 }, (_, index) => `concurrent-${index}`);
    const resolvers: Array<() => void> = [];
    global.__webpack_chunk_load_test__ = rstest.fn(
      () =>
        new Promise<void>(resolve => {
          resolvers.push(resolve);
        }),
    );

    const routes = [
      {
        id: 'root-concurrent',
        path: '/',
        element: (
          <>
            {ids.map(id => (
              <Link key={id} to={id}>
                {id}
              </Link>
            ))}
          </>
        ),
      },
      ...ids.map(id => createTargetRoute(id)),
    ];

    const firstRender = renderRouter(routes);
    rstest.useRealTimers();

    await waitFor(() => {
      expect(global.__webpack_chunk_load_test__).toBeCalledTimes(4);
    });
    firstRender.unmount();
    const secondRender = renderRouter(routes);

    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(global.__webpack_chunk_load_test__).toBeCalledTimes(5);
      expect(global.__webpack_chunk_load_test__).toHaveBeenNthCalledWith(
        5,
        ids[4],
      );
    });

    await act(async () => {
      resolvers.splice(0).forEach(resolve => resolve());
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(global.__webpack_chunk_load_test__).toBeCalledTimes(6);
    });
    await act(async () => {
      resolvers.splice(0).forEach(resolve => resolve());
      await Promise.resolve();
      await Promise.resolve();
    });

    secondRender.unmount();
  });

  test('NavLink uses the same default render warmup', async () => {
    const id = 'navlink-render';
    const routes = [
      {
        id: `root-${id}`,
        path: '/',
        element: <NavLink to={id}>Navigation</NavLink>,
      },
      createTargetRoute(id),
    ];

    const { unmount } = renderRouter(routes);
    rstest.useRealTimers();

    await waitFor(() => {
      expect(global.__webpack_chunk_load_test__).toBeCalledTimes(1);
    });
    unmount();
  });
  test('keeps the native no-policy default and supports explicit native render prefetch', () => {
    mockRuntimeContext.linkPrefetchPolicy = undefined;
    const id = 'native-default';
    const initial = renderRouter([
      { id: 'root-native', path: '/', element: <Link to={id}>Native</Link> },
      createTargetRoute(id),
    ]);
    act(() => rstest.runAllTimers());
    expect(global.__webpack_chunk_load_test__).not.toHaveBeenCalled();
    expect(document.querySelector('link[rel="prefetch"]')).toBeNull();
    initial.unmount();
    const explicit = renderRouter([
      {
        id: 'root-native',
        path: '/',
        element: (
          <Link to={id} prefetch="render">
            Native
          </Link>
        ),
      },
      createTargetRoute(id),
    ]);
    expect(global.__webpack_chunk_load_test__).toHaveBeenCalledWith(id);
    explicit.unmount();
  });

  test('honors consumer-prevented intent and forwards the real native anchor ref', () => {
    const ref = React.createRef<HTMLAnchorElement>();
    const id = 'prevented-intent';
    const view = renderRouter([
      {
        id: 'root-prevented',
        path: '/',
        element: (
          <Link
            ref={ref}
            to={id}
            prefetch="intent"
            onMouseEnter={event => event.preventDefault()}
          >
            Native
          </Link>
        ),
      },
      createTargetRoute(id),
    ]);
    expect(ref.current).toBe(view.container.querySelector('a'));
    if (ref.current === null) throw new Error('Missing anchor ref');
    fireEvent.mouseEnter(ref.current);
    act(() => rstest.runAllTimers());
    expect(global.__webpack_chunk_load_test__).not.toHaveBeenCalled();
    view.unmount();
    expect(ref.current).toBeNull();
  });

  test('preserves native modified clicks and ordinary client navigation', async () => {
    const id = 'native-navigation';
    const view = renderRouter([
      {
        id: 'root-navigation',
        path: '/',
        element: (
          <Link to={id} prefetch="none">
            Navigate
          </Link>
        ),
      },
      createTargetRoute(id),
    ]);
    const anchor = view.getByRole('link', { name: 'Navigate' });
    fireEvent.click(anchor, { ctrlKey: true });
    expect(view.container.textContent).toBe('Navigate');
    await act(async () => {
      fireEvent.click(anchor);
    });
    expect(view.container.querySelector('h1')?.textContent).toBe(id);
    view.unmount();
  });
});
