/**
 * Cloudflare worker route data handler.
 *
 * Answers Modern.js route data requests (`?__loader=`) inside the worker with
 * the entry's route loaders, the way the Node server's data handler
 * (`@modern-js/plugin-data-loader/runtime` `handleRequest`) does: same route
 * IDs and localized route identity, same loader and action arguments, same
 * request context, same response encoding.
 *
 * It does not import react-router. The Node handler matches routes with
 * react-router's static handler, and react-router's main entry keeps
 * `Link -> PrefetchPageLinks -> import(route.module)` alive in minified worker
 * bundles, which the Cloudflare output verifier rejects. Route matching and
 * the static handler's route request semantics are ported below instead.
 *
 * Route matching, redirect normalization and route request handling are
 * modified from React Router 7.18.4
 * (https://github.com/remix-run/react-router/tree/react-router%407.18.4/packages/react-router/lib/router),
 * MIT Licensed, Copyright (c) Remix Software Inc. and React Training LLC.
 * Response encoding is modified from `@modern-js/plugin-data-loader/runtime`,
 * which is based on
 * https://github.com/remix-run/remix/blob/2b5e1a72fc628d0408e27cf4d72e537762f1dc5b/packages/remix-server-runtime/responses.ts,
 * MIT Licensed, Copyright 2021 Remix Software Inc.
 */
import { DeferredData } from '@modern-js/runtime-utils/browser';
import {
  createRequestContext,
  reporterCtx,
  serializeJson,
  storage,
} from '@modern-js/runtime-utils/node';
import { time } from '@modern-js/runtime-utils/time';
import { parseHeaders } from '@modern-js/runtime-utils/universal/request';
import {
  expandLocalisedLoaderRoutes,
  resolveLocalisedLoaderRoute,
} from '@modern-js/server-runtime-extensions/localised-loader';
import { LOADER_REPORTER_NAME } from '@modern-js/utils/universal/constants';

/**
 * @typedef {Parameters<typeof expandLocalisedLoaderRoutes>[0]} LoaderRoutes
 * @typedef {Parameters<typeof import('@modern-js/plugin-data-loader/runtime').handleRequest>[0]} NodeOptions
 * @typedef {{request: Request, serverRoutes: NodeOptions['serverRoutes'], context?: Partial<NodeOptions['context']>, onTiming?: NodeOptions['onTiming']}} WorkerOptions
 * @typedef {{id: string, caseSensitive: boolean | undefined, index: boolean, path: string | undefined, loaderRoute: LoaderRoutes[number], children?: Route[]}} Route
 * @typedef {{route: Route, relativePath: string, caseSensitive: boolean, childrenIndex: number}} RouteMeta
 * @typedef {{paramName: string, isOptional?: boolean}} PathParam
 * @typedef {{path: string, score: number, routesMeta: (RouteMeta & ReturnType<typeof compilePath>)[]}} Branch
 * @typedef {Record<string, string | undefined>} Params
 * @typedef {{params: Params, pathname: string, pathnameBase: string, route: Route}} Match
 * @typedef {Pick<URL, 'pathname' | 'search' | 'hash'>} LocationPath
 * @typedef {ReturnType<typeof createRequestContext>} RequestContext
 * @typedef {{request: Request, url: URL, pattern: string, params: Params, context: RequestContext}} HandlerArgs
 * @typedef {(args: HandlerArgs) => unknown} Handler
 * @typedef {{type: 'data' | 'error', result: unknown}} HandlerResult
 * @typedef {(route: LoaderRoutes[number], args: HandlerArgs) => Promise<unknown>} LoadRoute
 * @typedef {{_tracked: true, _data?: unknown, _error?: unknown}} Tracked
 */

const LOADER_ID_PARAM = '__loader';
const CONTENT_TYPE_DEFERRED = 'text/modernjs-deferred';
const DEFERRED_VALUE_PLACEHOLDER_PREFIX = '__deferred_promise:';
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const REQUEST_METHODS = new Set(['GET', ...MUTATION_METHODS]);
const ABSOLUTE_URL_PATTERN = /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i;
const PARAM_SEGMENT_PATTERN = /^:[\w-]+$/;

/**
 * @template T
 * @param {T} value
 * @param {string} message
 * @returns {asserts value is Exclude<T, false | null | undefined>}
 */
function invariant(value, message) {
  if (value === false || value === null || typeof value === 'undefined') {
    throw new Error(message);
  }
}

// --- Route matching (react-router matchRoutes) -----------------------------

/**
 * Give loader routes the IDs and shape react-router gives the routes the
 * data loader runtime renders: a route's own `id`, or its position in the
 * tree, and no children on index routes.
 * @param {LoaderRoutes} routes
 * @param {number[]} [parentPath]
 * @param {Set<string>} [ids]
 * @returns {Route[]}
 */
