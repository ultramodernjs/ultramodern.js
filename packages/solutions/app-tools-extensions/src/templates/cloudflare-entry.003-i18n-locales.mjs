import {
  isAssetLikePathname,
  matchesPrefix,
  normalizeRoutePath,
  routeMatches,
} from './cloudflare-entry.002-assets-routes.mjs';

/** @import { WorkerManifest, WorkerRoute as LocaleRoute, WorkerLocale as LocaleEntry } from './cloudflare-entry.001-bootstrap-security.mjs' */
/** @import { AssetEnvironment } from './cloudflare-entry.002-assets-routes.mjs' */

/**
 * @typedef {Record<string, Record<string, string>>} LocaleUrls
 */

/** @param {LocaleRoute | undefined} route */
function getRouteBasePath(route) {
  const routePath =
    typeof route?.urlPath === 'string'
      ? normalizeRoutePath(route.urlPath)
      : '/';

  return routePath || '/';
}

/**
 * @param {LocaleRoute | undefined} route
 * @param {string} pathname
 */
function getRouteRemainingPathname(route, pathname) {
  const basePath = getRouteBasePath(route);

  if (basePath === '/') {
    return pathname || '/';
  }

  if (!matchesPrefix(pathname, basePath)) {
    return pathname || '/';
  }

  const remaining = pathname.slice(basePath.length);
  return Boolean(remaining)
    ? remaining.startsWith('/')
      ? remaining
      : `/${remaining}`
    : '/';
}

/**
 * @param {string | null | undefined} value
 * @returns {value is string}
 */
function hasLocaleText(value) {
  return Boolean(value);
}

/**
 * @param {unknown} value
 * @param {string[]} languages
 */
function normalizeLanguage(value, languages) {
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  const exact = languages.find(
    language => language.toLowerCase() === normalized,
  );

  if (hasLocaleText(exact)) {
    return exact;
  }

  const baseLanguage = normalized.split(/[-_]/u)[0];

  return (
    languages.find(language => language.toLowerCase() === baseLanguage) || null
  );
}

/**
 * @param {LocaleRoute | undefined} route
 * @param {string} pathname
 * @param {string[]} languages
 */
function getLanguageFromPath(route, pathname, languages) {
  const remainingPathname = getRouteRemainingPathname(route, pathname);
  const firstSegment = remainingPathname.split('/').filter(Boolean)[0];

  return normalizeLanguage(firstSegment, languages);
}

/** @param {string} value */
function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Compare the URL spelling of each segment once, without interpreting an
// escaped slash as another route boundary.
/** @param {string} pathname */
function documentKey(pathname) {
  return normalizeRoutePath(pathname)
    .split('/')
    .map(segment => encodeURIComponent(safeDecodeURIComponent(segment)))
    .join('/');
}

/**
 * @param {string | null} cookieHeader
 * @param {string} lookupCookie
 * @param {string[]} languages
 */
function detectLanguageFromCookie(cookieHeader, lookupCookie, languages) {
  if (cookieHeader === null || cookieHeader === '') {
    return null;
  }

  for (const cookiePart of cookieHeader.split(';')) {
    const [rawName, ...rawValue] = cookiePart.trim().split('=');
    if (rawName !== lookupCookie || rawValue.length === 0) {
      continue;
    }

    return normalizeLanguage(
      safeDecodeURIComponent(rawValue.join('=')),
      languages,
    );
  }

  return null;
}

/**
 * @param {string | null} acceptLanguage
 * @param {string[]} languages
 */
function detectLanguageFromAcceptLanguage(acceptLanguage, languages) {
  if (acceptLanguage === null || acceptLanguage === '') {
    return null;
  }

  return (
    acceptLanguage
      .split(',')
      .map((entry, index) => {
        const [rawRange, ...rawParameters] = entry.trim().split(';');
        const qualityParameter = rawParameters.find(parameter =>
          parameter.trim().startsWith('q='),
        );
        const quality = hasLocaleText(qualityParameter)
          ? Number.parseFloat(qualityParameter.split('=')[1] || '')
          : 1;

        return {
          index,
          language: normalizeLanguage(rawRange, languages),
          quality: Number.isFinite(quality) ? quality : 1,
        };
      })
      .filter(candidate => Boolean(candidate.language) && candidate.quality > 0)
      .sort(
        (left, right) =>
          right.quality - left.quality || left.index - right.index,
      )[0]?.language || null
  );
}

/**
 * @param {Request} request
 * @param {LocaleEntry} entry
 */
