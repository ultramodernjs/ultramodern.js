import { DefaultNotFound } from '@modern-js/runtime/context';
import type { RouteObject } from '@modern-js/runtime-utils/router';
import type { AnyRoute, AnyRouter } from '@tanstack/react-router';
import { rootRouteId } from '@tanstack/react-router';

import {
  describeRouteTree,
  type RouteDescriptor,
} from '../../shared/routeDescriptor';
import { createRouteStaticData } from '../../shared/routeStaticData';
import {
  toErrorComponent,
  toPendingComponent,
  toRouteComponent,
} from './components';
import { createModernShouldReload, wrapRouteObjectLoader } from './loaders';
import { mergeModernRouteHandle } from './staticData';
import {
  createTanstackRootRoute,
  createTanstackRoute,
  wrapRouteComponentWithModernContext,
} from './tanstackRoutes';
import type {
  ModernRouteObject,
  ModernTanstackRootRoute,
  RouteRevalidationState,
  RouteTreeOptions,
} from './types';

function createRouteOptions(
  routeObject: RouteObject,
  options: RouteTreeOptions,
) {
  const modernRouteObject = routeObject as ModernRouteObject;
  const revalidationState: RouteRevalidationState = {};
  const shouldRevalidate = modernRouteObject.shouldRevalidate;
  const shouldReload = createModernShouldReload(
    shouldRevalidate,
    revalidationState,
  );
  const component = toRouteComponent(routeObject);
  return {
    ...(modernRouteObject.inValidSSRRoute === true ? { ssr: false } : {}),
    // Shared server routes must never remember a request.
    ...(shouldReload !== undefined && options.shared !== true
      ? { shouldReload }
      : {}),
    component,
    pendingComponent: toPendingComponent(routeObject),
    errorComponent: toErrorComponent(routeObject),
    validateSearch: modernRouteObject.validateSearch,
    loaderDeps: modernRouteObject.loaderDeps,
    staticData: createRouteStaticData({
      modernRouteId: routeObject.id,
      modernRouteAction: modernRouteObject.action,
      modernRouteHandle: mergeModernRouteHandle(modernRouteObject),
      modernRouteHasAction:
        modernRouteObject.hasAction === true ||
        Boolean(modernRouteObject.action),
      modernRouteHasClientLoader:
        modernRouteObject.hasClientLoader === true ||
        typeof modernRouteObject.clientData !== 'undefined',
      modernRouteHasLoader:
        modernRouteObject.hasLoader === true ||
        typeof modernRouteObject.loader === 'function',
      modernRouteIsClientComponent: modernRouteObject.isClientComponent,
      modernRouteLoader: modernRouteObject.loader,
      modernRouteShouldRevalidate: shouldRevalidate,
    }),
    loader: wrapRouteObjectLoader(
      routeObject,
      options.shared === true ? undefined : revalidationState,
      options,
    ),
  };
}

function createRouteFromDescriptor(
  descriptor: RouteDescriptor<RouteObject>,
  parent: AnyRoute,
  options: RouteTreeOptions,
): AnyRoute {
  const { source, location, children } = descriptor;
  const routeOptions = createRouteOptions(source, options);
  const route = createTanstackRoute({
    ...routeOptions,
    ...location,
    getParentRoute: () => parent,
  });
  wrapRouteComponentWithModernContext(route, routeOptions.component, source.id);
  if (children.length > 0) {
    route.addChildren(
      children.map(child => createRouteFromDescriptor(child, route, options)),
    );
  }
  return route;
}

export function createRouteTreeFromRouteObjects(
  routes: RouteObject[],
  options: RouteTreeOptions = {},
): ModernTanstackRootRoute {
  const { root, children } = describeRouteTree(routes);
  const rootRouteOptions = {
    ...(root !== undefined ? createRouteOptions(root, options) : {}),
    notFoundComponent: DefaultNotFound,
  };
  const rootRoute = createTanstackRootRoute(rootRouteOptions);
  wrapRouteComponentWithModernContext(
    rootRoute,
    rootRouteOptions.component,
    rootRouteId,
  );
  rootRoute.addChildren(
    children.map(child => createRouteFromDescriptor(child, rootRoute, options)),
  );
  return rootRoute as unknown as ModernTanstackRootRoute;
}

export function getModernRouteIdsFromMatches(router: AnyRouter): string[] {
  const matches = router.state.matches || [];
  const routesById = (
    router as AnyRouter & {
      routesById?: Record<
        string,
        {
          options?: {
            staticData?: { modernRouteId?: unknown };
          };
        }
      >;
    }
  ).routesById;
  const ids = matches
    .map(match => {
      const normalizedMatch = match as {
        route?: {
          options?: {
            staticData?: { modernRouteId?: unknown };
          };
        };
        routeId?: unknown;
      };
      const routeId =
        typeof normalizedMatch.routeId === 'string'
          ? normalizedMatch.routeId
          : undefined;
      return (
        normalizedMatch.route?.options?.staticData?.modernRouteId ??
        (routeId !== undefined && routeId.length > 0
          ? routesById?.[routeId]?.options?.staticData?.modernRouteId
          : undefined)
      );
    })
    .filter((id): id is string => typeof id === 'string');
  return Array.from(new Set(ids));
}
