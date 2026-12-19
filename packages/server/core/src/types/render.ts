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
  locals?: Record<string, any>;
  /** @deprecated */
  reporter?: Reporter;

  /** For compat rewrite MPA, while not modify request  */
  matchPathname?: string;

  /** For compat rewrite MPA, while not modify request  */
  matchEntryName?: string;

  serverManifest: ServerManifest;

  rscServerManifest?: RscServerManifest;

  rscClientManifest?: RscClientManifest;

  rscSSRManifest?: RscSSRManifest;

  nodeReq?: NodeRequest;
  contextForceCSR?: string;
}

export type Render = (
  request: Request,
  options: RenderOptions,
) => Promise<Response>;
