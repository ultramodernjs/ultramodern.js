import { renderNestedRoute } from '@modern-js/runtime-utils/browser';
import type { DataRouter } from '@modern-js/runtime-utils/router';
import {
  UNSAFE_ErrorResponseImpl as ErrorResponseImpl,
  Route,
  type RouteObject,
} from '@modern-js/runtime-utils/router';
import type { NestedRoute, PageRoute, SSRMode } from '@modern-js/types';
import React from 'react';
import { DefaultNotFound } from './DefaultNotFound';
import DeferredDataScripts from './DeferredDataScripts';
import type { ModernRouteObject, RouterConfig } from './types';

export function getRouteComponents(
  routes: (NestedRoute | PageRoute)[],
  {
    globalApp,
    ssrMode,
    props,
  }: {
    globalApp?: React.ComponentType<GlobalAppProps> | undefined;
    ssrMode?: SSRMode | undefined;
    props?: Record<string, unknown> | undefined;
  },
) {
  const Layout = ({ Component, ...props }: any) => {
    const GlobalLayout = globalApp;
    if (GlobalLayout === undefined) {
      return <Component {...props} />;
    }

    return <GlobalLayout Component={Component} {...props} />;
  };
  const routeElements: React.ReactElement[] = [];
  for (const route of routes) {
    if (route.type === 'nested') {
      const routeElement = renderNestedRoute(route, {
        ...(ssrMode === 'stream'
          ? { DeferredDataComponent: DeferredDataScripts }
          : {}),
        ...(props === undefined ? {} : { props }),
      });
      routeElements.push(routeElement);
    } else {
      const routeElement = (
        <Route
          key={route.path}
          path={route.path}
          element={<Layout Component={route.component} />}
        />
      );
      routeElements.push(routeElement);
    }
  }
  routeElements.push(
    <Route
      key="*"
      path="*"
      element={<DefaultNotFound />}
      loader={() => new Response('404', { status: 404 })}
    />,
  );
  return routeElements;
}

interface LayoutWrapperProps {
  [key: string]: unknown;
}

interface GlobalAppProps {
  Component: React.ComponentType;
  [key: string]: unknown;
}

export function getRouteObjects(
  routes: (NestedRoute | PageRoute)[],
  {
    globalApp,
  }: {
    globalApp?: React.ComponentType<GlobalAppProps> | undefined;
    ssrMode?: SSRMode | undefined;
    props?: Record<string, unknown> | undefined;
  },
) {
  const createLayoutElement = (
    Component: React.ComponentType,
  ): React.ComponentType => {
    const GlobalLayout = globalApp;
    if (GlobalLayout === undefined) {
      return Component;
    }

    const LayoutWrapper = (props: LayoutWrapperProps) => {
      const LayoutComponent = GlobalLayout;
      return <LayoutComponent Component={Component} {...props} />;
    };

    return LayoutWrapper;
  };

  function nestedRouteObject(route: NestedRoute): ModernRouteObject {
    return {
      path: route.path,
      id: route.id,
      loader: route.loader,
      action: route.action,
      shouldRevalidate: route.shouldRevalidate,
      handle: {
        ...route.handle,
        ...(typeof route.config === 'object' ? route.config?.['handle'] : {}),
      },
      index: route.index,
      hasLoader: Boolean(route.loader),
      hasClientLoader:
        route.clientData !== undefined && route.clientData !== '',
      hasAction: Boolean(route.action),
      ...(route.isClientComponent === true ? { isClientComponent: true } : {}),
      ...(route.inValidSSRRoute === true ? { inValidSSRRoute: true } : {}),
      lazyImport: route.lazyImport,
      Component: route.component === '' ? undefined : route.component,
      errorElement:
        route.error !== undefined && route.error !== '' ? (
          <route.error />
        ) : undefined,
      children: route.children?.map(nestedRouteObject),
    } as ModernRouteObject;
  }

  const routeObjects: RouteObject[] = [];
  for (const route of routes) {
    if (route.type === 'nested') {
      routeObjects.push(nestedRouteObject(route));
    } else {
      if (
        typeof route.component === 'function' ||
        typeof route.component === 'object'
      ) {
        const LayoutComponent = createLayoutElement(
          route.component as React.ComponentType,
        );
        const routeObject: RouteObject = {
          ...(route.path === undefined ? {} : { path: route.path }),
          element: React.createElement(LayoutComponent),
        };

        routeObjects.push(routeObject);
      }
    }
  }

  routeObjects.push({
    path: '*',
    element: <DefaultNotFound />,
    loader: () => new Response('404', { status: 404 }),
  });

  return routeObjects;
}

