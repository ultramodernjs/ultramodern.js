export interface ServerRoute {
  // modern js web entry name
  entryName?: string;
  // the url path for request match
  urlPath: string;
  // the default asset to response to route
  entryPath: string;
  // if route is spa page
  isSPA?: boolean;
  // if route is ssr page
  isSSR?: boolean;
  // if route is an exactly matched, prerendered page
  isSSG?: boolean;
  /** Resolved hydration policy of a prerendered document. Absent means true. */
  hydrate?: boolean;
  // if route is rsc page
  isRSC?: boolean;
  // if route is stream response
  isStream?: boolean;
  // if route is api service
  isApi?: boolean;
  // worker js bundle for ssr page
  worker?: string | undefined;
  // ssr js bundle for ssr page
  bundle?: string | undefined;
  // response header for routes
  responseHeaders?: Record<string, unknown>;
}

export interface SSGRouteKey {
  entryName: string;
  urlPath: string;
}

/** Build evidence in route.json. Successful documents are the isSSG routes. */
export interface SSGFinalization {
  version: 1;
  expected: Array<SSGRouteKey & { entryPath: string }>;
  skipped: SSGRouteKey[];
  unresolved: SSGRouteKey[];
}
