import { createMemoryStorage } from '@modern-js/runtime-utils/storer';
import type {
  CacheControl,
  CacheOption,
  CacheOptionProvider,
  Container,
} from '@modern-js/types';
import type { NodeRequest } from '@modern-js/types/server';
import { X_RENDER_CACHE } from '../../constants';
import type {
  RequestHandler,
  RequestHandlerOptions,
} from '../../types/requestHandler';
import { createTransformStream, getPathname } from '../../utils';

interface CacheStruct {
  val: string;
  cursor: number;
  headers: Record<string, string>;
}

const preventsSharedCaching = (headers: Headers): boolean =>
  /(?:^|,)\s*(?:private|no-store|no-cache)\s*(?:[=,]|$)/i.test(
    headers.get('cache-control') || '',
  );

const isCacheableResponse = (response: Response): boolean =>
  response.status === 200 &&
  !preventsSharedCaching(response.headers) &&
  !response.headers.has('set-cookie') &&
  !Boolean(response.headers.get('vary'));

const removeTailSlash = (s: string): string => s.replace(/\/+$/, '');
const ZERO_RENDER_LEVEL = /"renderLevel":0/;
const NO_SSR_CACHE = /<meta\s+[^>]*name=["']no-ssr-cache["'][^>]*>/i;

export type CacheStatus = 'hit' | 'stale' | 'expired' | 'miss';

/**
 * What a render left for the visitors waiting for it:
 * - `stored`: the page is in the cache;
 * - `private`: this page must not be shared, everybody renders their own;
 * - `aborted`: its own visitor left, somebody else has to render.
 */
type RenderOutcome = 'stored' | 'private' | 'aborted';

interface ProcessCacheOptions {
  request: Request;
  key: string;
  requestHandler: RequestHandler;
  requestHandlerOptions: RequestHandlerOptions;
  ttl: number;
  container: Container;
  cacheStatus?: CacheStatus;
}

async function processCache(
  {
    request,
    key,
    requestHandler,
    requestHandlerOptions,
    ttl,
    container,
    cacheStatus,
  }: ProcessCacheOptions,
  onSettled: (outcome: RenderOutcome) => void,
) {
  const response = await requestHandler(request, requestHandlerOptions);
  const { onError } = requestHandlerOptions;
  const deleteCache = async () => {
    try {
      await container.delete(key);
    } catch {
      (onError || console.error)('[render-cache] delete cache failed');
    }
  };

  if (!isCacheableResponse(response) || response.body == null) {
    // A refresh can change a previously public response into a private one.
    await deleteCache();
    onSettled('private');
    return response;
  }
  const headers = Object.fromEntries(response.headers);

  const decoder: TextDecoder = new TextDecoder();

  if (response.body != null) {
    const stream = createTransformStream();

    const reader = response.body.getReader();
    const writer = stream.writable.getWriter();

    let html = '';
    let cancelled = false;
    const cancel = async (reason: unknown) => {
      cancelled = true;
      await reader.cancel(reason);
    };
    // A disconnected consumer may leave the producer waiting in reader.read().
    void writer.closed.catch(cancel).catch(() => {});
    const onAbort = () => {
      void Promise.allSettled([
        cancel(request.signal.reason),
        writer.abort(request.signal.reason),
      ]);
    };
    request.signal.addEventListener('abort', onAbort, { once: true });
    if (request.signal.aborted) onAbort();

    const pumping = (async () => {
      let outcome: RenderOutcome = 'private';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (cancelled) return;
          if (done) break;
          html += decoder.decode(value, { stream: true });
          // Other visitors wait for this page: do not render it at the speed of
          // the first visitor's connection. `writer.closed` reports failures.
          writer.write(value).catch(() => {});
        }
        html += decoder.decode();
        // Finish the response without waiting for the cache backend.
        writer.close().catch(() => {});
        if (ZERO_RENDER_LEVEL.test(html) || NO_SSR_CACHE.test(html)) {
          await deleteCache();
          return;
        }
        const cache: CacheStruct = {
          val: html,
          cursor: Date.now(),
          headers,
        };
        try {
          await container.set(key, JSON.stringify(cache), { ttl });
          outcome = 'stored';
        } catch (error) {
          (onError || console.error)('[render-cache] set cache failed');
        }
      } catch (error) {
        await Promise.allSettled([cancel(error), writer.abort(error)]);
        if (cacheStatus != null) {
          try {
            (onError || console.error)('[render-cache] response stream failed');
          } catch {
            // Error reporting must not reject an unawaited background task.
          }
        }
      } finally {
        request.signal.removeEventListener('abort', onAbort);
        onSettled(cancelled ? 'aborted' : outcome);
      }
    })();
    void pumping.catch(() => {});

    cacheStatus && response.headers.set(X_RENDER_CACHE, cacheStatus);

    return new Response(stream.readable, {
      status: response.status,
      headers: response.headers,
    });
  }

  onSettled('private');
  return response;
}

