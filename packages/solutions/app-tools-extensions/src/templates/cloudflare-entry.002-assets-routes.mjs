const ASSETS_BINDING = 'ASSETS';

/**
 * @typedef {{ urlPath?: unknown, isSSR: boolean }} AssetRoute
 * @typedef {{ fetch?: (request: Request) => Promise<Response> }} AssetBinding
 * @typedef {{ ASSETS?: AssetBinding | null }} AssetEnvironment
 */

/** @param {string} pathname */
function isFingerprintedAssetPathname(pathname) {
  return /(?:^|\/)[^/]+\.[a-f0-9]{8,}\.(?:css|js|mjs|json|svg|png|jpe?g|webp|avif|gif|woff2?|ttf)$/iu.test(
    pathname,
  );
}

/** @param {string} pathname */
export function normalizeRoutePath(pathname) {
  if (pathname === '/') {
    return pathname;
  }

  return pathname.replace(/\/+$/u, '');
}

/** @param {string} pathname */
function getPathExtension(pathname) {
  const lastSegment = pathname.split('/').pop() ?? '';
  const dotIndex = lastSegment.lastIndexOf('.');

  if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) {
    return '';
  }

  return lastSegment.slice(dotIndex).toLowerCase();
}

/** @param {string} pathname */
export function isAssetLikePathname(pathname) {
  const extension = getPathExtension(pathname);

  return extension !== '';
}

/**
 * @param {AssetRoute | null | undefined} route
 * @param {string} pathname
 */
export function routeMatchesExactly(route, pathname) {
  if (typeof route?.urlPath !== 'string') {
    return false;
  }

  return normalizeRoutePath(route.urlPath) === normalizeRoutePath(pathname);
}

/**
 * @param {AssetRoute} route
 * @param {string} pathname
 */
export function routeMatches(route, pathname) {
  if (typeof route.urlPath !== 'string') {
    return false;
  }

  const routePath = normalizeRoutePath(route.urlPath);
  const requestPath = normalizeRoutePath(pathname);

  return (
    routePath === requestPath ||
    (routePath === '/' && route.isSSR) ||
    requestPath.startsWith(`${routePath}/`)
  );
}

// Worker Static Assets decode percent-encoded paths, so an encoded spelling
// of a mounted prefix (`/%70refix/...`, `/prefix%2F...`) would otherwise skip
// the BFF or service binding that owns the prefix and reach ASSETS directly.
// Resolve such spellings to the canonical pathname the owner sees; a
// backslash or undecodable spelling becomes a path the owner rejects.
/**
 * @param {string} pathname
 * @param {string | undefined} prefix
 */
export function resolvePrefixPathname(pathname, prefix) {
  if (prefix == null || prefix === '' || prefix === '/') {
    return pathname;
  }

  const normalized = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  let candidate = pathname;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (candidate === normalized || candidate.startsWith(`${normalized}/`)) {
      return candidate;
    }
    if (candidate.startsWith(`${normalized}\\`)) {
      return `${normalized}/__invalid_encoded_path__`;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(candidate);
    } catch {
      return candidate.toLowerCase().startsWith(normalized.toLowerCase())
        ? `${normalized}/__invalid_encoded_path__`
        : null;
    }
    if (decoded === candidate) {
      return null;
    }
    candidate = decoded;
  }

  return null;
}

/**
 * @param {string} pathname
 * @param {string | undefined} prefix
 */
export function matchesPrefix(pathname, prefix) {
  return resolvePrefixPathname(pathname, prefix) !== null;
}

/**
 * @param {ReturnType<typeof import('./cloudflare-entry.001-bootstrap-security.mjs').createWorkerSecurity>} security
 */
export function createWorkerAssets(security) {
  const {
    APP_CORS_ALLOWED_HEADERS,
    APP_CORS_ALLOWED_METHODS,
    getAllowedAppCorsOrigin,
    withAssetCorsHeaders,
  } = security;

  /**
   * @param {Response} response
   * @param {Request} request
   */
  function withAssetHeaders(response, request) {
    const corsResponse = withAssetCorsHeaders(response);
    const headers = new Headers(corsResponse.headers);
    const { pathname } = new URL(request.url);

    if (isFingerprintedAssetPathname(pathname)) {
      headers.set('cache-control', 'public, max-age=31536000, immutable');
    }

    return new Response(corsResponse.body, {
      headers,
      status: corsResponse.status,
      statusText: corsResponse.statusText,
    });
  }

  /**
   * @param {Request} request
   * @param {unknown} _env
   */
  async function createCorsPreflightResponse(request, _env) {
    if (request.method !== 'OPTIONS') {
      return null;
    }

    const allowedOrigin = getAllowedAppCorsOrigin(request);

    if (allowedOrigin != null && allowedOrigin !== '') {
      const headers = new Headers({
        'access-control-allow-headers': APP_CORS_ALLOWED_HEADERS,
        'access-control-allow-methods': APP_CORS_ALLOWED_METHODS,
        'access-control-allow-origin': allowedOrigin,
      });

      if (allowedOrigin !== '*') {
        headers.set('vary', 'origin');
      }

      return new Response(null, {
        headers,
        status: 204,
      });
    }

    return null;
  }

  /**
   * @param {Request} request
   * @param {AssetEnvironment | null | undefined} env
   */
  async function fetchAsset(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return null;
    }

    const assets = env?.[ASSETS_BINDING];

    if (!Boolean(assets) || typeof assets?.fetch !== 'function') {
      return null;
    }

    const response = await assets.fetch(request);

    if (response.status === 404) {
      return null;
    }

    return withAssetHeaders(response, request);
  }

  /**
   * @param {string} pathname
   * @param {Request} request
   * @param {AssetEnvironment | null | undefined} env
   */
  async function fetchAssetByPath(pathname, request, env) {
    const url = new URL(request.url);
    url.pathname = `/${pathname.replace(/^\/+/u, '')}`;

    return fetchAsset(
      new Request(url, {
        method: 'GET',
        headers: request.headers,
        redirect: request.redirect,
        signal: request.signal,
      }),
      env,
    );
  }

  return { createCorsPreflightResponse, fetchAsset, fetchAssetByPath };
}