function detectRedirectLanguage(request, entry) {
  if (!entry.i18nextDetector) {
    return null;
  }

  const url = new URL(request.url);
  const detection = entry.detection || {};
  const order = Array.isArray(detection.order)
    ? detection.order
    : ['querystring', 'cookie', 'header'];

  for (const method of order) {
    const language =
      method === 'querystring'
        ? normalizeLanguage(
            url.searchParams.get(detection.lookupQuerystring || 'lng'),
            entry.languages,
          )
        : method === 'cookie'
          ? detectLanguageFromCookie(
              request.headers.get('cookie'),
              detection.lookupCookie || 'i18next',
              entry.languages,
            )
          : method === 'header'
            ? detectLanguageFromAcceptLanguage(
                request.headers.get(
                  detection.lookupHeader || 'accept-language',
                ),
                entry.languages,
              )
            : null;

    if (hasLocaleText(language)) {
      return language;
    }
  }

  return null;
}

/** @param {string} pathname */
function normaliseSlashes(pathname) {
  const withoutDuplicateSlashes = pathname.replace(/\/+/g, '/');
  const withLeadingSlash = withoutDuplicateSlashes.startsWith('/')
    ? withoutDuplicateSlashes
    : `/${withoutDuplicateSlashes}`;

  return withLeadingSlash.length > 1
    ? withLeadingSlash.replace(/\/+$/u, '')
    : withLeadingSlash;
}

/** @param {string} pathname */
function normalisePathPattern(pathname) {
  return normaliseSlashes(pathname).replace(/\[(.+?)\]/g, ':$1');
}

/**
 * @param {string} pathname
 * @param {string[]} languages
 */