/** Waiting longer than this for another visitor's render is worse than rendering. */
const MAX_RENDER_WAIT = 5_000;

const pendingRenders = new WeakMap<
  Container,
  Map<string, Promise<RenderOutcome>>
>();

// Pages that turned out private: waiting for each other would only delay them.
const privatePages = createMemoryStorage<number>('__ssr__private');

const getPendingRenders = (container: Container) => {
  let renders = pendingRenders.get(container);
  if (renders == null) {
    renders = new Map();
    pendingRenders.set(container, renders);
  }
  return renders;
};

/** Render a page and let `getCacheResult` find the render while it is running. */
async function renderToCache(options: ProcessCacheOptions) {
  const { container, key, request, ttl } = options;
  const renders = getPendingRenders(container);
  let settle!: (outcome: RenderOutcome) => void;
  const render = new Promise<RenderOutcome>(resolve => {
    settle = resolve;
  });
  renders.set(key, render);
  const onSettled = (outcome: RenderOutcome) => {
    if (renders.get(key) === render) {
      renders.delete(key);
    }
    if (outcome === 'private') {
      void privatePages.set(key, Date.now() + ttl);
    }
    settle(outcome);
  };

  try {
    return await processCache(options, onSettled);
  } catch (error) {
    onSettled(request.signal.aborted ? 'aborted' : 'private');
    throw error;
  }
}

async function waitForRender(
  render: Promise<RenderOutcome>,
  timeout: number,
): Promise<RenderOutcome | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      render,
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(resolve, timeout, 'timeout');
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const CACHE_NAMESPACE = '__ssr__cache';

const storage = createMemoryStorage<string>(CACHE_NAMESPACE);

function computedKey(req: Request, cacheControl: CacheControl): string {
  const pathname = getPathname(req);
  const { customKey } = cacheControl;

  // we use `pathname.replace(/\/+$/, '')` to remove the '/' with end.
  // examples:
  // pathname1: '/api', pathname2: '/api/'
  // pathname1 as same as pathname2
  const defaultKey = pathname === '/' ? pathname : removeTailSlash(pathname);

  if (customKey != null && customKey !== '') {
    if (typeof customKey === 'string') {
      return customKey;
    } else {
      return customKey(defaultKey);
    }
  } else {
    const url = new URL(req.url);
    return `${url.origin}${defaultKey}${url.search}`;
  }
}

type MaybeAsync<T> = Promise<T> | T;

/**
 * Check if a request should be processed through cache logic
 */
export function shouldUseCache(request: Request): boolean {
  const url = new URL(request.url);
  const hasRSCAction = request.headers.has('x-rsc-action');
  const hasRSCTree = request.headers.has('x-rsc-tree');
  const hasLoaderQuery = url.searchParams.has('__loader');

  // Skip cache for RSC requests or loader requests
  return !(hasRSCAction || hasRSCTree || hasLoaderQuery);
}

const cacheKeyRegExps = new Map<string, RegExp>();

function getCacheKeyRegExp(key: string): RegExp {
  let regExp = cacheKeyRegExps.get(key);
  if (regExp == null) {
    regExp = new RegExp(key);
    cacheKeyRegExps.set(key, regExp);
  }
  return regExp;
}

