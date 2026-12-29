import type {
  OnError,
  OnTiming,
  Reporter,
  ServerRoute,
} from '@modern-js/types';
import type {
  Monitors,
  ClientManifest as RscClientManifest,
  ServerManifest as RscServerManifest,
  SSRManifest as RscSSRManifest,
} from '@modern-js/types/server';
import type { ServerUserConfig, SourceUserConfig } from './config';

export type Resource = {
  loadableStats: Record<string, any>;
  routeManifest: Record<string, any>;
  route: ServerRoute;
  htmlTemplate: string;
  entryName: string;
  moduleFederationCssAssets?: string[];
};

export type Params = Record<string, any>;

export type RequestHandlerConfig = {
  nonce?: string;
  crossorigin?: boolean | 'anonymous' | 'use-credentials';
  scriptLoading?: 'defer' | 'blocking' | 'module' | 'async';
  inlineStyles?: boolean | RegExp;
  inlineScripts?: boolean | RegExp;
  ssr?: ServerUserConfig['ssr'];
  ssrByEntries?: ServerUserConfig['ssrByEntries'];
  useJsonScript?: ServerUserConfig['useJsonScript'];
  enableAsyncEntry?: SourceUserConfig['enableAsyncEntry'];
};

export type LoaderContext = Map<string, any>;

// Canonical home is `@modern-js/types`, so the runtime can type its SSR
// context without depending on a server or solution package.
export type { OnError, OnTiming };

export type RequestHandlerOptions = {
  resource: Resource;

  config: RequestHandlerConfig;

  params: Params;

  loaderContext: LoaderContext;

  html?: string;

  rscServerManifest?: RscServerManifest | undefined;
  rscClientManifest?: RscClientManifest | undefined;
  rscSSRManifest?: RscSSRManifest | undefined;
  RSCRoot?: any;
  rscRoot?: any;

  serverPayload?: any;

  /** @deprecated  */
  locals?: Record<string, any> | undefined;

  /** Set by the prerender server, never by a request header. */
  staticGenerate?: boolean;

  /** @deprecated ssr runtime code need reporter instance */
  reporter?: Reporter | undefined;

  monitors: Monitors;

  onError: OnError;
  onTiming: OnTiming;
};

export type RequestHandler = (
  request: Request,
  options: RequestHandlerOptions,
) => Promise<Response>;

/** Both the module namespace and the default export can expose the SSR handler. */
export type RenderHandlerExports = {
  requestHandler?: RequestHandler | Promise<RequestHandler>;
};