function createRouteTree(routes, parentPath = [], ids = new Set()) {
  return routes.map((loaderRoute, position) => {
    const treePath = [...parentPath, position];
    const id = loaderRoute.id || treePath.join('-');
    invariant(
      !ids.has(id),
      `Found a route id collision on id "${id}".  Route id's must be globally unique within Data Router usages`,
    );
    ids.add(id);
    /** @type {Route} */
    const route = {
      id,
      caseSensitive: loaderRoute.caseSensitive,
      index: Boolean(loaderRoute.index),
      path: loaderRoute.path,
      loaderRoute,
    };
    if (
      !route.index &&
      loaderRoute.children != null &&
      Boolean(loaderRoute.children)
    ) {
      route.children = createRouteTree(loaderRoute.children, treePath, ids);
    }
    return route;
  });
}

/** @param {string} path */
const removeDoubleSlashes = path => path.replace(/[\\/]{2,}/g, '/');
/** @param {(string|undefined)[]} paths */
const joinPaths = paths => removeDoubleSlashes(paths.join('/'));

/** @param {string} path */
function removeTrailingSlash(path, minLength = 0) {
  let end = path.length;
  while (end > minLength && path.charCodeAt(end - 1) === 47) {
    end--;
  }
  return end === path.length ? path : path.slice(0, end);
}

