// @effect-diagnostics asyncFunction:off unnecessaryArrowBlock:off

import {
  getGlobalEnableRsc,
  getGlobalLayoutApp,
  getGlobalRoutes,
  InternalRuntimeContext,
  type ServerPayload,
} from '@modern-js/runtime/context';
import { merge } from '@modern-js/runtime-utils/merge';
import { createRequestContext } from '@modern-js/runtime-utils/node';
import {
  createRoutesFromElements,
  createStaticHandler,
  createStaticRouter,
  type RouteObject,
  StaticRouterProvider,
  useInRouterContext,
  useLocation,
  useNavigate,
  useParams,
} from '@modern-js/runtime-utils/router';
import { time } from '@modern-js/runtime-utils/time';
import { LOADER_REPORTER_NAME } from '@modern-js/utils/universal/constants';
import type React from 'react';
import { useContext } from 'react';
import type { RuntimePlugin } from '../../common';
import type { TInternalRuntimeContext } from '../../core/context/runtime';
import { setServerPayload } from '../../core/context/serverPayload/index.server';
import DeferredDataScripts from './DeferredDataScripts.node';
import type { RouterExtendsHooks, RouterLifecycleContext } from './hooks';
import { routerProviderRegistryHooks } from './hooks';
import {
  ActiveMemoryRouteContext,
  normalizeMemoryRouterConfig,
} from './memory';
import { Link as PrefetchLink } from './PrefetchLink';
import {
  createServerPayload,
  handleRSCRedirect,
  prepareRSCRoutes,
  RSCStaticRouter,
} from './rsc-router';
import type { RouterConfig } from './types';
import { createRouteObjectsFromConfig, renderRoutes, urlJoin } from './utils';

function createRemixRequest(request: Request, overrideUrl?: string) {
  const method = 'GET';
  const { headers } = request;

  return new Request(overrideUrl ?? request.url, {
    method,
    headers,
    signal: request.signal,
  });
}