function stripLanguagePrefix(pathname, languages) {
  const segments = pathname.split('/').filter(Boolean);
  const firstSegment = segments[0];

  if (
    Boolean(firstSegment) &&
    Boolean(normalizeLanguage(firstSegment, languages))
  ) {
    return `/${segments.slice(1).join('/')}` || '/';
  }

  return pathname || '/';
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @param {string} segment */
function getPatternParamName(segment) {
  return segment.slice(1).replace(/\?$/, '');
}

/** @param {string} pattern */
function compilePathPattern(pattern) {
  /** @type {string[]} */
  const names = [];
  const segments = normalisePathPattern(pattern).split('/').filter(Boolean);
  const source = segments
    .map(segment => {
      if (segment.startsWith(':')) {
        names.push(getPatternParamName(segment));
        return segment.endsWith('?') ? '(?:/([^/]+))?' : '/([^/]+)';
      }
      if (segment === '*') {
        names.push('*');
        return '/(.*)';
      }
      return `/${escapeRegExp(segment)}`;
    })
    .join('');

  return {
    names,
    regexp: new RegExp(`^${source || '/'}$`),
  };
}

/**
 * @param {string} pathname
 * @param {string} pattern
 */
function matchPathPattern(pathname, pattern) {
  const { names, regexp } = compilePathPattern(pattern);
  const match = regexp.exec(normaliseSlashes(pathname));

  if (match === null) {
    return null;
  }

  /** @type {Record<string, string>} */
  const params = {};
  for (const [index, name] of names.entries()) {
    try {
      params[name] = decodeURIComponent(match[index + 1] || '');
    } catch {
      return null;
    }
  }

  return params;
}

/**
 * @param {string} pattern
 * @param {Record<string, string>} params
 */
function buildPathFromPattern(pattern, params) {
  const path = normalisePathPattern(pattern)
    .split('/')
    .filter(Boolean)
    .map(segment => {
      if (segment.startsWith(':')) {
        const param = params[getPatternParamName(segment)];
        return hasLocaleText(param) ? encodeURIComponent(param) : '';
      }
      if (segment === '*') {
        return params['*'] || '';
      }
      return segment;
    })
    .filter(Boolean)
    .join('/');

  return `/${path}`;
}

/** @param {string} pattern */
function patternSpecificity(pattern) {
  const segments = normalisePathPattern(pattern).split('/').filter(Boolean);
  let staticSegments = 0;
  let dynamicSegments = 0;
  let splatSegments = 0;

  for (const segment of segments) {
    if (segment === '*') {
      splatSegments++;
    } else if (segment.startsWith(':')) {
      dynamicSegments++;
    } else {
      staticSegments++;
    }
  }

  return {
    dynamicSegments,
    splatSegments,
    staticSegments,
    totalSegments: segments.length,
  };
}

/**
 * @param {string} left
 * @param {string} right
 */
function comparePatternSpecificity(left, right) {
  const leftSpecificity = patternSpecificity(left);
  const rightSpecificity = patternSpecificity(right);

  return (
    rightSpecificity.staticSegments - leftSpecificity.staticSegments ||
    rightSpecificity.totalSegments - leftSpecificity.totalSegments ||
    leftSpecificity.splatSegments - rightSpecificity.splatSegments ||
    leftSpecificity.dynamicSegments - rightSpecificity.dynamicSegments
  );
}

/**
 * @template {{ pattern: string }} T
 * @param {T[]} patterns
 */
function sortLocalisedPatterns(patterns) {
  return patterns
    .map((pattern, index) => ({ pattern, index }))
    .sort(
      (left, right) =>
        comparePatternSpecificity(
          left.pattern.pattern,
          right.pattern.pattern,
        ) || left.index - right.index,
    )
    .map(({ pattern }) => pattern);
}

/**
 * @param {string} pathname
 * @param {string} targetLanguage
 * @param {string[]} languages
 * @param {LocaleUrls | undefined} localisedUrls
 */
function resolveLocalisedPath(
  pathname,
  targetLanguage,
  languages,
  localisedUrls,
) {
  const normalizedPathname = normaliseSlashes(pathname);
  const canonicalCandidates = sortLocalisedPatterns(
    Object.entries(localisedUrls || {}).map(
      ([canonicalPattern, localisedUrlEntry]) => ({
        canonicalPattern,
        localisedUrlEntry,
        pattern: canonicalPattern,
      }),
    ),
  );

  for (const { canonicalPattern, localisedUrlEntry } of canonicalCandidates) {
    const targetPattern = localisedUrlEntry[targetLanguage];
    if (!hasLocaleText(targetPattern)) {
      continue;
    }
    const params = matchPathPattern(normalizedPathname, canonicalPattern);

    if (params !== null) {
      return buildPathFromPattern(targetPattern, params);
    }
  }

  const localisedCandidates = sortLocalisedPatterns(
    Object.values(localisedUrls || {}).flatMap(localisedUrlEntry => {
      const targetPattern = localisedUrlEntry[targetLanguage];

      if (!hasLocaleText(targetPattern)) {
        return [];
      }

      return languages
        .map(language => localisedUrlEntry[language])
        .filter(hasLocaleText)
        .map(sourcePattern => ({
          pattern: sourcePattern,
          sourcePattern,
          targetPattern,
        }));
    }),
  );

  for (const { sourcePattern, targetPattern } of localisedCandidates) {
    const params = matchPathPattern(normalizedPathname, sourcePattern);

    if (params !== null) {
      return buildPathFromPattern(targetPattern, params);
    }
  }

  return normalizedPathname;
}

/**
 * @param {string} pathname
 * @param {string} language
 * @param {string[]} languages
 * @param {LocaleUrls | undefined} localisedUrls
 */
function localiseTargetPathname(pathname, language, languages, localisedUrls) {
  const pathWithoutLanguage = stripLanguagePrefix(pathname, languages);
  const resolvedPath = Boolean(localisedUrls)
    ? resolveLocalisedPath(
        pathWithoutLanguage,
        language,
        languages,
        localisedUrls,
      )
    : pathWithoutLanguage;
  const resolvedSegments = resolvedPath.split('/').filter(Boolean);

  return `/${[language, ...resolvedSegments].join('/')}`;
}

/**
 * @param {string} pathname
 * @param {LocaleRoute | undefined} route
 * @param {LocaleEntry} entry
 */
function shouldIgnoreLocaleRedirect(pathname, route, entry) {
  const remainingPathname = getRouteRemainingPathname(route, pathname);
  const normalizedPathname = remainingPathname.startsWith('/')
    ? remainingPathname
    : `/${remainingPathname}`;
  const ignoredPrefixes = [
    ...(entry.ignoreRedirectRoutes || []),
    ...(entry.staticRoutePrefixes || []),
    '/static',
    '/upload',
  ];

  return ignoredPrefixes.some(prefix => {
    const normalizedPrefix = normaliseSlashes(prefix);
    return (
      normalizedPathname === normalizedPrefix ||
      normalizedPathname.startsWith(`${normalizedPrefix}/`)
    );
  });
}

/**
 * @param {LocaleRoute | undefined} route
 * @param {Request} request
 * @param {string} language
 * @param {LocaleEntry} entry
 */
function buildLocalizedUrl(route, request, language, entry) {
  const url = new URL(request.url);
  const basePath = getRouteBasePath(route);
  const remainingPathname = getRouteRemainingPathname(route, url.pathname);
  const localizedPathname = localiseTargetPathname(
    remainingPathname,
    language,
    entry.languages,
    entry.localisedUrls,
  );
  const nextPathname =
    basePath === '/'
      ? localizedPathname
      : normaliseSlashes(`${basePath}/${localizedPathname}`);

  return `${nextPathname}${url.search}`;
}

/**
 * @param {string} location
 * @param {LocaleEntry} entry
 */
function createLocaleRedirectResponse(location, entry) {
  const headers = new Headers({
    'cache-control': 'private, no-store',
    location,
  });
  const vary = [];
  const detectionOrder =
    (entry.i18nextDetector ? entry.detection?.order : undefined) || [];

  if (detectionOrder.includes('header')) {
    vary.push('Accept-Language');
  }

  if (detectionOrder.includes('cookie')) {
    vary.push('Cookie');
  }

  if (vary.length > 0) {
    headers.set('vary', vary.join(', '));
  }

  return new Response(null, {
    headers,
    status: 302,
  });
}

/**
 * @param {WorkerManifest} manifest
 * @param {ReturnType<typeof import('./cloudflare-entry.002-assets-routes.mjs').createWorkerAssets>} assets
 */
export function createWorkerLocales(manifest, assets) {
  const { fetchAssetByPath } = assets;
  const { routes } = manifest.routeSpec;
  const documents = new Map(
    routes
      .filter(route => route.isSSG)
      .map(route => [documentKey(route.urlPath), route]),
  );
  const mounts = routes
    .filter(route => !route.isSSG)
    .sort(
      (left, right) =>
        (right.urlPath?.length || 0) - (left.urlPath?.length || 0),
    );

  /** @param {string} pathname */
  function findRoute(pathname) {
    return (
      (documents.size > 0 ? documents.get(documentKey(pathname)) : undefined) ??
      mounts.find(route => routeMatches(route, pathname))
    );
  }

  /**
   * @param {LocaleRoute | undefined} route
   * @returns {LocaleEntry | undefined}
   */
  function getRouteI18nEntry(route) {
    if (typeof route?.entryName !== 'string') {
      return undefined;
    }

    return manifest.i18n?.entries?.[route.entryName];
  }

  /**
   * @param {LocaleRoute | undefined} match
   * @param {Request} request
   */
  function createLocaleRedirectResponseForRequest(match, request) {
    const entry = getRouteI18nEntry(match);

    if (
      entry == null ||
      !Array.isArray(entry.languages) ||
      entry.languages.length === 0
    ) {
      return null;
    }

    const { pathname, search } = new URL(request.url);

    if (isAssetLikePathname(pathname)) {
      return null;
    }

    // A finalized /en page is not an entry mounted at /en. Resolve the
    // language against its actual application mount (or the site root).
    const route =
      match?.isSSG === true
        ? mounts.find(
            candidate =>
              candidate.entryName === match.entryName &&
              routeMatches(candidate, pathname),
          )
        : match;
    if (shouldIgnoreLocaleRedirect(pathname, route, entry)) {
      return null;
    }

    const language = getLanguageFromPath(route, pathname, entry.languages);
    if (
      language !== null &&
      language !== '' &&
      entry.localisedUrls === undefined
    )
      return null;
    const targetLanguage =
      language ||
      detectRedirectLanguage(request, entry) ||
      normalizeLanguage(entry.fallbackLanguage, entry.languages);
    if (targetLanguage === null || targetLanguage === '') return null;
    const location = buildLocalizedUrl(route, request, targetLanguage, entry);
    if (location === `${pathname}${search}`) return null;
    if (match?.isSSG === true) {
      const target = findRoute(new URL(location, request.url).pathname);
      if (target === match || target?.entryName !== match.entryName)
        return null;
    }
    return createLocaleRedirectResponse(location, entry);
  }

  /**
   * @param {LocaleRoute | undefined} route
   * @param {Request} request
   * @param {AssetEnvironment | undefined} env
   */
  async function fetchRouteHtml(route, request, env) {
    if (!hasLocaleText(route?.entryPath)) {
      return null;
    }

    return fetchAssetByPath(route.entryPath, request, env);
  }

  return {
    createLocaleRedirectResponseForRequest,
    fetchRouteHtml,
    findRoute,
    hasDocuments: documents.size > 0,
  };
}