/** @param {string} pathname */
const normalizePathname = pathname =>
  removeTrailingSlash(pathname).replace(/^\/*/, '/');

/**
 * @param {string} path
 * @returns {string[]}
 */
function explodeOptionalSegments(path) {
  const segments = path.split('/');
  const [first, ...rest] = segments;
  if (first === undefined) {
    return [];
  }
  const isOptional = first.endsWith('?');
  const required = first.replace(/\?$/, '');
  if (rest.length === 0) {
    return isOptional ? [required, ''] : [required];
  }
  const restExploded = explodeOptionalSegments(rest.join('/'));
  const result = restExploded.map(subpath =>
    subpath === '' ? required : [required, subpath].join('/'),
  );
  if (isOptional) {
    result.push(...restExploded);
  }
  return result.map(exploded =>
    path.startsWith('/') && exploded === '' ? '/' : exploded,
  );
}

/**
 * @param {string} path
 * @param {boolean} index
 */
function computeScore(path, index) {
  const segments = path.split('/');
  let initialScore = segments.length;
  if (segments.some(segment => segment === '*')) {
    initialScore += -2;
  }
  if (index) {
    initialScore += 2;
  }
  return segments
    .filter(segment => segment !== '*')
    .reduce(
      (score, segment) =>
        score +
        (PARAM_SEGMENT_PATTERN.test(segment) ? 3 : segment === '' ? 1 : 10),
      initialScore,
    );
}

/**
 * @param {number[]} a
 * @param {number[]} b
 */
function compareIndexes(a, b) {
  const siblings =
    a.length === b.length && a.slice(0, -1).every((n, i) => n === b[i]);
  // Siblings keep their declaration order; other branches rank equally.
  const lastA = a[a.length - 1];
  const lastB = b[b.length - 1];
  return siblings && lastA !== undefined && lastB !== undefined
    ? lastA - lastB
    : 0;
}

/** @param {string} path */
function compilePath(path, caseSensitive = false, end = true) {
  /** @type {PathParam[]} */
  const params = [];
  let regexpSource = `^${path
    .replace(/\/*\*?$/, '')
    .replace(/^\/*/, '/')
    .replace(/[\\.*+^${}|()[\]]/g, '\\$&')
    .replace(
      /\/:([\w-]+)(\?)?/g,
      /**
       * @param {string} paramName
       * @param {string | undefined} isOptional
       * @param {number} index
       * @param {string} str
       */
      (match, paramName, isOptional, index, str) => {
        params.push({ paramName, isOptional: isOptional != null });
        if (isOptional != null) {
          const nextChar = str.charAt(index + match.length);
          if (nextChar !== '' && nextChar !== '/') {
            return '/([^\\/]*)';
          }
          return '(?:/([^\\/]*))?';
        }
        return '/([^\\/]+)';
      },
    )
    .replace(/\/([\w-]+)\?(\/|$)/g, '(/$1)?$2')}`;
  if (path.endsWith('*')) {
    params.push({ paramName: '*' });
    regexpSource +=
      path === '*' || path === '/*' ? '(.*)$' : '(?:\\/(.+)|\\/*)$';
  } else if (end) {
    regexpSource += '\\/*$';
  } else if (path !== '' && path !== '/') {
    regexpSource += '(?:(?=\\/|$))';
  }
  return {
    matcher: new RegExp(regexpSource, caseSensitive ? undefined : 'i'),
    compiledParams: params,
  };
}

/**
 * @param {Route[]} routes
 * @param {Branch[]} [branches]
 * @param {RouteMeta[]} [parentsMeta]
 */
function flattenRoutes(
  routes,
  branches = [],
  parentsMeta = [],
  parentPath = '',
  parentHasOptionalSegments = false,
) {
  /**
   * @param {Route} route
   * @param {number} childrenIndex
   * @param {boolean} [hasOptionalSegments]
   * @param {string} [relativePath]
   */
  const flattenRoute = (
    route,
    childrenIndex,
    hasOptionalSegments = parentHasOptionalSegments,
    relativePath = undefined,
  ) => {
    const meta = {
      relativePath:
        relativePath === undefined ? (route.path ?? '') : relativePath,
      caseSensitive: route.caseSensitive === true,
      childrenIndex,
      route,
    };
    if (meta.relativePath.startsWith('/')) {
      if (!meta.relativePath.startsWith(parentPath) && hasOptionalSegments) {
        return;
      }
      invariant(
        meta.relativePath.startsWith(parentPath),
        `Absolute route path "${meta.relativePath}" nested under path "${parentPath}" is not valid. An absolute child route path must start with the combined path of all its parent routes.`,
      );
      meta.relativePath = meta.relativePath.slice(parentPath.length);
    }
    const path = joinPaths([parentPath, meta.relativePath]);
    const routesMeta = parentsMeta.concat(meta);
    if (route.children != null && route.children.length > 0) {
      flattenRoutes(
        route.children,
        branches,
        routesMeta,
        path,
        hasOptionalSegments,
      );
    }
    if (route.path == null && !route.index) {
      return;
    }
    branches.push({
      path,
      score: computeScore(path, route.index),
      routesMeta: routesMeta.map((routeMeta, i) => ({
        ...routeMeta,
        ...compilePath(
          routeMeta.relativePath,
          routeMeta.caseSensitive,
          i === routesMeta.length - 1,
        ),
      })),
    });
  };
  routes.forEach((route, childrenIndex) => {
    if (route.path === '' || route.path?.includes('?') !== true) {
      flattenRoute(route, childrenIndex);
    } else {
      for (const exploded of explodeOptionalSegments(route.path)) {
        flattenRoute(route, childrenIndex, true, exploded);
      }
    }
  });
  return branches;
}

/** @param {Route[]} routes */
function flattenAndRankRoutes(routes) {
  return flattenRoutes(routes).sort((a, b) =>
    a.score !== b.score
      ? b.score - a.score
      : compareIndexes(
          a.routesMeta.map(meta => meta.childrenIndex),
          b.routesMeta.map(meta => meta.childrenIndex),
        ),
  );
}

/**
 * @param {string} pathname
 * @param {RegExp} matcher
 * @param {PathParam[]} compiledParams
 */
function matchPathImpl(pathname, matcher, compiledParams) {
  const match = pathname.match(matcher);
  if (match == null) {
    return null;
  }
  const matchedPathname = match[0];
  let pathnameBase = removeTrailingSlash(matchedPathname, 1);
  const captureGroups = match.slice(1);
  /** @type {Params} */
  const params = {};
  compiledParams.forEach(({ paramName, isOptional }, index) => {
    if (paramName === '*') {
      const splatValue = captureGroups[index] || '';
      pathnameBase = removeTrailingSlash(
        matchedPathname.slice(0, matchedPathname.length - splatValue.length),
        1,
      );
    }
    const value = captureGroups[index];
    params[paramName] =
      isOptional === true && (value === undefined || value === '')
        ? undefined
        : (value || '').replace(/%2F/g, '/');
  });
  return { params, pathname: matchedPathname, pathnameBase };
}

/**
 * @param {Branch} branch
 * @param {string} pathname
 * @returns {Match[] | null}
 */
function matchRouteBranch(branch, pathname) {
  // Every match of a branch shares the params of the whole branch.
  /** @type {Params} */
  const matchedParams = {};
  let matchedPathname = '/';
  const matches = [];
  for (const meta of branch.routesMeta) {
    const remainingPathname =
      matchedPathname === '/'
        ? pathname
        : pathname.length > matchedPathname.length
          ? pathname.slice(matchedPathname.length)
          : '/';
    const match = matchPathImpl(
      remainingPathname,
      meta.matcher,
      meta.compiledParams,
    );
    if (match == null) {
      return null;
    }
    Object.assign(matchedParams, match.params);
    matches.push({
      params: matchedParams,
      pathname: joinPaths([matchedPathname, match.pathname]),
      pathnameBase: normalizePathname(
        joinPaths([matchedPathname, match.pathnameBase]),
      ),
      route: meta.route,
    });
    if (match.pathnameBase !== '/') {
      matchedPathname = joinPaths([matchedPathname, match.pathnameBase]);
    }
  }
  return matches;
}

/** @param {string} value */
function decodePath(value) {
  try {
    return value
      .split('/')
      .map(segment => decodeURIComponent(segment).replace(/\//g, '%2F'))
      .join('/');
  } catch {
    return value;
  }
}

/**
 * @param {string} pathname
 * @param {string} basename
 */
function stripBasename(pathname, basename) {
  if (basename === '/') {
    return pathname;
  }
  if (!pathname.toLowerCase().startsWith(basename.toLowerCase())) {
    return null;
  }
  const startIndex = basename.endsWith('/')
    ? basename.length - 1
    : basename.length;
  const nextChar = pathname.charAt(startIndex);
  if (nextChar !== '' && nextChar !== '/') {
    return null;
  }
  return pathname.slice(startIndex) || '/';
}

/**
 * @param {Branch[]} branches
 * @param {string} pathname
 * @param {string} basename
 */
function matchRoutes(branches, pathname, basename) {
  const strippedPathname = stripBasename(pathname || '/', basename);
  if (strippedPathname == null) {
    return null;
  }
  const decodedPathname = decodePath(strippedPathname);
  for (const branch of branches) {
    const matches = matchRouteBranch(branch, decodedPathname);
    if (matches !== null) {
      return matches;
    }
  }
  return null;
}

// --- Route requests (react-router createStaticHandler().queryRoute) -------

class ErrorResponseImpl {
  /**
   * @param {number} status
   * @param {string} statusText
   * @param {unknown} data
   */
  constructor(status, statusText, data, internal = false) {
    this.status = status;
    this.statusText = statusText || '';
    this.internal = internal;
    if (data instanceof Error) {
      this.data = data.toString();
      this.error = data;
    } else {
      this.data = data;
    }
  }
}

/**
 * @param {unknown} error
 * @returns {error is ErrorResponseImpl}
 */
function isRouteErrorResponse(error) {
  return (
    error != null &&
    (typeof error === 'object' || typeof error === 'function') &&
    typeof Reflect.get(error, 'status') === 'number' &&
    typeof Reflect.get(error, 'statusText') === 'string' &&
    typeof Reflect.get(error, 'internal') === 'boolean' &&
    'data' in error
  );
}

/**
 * @param {number} status
 * @param {{pathname?:string,routeId?:string,method?:string}} [details]
 */
function getInternalRouterError(status, { pathname, routeId, method } = {}) {
  let statusText = 'Unknown Server Error';
  let errorMessage = 'Unknown @remix-run/router error';
  if (status === 403) {
    statusText = 'Forbidden';
    errorMessage = `Route "${routeId}" does not match URL "${pathname}"`;
  } else if (status === 404) {
    statusText = 'Not Found';
    errorMessage = `No route matches URL "${pathname}"`;
  } else if (status === 405) {
    statusText = 'Method Not Allowed';
    if (
      method != null &&
      method !== '' &&
      pathname != null &&
      pathname !== '' &&
      routeId != null &&
      routeId !== ''
    ) {
      errorMessage = `You made a ${method.toUpperCase()} request to "${pathname}" but did not provide an \`action\` for route "${routeId}", so there is no way to handle the request.`;
    } else if (method != null && method !== '') {
      errorMessage = `Invalid request method "${method.toUpperCase()}"`;
    }
  }
  return new ErrorResponseImpl(
    status || 500,
    statusText,
    new Error(errorMessage),
    true,
  );
}

/**
 * @param {unknown} value
 * @returns {value is Response}
 */
function isResponse(value) {
  return (
    value != null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof Reflect.get(value, 'status') === 'number' &&
    typeof Reflect.get(value, 'statusText') === 'string' &&
    typeof Reflect.get(value, 'headers') === 'object' &&
    typeof Reflect.get(value, 'body') !== 'undefined'
  );
}

/** @param {number} status */
const isRedirectStatus = status => REDIRECT_STATUS_CODES.has(status);

/** @param {unknown} value */
function isRouterRedirectResponse(value) {
  return (
    isResponse(value) &&
    isRedirectStatus(value.status) &&
    value.headers.has('Location')
  );
}

/**
 * @param {unknown} value
 * @returns {value is {type:'DataWithResponseInit', data:unknown, init:ResponseInit|null}}
 */
function isDataWithResponseInit(value) {
  return (
    typeof value === 'object' &&
    value != null &&
    'type' in value &&
    'data' in value &&
    'init' in value &&
    value.type === 'DataWithResponseInit'
  );
}

/**
 * @param {unknown} value
 * @returns {value is HandlerResult}
 */
function isHandlerResult(value) {
  return (
    value != null &&
    typeof value === 'object' &&
    'type' in value &&
    'result' in value &&
    (value.type === 'data' || value.type === 'error')
  );
}

/** @param {string} path */
function parsePath(path) {
  /** @type {Partial<LocationPath>} */
  const parsedPath = {};
  if (path !== '') {
    let rest = path;
    const hashIndex = rest.indexOf('#');
    if (hashIndex >= 0) {
      parsedPath.hash = rest.substring(hashIndex);
      rest = rest.substring(0, hashIndex);
    }
    const searchIndex = rest.indexOf('?');
    if (searchIndex >= 0) {
      parsedPath.search = rest.substring(searchIndex);
      rest = rest.substring(0, searchIndex);
    }
    if (rest !== '') {
      parsedPath.pathname = rest;
    }
  }
  return parsedPath;
}

function createPath({ pathname = '/', search = '', hash = '' }) {
  let path = pathname;
  if (search !== '' && search !== '?') {
    path += search.charAt(0) === '?' ? search : `?${search}`;
  }
  if (hash !== '' && hash !== '#') {
    path += hash.charAt(0) === '#' ? hash : `#${hash}`;
  }
  return path;
}

/**
 * @param {string} relativePath
 * @param {string} fromPathname
 */
function resolvePathname(relativePath, fromPathname) {
  const segments = removeTrailingSlash(fromPathname).split('/');
  for (const segment of relativePath.split('/')) {
    if (segment === '..') {
      if (segments.length > 1) {
        segments.pop();
      }
    } else if (segment !== '.') {
      segments.push(segment);
    }
  }
  return segments.length > 1 ? segments.join('/') : '/';
}

/** @param {string} search */
const normalizeSearch = search =>
  search === '' || search === '?'
    ? ''
    : search.startsWith('?')
      ? search
      : `?${search}`;
/** @param {string} hash */
const normalizeHash = hash =>
  hash === '' || hash === '#' ? '' : hash.startsWith('#') ? hash : `#${hash}`;

/** @param {Partial<LocationPath>} to */
function resolvePath(to, fromPathname = '/') {
  const { pathname: toPathname, search = '', hash = '' } = to;
  let pathname = fromPathname;
  if (toPathname != null && toPathname !== '') {
    const normalizedPathname = removeDoubleSlashes(toPathname);
    pathname =
      normalizedPathname.startsWith('/') || normalizedPathname.startsWith('\\')
        ? resolvePathname(normalizedPathname.substring(1), '/')
        : resolvePathname(normalizedPathname, fromPathname);
  }
  return {
    pathname,
    search: normalizeSearch(search),
    hash: normalizeHash(hash),
  };
}

/**
 * @param {string} toArg
 * @param {string[]} routePathnames
 * @param {string} locationPathname
 */
function resolveTo(toArg, routePathnames, locationPathname) {
  const to = parsePath(toArg);
  const isEmptyPath = toArg === '' || to.pathname === '';
  const toPathname = isEmptyPath ? '/' : to.pathname;
  let from;
  if (toPathname == null) {
    from = locationPathname;
  } else {
    let routePathnameIndex = routePathnames.length - 1;
    if (toPathname.startsWith('..')) {
      const toSegments = toPathname.split('/');
      while (toSegments[0] === '..') {
        toSegments.shift();
        routePathnameIndex -= 1;
      }
      to.pathname = toSegments.join('/');
    }
    from = routePathnameIndex >= 0 ? routePathnames[routePathnameIndex] : '/';
  }
  const path = resolvePath(to, from);
  const hasExplicitTrailingSlash =
    toPathname && toPathname !== '/' && toPathname.endsWith('/');
  const hasCurrentTrailingSlash =
    (isEmptyPath || toPathname === '.') && locationPathname.endsWith('/');
  if (
    !path.pathname.endsWith('/') &&
    (hasExplicitTrailingSlash || hasCurrentTrailingSlash)
  ) {
    path.pathname += '/';
  }
  return path;
}

/** @param {string} search */
const hasNakedIndexQuery = search =>
  new URLSearchParams(search).getAll('index').some(value => value === '');

/** Resolve a relative redirect `Location` against the matched route. */
/**
 * @param {URL} requestUrl
 * @param {Match[]} matches
 * @param {string} basename
 * @param {string} to
 */
function normalizeRedirectLocation(requestUrl, matches, basename, to) {
  const pathMatches = matches.filter(
    (match, index) =>
      index === 0 || (match.route.path && match.route.path.length > 0),
  );
  const routePathnames = pathMatches.map((match, index) =>
    index === pathMatches.length - 1 ? match.pathname : match.pathnameBase,
  );
  const activeRouteMatch = matches[matches.length - 1];
  const path = resolveTo(
    to,
    routePathnames,
    stripBasename(requestUrl.pathname, basename) || requestUrl.pathname,
  );
  if (to === '.' && activeRouteMatch !== undefined) {
    const nakedIndex = hasNakedIndexQuery(path.search);
    if (activeRouteMatch.route.index && !nakedIndex) {
      path.search =
        path.search !== '' ? path.search.replace(/^\?/, '?index&') : '?index';
    } else if (!activeRouteMatch.route.index && nakedIndex) {
      const params = new URLSearchParams(path.search);
      const indexValues = params.getAll('index');
      params.delete('index');
      for (const value of indexValues.filter(Boolean)) {
        params.append('index', value);
      }
      const qs = params.toString();
      path.search = qs !== '' ? `?${qs}` : '';
    }
  }
  if (basename !== '/') {
    path.pathname =
      path.pathname === '/' ? basename : joinPaths([basename, path.pathname]);
  }
  return createPath(path);
}

/**
 * @param {Response} response
 * @param {Request} request
 * @param {string} routeId
 * @param {Match[]} matches
 * @param {string} basename
 */
function normalizeRelativeRedirectResponse(
  response,
  request,
  routeId,
  matches,
  basename,
) {
  const location = response.headers.get('Location');
  invariant(
    location,
    'Redirects returned/thrown from loaders/actions must have a Location header',
  );
  if (!ABSOLUTE_URL_PATTERN.test(location)) {
    response.headers.set(
      'Location',
      normalizeRedirectLocation(
        new URL(request.url),
        matches.slice(0, matches.findIndex(m => m.route.id === routeId) + 1),
        basename,
        location,
      ),
    );
  }
  return response;
}

/**
 * @param {Request} request
 * @param {LocationPath} location
 */
function createDataFunctionUrl(request, location) {
  const url = new URL(request.url);
  url.pathname = location.pathname || '/';
  if (location.search !== '') {
    const searchParams = new URLSearchParams(location.search);
    const indexValues = searchParams.getAll('index');
    searchParams.delete('index');
    for (const value of indexValues.filter(Boolean)) {
      searchParams.append('index', value);
    }
    url.search = searchParams.size > 0 ? `?${searchParams.toString()}` : '';
  } else {
    url.search = '';
  }
  url.hash = location.hash || '';
  return url;
}

/** @param {Request} request */
function throwAbortedError(request) {
  if (request.signal.reason !== undefined) {
    throw request.signal.reason;
  }
  throw new Error(
    `queryRoute() call aborted without an \`AbortSignal.reason\`: ${request.method} ${request.url}`,
  );
}

/**
 * Run a route loader or action, settling as a `{ type, result }` handler
 * result. An aborted request settles it as an error without a value.
 * @param {Handler|boolean|undefined} handler
 * @param {HandlerArgs} args
 * @param {Request} request
 * @param {Match} match
 * @param {boolean} isAction
 * @returns {Promise<HandlerResult>}
 */
async function callRouteHandler(handler, args, request, match, isAction) {
  /** @type {(() => void) | undefined} */
  let onAbort;
  try {
    /** @type {Promise<never>} */
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => reject();
    });
    invariant(onAbort, 'Missing abort listener');
    request.signal.addEventListener('abort', onAbort);
    /** @type {Promise<HandlerResult>} */
    const handlerPromise = (async () => {
      try {
        if (typeof handler !== 'function') {
          throw new Error(
            `You cannot call the handler for a route which defines a boolean "${
              isAction ? 'action' : 'loader'
            }" [routeId: ${match.route.id}]`,
          );
        }
        return { type: 'data', result: await handler(args) };
      } catch (error) {
        return { type: 'error', result: error };
      }
    })();
    return await Promise.race([handlerPromise, abortPromise]);
  } catch (error) {
    return { type: 'error', result: error };
  } finally {
    if (onAbort !== undefined) {
      request.signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Settle a route request like react-router's static handler `queryRoute()`.
 * Resolves with the loader or action value, or with a Response that the
 * route returned or that redirects; rejects with what the route threw.
 * @param {Request} request
 * @param {{branches:Branch[],basename:string,routeId:string,context:{loadRoute:LoadRoute,requestContext:RequestContext}}} options
 */
async function queryRoute(request, { branches, basename, routeId, context }) {
  const { method } = request;
  const url = new URL(request.url);
  const location = {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  };
  const matches = matchRoutes(branches, location.pathname, basename);
  if (
    !REQUEST_METHODS.has(method.toUpperCase()) &&
    method !== 'HEAD' &&
    method !== 'OPTIONS'
  ) {
    throw getInternalRouterError(405, { method });
  }
  if (matches === null) {
    throw getInternalRouterError(404, { pathname: location.pathname });
  }
  const match = matches.find(m => m.route.id === routeId);
  if (match == null) {
    throw getInternalRouterError(403, {
      pathname: location.pathname,
      routeId,
    });
  }

  const isAction = MUTATION_METHODS.has(method.toUpperCase());
  let result;
  try {
    const { loaderRoute } = match.route;
    /** @type {Handler | boolean | undefined} */
    const action = isAction ? loaderRoute.action : undefined;
    if (isAction && (action == null || action === false)) {
      throw getInternalRouterError(405, {
        method,
        pathname: url.pathname,
        routeId: match.route.id,
      });
    }
    const handlerResult = await callRouteHandler(
      isAction ? action : args => context.loadRoute(loaderRoute, args),
      {
        request,
        url: createDataFunctionUrl(request, location),
        pattern:
          joinPaths(matches.map(m => m.route.path).filter(Boolean)) || '/',
        params: match.params,
        context: context.requestContext,
      },
      request,
      match,
      isAction,
    );
    const value = handlerResult.result;
    if (isResponse(value) && isRedirectStatus(value.status)) {
      throw normalizeRelativeRedirectResponse(
        value,
        request,
        match.route.id,
        matches,
        basename,
      );
    }
    if (isResponse(value)) {
      throw handlerResult;
    }
    if (isDataWithResponseInit(value)) {
      throw Response.json(value.data, value.init ?? undefined);
    }
    if (request.signal.aborted) {
      throwAbortedError(request);
    }
    if (isAction && handlerResult.type === 'error') {
      throw value;
    }
    result = handlerResult;
  } catch (error) {
    if (isHandlerResult(error) && isResponse(error.result)) {
      if (error.type === 'error') {
        throw error.result;
      }
      return error.result;
    }
    if (isRouterRedirectResponse(error)) {
      return error;
    }
    throw error;
  }
  // A loader that threw `undefined` has no error to report and no data.
  if (result.type === 'error' && result.result !== undefined) {
    throw result.result;
  }
  return result.type === 'error' ? undefined : result.result;
}

// --- Response encoding (@modern-js/plugin-data-loader/runtime) ------------

const isProductionErrorMode = () =>
  process.env['NODE_ENV'] !== 'development' &&
  process.env['NODE_ENV'] !== 'test';

/** @param {Error} error */
function serializeError(error) {
  const sanitized =
    error instanceof Error && isProductionErrorMode()
      ? Object.assign(new Error('Unexpected Server Error'), {
          stack: undefined,
        })
      : error;
  return { message: sanitized.message, stack: sanitized.stack };
}

/** @param {ErrorResponseImpl} errorResponse */
function errorResponseToJson(errorResponse) {
  return Response.json(
    serializeError(errorResponse.error || new Error('Unexpected Server Error')),
    {
      status: errorResponse.status,
      statusText:
        errorResponse.status >= 500 && isProductionErrorMode()
          ? 'Internal Server Error'
          : errorResponse.statusText,
      headers: { 'X-Modernjs-Error': 'yes' },
    },
  );
}

/**
 * @param {Headers} headers
 * @param {string} basename
 */
function convertModernRedirectResponse(headers, basename) {
  const newHeaders = new Headers(headers);
  let redirectUrl = headers.get('Location');
  invariant(redirectUrl, 'Missing redirect Location');
  // The client loader handles the basename.
  if (basename !== '/') {
    redirectUrl = redirectUrl.replace(basename, '');
  }
  newHeaders.set('X-Modernjs-Redirect', redirectUrl);
  newHeaders.delete('Location');
  return new Response(null, { status: 204, headers: newHeaders });
}

/**
 * @param {unknown} error
 * @returns {{message: unknown, stack: unknown}}
 */
function serializeDeferredError(error) {
  if (isProductionErrorMode()) {
    return { message: 'Unexpected Server Error', stack: undefined };
  }
  if (error == null) {
    throw new TypeError(
      'Cannot read deferred error details from a nullish rejection',
    );
  }
  if (typeof error !== 'object' && typeof error !== 'function') {
    return { message: undefined, stack: undefined };
  }
  return {
    message: Reflect.get(error, 'message'),
    stack: Reflect.get(error, 'stack'),
  };
}

/**
 * @param {unknown} value
 * @returns {value is Tracked}
 */
function isTrackedPromise(value) {
  return (
    value != null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof Reflect.get(value, 'then') === 'function' &&
    Reflect.get(value, '_tracked') === true
  );
}

/**
 * @param {ReadableStreamDefaultController<Uint8Array>} controller
 * @param {TextEncoder} encoder
 * @param {string} settledKey
 * @param {unknown} promise
 */
function enqueueTrackedPromise(controller, encoder, settledKey, promise) {
  if (!isTrackedPromise(promise))
    throw new TypeError('Expected a tracked promise');
  if ('_error' in promise) {
    controller.enqueue(
      encoder.encode(
        `error:${serializeJson({
          [settledKey]: serializeDeferredError(promise._error),
        })}\n\n`,
      ),
    );
  } else {
    controller.enqueue(
      encoder.encode(
        `data:${JSON.stringify({ [settledKey]: promise._data ?? null })}\n\n`,
      ),
    );
  }
}

/**
 * @param {DeferredData} deferredData
 * @param {AbortSignal} signal
 */
function createDeferredReadableStream(deferredData, signal) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      /** @type {Record<string, unknown>} */
      const criticalData = {};
      const preresolvedKeys = [];
      for (const [key, value] of Object.entries(deferredData.data)) {
        if (isTrackedPromise(value)) {
          criticalData[key] = `${DEFERRED_VALUE_PLACEHOLDER_PREFIX}${key}`;
          if (
            typeof value._data !== 'undefined' ||
            typeof value._error !== 'undefined'
          ) {
            preresolvedKeys.push(key);
          }
        } else {
          criticalData[key] = value;
        }
      }
      controller.enqueue(encoder.encode(`${JSON.stringify(criticalData)}\n\n`));
      for (const preresolvedKey of preresolvedKeys) {
        enqueueTrackedPromise(
          controller,
          encoder,
          preresolvedKey,
          deferredData.data[preresolvedKey],
        );
      }
      const unsubscribe = deferredData.subscribe((_aborted, settledKey) => {
        if (settledKey !== undefined && settledKey !== '') {
          enqueueTrackedPromise(
            controller,
            encoder,
            settledKey,
            deferredData.data[settledKey],
          );
        }
      });
      await deferredData.resolveData(signal);
      unsubscribe();
      controller.close();
    },
  });
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isObjectLiteral = value =>
  value != null &&
  typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype;

/** @param {string} pathname */
function hasFileExtension(pathname) {
  const lastSegment = pathname.split('/').pop() || '';
  const dotIndex = lastSegment.lastIndexOf('.');
  return (
    dotIndex !== -1 && lastSegment.substring(dotIndex).toLowerCase() !== '.html'
  );
}

/**
 * @param {string} pathname
 * @param {NodeOptions['serverRoutes']} serverRoutes
 */
const matchEntry = (pathname, serverRoutes) =>
  [...serverRoutes]
    .sort((a, b) => b.urlPath.length - a.urlPath.length)
    .find(entry => pathname.startsWith(entry.urlPath));

/**
 * Create the worker route data request handler for an entry's route loaders
 * (the `routes` export of its generated `route-server-loaders.js`).
 *
 * The handler takes the Node data handler's options and resolves to
 * `undefined` for requests that are not route data requests of a known entry,
 * so the caller renders the page instead.
 * @param {LoaderRoutes} routes
 * @returns {(options: WorkerOptions) => Promise<Response | undefined>}
 */
export function createRouteDataRequestHandler(routes) {
  /** @type {{loaderRoutes: LoaderRoutes, branches: Branch[]} | undefined} */
  let routeTable;
  const getRouteTable = () => {
    if (routeTable === undefined) {
      const loaderRoutes = expandLocalisedLoaderRoutes(routes);
      invariant(
        loaderRoutes.length > 0,
        'You must provide a non-empty routes array to createStaticHandler',
      );
      routeTable = {
        loaderRoutes,
        branches: flattenAndRankRoutes(createRouteTree(loaderRoutes)),
      };
    }
    return routeTable;
  };

  return async ({ request, serverRoutes, context = {}, onTiming }) => {
    const url = new URL(request.url);
    const requestedRouteId = url.searchParams.get(LOADER_ID_PARAM);
    if (hasFileExtension(url.pathname)) {
      return undefined;
    }
    const entry = matchEntry(url.pathname, serverRoutes);
    if (
      requestedRouteId === null ||
      requestedRouteId === '' ||
      entry === undefined
    ) {
      return undefined;
    }

    const basename = entry.urlPath;
    const end = time();
    const { reporter, loaderContext, monitors } = context;
    /** @type {Map<string, DeferredData>} */
    const activeDeferreds = new Map();

    return storage.run(
      {
        headers: parseHeaders(request),
        monitors,
        request,
        activeDeferreds,
      },
      async () => {
        const { loaderRoutes, branches } = getRouteTable();
        const routeId = resolveLocalisedLoaderRoute(requestedRouteId, {
          routes: loaderRoutes,
          matchedRouteIds:
            matchRoutes(branches, url.pathname, basename)?.map(
              match => match.route.id,
            ) ?? [],
        });
        const requestContext = createRequestContext(loaderContext);
        requestContext.set(reporterCtx, reporter);

        // Route loaders run like the data loader runtime's nested route
        // loaders: plain object data is served as deferred data.
        /** @type {LoadRoute} */
        const loadRoute = async (loaderRoute, args) => {
          /** @type {Handler | boolean | undefined} */
          const loader = loaderRoute.loader;
          if (loader == null || loader === false) {
            return null;
          }
          const endLoader = time();
          if (typeof loader !== 'function') {
            throw new TypeError('loaderRoute.loader is not a function');
          }
          const data = await Reflect.apply(loader, loaderRoute, [args]);
          if (isObjectLiteral(data)) {
            const deferred = new DeferredData(data);
            if (loaderRoute.id !== undefined)
              activeDeferreds.set(loaderRoute.id, deferred);
          }
          monitors?.timing(
            `${LOADER_REPORTER_NAME}-${loaderRoute.id?.replace(/\//g, '_')}`,
            endLoader(),
          );
          return data;
        };

        let response;
        try {
          response = await queryRoute(request, {
            basename: basename || '/',
            branches,
            context: { loadRoute, requestContext },
            routeId,
          });
          // Only a loader's object literal data is registered as deferred
          // data, and it is the value the route request resolved with.
          const deferredData = activeDeferreds.get(routeId);
          if (isResponse(response) && isRedirectStatus(response.status)) {
            response = convertModernRedirectResponse(
              response.headers,
              basename,
            );
          } else if (deferredData !== undefined) {
            response = new Response(
              createDeferredReadableStream(deferredData, request.signal),
              {
                headers: {
                  'Content-Type': `${CONTENT_TYPE_DEFERRED}; charset=UTF-8`,
                },
              },
            );
          } else if (!isResponse(response)) {
            response = new Response(JSON.stringify(response), {
              headers: { 'Content-Type': 'application/json; charset=utf-8' },
            });
          }
          const cost = end();
          // Tells the client the response comes from the Modern.js server.
          response.headers.set('X-Modernjs-Response', 'yes');
          onTiming?.(`${LOADER_REPORTER_NAME}-navigation`, cost);
        } catch (error) {
          if (isResponse(error)) {
            error.headers.set('X-Modernjs-Catch', 'yes');
            response = error;
          } else if (isRouteErrorResponse(error)) {
            response = errorResponseToJson(error);
          } else {
            const errorInstance =
              error instanceof Error || error instanceof DOMException
                ? error
                : new Error('Unexpected Server Error');
            response = new Response(
              JSON.stringify(serializeError(errorInstance)),
              {
                status: 500,
                headers: {
                  'X-Modernjs-Error': 'yes',
                  'Content-Type': 'application/json',
                },
              },
            );
          }
        }
        return response;
      },
    );
  };
}
