import { runtime } from '@modern-js/plugin/runtime';
import { getRouterRuntimeState } from '@modern-js/runtime-extensions/router-state';
import { createRouterStatePlugin } from '@modern-js/runtime-extensions/router-state-plugin';
import { useLocation } from '@modern-js/runtime-utils/router';
import type React from 'react';
import { act, Fragment, StrictMode, Suspense, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import {
  getInitialContext,
  InternalRuntimeContext,
  setGlobalContext,
} from '../../src/core/context';
import type { RuntimeExtends } from '../../src/core/plugin/types';
import {
  type RouterExtendsHooks,
  routerProviderRegistryHooks,
} from '../../src/router/runtime/hooks';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const createRouterManager = (
  routerPlugin: typeof import('../../src/router/runtime/plugin').routerPlugin,
  element: React.ReactElement,
) => {
  const created = rstest.fn<(router: unknown) => void>();
  const { runtimeContext: manager } = runtime.run<
    RuntimeExtends & { extendHooks: RouterExtendsHooks }
  >({
    config: {},
    plugins: [
      routerPlugin({ createRoutes: () => [{ path: '/', element }] }),
      {
        name: 'observe-router-creation',
        setup(api) {
          api.onAfterCreateRouter(event => created(event.router));
        },
      },
    ],
  });
  return { manager, created };
};

describe('router runtime root', () => {
  beforeEach(() => {
    Object.assign(globalThis, { __webpack_require__: { u: String } });
  });

  afterEach(() => {
    setGlobalContext({ enableRsc: false });
    window.history.replaceState(null, '', '/');
    delete window._ROUTER_DATA;
  });

  it.each([false, true])(
    'keeps router publication and the mounted tree stable (StrictMode: %s)',
    async strict => {
      const Wrapper = strict === true ? StrictMode : Fragment;
      const mountCounts =
        strict === true
          ? { mounts: 2, unmounts: 1 }
          : { mounts: 1, unmounts: 0 };
      let mounts = 0;
      let unmounts = 0;
      const RouteProbe = () => {
        const location = useLocation();
        useEffect(() => {
          mounts += 1;
          return () => {
            unmounts += 1;
          };
        }, []);
        return <main>route content{location.search}</main>;
      };
      const Shell = ({ children }: React.PropsWithChildren) => <>{children}</>;
      const { routerPlugin } = await import('../../src/router/runtime/plugin');
      const { manager, created } = createRouterManager(
        routerPlugin,
        <RouteProbe />,
      );
      const runtimeContext = getInitialContext(true);
      await manager.hooks.onBeforeRender.call(runtimeContext);
      const RouterRoot = manager.hooks.wrapRoot.call(Shell);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <Wrapper>
            <InternalRuntimeContext.Provider value={runtimeContext}>
              <RouterRoot renderVersion={0} />
            </InternalRuntimeContext.Provider>
          </Wrapper>,
        );
      });
      expect(container.textContent).toBe('route content');
      expect({ mounts, unmounts }).toEqual(mountCounts);

      await act(async () => {
        root.render(
          <Wrapper>
            <InternalRuntimeContext.Provider value={runtimeContext}>
              <RouterRoot renderVersion={1} />
            </InternalRuntimeContext.Provider>
          </Wrapper>,
        );
      });
      expect(container.textContent).toBe('route content');
      expect({ mounts, unmounts }).toEqual(mountCounts);
      expect(created).toHaveBeenCalledTimes(1);
      await act(async () => {
        const router = created.mock.calls[0]?.[0];
        if (
          typeof router !== 'object' ||
          router === null ||
          !('navigate' in router) ||
          typeof router.navigate !== 'function'
        )
          throw new Error('Missing navigable router');
        await router.navigate('/?next');
      });
      expect(container.textContent).toBe('route content?next');
      expect({ mounts, unmounts }).toEqual(mountCounts);

      await act(async () => {
        root.unmount();
      });
      expect(unmounts).toBe(mountCounts.unmounts + 1);
      container.remove();
    },
  );

  it('reuses the router when hydration recovery restarts an initial render', async () => {
    let ready = false;
    let resume!: () => void;
    const pending = new Promise<void>(resolve => {
      resume = resolve;
    });
    const Shell = ({ children }: React.PropsWithChildren) => {
      if (!ready) {
        throw pending;
      }
      return <>{children}</>;
    };
    const { routerPlugin } = await import('../../src/router/runtime/plugin');
    const { manager, created } = createRouterManager(
      routerPlugin,
      <main>route content</main>,
    );
    const runtimeContext = getInitialContext(true);
    await manager.hooks.onBeforeRender.call(runtimeContext);
    const RouterRoot = manager.hooks.wrapRoot.call(Shell);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <Suspense fallback={<main>loading</main>}>
          <InternalRuntimeContext.Provider value={runtimeContext}>
            <RouterRoot />
          </InternalRuntimeContext.Provider>
        </Suspense>,
      );
    });
    expect(container.textContent).toBe('loading');
    expect(created).toHaveBeenCalledTimes(1);

    await act(async () => {
      ready = true;
      resume();
      await pending;
    });
    expect(container.textContent).toBe('route content');
    expect(created).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    container.remove();
  });

  it('delivers the native hash router and hydration events after fork state capture', async () => {
    const { routerPlugin } = await import('../../src/router/runtime/plugin');
    window.history.replaceState(null, '', '/#/');
    window._ROUTER_DATA = { loaderData: {}, errors: null };
    const events: string[] = [];
    const { runtimeContext: manager } = runtime.run<
      RuntimeExtends & { extendHooks: RouterExtendsHooks }
    >({
      config: {},
      plugins: [
        createRouterStatePlugin({ registryHooks: routerProviderRegistryHooks }),
        routerPlugin({
          supportHtml5History: false,
          createRoutes: () => [
            { id: 'hash', path: '/', element: <main>Hash route</main> },
          ],
        }),
        {
          name: 'observe-router-hydration',
          setup(api) {
            api.onBeforeCreateRouter(() => events.push('before-create'));
            api.onAfterCreateRouter(event => {
              expect(
                getRouterRuntimeState(event.runtimeContext)?.instance,
              ).toBe(event.router);
              events.push('after-create');
            });
            api.onBeforeHydrateRouter(() => events.push('before-hydrate'));
            api.onAfterHydrateRouter(() => events.push('after-hydrate'));
          },
        },
      ],
    });
    const runtimeContext = getInitialContext(true);
    await manager.hooks.onBeforeRender.call(runtimeContext);
    const Shell = ({ children }: React.PropsWithChildren) => <>{children}</>;
    const RouterRoot = manager.hooks.wrapRoot.call(Shell);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <InternalRuntimeContext.Provider value={runtimeContext}>
            <RouterRoot />
          </InternalRuntimeContext.Provider>,
        );
      });
      expect(container.textContent).toBe('Hash route');
      expect(events).toEqual([
        'before-create',
        'after-create',
        'before-hydrate',
        'after-hydrate',
      ]);
      expect(getRouterRuntimeState(runtimeContext)?.framework).toBe(
        'react-router',
      );
    } finally {
      await act(async () => root.unmount());
      const router = getRouterRuntimeState(runtimeContext)?.instance;
      if (
        typeof router === 'object' &&
        router !== null &&
        'dispose' in router &&
        typeof router.dispose === 'function'
      )
        router.dispose();
      container.remove();
    }
  });
});
