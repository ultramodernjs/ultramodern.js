import { createSyncHook } from '@modern-js/plugin';
import type { RouteObject } from '@modern-js/runtime-utils/router';
import type { RouterExtendsHooks } from '../../src/runtime/hooks';
import type { TanstackRouteConfig } from '../../src/runtime/pluginShared';
import { toRouteComponent } from '../../src/runtime/routeTree/components';
import { getServerRouteTree } from '../../src/runtime/serverRouteTree';

const createHooks = () =>
  ({
    onBeforeCreateRoutes: createSyncHook(),
    modifyRoutes: createSyncHook<(routes: RouteObject[]) => RouteObject[]>(),
  }) as unknown as RouterExtendsHooks;

const createRouteConfig = (
  options: { globalApp?: unknown; createRoutes?: () => RouteObject[] } = {},
) =>
  ({
    mergedConfig: { createRoutes: options.createRoutes },
    finalRouteConfig: {
      globalApp: options.globalApp,
      routes: [
        { type: 'nested', id: 'about', path: 'about', component: () => null },
      ],
    },
    hasConfiguredRoutes: true,
  }) as unknown as TanstackRouteConfig;

describe('server route tree', () => {
  test('is built once for the routes of a server bundle', () => {
    const hooks = createHooks();
    const routeConfig = createRouteConfig();
    // The configuration object is new for every request, its routes are not.
    const first = getServerRouteTree({ hooks, routeConfig });
    const second = getServerRouteTree({
      hooks,
      routeConfig: { ...routeConfig },
    });

    expect(second.routeTree).toBe(first.routeTree);
    expect(second.getRewrite('/base')).toBe(first.getRewrite('/base'));
    expect(first.getRewrite('/base')).not.toBe(first.getRewrite('/other'));
    expect(
      getServerRouteTree({ hooks, routeConfig: createRouteConfig() }).routeTree,
    ).not.toBe(first.routeTree);
  });

  test('is built for every request when a plugin can change the routes', () => {
    const hooks = createHooks();
    const inputs: number[] = [];
    hooks.modifyRoutes.tap(routes => {
      inputs.push(routes.length);
      routes.push({ id: 'extra', path: '/extra' });
      return routes;
    });
    const routeConfig = createRouteConfig();
    const first = getServerRouteTree({ hooks, routeConfig });
    const second = getServerRouteTree({ hooks, routeConfig });

    expect(second.routeTree).not.toBe(first.routeTree);
    expect(inputs).toEqual([1, 1]);
  });

  test('is built for every request when the application creates its routes', () => {
    let requests = 0;
    const options = {
      hooks: createHooks(),
      routeConfig: createRouteConfig({
        createRoutes: () => [{ id: `route-${++requests}`, path: '/' }],
      }),
    };

    expect(getServerRouteTree(options).routeObjects[0]?.id).toBe('route-1');
    expect(getServerRouteTree(options).routeObjects[0]?.id).toBe('route-2');
  });

  test('loads a lazy component again after a failed attempt', async () => {
    let attempts = 0;
    const Loaded = () => null;
    const Component = toRouteComponent({
      id: 'lazy',
      path: '/lazy',
      Component: Loaded,
      lazyImport: async () => {
        if (++attempts === 1) throw new Error('chunk failed');
        return { default: Loaded };
      },
    } as unknown as RouteObject) as (props: object) => { type: unknown };
    const suspendedOn = () => {
      try {
        Component({});
      } catch (thrown) {
        return thrown as Promise<unknown>;
      }
      return undefined;
    };

    await expect(suspendedOn()).rejects.toThrow('chunk failed');
    await expect(suspendedOn()).resolves.toBe(Loaded);
    expect(Component({}).type).toBe(Loaded);
    expect(attempts).toBe(2);
  });
});