export const routerPlugin = (
  userConfig: Partial<RouterConfig> = {},
): RuntimePlugin<{
  extendHooks: RouterExtendsHooks;
}> => {
  return {
    name: '@modern-js/plugin-router',
    registryHooks: routerProviderRegistryHooks,
    setup: api => {
      let finalRouteConfig: any = {};

      api.onBeforeRender(
        async (
          context: TInternalRuntimeContext,
          interrupt: (payload?: unknown) => unknown,
        ) => {
          context['router'] = {
            Link: PrefetchLink,
            useInRouterContext,
            useLocation,
            useNavigate,
            useParams,
          };
          const pluginConfig: Record<string, any> = api.getRuntimeConfig();
          const {
            basename = '',
            memory,
            routesConfig,
            createRoutes,
          } = merge(pluginConfig['router'] || {}, userConfig) as RouterConfig;
          finalRouteConfig = {
            routes: getGlobalRoutes(),
            globalApp: getGlobalLayoutApp(),
            ...routesConfig,
          };
          // can not get routes config, skip wrapping React Router.
          // e.g. App.tsx as the entrypoint
          if (finalRouteConfig.routes == null && createRoutes == null) {
            return;
          }

          const enableRsc = getGlobalEnableRsc() === true;

          if (enableRsc) {
            await prepareRSCRoutes(finalRouteConfig.routes ?? []);
          }

          const {
            request,
            mode: ssrMode,
            nonce,
            loaderFailureMode = 'errorBoundary',
            baseUrl,
          } = context.ssrContext!;
          const defaultBasename =
            baseUrl === '/' ? urlJoin(baseUrl, basename) : baseUrl;
          const rawRequest = request.raw;
          if (rawRequest == null)
            throw new Error('SSR routing requires the original request.');
          const normalizedMemory = normalizeMemoryRouterConfig(
            context._internalMemoryRoute ?? memory,
            rawRequest.url,
            defaultBasename,
          );
          const _basename = normalizedMemory?.basename ?? defaultBasename;
          context._internalMemoryRouteState =
            normalizedMemory != null
              ? {
                  enabled: true,
                  initialEntries: normalizedMemory.initialEntries,
                  initialIndex: normalizedMemory.initialIndex,
                  basename: _basename,
                }
              : { enabled: false };

          const requestContext = createRequestContext(
            context.ssrContext?.['loaderContext'],
          );
          const hooks = api.getHooks();

          await hooks.onBeforeCreateRoutes.call(context);

          let routes: RouteObject[] = [];
          if (enableRsc) {
            routes =
              (createRoutes != null
                ? createRoutes()
                : createRouteObjectsFromConfig({
                    routesConfig: finalRouteConfig,
                  })) || [];
          } else {
            routes =
              createRoutes != null
                ? createRoutes()
                : createRoutesFromElements(
                    renderRoutes({
                      routesConfig: finalRouteConfig,
                      ssrMode,
                      props: {
                        nonce,
                      },
                    }),
                  );
          }

          routes = hooks.modifyRoutes.call(routes);

          const routerLifecycleContext: RouterLifecycleContext = {
            framework: 'react-router',
            phase: 'ssr-prepare',
            routes,
            runtimeContext: context,
            basename: _basename,
          };
          hooks.onBeforeCreateRouter.call(routerLifecycleContext);

          const { query } = createStaticHandler(routes, {
            basename: _basename,
          });

          // We can't pass post request to query,due to post request would trigger react-router submit action.
          // But user maybe do not define action for page.
          const remixRequest = createRemixRequest(
            rawRequest,
            normalizedMemory?.hasExplicitInitialEntry === true
              ? new URL(normalizedMemory.activePath, rawRequest.url).toString()
              : undefined,
          );

          const end = time();
          const routerContext = await query(remixRequest, {
            requestContext,
          });

          const cost = end();
          context.ssrContext?.['onTiming']?.(LOADER_REPORTER_NAME, cost);

          const isRSCNavigation =
            remixRequest.headers.get('x-rsc-tree') === 'true';
          if (routerContext instanceof Response) {
            // React Router would return a Response when redirects occur in loader.
            // Throw the Response to bail out and let the server handle it with an HTTP redirect
            if (enableRsc && isRSCNavigation) {
              return interrupt(
                handleRSCRedirect(
                  routerContext.headers,
                  _basename,
                  routerContext.status,
                ),
              );
            } else {
              return interrupt(routerContext);
            }
          }

          // Now `throw new Response` or `throw new Error` is same, both will be caught by errorBoundary by default
          // If loaderFailureMode is 'clientRender', we will downgrade to csr, and the loader will be request in client again
          const errors = Object.values(
            (routerContext.errors || {}) as Record<string, Error>,
          );
          if (
            // TODO: if loaderFailureMode is not 'errroBoundary', error log will not be printed.
            errors.length > 0 &&
            loaderFailureMode === 'clientRender'
          ) {
            routerContext.statusCode = 200;
            throw errors[0];
          }
          const activeMemoryEntry =
            normalizedMemory?.initialEntries[normalizedMemory.initialIndex];
          if (
            activeMemoryEntry != null &&
            typeof activeMemoryEntry === 'object' &&
            activeMemoryEntry.state !== undefined
          ) {
            routerContext.location = {
              ...routerContext.location,
              state: activeMemoryEntry.state,
            };
          }
          context.routerContext = routerContext;
          hooks.onAfterCreateRouter.call({
            ...routerLifecycleContext,
            router: routerContext,
            runtimeContext: context,
          });

          let payload: ServerPayload;
          if (enableRsc) {
            // In order to execute the client loader, refer to the ServerRouter implementation of react-router.
            if (isRSCNavigation) {
              for (const match of routerContext.matches) {
                if (
                  'hasClientLoader' in match.route &&
                  match.route.hasClientLoader === true
                ) {
                  delete routerContext.loaderData[match.route.id];
                }
              }
            }

            payload = createServerPayload(routerContext, routes);
            setServerPayload(payload);
          }

          // private api, pass to React Component in `wrapRoot`
          Object.defineProperty(context, 'routes', {
            get() {
              return routes;
            },
            enumerable: true,
          });
          return undefined;
        },
      );

      api.wrapRoot((App: React.ComponentType<any>) => {
        // can not get routes config, skip wrapping React Router.
        // e.g. App.tsx as the entrypoint
        if (finalRouteConfig == null) {
          return App;
        }

        const getRouteApp = () => {
          const enableRsc = getGlobalEnableRsc() === true;
          return (() => {
            const context = useContext(InternalRuntimeContext);
            const { routerContext, routes } = context;
            const { basename } = routerContext!;

            if (!enableRsc) {
              const { nonce, mode, hydrate, useJsonScript } =
                context.ssrContext!;
              const remixRouter = createStaticRouter(routes!, routerContext!);
              const routerWrapper = (
                <ActiveMemoryRouteContext.Provider
                  value={
                    context._internalMemoryRouteState ?? { enabled: false }
                  }
                >
                  <StaticRouterProvider
                    router={remixRouter!}
                    context={routerContext!}
                    hydrate={false}
                  />

                  {mode === 'stream' && hydrate !== false && (
                    // ROUTER_DATA will inject in `packages/runtime/plugin-runtime/src/core/server/string/ssrData.ts` in string ssr
                    // So we can inject it only when streaming ssr
                    <DeferredDataScripts
                      nonce={nonce}
                      context={routerContext!}
                      useJsonScript={useJsonScript}
                    />
                  )}
                </ActiveMemoryRouteContext.Provider>
              );
              return App != null ? <App>{routerWrapper}</App> : routerWrapper;
            } else {
              return App != null ? (
                <App>
                  <RSCStaticRouter basename={basename} />
                </App>
              ) : (
                <RSCStaticRouter basename={basename} />
              );
            }
          }) as React.FC<any>;
        };

        return getRouteApp();
      });
    },
  };
};

export const modifyRoutes = () => {
  // empty
};