export function createRouteObjectsFromConfig({
  routesConfig,
  props,
  ssrMode,
}: {
  routesConfig: RouterConfig['routesConfig'];
  props?: Record<string, unknown> | undefined;
  ssrMode?: SSRMode | undefined;
}): RouteObject[] | null {
  if (routesConfig == null) {
    return null;
  }
  const { routes, globalApp } = routesConfig;
  if (routes == null) {
    return null;
  }
  return getRouteObjects(routes as (NestedRoute | PageRoute)[], {
    globalApp,
    ssrMode,
    props,
  });
}

export function renderRoutes({
  routesConfig,
  props,
  ssrMode,
}: {
  routesConfig: RouterConfig['routesConfig'];
  props?: Record<string, unknown> | undefined;
  ssrMode?: SSRMode | undefined;
}) {
  if (routesConfig == null) {
    return null;
  }
  const { routes, globalApp } = routesConfig;
  if (routes == null) {
    return null;
  }
  const routeElements = getRouteComponents(
    routes as (NestedRoute | PageRoute)[],
    {
      globalApp,
      ssrMode,
      props,
    },
  );
  return routeElements;
}

export function getLocation(
  serverContext: { request?: { pathname?: string; url?: string } } | undefined,
): string {
  const { pathname = '', url = '' } = serverContext?.request ?? {};

  const cleanUrl = url.replace('http://', '').replace('https://', '');

  const index = cleanUrl.indexOf(pathname);

  if (index === -1) {
    return pathname;
  }

  return cleanUrl.substring(index);
}

export const urlJoin = (...parts: string[]) => {
  const separator = '/';
  const replace = new RegExp(`${separator}{1,}`, 'g');
  return standardSlash(parts.join(separator).replace(replace, separator));
};

export function standardSlash(str: string) {
  let addr = str;
  if (addr === '' || typeof addr !== 'string') {
    return addr;
  }
  if (addr.startsWith('.')) {
    addr = addr.slice(1);
  }
  if (!addr.startsWith('/')) {
    addr = `/${addr}`;
  }
  if (addr.endsWith('/') && addr !== '/') {
    addr = addr.slice(0, addr.length - 1);
  }

  return addr;
}

/**
 * forked from https://github.com/remix-run/remix/blob/main/packages/remix-react/errors.ts
 * license at https://github.com/remix-run/remix/blob/main/LICENSE.md
 */
export function deserializeErrors(
  errors: DataRouter['state']['errors'],
): DataRouter['state']['errors'] {
  if (errors == null) {
    return null;
  }
  const serialized: DataRouter['state']['errors'] = {};
  for (const key of Object.keys(errors)) {
    const val = errors[key];
    // Hey you!  If you change this, please change the corresponding logic in
    // serializeErrors
    if (val?.__type === 'RouteErrorResponse') {
      serialized[key] = new ErrorResponseImpl(
        val.status,
        val.statusText,
        val.data,
        val.internal === true,
      );
    } else if (val?.__type === 'Error') {
      const error = new Error(val.message);
      error.stack = val.stack;
      serialized[key] = error;
    } else {
      serialized[key] = val;
    }
  }
  return serialized;
}
