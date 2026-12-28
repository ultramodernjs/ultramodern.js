import { createRootRoute, createRoute } from '@tanstack/react-router';

import { withModernRouteMatchContext } from '../outlet';
import type {
  MutableTanstackRoute,
  TanstackRootRouteOptions,
  TanstackRouteOptions,
} from './types';

export function createTanstackRoute(
  options: TanstackRouteOptions,
): MutableTanstackRoute {
  return createRoute(options as never) as unknown as MutableTanstackRoute;
}

export function createTanstackRootRoute(
  options: TanstackRootRouteOptions,
): MutableTanstackRoute {
  return createRootRoute(options as never) as unknown as MutableTanstackRoute;
}

export function wrapRouteComponentWithModernContext(
  route: MutableTanstackRoute,
  component: unknown,
  routeId?: string,
) {
  const routeMatchId =
    routeId === undefined || routeId === '' ? route.id : routeId;
  if (routeMatchId === undefined || routeMatchId === '') {
    return;
  }
  const wrapped = withModernRouteMatchContext(component, routeMatchId);
  if (wrapped !== null && wrapped !== undefined) {
    route.options.component = wrapped;
  }
}
