import type { LoaderRouteIdResolver } from '@modern-js/plugin-data-loader/runtime';
import { resolveLocalisedLoaderRouteId } from '@modern-js/runtime-extensions/localised-loader-identity';
import { applyLocalisedUrlsToRoutes } from '@modern-js/runtime-extensions/localised-urls';
import type { ServerLoaderBundle } from '@modern-js/server-core';

type LoaderRoutes = ServerLoaderBundle['routes'];

function expandRoutes(routes: LoaderRoutes): LoaderRoutes {
  const languages = new Set<string>();
  const localisedUrls: Record<string, Record<string, string>> = {};
  let physical = false;
  const visit = (nodes: LoaderRoutes) => {
    for (const route of nodes) {
      physical ||= 'modernCanonicalPath' in route;
      const identity = Reflect.get(route, 'modernLocalisedRoute') as
        | { canonicalPath: string; paths?: Record<string, string> }
        | undefined;
      if (identity?.paths != null) {
        localisedUrls[identity.canonicalPath] = identity.paths;
        for (const language of Object.keys(identity.paths))
          languages.add(language);
      }
      if ('children' in route && route.children != null) visit(route.children);
    }
  };
  visit(routes);
  return physical || languages.size === 0
    ? routes
    : (applyLocalisedUrlsToRoutes(
        routes,
        [...languages],
        localisedUrls,
      ) as LoaderRoutes);
}

// Routes are static per server bundle. Expanding and validating them for every
// data request also defeats the static handler cache, which is keyed by them.
const expandedRoutes = new WeakMap<LoaderRoutes, LoaderRoutes>();

/**
 * Project canonical-only localized routes so loader matching sees every
 * localized URL. Routes already emitted as physical localized aliases are
 * returned unchanged.
 *
 * Runtime-neutral: shared by the Node server plugin and the Cloudflare worker
 * route data handler.
 */
export function expandLocalisedLoaderRoutes(
  routes: LoaderRoutes,
): LoaderRoutes {
  // The dev server keeps replaced bundles reachable: do not grow them.
  if (process.env['NODE_ENV'] === 'development') {
    return expandRoutes(routes);
  }
  let expanded = expandedRoutes.get(routes);
  if (expanded === undefined) {
    expanded = expandRoutes(routes);
    expandedRoutes.set(routes, expanded);
  }
  return expanded;
}

/** Resolve a canonical loader route ID to the localized alias matched by the URL. */
export const resolveLocalisedLoaderRoute: LoaderRouteIdResolver = (
  requestedRouteId,
  { routes, matchedRouteIds },
) => resolveLocalisedLoaderRouteId(routes, requestedRouteId, matchedRouteIds);
