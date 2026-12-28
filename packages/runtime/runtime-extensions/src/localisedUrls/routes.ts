import {
  getLeadingLocaleParam,
  normalisePathPattern,
  normaliseRoutePath,
  stripLeadingLocaleParam,
} from './normalise';
import {
  doPathPatternsOverlap,
  getOrderedPathParamSignature,
  getPathParamSignature,
  getPathPatternValidationIssue,
  getPhysicalPathPattern,
  haveEqualPatternSpecificity,
} from './patterns';
import type { LocalisedRoute, LocalisedUrlsMap } from './types';

const isLocalisableRoutePath = (path?: string): path is string => {
  const pathWithoutLocale = stripLeadingLocaleParam(path);

  if (
    pathWithoutLocale === undefined ||
    pathWithoutLocale === '' ||
    pathWithoutLocale === '/' ||
    pathWithoutLocale === '*'
  ) {
    return false;
  }

  return true;
};

const joinPath = (parentPath: string, routePath?: string): string => {
  if (!isLocalisableRoutePath(routePath)) {
    return parentPath;
  }

  const segment = normaliseRoutePath(stripLeadingLocaleParam(routePath) || '');
  return normalisePathPattern(`${parentPath}/${segment}`);
};

const isFrameworkInternalRoutePath = (canonicalPath: string) =>
  canonicalPath === '/_mf' || canonicalPath.startsWith('/_mf/');

const legalRouteIdPart = (value: string): string =>
  value.replace(/[^a-zA-Z0-9_$-]+/g, '_').replace(/^_+|_+$/g, '') || 'index';

const formatParamSignature = (signature: string[]): string =>
  signature.length > 0 ? signature.join(', ') : '(none)';

const validateLocalisedUrlPatterns = (
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
) => {
  const physicalPatterns = new Map<
    string,
    { canonicalPath: string; source: string }
  >();
  const claimedPatterns: Array<{
    canonicalPath: string;
    pattern: string;
    source: string;
  }> = [];

  const claimPhysicalPattern = (
    sourcePattern: string,
    canonicalPath: string,
    source: string,
  ) => {
    const physicalPattern = getPhysicalPathPattern(sourcePattern);
    const existing = physicalPatterns.get(physicalPattern);
    if (existing !== undefined && existing.canonicalPath !== canonicalPath) {
      throw new Error(
        `localisedUrls["${existing.canonicalPath}"] ${existing.source} and localisedUrls["${canonicalPath}"] ${source} generate the same physical route pattern "${physicalPattern}". Localised route patterns must identify exactly one canonical route.`,
      );
    }

    const overlapping = claimedPatterns.find(
      claimed =>
        claimed.canonicalPath !== canonicalPath &&
        haveEqualPatternSpecificity(claimed.pattern, sourcePattern) &&
        doPathPatternsOverlap(claimed.pattern, sourcePattern),
    );
    if (overlapping !== undefined) {
      throw new Error(
        `localisedUrls["${overlapping.canonicalPath}"] ${overlapping.source} pattern "${overlapping.pattern}" and localisedUrls["${canonicalPath}"] ${source} pattern "${sourcePattern}" are equal-specificity overlapping route patterns. Localised route patterns must identify exactly one canonical route.`,
      );
    }

    physicalPatterns.set(physicalPattern, { canonicalPath, source });
    claimedPatterns.push({ canonicalPath, pattern: sourcePattern, source });
  };

  for (const [canonicalPath, entry] of Object.entries(localisedUrls).sort(
    ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0),
  )) {
    const canonicalIssue = getPathPatternValidationIssue(canonicalPath);
    if (canonicalIssue !== undefined) {
      throw new Error(
        `localisedUrls["${canonicalPath}"] canonical pattern has ${canonicalIssue}.`,
      );
    }
    const expectedSignature = getPathParamSignature(canonicalPath);
    const expectedOrderedSignature =
      getOrderedPathParamSignature(canonicalPath);
    claimPhysicalPattern(canonicalPath, canonicalPath, 'canonical pattern');

    for (const language of languages) {
      const localisedPattern = entry[language];
      if (localisedPattern === undefined || localisedPattern === '') {
        continue;
      }

      const localisedIssue = getPathPatternValidationIssue(localisedPattern);
      if (localisedIssue !== undefined) {
        throw new Error(
          `localisedUrls["${canonicalPath}"].${language} has ${localisedIssue}.`,
        );
      }

      const actualSignature = getPathParamSignature(localisedPattern);
      if (
        actualSignature.length !== expectedSignature.length ||
        actualSignature.some(
          (parameter, index) => parameter !== expectedSignature[index],
        )
      ) {
        throw new Error(
          `localisedUrls["${canonicalPath}"].${language} must use the same parameter signature as "${canonicalPath}": expected ${formatParamSignature(
            expectedSignature,
          )}; received ${formatParamSignature(actualSignature)}.`,
        );
      }

      const actualOrderedSignature =
        getOrderedPathParamSignature(localisedPattern);
      if (
        expectedOrderedSignature.some(
          parameter => parameter === '*' || parameter.endsWith('?'),
        ) &&
        actualOrderedSignature.some(
          (parameter, index) => parameter !== expectedOrderedSignature[index],
        )
      ) {
        throw new Error(
          `localisedUrls["${canonicalPath}"].${language} must keep optional and splat parameters in canonical order: expected ${formatParamSignature(
            expectedOrderedSignature,
          )}; received ${formatParamSignature(actualOrderedSignature)}.`,
        );
      }

      claimPhysicalPattern(localisedPattern, canonicalPath, `.${language}`);
    }
  }
};

