export const LOADER_ID_PARAM = '__loader';
export const DIRECT_PARAM = '__ssrDirect';
export const CONTENT_TYPE_DEFERRED = 'text/modernjs-deferred';

/** Marks a loader response that the browser may keep for the next navigation. */
export const PREFETCH_HEADER = 'X-Modernjs-Prefetch';
/** How long, in seconds, prefetched loader data may be used. */
export const PREFETCH_MAX_AGE = 10;
