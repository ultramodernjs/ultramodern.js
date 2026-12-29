import { Link, Outlet, useMatch } from '@modern-js/plugin-tanstack/runtime';
import { defineRuntimeConfig, type RuntimePlugin } from '@modern-js/runtime';
import type {
  RouterExtendsHooks,
  TInternalRuntimeContext,
} from '@modern-js/runtime/context';
import type { RouteObject } from '@modern-js/runtime/router';

const probe: typeof globalThis & { __tanstackBeforeCreateRoutes?: boolean } =
  globalThis;

type RouterAPI = Parameters<
  NonNullable<RuntimePlugin<{ extendHooks: RouterExtendsHooks }>['setup']>
>[0];

function hasRouterHooks(
  api: object,
): api is Pick<RouterAPI, 'onBeforeCreateRoutes' | 'modifyRoutes'> {
  return (
    'onBeforeCreateRoutes' in api &&
    typeof api.onBeforeCreateRoutes === 'function' &&
    'modifyRoutes' in api &&
    typeof api.modifyRoutes === 'function'
  );
}

const probeRouterHooksPlugin = (): RuntimePlugin => ({
  name: 'probe-tanstack-router-hooks',
  setup: api => {
    if (!hasRouterHooks(api)) {
      throw new Error('Expected TanStack router hooks');
    }
    api.onBeforeCreateRoutes((context: TInternalRuntimeContext) => {
      probe.__tanstackBeforeCreateRoutes = true;
      context?.ssrContext?.response?.setHeader?.(
        'x-tanstack-before-create-routes',
        '1',
      );
    });

    api.modifyRoutes((routes: RouteObject[]) => {
      const rewrite = (items: RouteObject[]): RouteObject[] =>
        items.map(route => {
          const next: RouteObject = { ...route };
          if (next.path === 'original') {
            next.path = 'modified';
          }
          if (Array.isArray(next.children) && next.children.length > 0) {
            next.children = rewrite(next.children);
          }
          return next;
        });

      return rewrite(routes);
    });
  },
});

function RootLayout() {
  const rootMatch = useMatch({ from: '__root__' });
  const data: unknown = rootMatch.loaderData;
  const root =
    typeof data === 'object' && data !== null && 'root' in data
      ? data.root
      : undefined;
  return (
    <div id="root">
      <div id="root-loader">
        {typeof root === 'string' && root !== '' ? root : 'missing-root'}
      </div>
      <Link to="/modified" data-testid="link-modified">
        modified
      </Link>
      <Outlet />
    </div>
  );
}

function ModifiedPage() {
  const match = useMatch({ from: '/modified' });
  const data: unknown = match.loaderData;
  const hooked =
    typeof data === 'object' &&
    data !== null &&
    'hook' in data &&
    data.hook === true;
  return <div id="page">modified:{hooked ? 'hooked' : 'missing'}</div>;
}

export default defineRuntimeConfig({
  plugins: [probeRouterHooksPlugin()],
  router: {
    framework: 'tanstack',
    createRoutes: () => [
      {
        id: 'root',
        path: '/',
        loader: () => ({ root: 'ok' }),
        Component: RootLayout,
        children: [
          {
            id: 'original',
            path: 'original',
            loader: () => ({
              hook: probe.__tanstackBeforeCreateRoutes === true,
            }),
            Component: ModifiedPage,
          },
        ],
      },
    ],
  },
});