const ensureLocalisedUrlsForPath = (
  canonicalPath: string,
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
) => {
  const entry = localisedUrls[canonicalPath];
  if (entry === undefined) {
    throw new Error(
      `localisedUrls is enabled, but route "${canonicalPath}" does not define localised URLs for languages: ${languages.join(
        ', ',
      )}. Add localisedUrls["${canonicalPath}"] or set localeDetection.localisedUrls to false.`,
    );
  }

  const missingLanguages: string[] = [];
  const paths = new Map<string, string>();
  for (const language of languages) {
    const path = entry[language];
    if (path === undefined || path === '') missingLanguages.push(language);
    else paths.set(language, normalisePathPattern(path));
  }
  if (missingLanguages.length > 0) {
    throw new Error(
      `localisedUrls["${canonicalPath}"] is missing languages: ${missingLanguages.join(
        ', ',
      )}. Every configured language must have a localised URL.`,
    );
  }

  return { entry, paths };
};

export const validateLocalisedUrls = (
  routes: LocalisedRoute[],
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
) => {
  validateLocalisedUrlPatterns(languages, localisedUrls);

  const visit = (route: LocalisedRoute, parentPath: string) => {
    const canonicalPath = joinPath(parentPath, route.path);
    if (
      isLocalisableRoutePath(route.path) &&
      !isFrameworkInternalRoutePath(canonicalPath)
    ) {
      ensureLocalisedUrlsForPath(canonicalPath, languages, localisedUrls);
    }

    if (route.children !== undefined) {
      route.children.forEach(child => visit(child, canonicalPath));
    }
  };

  routes.forEach(route => visit(route, ''));
};

const getLocalisedRouteIdSuffixes = (
  paths: string[],
): Array<string | undefined> => {
  const usedSuffixes = new Set<string>();

  return paths.map((path, index) => {
    if (index === 0) {
      return undefined;
    }

    const baseSuffix = legalRouteIdPart(path);
    let suffix = baseSuffix;
    let disambiguator = 2;
    while (usedSuffixes.has(suffix)) {
      suffix = `${baseSuffix}_${disambiguator++}`;
    }
    usedSuffixes.add(suffix);
    return suffix;
  });
};

const getLocalisedRoutePaths = (
  canonicalPath: string,
  parentLocalisedPaths: Record<string, string>,
  localisedPaths: Map<string, string>,
): string[] => {
  const paths = Array.from(localisedPaths, ([language, fullPath]) => {
    const parentPath = normalisePathPattern(
      parentLocalisedPaths[language] || '/',
    );
    if (parentPath === '/') {
      return normaliseRoutePath(fullPath) || undefined;
    }

    const parentPrefix = `${parentPath}/`;
    if (!fullPath.startsWith(parentPrefix)) {
      throw new Error(
        `localisedUrls["${canonicalPath}"].${language} must be nested under "${parentPath}" because its parent route is localised there.`,
      );
    }

    return normaliseRoutePath(fullPath.slice(parentPath.length));
  });

  return Array.from(new Set(paths.filter(path => path !== undefined)));
};

