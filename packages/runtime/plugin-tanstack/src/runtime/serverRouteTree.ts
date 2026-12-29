import type { RouteObject } from '@modern-js/runtime-utils/router';
import { createModernBasepathRewrite } from './basepathRewrite';
import type { RouterExtendsHooks } from './hooks';
import {
  createTanstackRouteObjects,
  type TanstackRouteConfig,
} from './pluginShared';
import { createRouteTreeFromRouteObjects } from './routeTree';

type BasepathRewrite = ReturnType<typeof createModernBasepathRewrite>;

type ServerRouteTree = {
  routeObjects: RouteObject[];
  routeTree: ReturnType<typeof createRouteTreeFromRouteObjects>;
  getRewrite: (basename: string) => BasepathRewrite;
};

function createServerRouteTree(
  options: { hooks: RouterExtendsHooks; routeConfig: TanstackRouteConfig },
  shared: boolean,
): ServerRouteTree {
  const routeObjects = createTanstackRouteObjects(options);
  const rewrites = new Map<string, BasepathRewrite>();
  return {
    routeObjects,
    routeTree: createRouteTreeFromRouteObjects(routeObjects, { shared }),
    getRewrite(basename) {
      if (!rewrites.has(basename)) {
        rewrites.set(
          basename,
          createModernBasepathRewrite(basename, false, routeObjects),
        );
      }
      return rewrites.get(basename);
    },
  };
}

// The routes of a server bundle are static. TanStack Router also reuses its
// processed routes between requests, but only for the same tree.
const sharedTrees = new WeakMap<
  object,
  { globalApp: unknown; tree: ServerRouteTree }
>();

/** The route tree of a request, shared unless the routes may depend on it. */
export function getServerRouteTree(options: {
  hooks: RouterExtendsHooks;
  routeConfig: TanstackRouteConfig;
}): ServerRouteTree {
  const { hooks, routeConfig } = options;
  const { routes, globalApp } = routeConfig.finalRouteConfig;
  if (
    process.env['NODE_ENV'] === 'development' ||
    routes === undefined ||
    routeConfig.mergedConfig.createRoutes !== undefined ||
    hooks.onBeforeCreateRoutes.hasTaps() ||
    hooks.modifyRoutes.hasTaps()
  ) {
    return createServerRouteTree(options, false);
  }

  let entry = sharedTrees.get(routes);
  if (entry === undefined || entry.globalApp !== globalApp) {
    entry = { globalApp, tree: createServerRouteTree(options, true) };
    sharedTrees.set(routes, entry);
  }
  return entry.tree;
}
