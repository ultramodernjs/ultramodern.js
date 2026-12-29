import type { Reporter, ServerRoute } from '@modern-js/types';
import type {
  Monitors,
  NodeRequest,
  ClientManifest as RscClientManifest,
  ServerManifest as RscServerManifest,
  SSRManifest as RscSSRManifest,
} from '@modern-js/types/server';
import { MAIN_ENTRY_NAME } from '@modern-js/utils/universal/constants';
import { X_MODERNJS_RENDER } from '../../constants';
import type {
  CacheConfig,
  Context,
  ServerManifest,
  UserConfig,
} from '../../types';
import type {
  OnError,
  OnTiming,
  Params,
  RequestHandlerOptions,
} from '../../types/requestHandler';
import { getPathname } from '../../utils';
import { getCacheResult, matchCacheControl, shouldUseCache } from './ssrCache';
import { createRequestHandlerConfig } from './utils';

// TODO: It's a type combine by RenderOptions and CreateRenderOptions, improve it.
export interface SSRRenderOptions {
  pwd: string;
  html: string;
  routeInfo: ServerRoute;
  staticGenerate: boolean;
  config: UserConfig;
  serverManifest: ServerManifest;

  rscServerManifest?: RscServerManifest | undefined;
  rscClientManifest?: RscClientManifest | undefined;
  rscSSRManifest?: RscSSRManifest | undefined;

  loaderContext: Map<string, unknown>;
  serverContext?: Context | undefined;

  params: Params;
  /** Produce by custom server hook */
  locals?: Record<string, any> | undefined;
  cacheConfig?: CacheConfig | undefined;
  nodeReq?: NodeRequest | undefined;

  monitors: Monitors;
  onError: OnError;
  onTiming: OnTiming;
  reporter?: Reporter | undefined;
}

export async function ssrRender(
  request: Request,
  {
    routeInfo,
    html,
    config: userConfig,
    staticGenerate,
    nodeReq,
    serverManifest,
    rscSSRManifest,
    rscClientManifest,
    rscServerManifest,
    locals,
    params,
    loaderContext,
    monitors,
    cacheConfig,
    onError,
    onTiming,
    reporter,
  }: SSRRenderOptions,
): Promise<Response> {
  const { entryName } = routeInfo;
  const loadableStats = serverManifest.loadableStats || {};
  const routeManifest = serverManifest.routeManifest || {};
  const moduleFederationCssAssets =
    serverManifest.moduleFederationCssAssets || [];

  const renderBundle =
    serverManifest.renderBundles?.[entryName || MAIN_ENTRY_NAME];

  if (renderBundle == null) {
    throw new Error(`Can't find renderBundle ${entryName || MAIN_ENTRY_NAME}`);
  }

  // Node's ESM namespace for a compiled CommonJS entry may only expose
  // module.exports as default. Do not unwrap loaders or other bundle exports.
  const named = await renderBundle.requestHandler;
  const requestHandler =
    typeof named === 'function'
      ? named
      : await renderBundle.default?.requestHandler;
  if (typeof requestHandler !== 'function') {
    throw new TypeError(
      `Render bundle ${entryName || MAIN_ENTRY_NAME} has no callable requestHandler`,
    );
  }

  const config = createRequestHandlerConfig(userConfig);

  const requestHandlerOptions: RequestHandlerOptions = {
    resource: {
      route: routeInfo,
      loadableStats,
      routeManifest,
      moduleFederationCssAssets,
      htmlTemplate: html,
      entryName: entryName || MAIN_ENTRY_NAME,
    },
    params,
    loaderContext,
    config,

    rscSSRManifest,
    rscClientManifest,
    rscServerManifest,

    locals,
    staticGenerate,
    monitors,
    onError,
    onTiming,
    reporter,
  };

  // Only a render of this build can establish a static document.
  const cacheControl = staticGenerate
    ? false
    : await matchCacheControl(
        cacheConfig?.strategy,
        nodeReq || (new IncomingMessgeProxy(request) as unknown as NodeRequest),
      );

  let response: Response;

  if (
    cacheControl != null &&
    cacheControl !== false &&
    shouldUseCache(request)
  ) {
    response = await getCacheResult(request, {
      cacheControl,
      container: cacheConfig?.container,
      requestHandler,
      requestHandlerOptions,
    });
  } else {
    response = await requestHandler(request, requestHandlerOptions);
  }

  if (staticGenerate && !response.ok) return response;

  if (!staticGenerate || !response.headers.has(X_MODERNJS_RENDER)) {
    response.headers.set(X_MODERNJS_RENDER, 'server');
  }
  if (!staticGenerate || !response.headers.has('content-type')) {
    response.headers.set('content-type', 'text/html; charset=UTF-8');
  }

  return response;
}

class IncomingMessgeProxy {
  headers: Record<string, string | undefined> = {};

  readonly method: string | undefined;

  readonly url: string | undefined;

  constructor(req: Request) {
    req.headers.forEach((value, key) => {
      this.headers[key] = value;
    });

    this.method = req.method;

    this.url = getPathname(req);
  }
}
