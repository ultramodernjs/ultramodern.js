import {
  createRenderableRequest,
  createWorkerSecurity,
} from './cloudflare-entry.001-bootstrap-security.mjs';
import {
  createWorkerAssets,
  isAssetLikePathname,
  routeMatchesExactly,
} from './cloudflare-entry.002-assets-routes.mjs';
import { createWorkerLocales } from './cloudflare-entry.003-i18n-locales.mjs';
import { createWorkerRendering } from './cloudflare-entry.004-rendering-css.mjs';
import { createWorkerDispatch } from './cloudflare-entry.005-worker-dispatch.mjs';
/** @import { DispatchContext, DispatchEnv, WorkerManifest } from './cloudflare-entry.001-bootstrap-security.mjs' */
/** @import { AssetEnvironment } from './cloudflare-entry.002-assets-routes.mjs' */
/** @import { WorkerModuleLoaders } from './cloudflare-entry.005-worker-dispatch.mjs' */

/**
 * @param {WorkerManifest} manifest
 * @param {WorkerModuleLoaders} loaders
 */
export function createWorkerRuntime(manifest, loaders) {
  const security = createWorkerSecurity(manifest);
  const assets = createWorkerAssets(security);
  const rendering = createWorkerRendering(manifest);
  const dispatch = createWorkerDispatch(manifest, loaders, rendering);
  const { finalizeResponseForRequest, withAppCorsHeaders } = security;
  const { createCorsPreflightResponse, fetchAsset } = assets;
  const {
    createLocaleRedirectResponseForRequest,
    fetchRouteHtml,
    findRoute,
    hasDocuments,
  } = createWorkerLocales(manifest, assets);
  const {
    createWorkerRendererGuardResponse,
    dispatchBffRequest,
    dispatchRouteDataRequest,
    dispatchRouteWorker,
    dispatchServiceBindingRequest,
    getNativeRouteIdentity,
  } = dispatch;

  const worker = {
    /**
     * @param {Request} request
     * @param {(DispatchEnv & AssetEnvironment) | undefined} env
     * @param {DispatchContext} ctx
     */
    async fetch(request, env, ctx) {
      const rendererRejection = createWorkerRendererGuardResponse(request);
      if (rendererRejection != null) {
        return finalizeResponseForRequest(
          withAppCorsHeaders(rendererRejection, request),
          request,
        );
      }
      const corsPreflightResponse = await createCorsPreflightResponse(
        request,
        env,
      );

      if (corsPreflightResponse != null) {
        return finalizeResponseForRequest(corsPreflightResponse, request);
      }

      const bffResponse = await dispatchBffRequest(request, env, ctx);

      if (bffResponse != null) {
        return finalizeResponseForRequest(
          withAppCorsHeaders(bffResponse, request),
          request,
        );
      }

      const serviceBindingResponse = await dispatchServiceBindingRequest(
        request,
        env,
      );

      if (serviceBindingResponse != null) {
        return finalizeResponseForRequest(
          withAppCorsHeaders(serviceBindingResponse, request),
          request,
        );
      }

      const { pathname } = new URL(request.url);
      const route = findRoute(pathname);

      if (
        route?.isSSG !== true &&
        isAssetLikePathname(pathname) &&
        !routeMatchesExactly(route, pathname)
      ) {
        const assetResponse = await fetchAsset(request, env);

        if (assetResponse != null) {
          return finalizeResponseForRequest(assetResponse, request);
        }

        return finalizeResponseForRequest(
          withAppCorsHeaders(
            new Response('Not found', { status: 404 }),
            request,
          ),
          request,
        );
      }

      // Native entries resolve the request language in their own handler, with
      // the same resolver the Node host uses; the legacy detector would differ.
      const hasWorker =
        route?.isSSG !== true && route?.worker != null && route.worker !== '';
      const localeRedirectResponse =
        hasWorker && getNativeRouteIdentity(route) != null
          ? null
          : createLocaleRedirectResponseForRequest(route, request);

      if (localeRedirectResponse != null) {
        return finalizeResponseForRequest(
          withAppCorsHeaders(localeRedirectResponse, request),
          request,
        );
      }

      if (hasWorker) {
        // Route data requests keep their method, as on the Node server.
        const routeDataResponse = await dispatchRouteDataRequest(
          route,
          request,
        );

        return finalizeResponseForRequest(
          withAppCorsHeaders(
            routeDataResponse ??
              (await dispatchRouteWorker(
                route,
                // The native dispatcher handles HEAD itself, as on Node.
                getNativeRouteIdentity(route) != null
                  ? request
                  : createRenderableRequest(request),
                env,
                ctx,
              )),
            request,
          ),
          request,
        );
      }

      const htmlResponse = await fetchRouteHtml(route, request, env);

      if (htmlResponse != null) {
        return finalizeResponseForRequest(htmlResponse, request);
      }

      // An absent document is a miss. Asking ASSETS again at the browser
      // URL can substitute the platform's SPA shell for a missing page.
      const assetResponse =
        route?.isSSG === true || (route === undefined && hasDocuments)
          ? null
          : await fetchAsset(request, env);

      if (assetResponse != null) {
        return finalizeResponseForRequest(assetResponse, request);
      }

      return finalizeResponseForRequest(
        withAppCorsHeaders(new Response('Not found', { status: 404 }), request),
        request,
      );
    },
  };

  return { worker, dispatch, rendering };
}
