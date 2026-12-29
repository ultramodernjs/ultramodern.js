import type { DeferredData } from '@modern-js/runtime-utils/browser';
import {
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
  type Params,
  redirect,
} from '@modern-js/runtime-utils/router';
// Todo move this file to `runtime/` dir
import { compile } from 'path-to-regexp';
import {
  CONTENT_TYPE_DEFERRED,
  DIRECT_PARAM,
  LOADER_ID_PARAM,
  PREFETCH_HEADER,
  PREFETCH_MAX_AGE,
} from '../common/constants';
import { parseDeferredReadableStream } from './data';

export const getRequestUrl = ({
  params,
  request,
  routeId,
}: {
  params: Params;
  request: Request;
  routeId: string;
}) => {
  const parsed = new URL(request.url);
  // React Router's createMemoryHistory hardcodes "http://localhost" as the
  // request URL base. Rewrite it to the active browser origin when running in
  // memory router mode so server data loader/action fetches hit the real host.
  const origin =
    typeof window !== 'undefined' ? window.location?.origin : undefined;
  const url =
    origin != null &&
    origin !== '' &&
    origin !== 'null' &&
    parsed.origin === 'http://localhost' &&
    origin !== 'http://localhost'
      ? new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, origin)
      : parsed;
  const toPath = compile(url.pathname, {
    encode: encodeURIComponent,
  });
  const newPathName = toPath(params);
  url.pathname = newPathName;
  url.searchParams.append(LOADER_ID_PARAM, routeId);
  url.searchParams.append(DIRECT_PARAM, 'true');
  return url;
};

// Prefetched data is for one navigation. Loading the same URL again, for example
// to revalidate it, or loading anything after an action must reach the server.
const usedPrefetches = new Map<string, number>();
let lastActionAt = Number.NEGATIVE_INFINITY;

const getExpiry = (since: number) => since + PREFETCH_MAX_AGE * 1000;

const getCacheMode = (href: string): RequestCache => {
  const now = performance.now();
  const usedAt = usedPrefetches.get(href) ?? Number.NEGATIVE_INFINITY;
  return now < getExpiry(Math.max(usedAt, lastActionAt)) ? 'reload' : 'default';
};

const rememberUsedPrefetch = (href: string, res: Response) => {
  if (!res.headers.has(PREFETCH_HEADER)) {
    return;
  }
  const now = performance.now();
  for (const [usedHref, usedAt] of usedPrefetches) {
    if (now >= getExpiry(usedAt)) {
      usedPrefetches.delete(usedHref);
    }
  }
  usedPrefetches.set(href, now);
};

const handleRedirectResponse = (res: Response) => {
  const { headers } = res;
  const location = headers.get('X-Modernjs-Redirect');
  if (location !== null && location !== '') {
    throw redirect(location);
  }
  return res;
};

const getDeferredBody = (res: Response) =>
  res.headers.get('Content-Type')?.match(CONTENT_TYPE_DEFERRED) != null
    ? res.body
    : null;

const isRedirectResponse = (res: Response) =>
  res.headers.get('X-Modernjs-Redirect') != null;

const isErrorResponse = (res: Response) =>
  res.headers.get('X-Modernjs-Error') != null;

function isOtherErrorResponse(res: Response) {
  return (
    res.status >= 400 &&
    res.headers.get('X-Modernjs-Error') == null &&
    res.headers.get('X-Modernjs-Catch') == null &&
    res.headers.get('X-Modernjs-Response') == null
  );
}

const isCatchResponse = (res: Response) =>
  res.headers.get('X-Modernjs-Catch') != null;

const handleErrorResponse = async (res: Response) => {
  const data = await res.json();
  const error = new Error(data.message);
  error.stack = data.stack;
  throw error;
};

const handleNetworkErrorResponse = async (res: Response) => {
  const text = await res.text();
  const error = new Error(text);
  Object.assign(error, { stack: undefined });
  throw error;
};

export function createRequest(routeId: string, method = 'get') {
  return async ({
    params,
    request,
  }: Pick<LoaderFunctionArgs, 'params' | 'request'>) => {
    const url = getRequestUrl({ params, request, routeId });
    let res: Response | DeferredData;
    res = await fetch(url, {
      method,
      signal: request.signal,
      cache: getCacheMode(url.href),
    }).catch(error => {
      throw error;
    });
    rememberUsedPrefetch(url.href, res);

    if (isRedirectResponse(res)) {
      return handleRedirectResponse(res);
    }

    if (isErrorResponse(res)) {
      return await handleErrorResponse(res);
    }

    if (isCatchResponse(res)) {
      throw res;
    }

    const body = getDeferredBody(res);
    if (body !== null) {
      const deferredData = await parseDeferredReadableStream(body);
      return deferredData.data;
    }

    // some response error not from modern.js
    if (isOtherErrorResponse(res)) {
      return await handleNetworkErrorResponse(res);
    }

    return res;
  };
}

export function createActionRequest(routeId: string) {
  return async ({
    params,
    request,
  }: Pick<ActionFunctionArgs, 'params' | 'request'>) => {
    const url = getRequestUrl({ params, request, routeId });

    const init: RequestInit = {
      signal: request.signal,
    };
    if (request.method !== 'GET') {
      init.method = request.method;

      const contentType = request.headers.get('Content-Type');
      if (contentType !== null && /\bapplication\/json\b/.test(contentType)) {
        init.headers = { 'Content-Type': contentType };
        init.body = JSON.stringify(await request.json());
      } else if (contentType !== null && /\btext\/plain\b/.test(contentType)) {
        init.headers = { 'Content-Type': contentType };
        init.body = await request.text();
      } else if (
        contentType !== null &&
        /\bapplication\/x-www-form-urlencoded\b/.test(contentType)
      ) {
        init.body = new URLSearchParams(await request.text());
      } else {
        init.body = await request.formData();
      }
    }

    let res: Response;
    try {
      res = await fetch(url, init);
    } finally {
      lastActionAt = performance.now();
    }
    if (isRedirectResponse(res)) {
      return handleRedirectResponse(res);
    }
    if (!res.ok) {
      throw res;
    }
    return res;
  };
}