const transformLocalisedRoute = (
  route: LocalisedRoute,
  parentCanonicalPath: string,
  parentLocalisedPaths: Record<string, string>,
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
  projection: 'physical' | 'canonical',
): LocalisedRoute[] => {
  const isSplat = stripLeadingLocaleParam(route.path) === '*';
  const canonicalPath = isSplat
    ? normalisePathPattern(`${parentCanonicalPath}/*`)
    : joinPath(parentCanonicalPath, route.path);
  const localisedUrlEntry =
    isLocalisableRoutePath(route.path) &&
    !isFrameworkInternalRoutePath(canonicalPath)
      ? ensureLocalisedUrlsForPath(canonicalPath, languages, localisedUrls)
      : undefined;
  const routeLocalisedPaths =
    localisedUrlEntry !== undefined
      ? Object.fromEntries(localisedUrlEntry.paths)
      : isSplat
        ? Object.fromEntries(
            Object.entries(parentLocalisedPaths).map(([language, path]) => [
              language,
              normalisePathPattern(`${path}/*`),
            ]),
          )
        : parentLocalisedPaths;

  const children =
    route.children !== undefined
      ? route.children.flatMap(child =>
          transformLocalisedRoute(
            child,
            canonicalPath,
            routeLocalisedPaths,
            languages,
            localisedUrls,
            projection,
          ),
        )
      : undefined;

  const baseRoute = {
    ...route,
    ...(!isFrameworkInternalRoutePath(canonicalPath)
      ? {
          modernLocalisedRoute: {
            id: route.id,
            path: route.path,
            canonicalPath,
            paths:
              localisedUrlEntry?.entry ??
              (isSplat ? routeLocalisedPaths : undefined),
          },
        }
      : {}),
    ...(children !== undefined ? { children } : {}),
  } as LocalisedRoute;

  if (localisedUrlEntry === undefined) {
    return [baseRoute];
  }

  const localisedPaths = getLocalisedRoutePaths(
    canonicalPath,
    parentLocalisedPaths,
    localisedUrlEntry.paths,
  );
  // Validate nesting for both adapters, but only React Router needs physical
  // variants. TanStack consumes the source identity and native URL rewrites.
  if (projection === 'canonical') return [baseRoute];

  const leadingLocaleParam = getLeadingLocaleParam(route.path);
  const routeIdPaths =
    leadingLocaleParam !== null
      ? localisedPaths.map(path =>
          normaliseRoutePath(`${leadingLocaleParam}/${path}`),
        )
      : localisedPaths;
  const routeIdSuffixes = getLocalisedRouteIdSuffixes(routeIdPaths);

  return localisedPaths.map((localisedPath, index) =>
    cloneRouteWithLocalisedPath(
      baseRoute,
      localisedPath,
      routeIdSuffixes[index],
      canonicalPath,
    ),
  );
};

const suffixRouteIds = <T extends LocalisedRoute>(
  route: T,
  suffix: string,
): T => {
  const children =
    route.children !== undefined
      ? route.children.map(child => suffixRouteIds(child, suffix))
      : undefined;

  return {
    ...route,
    ...(route.id !== undefined && route.id !== ''
      ? { id: `${route.id}__localised_${suffix}` }
      : {}),
    ...(children !== undefined ? { children } : {}),
  };
};

const collectRouteIdCounts = (
  routes: LocalisedRoute[],
  counts = new Map<string, number>(),
): Map<string, number> => {
  for (const route of routes) {
    if (route.id !== undefined && route.id !== '') {
      counts.set(route.id, (counts.get(route.id) ?? 0) + 1);
    }
    if (route.children !== undefined) {
      collectRouteIdCounts(route.children, counts);
    }
  }
  return counts;
};

const validateNoNewRouteIdCollisions = (
  sourceRoutes: LocalisedRoute[],
  localisedRoutes: LocalisedRoute[],
) => {
  const sourceCounts = collectRouteIdCounts(sourceRoutes);
  const localisedCounts = collectRouteIdCounts(localisedRoutes);

  for (const [routeId, count] of localisedCounts) {
    if (count > 1 && count > (sourceCounts.get(routeId) ?? 0)) {
      throw new Error(
        `Localised route expansion generated duplicate route ID "${routeId}". Change the source route ID or localised path so every generated route remains identifiable.`,
      );
    }
  }
};

const cloneRouteWithLocalisedPath = (
  route: LocalisedRoute,
  path: string,
  routeIdSuffix: string | undefined,
  canonicalPath: string,
): LocalisedRoute => {
  const leadingLocaleParam = getLeadingLocaleParam(route.path);
  const localisedPath =
    leadingLocaleParam !== null
      ? normaliseRoutePath(`${leadingLocaleParam}/${path}`)
      : path;
  const routeWithPath = {
    ...route,
    path: localisedPath,
  } as LocalisedRoute;
  // Language-agnostic source pattern; lets downstream codegen collapse the
  // localized physical variants back to one canonical route.
  (routeWithPath as { modernCanonicalPath?: string }).modernCanonicalPath =
    canonicalPath;

  return routeIdSuffix !== undefined && routeIdSuffix !== ''
    ? suffixRouteIds(routeWithPath, routeIdSuffix)
    : routeWithPath;
};

export const applyLocalisedUrlsToRoutes = (
  routes: LocalisedRoute[],
  languages: string[],
  localisedUrls: LocalisedUrlsMap,
  projection: 'physical' | 'canonical' = 'physical',
): LocalisedRoute[] => {
  const rootLocalisedPaths = languages.reduce<Record<string, string>>(
    (acc, language) => {
      acc[language] = '/';
      return acc;
    },
    {},
  );

  validateLocalisedUrls(routes, languages, localisedUrls);

  const localisedRoutes = routes.flatMap(route =>
    transformLocalisedRoute(
      route,
      '',
      rootLocalisedPaths,
      languages,
      localisedUrls,
      projection,
    ),
  );
  validateNoNewRouteIdCollisions(routes, localisedRoutes);
  return localisedRoutes;
};
