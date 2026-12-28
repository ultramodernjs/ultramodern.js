// @effect-diagnostics asyncFunction:off

import type { RouteObject } from '@modern-js/runtime-utils/router';
import { createElement, type ElementType } from 'react';

import type { ModernRouteObject } from './types';

type ModernRouteModule = {
  Component?: unknown;
  default?: unknown;
};
type PreloadableComponent = {
  (props: Record<string, unknown>): ReturnType<typeof createElement>;
  load?: () => Promise<unknown>;
  preload?: () => Promise<unknown>;
};

export function pickRouteModuleComponent(
  routeModule: unknown,
  seen: Set<unknown> = new Set(),
): ElementType<Record<string, unknown>> | undefined {
  if (
    typeof routeModule === 'function' ||
    (routeModule !== null &&
      typeof routeModule === 'object' &&
      '$$typeof' in routeModule)
  ) {
    return routeModule as ElementType<Record<string, unknown>>;
  }

  if (routeModule === null || typeof routeModule !== 'object') {
    return undefined;
  }
  if (seen.has(routeModule)) {
    return undefined;
  }
  seen.add(routeModule);

  const module = routeModule as ModernRouteModule;
  for (const candidate of [module.default, module.Component]) {
    const component = pickRouteModuleComponent(candidate, seen);
    if (component !== undefined) {
      return component;
    }
  }

  return undefined;
}

function createServerLazyImportComponent(
  lazyImport: () => unknown,
  fallbackComponent?: unknown,
): PreloadableComponent | unknown {
  if (typeof document !== 'undefined') {
    return fallbackComponent;
  }

  let resolvedComponent: ElementType<Record<string, unknown>> | undefined;
  let pendingLoad: Promise<unknown> | undefined;

  const load = async () => {
    if (resolvedComponent !== undefined) {
      return resolvedComponent;
    }

    const routeModule = await lazyImport();
    const component = pickRouteModuleComponent(routeModule);
    if (component !== undefined) {
      resolvedComponent = component;
    }
    return resolvedComponent;
  };

  const Component: PreloadableComponent = props => {
    if (resolvedComponent !== undefined) {
      return createElement(resolvedComponent, props);
    }

    // The component may be shared by all requests: let the next one try again.
    pendingLoad ||= load().catch(error => {
      pendingLoad = undefined;
      throw error;
    });
    throw pendingLoad;
  };
  Component.load = load;
  Component.preload = load;

  return Component;
}

export function toRouteComponent(routeObject: RouteObject): unknown {
  const route = routeObject as ModernRouteObject;
  const lazyImport =
    typeof route.lazyImport === 'function' ? route.lazyImport : undefined;
  const routeComponent = route.Component ?? route.component;
  const hasComponent = Boolean(routeComponent);
  const element = route.element;
  const hasElement = Boolean(element);
  const fallbackComponent = hasComponent
    ? routeComponent
    : hasElement
      ? () => element
      : undefined;
  return lazyImport !== undefined && fallbackComponent != null
    ? createServerLazyImportComponent(lazyImport, fallbackComponent)
    : fallbackComponent;
}

export function toErrorComponent(routeObject: RouteObject): unknown {
  const route = routeObject as ModernRouteObject;
  if (route.ErrorBoundary != null) {
    return route.ErrorBoundary;
  }
  const hasErrorElement = Boolean(route.errorElement);
  if (hasErrorElement) {
    return () => route.errorElement;
  }
  return undefined;
}

export function toPendingComponent(routeObject: RouteObject): unknown {
  const route = routeObject as ModernRouteObject;
  return route.HydrateFallback || route.pendingComponent || undefined;
}
