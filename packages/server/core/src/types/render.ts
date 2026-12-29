import type {
  Monitors,
  Reporter,
  ClientManifest as RscClientManifest,
  ServerManifest as RscServerManifest,
  SSRManifest as RscSSRManifest,
} from '@modern-js/types';
import type { NodeRequest } from '@modern-js/types/server';
import type { Context, ServerManifest } from './server';

// TODO: combine some field with RequestHandlerOptions
export interface RenderOptions {
  monitors: Monitors;

  loaderContext?: Map<string, unknown>;
  serverContext?: Context;

  /** ssr render html templates */
  templates: Record<string, string>;

  /** Communicating with custom server hook & modern ssr runtime. */
  locals?: Record<string, any> | undefined;
  /** @deprecated */
  reporter?: Reporter | undefined;

  /** For compat rewrite MPA, while not modify request  */
  matchPathname?: string | undefined;

  /** For compat rewrite MPA, while not modify request  */
  matchEntryName?: string | undefined;

  serverManifest: ServerManifest;

  rscServerManifest?: RscServerManifest | undefined;

  rscClientManifest?: RscClientManifest | undefined;

  rscSSRManifest?: RscSSRManifest | undefined;

  nodeReq?: NodeRequest;
  contextForceCSR?: string | undefined;
}

export type Render = (
  request: Request,
  options: RenderOptions,
) => Promise<Response>;