export function matchCacheControl(
  cacheOption?: CacheOption,
  // TODO: remove nodeReq
  req?: NodeRequest,
): MaybeAsync<CacheControl | undefined | false> {
  if (cacheOption == null || cacheOption === false || req == null) {
    return undefined;
  } else if (isCacheControl(cacheOption)) {
    return cacheOption;
  } else if (isCacheOptionProvider(cacheOption)) {
    return cacheOption(req);
  } else {
    const url = req.url!;
    const options = Object.entries(cacheOption);

    for (const [key, option] of options) {
      if (key === '*' || getCacheKeyRegExp(key).test(url)) {
        if (typeof option === 'function') {
          return option(req);
        } else {
          return option;
        }
      }
    }

    return undefined;
  }

  function isCacheOptionProvider(
    option: CacheOption,
  ): option is CacheOptionProvider {
    return typeof option === 'function';
  }

  function isCacheControl(option: CacheOption): option is CacheControl {
    return typeof option === 'object' && option !== null && 'maxAge' in option;
  }
}

export interface GetCacheResultOptions {
  cacheControl: CacheControl;
  requestHandler: RequestHandler;
  requestHandlerOptions: RequestHandlerOptions;
  container?: Container | undefined;
}

export async function getCacheResult(
  request: Request,
  options: GetCacheResultOptions,
): Promise<Response> {
  const {
    cacheControl,
    container = storage,
    requestHandler,
    requestHandlerOptions,
  } = options;
  const { onError } = requestHandlerOptions;

  // A custom key is an explicit partitioning contract owned by the provider.
  const hasCredentials =
    request.headers.has('cookie') || request.headers.has('authorization');
  if (
    request.method !== 'GET' ||
    !shouldUseCache(request) ||
    preventsSharedCaching(request.headers) ||
    (hasCredentials && !Boolean(cacheControl.customKey))
  ) {
    return requestHandler(request, requestHandlerOptions);
  }

  // Isolate entries written before response privacy checks, including custom stores.
  const key = `${CACHE_NAMESPACE}:v2:${computedKey(request, cacheControl)}`;

  const { maxAge, staleWhileRevalidate } = cacheControl;
  const ttl = maxAge + staleWhileRevalidate;
  const renders = getPendingRenders(container);
  const renderOptions = {
    key,
    request,
    requestHandler,
    requestHandlerOptions,
    ttl,
    container,
  };
  const waitUntil = performance.now() + MAX_RENDER_WAIT;

  for (;;) {
    let value: string | undefined;
    try {
      value = await container.get(key);
    } catch {
      if (Boolean(onError)) {
        onError('[render-cache] get cache failed');
      } else {
        console.error('[render-cache] get cache failed');
      }
      value = undefined;
    }

    if (value != null && value !== '') {
      // has cache
      const cache: CacheStruct = JSON.parse(value);
      const interval = Date.now() - cache.cursor;

      if (interval <= maxAge) {
        // the cache is validate
        const cacheStatus: CacheStatus = 'hit';
        return new Response(cache.val, {
          headers: {
            ...cache.headers,
            [X_RENDER_CACHE]: cacheStatus,
          },
        });
      } else if (interval <= staleWhileRevalidate + maxAge) {
        // the cache is stale while revalidate, by one request at a time
        if (!renders.has(key)) {
          // we shouldn't await this promise.
          void renderToCache(renderOptions)
            .then(async response => {
              // Consume the response so the cache can finish writing the stream.
              await response.text();
            })
            .catch(() => {
              try {
                (onError || console.error)(
                  '[render-cache] revalidation failed',
                );
              } catch {
                // Error reporting must not reject an unawaited background task.
              }
            });
        }

        const cacheStatus: CacheStatus = 'stale';
        return new Response(cache.val, {
          headers: {
            ...cache.headers,
            [X_RENDER_CACHE]: cacheStatus,
          },
        });
      }
    }

    // The cache is missing or invalid. Wait for a render that is already
    // filling it, then look again.
    const render = renders.get(key);
    const timeout = waitUntil - performance.now();
    if (render != null && timeout > 0) {
      const privateUntil = (await privatePages.get(key)) ?? 0;
      if (privateUntil <= Date.now()) {
        const outcome = await waitForRender(render, timeout);
        if (outcome === 'stored' || outcome === 'aborted') {
          continue;
        }
      }
    }

    return renderToCache({
      ...renderOptions,
      cacheStatus: Boolean(value) ? 'expired' : 'miss',
    });
  }
}
