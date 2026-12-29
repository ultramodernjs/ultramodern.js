import type {
  Logger,
  Metrics,
  Monitors,
  NestedRoute,
  Reporter,
  ServerRoute,
} from '@modern-js/types';
import type {
  ClientManifest as RscClientManifest,
  ServerManifest as RscServerManifest,
  SSRManifest as RscSSRManifest,
} from '@modern-js/types/server';

import type { Context, Env, HonoRequest, MiddlewareHandler, Next } from 'hono';
import type {
  RequestHandler as BundleRequestHandler,
  OnError,
  OnTiming,
  RequestHandlerOptions,
  Resource,
} from './requestHandler';

export type RequestHandler = (
  request: Request,
  ...args: any[]
) => Response | Promise<Response>;

export type ServerLoaderBundle = {
  routes: NestedRoute[];
  handleRequest: (options: {
    request: Request;
    serverRoutes: ServerRoute[];
    routes: NestedRoute[];
    context: {
      monitors: Monitors;
      reporter?: Reporter | undefined;
      loaderContext?: Map<string, unknown>;
    };

    onError?: OnError;
    onTiming?: OnTiming;
  }) => Promise<any>;
};

export type RscPayloadHandlerOptions = Omit<
  RequestHandlerOptions,
  'resource'
> & {
  resource: Omit<Resource, 'htmlTemplate'>;
};

type RenderHandlerExport = BundleRequestHandler | Promise<BundleRequestHandler>;

type ServerRenderBundle = {
  requestHandler?: RenderHandlerExport;
  default?: { requestHandler?: RenderHandlerExport };
  handleAction?: (req: Request) => Promise<Response>;
  rscPayloadHandler?: (
    req: Request,
    options: RscPayloadHandlerOptions,
  ) => Promise<Response>;
  renderRscStreamHandler?: (
    req: Request,
    options: RscPayloadHandlerOptions,
  ) => Promise<Response>;
};

export type ServerManifest = {
  loaderBundles?: Record<string, ServerLoaderBundle>;
  renderBundles?: Record<string, ServerRenderBundle>;
  loadableStats?: Record<string, any>;
  routeManifest?: Record<string, any>;
  nestedRoutesJson?: Record<string, any>;
  moduleFederationCssAssets?: string[];
};

type ServerVariables = {
  /** @deprecated */
  logger: Logger;

  /** @deprecated */
  reporter?: Reporter;

  /** @deprecated */
  metrics?: Metrics;

  monitors: Monitors;

  serverManifest?: ServerManifest;

  rscServerManifest?: RscServerManifest;

  rscClientManifest?: RscClientManifest;

  rscSSRManifest?: RscSSRManifest;

  templates?: Record<string, string>;

  matchPathname?: string;

  matchEntryName?: string;
  /**
   * Communicating with custom server hook & modern ssrContext.
   *
   * Produce by custom server.
   * Custom by ssrRuntime.
   */
  locals?: Record<string, any>;

  /**
   * The current matched route, now only expose entryName field.
   */
  route: Required<Pick<ServerRoute, 'entryName' | 'urlPath'>>;
  /** The actual render match, including custom pathname and entry rewrites. */
  renderRoute?: ServerRoute;
  forceCSR?: string;
};

export type ServerEnv = {
  Variables: ServerVariables;
};

export type {
  Context,
  Env,
  HonoRequest,
  MiddlewareHandler,
  MiddlewareHandler as Middleware,
  Next,
};
