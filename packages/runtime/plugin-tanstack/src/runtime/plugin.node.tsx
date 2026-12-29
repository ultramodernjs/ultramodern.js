// @effect-diagnostics asyncFunction:off newPromise:off unnecessaryArrowBlock:off
import type { StreamSSRInfo } from '@modern-js/plugin/runtime';
import {
  getGlobalEnableRsc,
  InternalRuntimeContext,
  type TInternalRuntimeContext,
} from '@modern-js/runtime/context';
import type { InternalRouterServerSnapshot } from '@modern-js/runtime-extensions/router-state';
import { createRouterStatePlugin } from '@modern-js/runtime-extensions/router-state-plugin';
import {
  createRequestContext,
  type RequestContext,
} from '@modern-js/runtime-utils/node';
import { time } from '@modern-js/runtime-utils/time';
import { LOADER_REPORTER_NAME } from '@modern-js/utils/universal/constants';
import {
  type AnyRouter,
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import type React from 'react';
import { useContext } from 'react';
import { routerProviderRegistryHooks } from './hooks';
import { wrapTanstackSsrHydrationBoundary } from './hydrationBoundary';
import {
  applyRouterRuntimeState,
  applyRouterServerPrepareResult,
  getRouterRuntimeState,
  getRouterServerSnapshot,
  type RouterLifecycleContext,
} from './lifecycle';
import { createTanstackNavigation } from './navigation';
import {
  getTanstackRouteConfig,
  joinBasename,
  type TanstackRouterPluginAPI,
  type TanstackRouterRuntimePlugin,
} from './pluginShared';
import { Link } from './prefetchLink';
import { getModernRouteIdsFromMatches } from './routeTree';
import {
  createTanstackRscServerPayload,
  handleTanstackRscRedirect,
} from './rsc/payloadRouter';
import {
  getTanstackRscRouter,
  setTanstackRscRouter,
  setTanstackRscServerPayload,
} from './rsc/payloadStorage';
import { getServerRouteTree } from './serverRouteTree';
import {
  attachServerSsrUtils,
  collectRouterErrors,
  createGetSsrHref,
} from './ssrManagedTags';
import { preloadMatchedRouteComponents } from './ssrPreload';
import {
  createTanstackSsrStreamExtender,
  takeRouterHydrationScripts,
} from './ssrStream';
import type {
  ModernTanstackRouterContext,
  TanstackRouterWithServerSsr,
} from './ssrTypes';
import {
  getModernTanstackRouterFastDefaults,
  type RouterConfig,
} from './types';

export const tanstackRouterPlugin = (
  userConfig: Partial<RouterConfig> = {},
): TanstackRouterRuntimePlugin => {
  const plugin: TanstackRouterRuntimePlugin = {
    name: '@modern-js/plugin-router-tanstack',
    registryHooks: routerProviderRegistryHooks,
    setup: (api: TanstackRouterPluginAPI) => {
      createRouterStatePlugin({
        registryHooks: routerProviderRegistryHooks,
      }).setup(api);
      api.onBeforeRender(async (context, interrupt) => {
        const routeConfig = getTanstackRouteConfig(api, userConfig);
        const { mergedConfig } = routeConfig;
        const enableRsc = getGlobalEnableRsc() === true;
        const serializationAdapters = enableRsc
          ? (await import('./rsc/server')).getTanstackRscSerializationAdapters()
          : undefined;

        const { basename = '' } = mergedConfig;

        if (!routeConfig.hasConfiguredRoutes) {
          return;
        }

        const hooks = api.getHooks();
        await hooks.onBeforeCreateRoutes.call(context);

        const {
          routeObjects: modifiedRouteObjects,
          routeTree,
          getRewrite,
        } = getServerRouteTree({ hooks, routeConfig });

        if (modifiedRouteObjects.length === 0) {
          return;
        }

        context['router'] = { Link };

        const {
          request,
          nonce,
          baseUrl,
          loaderFailureMode = 'errorBoundary',
        } = context.ssrContext!;

        const _basename =
          baseUrl === '/' ? joinBasename(baseUrl, basename || '') : baseUrl;

        const rawRequest = request.raw as Request;
        const initialHref = createGetSsrHref(rawRequest);
        const isRSCNavigation =
          enableRsc && rawRequest.headers.get('x-rsc-tree') === 'true';

        const requestContext = createRequestContext(
          context.ssrContext?.['loaderContext'],
        ) as RequestContext<Record<string, unknown>>;

        const controller = new AbortController();
        const ssrRequest = new Request(rawRequest.url, {
          method: 'GET',
          headers: rawRequest.headers,
          signal: controller.signal,
        });

        const routerContext: ModernTanstackRouterContext = {
          request: ssrRequest,
          requestContext,
        };

        const history = createMemoryHistory({
          initialEntries: [initialHref],
        });

        const rewrite = getRewrite(_basename);
        const routerLifecycleContext: RouterLifecycleContext = {
          framework: 'tanstack',
          phase: 'ssr-prepare',
          routes: modifiedRouteObjects,
          runtimeContext: context as TInternalRuntimeContext,
          basename: _basename,
        };
        hooks.onBeforeCreateRouter.call(routerLifecycleContext);

        const tanstackRouter = createRouter({
          ...getModernTanstackRouterFastDefaults(mergedConfig),
          routeTree,
          history,
          basepath: '/',
          ...(rewrite === undefined ? {} : { rewrite }),
          origin: new URL(rawRequest.url).origin,
          ssr: { nonce },
          context: routerContext as never,
          ...(serializationAdapters !== undefined
            ? { serializationAdapters }
            : {}),
        });
        const serverRouter =
          tanstackRouter as unknown as TanstackRouterWithServerSsr;
        if (enableRsc) {
          setTanstackRscRouter(serverRouter);
        }

        let disposed = false;
        let prepared = false;
        const onAbort = () => controller.abort(rawRequest.signal.reason);
        const cleanup = () => {
          if (disposed) return;
          disposed = true;
          rawRequest.signal.removeEventListener('abort', onAbort);
          controller.abort();
          serverRouter.serverSsr?.cleanup();
        };
        // Acquire the disposer before attachment: every subsequent failure,
        // including partial attachment, has an owner. Successful preparation
        // leaves disposal to the response lifetime in the SSR pipeline.
        applyRouterRuntimeState(context, {
          framework: 'tanstack',
          basename: _basename,
          instance: serverRouter,
          cleanup,
        });
        rawRequest.signal.addEventListener('abort', onAbort, { once: true });
        try {
          rawRequest.signal.throwIfAborted();
          await attachServerSsrUtils(serverRouter);
          rawRequest.signal.throwIfAborted();

          const end = time();

          try {
            await tanstackRouter.load({ sync: true });
          } finally {
            const cost = end();
            context.ssrContext?.['onTiming']?.(LOADER_REPORTER_NAME, cost);
          }

          rawRequest.signal.throwIfAborted();
          const serverLoadResult = serverRouter._serverResult;
          if (serverLoadResult === undefined) {
            throw new Error(
              'TanStack Router completed an SSR load without a server result.',
            );
          }

          if (serverLoadResult.type === 'redirect') {
            const { redirect } = serverLoadResult;

            return interrupt(
              isRSCNavigation
                ? handleTanstackRscRedirect(
                    redirect.headers,
                    _basename,
                    redirect.status,
                  )
                : redirect,
            );
          }

          const routerErrors = collectRouterErrors(tanstackRouter);
          if (
            routerErrors !== undefined &&
            loaderFailureMode === 'clientRender'
          ) {
            (
              context.ssrContext?.response as
                | { status: (code: number) => void }
                | undefined
            )?.status(200);
            throw Object.values(routerErrors)[0];
          }

          await preloadMatchedRouteComponents(serverRouter);

          (
            context.ssrContext?.response as
              | { status: (code: number) => void }
              | undefined
          )?.status(serverLoadResult.status);

          if (context.ssrContext?.hydrate === false) {
            serverRouter.serverSsr?.disableHydration();
          } else {
            await serverRouter.serverSsr?.dehydrate();
          }

          if (enableRsc) {
            setTanstackRscServerPayload(
              createTanstackRscServerPayload(serverRouter, {
                omitClientLoaderData: isRSCNavigation,
              }),
            );
            if (isRSCNavigation) {
              context.ssrContext!.response.setHeader(
                'Content-Type',
                'text/x-component',
              );
            }
          }

          const hydrationScripts = takeRouterHydrationScripts(
            serverRouter,
            context.ssrContext?.['mode'] === 'stream',
          );
          const matchedRouteIds = getModernRouteIdsFromMatches(serverRouter);
          const routerServerSnapshot: InternalRouterServerSnapshot = {
            framework: 'tanstack',
            basename: _basename,
            statusCode: serverLoadResult.status,
            ...(routerErrors === undefined ? {} : { errors: routerErrors }),
            matchedRouteIds,
            hydrationScripts,
          };
          const runtimeContext = applyRouterServerPrepareResult(
            context as TInternalRuntimeContext,
            {
              snapshot: routerServerSnapshot,
              cleanup,
              state: {
                framework: 'tanstack',
                basename: _basename,
                instance: serverRouter,
                navigation: createTanstackNavigation(tanstackRouter),
              },
            },
          );
          rawRequest.signal.throwIfAborted();
          hooks.onAfterCreateRouter.call({
            ...routerLifecycleContext,
            router: serverRouter,
            serverSnapshot: getRouterServerSnapshot(runtimeContext),
            runtimeContext,
          });
          prepared = true;
          return undefined;
        } finally {
          if (!prepared) {
            try {
              cleanup();
            } catch {}
          }
        }
      });

      api['extendStreamSSR']((info: StreamSSRInfo<TInternalRuntimeContext>) =>
        createTanstackSsrStreamExtender(
          getRouterRuntimeState(info.runtimeContext)?.instance as
            | AnyRouter
            | undefined,
          info.request,
        ),
      );

      api.wrapRoot(App => {
        const getRouteApp = () => {
          if (getGlobalEnableRsc() === true) {
            return (props => {
              const router = getTanstackRscRouter();
              if (router == null) {
                return App != null ? <App {...props} /> : null;
              }

              const routerWrapper = wrapTanstackSsrHydrationBoundary(
                <RouterProvider router={router as AnyRouter} />,
                true,
              );

              return App != null ? <App>{routerWrapper}</App> : routerWrapper;
            }) as React.FC<Record<string, unknown>>;
          }

          return (props => {
            const context = useContext(
              InternalRuntimeContext,
            ) as unknown as TInternalRuntimeContext;
            const router = getRouterRuntimeState(context)?.instance;
            if (router == null) {
              return App != null ? <App {...props} /> : null;
            }

            const routerWrapper = wrapTanstackSsrHydrationBoundary(
              <RouterProvider router={router as AnyRouter} />,
              true,
            );

            return App != null ? <App>{routerWrapper}</App> : routerWrapper;
          }) as React.FC<Record<string, unknown>>;
        };

        return getRouteApp();
      });
    },
  };
  return plugin;
};

export default tanstackRouterPlugin;
