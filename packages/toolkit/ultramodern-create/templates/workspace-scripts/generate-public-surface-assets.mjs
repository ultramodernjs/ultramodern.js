#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';

/**
 * @typedef {{ canonicalPath: string, id: string, localisedPaths: Record<string, string>,
 *   namespace?: string | undefined, ownerAppId: string, descriptionKey?: string | undefined, titleKey?: string | undefined }} PublicRoute
 * @typedef {PublicRoute & { public?: boolean, indexable?: boolean }} RouteMeta
 * @typedef {{ lastModified?: string, changeFrequency?: string, priority?: number }} SitemapFields
 * @typedef {PublicRoute & SitemapFields & { canonicalUrlPath: string | undefined, localeUrlPaths: Record<string, string> }} RouteEntry
 * @typedef {{ routeId: string, module: string, entryExport?: string }} ContentSource
 * @typedef {{ languages?: string[], publicRoutes?: PublicRoute[], routeEntries?: RouteEntry[],
 *   contentSources?: ContentSource[], outputRoot?: string, cloudflareBuildOutputRoot?: string,
 *   concreteUrlPaths?: string[], files?: string[] }} PublicSurface
 * @typedef {{ workerName: string, publicUrlEnv?: string }} Cloudflare
 * @typedef {{ id: string, path: string, routes?: { publicSurface?: PublicSurface } }} SurfaceApp
 * @typedef {SurfaceApp & { kind: 'shell' | 'vertical', domain?: string,
 *   surfaceProfile?: 'api-only' | 'ui-only' | 'full-stack', moduleFederation?: { name: string },
 *   cloudflare?: Cloudflare }} TopologyApp
 * @typedef {{ schemaVersion: number, shell: TopologyApp, verticals: TopologyApp[], shells?: TopologyApp[] }} Topology
 * @typedef {Awaited<ReturnType<typeof readGeneratedContractView>>['apps'][number]} GeneratedApp
 */

const workspaceRoot = path.resolve(
  process.env['ULTRAMODERN_WORKSPACE_ROOT'] ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..'),
);
const topologyPath = path.join(workspaceRoot, 'topology/reference-topology.json');

/**
 * @param {string} filePath
 * @returns {Topology}
 */
function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

/** @param {TopologyApp} app */
async function readRouteOwnedEntries(app) {
  const appRoot = fs.realpathSync(path.join(workspaceRoot, app.path));
  const workspaceReal = fs.realpathSync(workspaceRoot);
  const relativeAppPath = path.relative(workspaceReal, appRoot);
  if (relativeAppPath === '' || relativeAppPath === '..' ||
      relativeAppPath.startsWith(`..${path.sep}`) || path.isAbsolute(relativeAppPath))
    throw new Error(`${app.id} topology path escapes the workspace`);
  const routesRoot = path.join(appRoot, 'src/routes');
  if (!fs.existsSync(routesRoot)) {
    if (app.surfaceProfile === 'api-only') return [];
    throw new Error(`${app.id} is missing its route-owned metadata directory`);
  }
  /** @type {string[]} */
  const files = [];
  /** @param {string} directory */
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`${app.id} route metadata may not be a symbolic link`);
      if (entry.isDirectory()) visit(file);
      else if (entry.name === 'route.meta.ts') files.push(file);
    }
  }
  visit(routesRoot);
  /** @type {RouteMeta[]} */
  const routes = [];
  for (const file of files.sort()) {
    const module = await tsImport(pathToFileURL(file).href, { parentURL: import.meta.url, tsconfig: false });
    /** @type {RouteMeta | null | undefined} */
    const route = module.routeMeta ?? module.default?.routeMeta ?? module.default?.default ?? module.default;
    if (route === null || typeof route !== 'object' || route.ownerAppId !== app.id ||
        typeof route.id !== 'string' || typeof route.canonicalPath !== 'string' ||
        !Boolean(route.localisedPaths) || typeof route.localisedPaths['en'] !== 'string' ||
        typeof route.localisedPaths['cs'] !== 'string')
      throw new Error(`${app.id} has invalid route-owned metadata in ${file}`);
    routes.push(route);
  }
  return routes;
}

/** @param {RouteMeta[]} routes */
function createPublicRoutes(routes) {
  return routes
    .filter(route => Boolean(route.public) && Boolean(route.indexable))
    .map(route => ({
      canonicalPath: route.canonicalPath,
      id: route.id,
      localisedPaths: route.localisedPaths,
      namespace: route.namespace,
      ownerAppId: route.ownerAppId,
      descriptionKey: route.descriptionKey,
      titleKey: route.titleKey,
    }));
}

/**
 * @param {TopologyApp} app
 * @param {RouteMeta[]} routes
 */
function createPublicSurface(app, routes) {
  const publicRoutes = createPublicRoutes(routes);
  const routeEntries = publicRoutes.filter(route =>
    Object.values(route.localisedPaths).every(routePath =>
      !/(?:^|\/):[^/]+|\[[^\]]+\]|\*/u.test(routePath),
    ),
  ).map(route => ({ ...route,
    canonicalUrlPath: createLocalisedPublicPath(route.localisedPaths['en'], 'en'),
    localeUrlPaths: Object.fromEntries(['en', 'cs'].map(language =>
      [language, createLocalisedPublicPath(route.localisedPaths[language], language)])),
  }));
  const basePublicSurface = {
    authoring: 'colocated-route-meta',
    artifactLifecycle: 'build-and-deploy-output',
    generatedManifest: './src/routes/ultramodern-route-metadata',
    source: 'route-owned-public-routes',
    metadataExport: './src/routes/ultramodern-route-metadata',
    generator: 'ultramodern-create ultramodern public-surface',
    outputRoot: 'dist/public',
    cloudflareBuildOutputRoot: 'dist-cloudflare/public',
    privateRoutePolicy: 'omit-from-generated-public-surface',
    files:
      publicRoutes.length > 0
        ? ['robots.txt', 'sitemap.xml', 'site.webmanifest']
        : ['robots.txt'],
    omittedByDefault: ['api-catalog.json', 'llms.txt', 'security.txt'],
    languages: ['en', 'cs'],
    contentExpansion: {
      authoring: 'route-owned-esm-provider',
      defaultProviderFile: 'route.sitemap.mjs',
      entryExport: 'default-or-entries',
      paramsSource: 'params-or-localeParams',
      draftPolicy: 'omit-draft-by-default',
      indexablePolicy: 'omit-indexable-false',
      lifecycle: 'executed-during-public-surface-generation',
    },
    contentSources: [],
    publicRoutes,
    routeEntries,
    concreteUrlPaths: uniqueSorted(routeEntries.flatMap(route => Object.values(route.localeUrlPaths))),
  };

  return app.routes?.publicSurface !== undefined && app.routes.publicSurface !== null &&
    typeof app.routes.publicSurface === 'object'
    ? {
        ...basePublicSurface,
        ...app.routes.publicSurface,
      }
    : basePublicSurface;
}

export async function readGeneratedContractView() {
  const topology = readJson(topologyPath);
  if (topology.schemaVersion !== 1 || !Boolean(topology.shell) || !Array.isArray(topology.verticals)) {
    throw new Error('Invalid topology/reference-topology.json');
  }
  const apps = [topology.shell, ...topology.verticals, ...(topology.shells ?? [])];
  return {
    sourcePath: topologyPath,
    apps: await Promise.all(apps.map(async app => {
      if (typeof app.path !== 'string' || app.path === '') {
        throw new Error(`${app.id} topology path is missing`);
      }
      const routes = await readRouteOwnedEntries(app);
      return {
        id: app.id,
        kind: app.kind,
        surfaceProfile: app.surfaceProfile,
        path: app.path,
        domain: app.domain,
        mfName: app.moduleFederation?.name,
        marker: { appId: app.id },
        deploy: { cloudflare: app.cloudflare },
        routes: { publicSurface: createPublicSurface(app, routes) },
      };
    })),
  };
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{ appId: string | undefined, target: string | undefined, requirePublicOrigin: boolean, help?: boolean }} */
  const parsed = {
    appId: undefined,
    target: 'dist',
    requirePublicOrigin: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--app') {
      parsed.appId = argv[index + 1];
      index += 1;
    } else if (arg === '--target') {
      parsed.target = argv[index + 1];
      index += 1;
    } else if (arg === '--require-public-origin') {
      parsed.requirePublicOrigin = true;
    } else if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Boolean(parsed.appId) && parsed.help !== true) {
    throw new Error('Missing required --app argument');
  }
  if (parsed.target !== 'dist' && parsed.target !== 'cloudflare-dist') {
    throw new Error(`Unsupported public surface target: ${parsed.target}`);
  }

  return { ...parsed, target: parsed.target };
}

function printHelp() {
  process.stdout.write(`Usage:
  ultramodern-create ultramodern public-surface --app shell-super-app [--target dist|cloudflare-dist] [--require-public-origin]

Set each app's production URL using the contract env key, for example:
  ULTRAMODERN_PUBLIC_URL_SHELL_SUPER_APP=https://example.com

Dynamic public routes can opt into sitemap expansion by adding a route-owned
route.sitemap.mjs provider beside route metadata, or by adding an
explicit provider to routes.publicSurface.contentSources. Providers should export
an entries array, entries() function, or default entries/loader returning
UltramodernPublicSitemapEntry[].
`);
}

/** @param {unknown} value */
function normalizeOrigin(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return undefined;
  }
  const url = new URL(value);
  return url.origin;
}

/**
 * @param {GeneratedApp} app
 * @param {boolean} requirePublicOrigin
 */
function resolveOrigin(app, requirePublicOrigin) {
  const cloudflare = app.deploy?.cloudflare;
  const publicUrlEnv = cloudflare?.publicUrlEnv;
  const fromAppEnv =
    typeof publicUrlEnv === 'string' ? normalizeOrigin(process.env[publicUrlEnv]) : undefined;
  const fromGlobalEnv = normalizeOrigin(process.env['MODERN_PUBLIC_SITE_URL']);
  const workersDevSubdomain = process.env['ULTRAMODERN_CLOUDFLARE_WORKERS_DEV_SUBDOMAIN'];
  const fromWorkersDev =
    typeof workersDevSubdomain === 'string' && workersDevSubdomain.trim() !== ''
      ? normalizeOrigin(`https://${cloudflare?.workerName}.${workersDevSubdomain}.workers.dev`)
      : undefined;

  // SEO output (sitemap <loc>, robots Sitemap:) uses the site-wide origin
  // first; the per-app deployment URL is only a fallback.
  const configuredOrigin = fromGlobalEnv ?? fromAppEnv ?? fromWorkersDev;
  if (configuredOrigin !== undefined && configuredOrigin !== '') {
    return configuredOrigin;
  }
  if (requirePublicOrigin) {
    throw new Error(
      `${app.id} has public routes but no production public URL. Set ${publicUrlEnv ?? 'ULTRAMODERN_PUBLIC_URL_<APP>'} or MODERN_PUBLIC_SITE_URL.`,
    );
  }
  return undefined;
}

/**
 * @param {SurfaceApp} app
 * @param {string} target
 */
function ensureOutputDir(app, target) {
  const relativeDir =
    target === 'cloudflare-dist'
      ? app.routes?.publicSurface?.cloudflareBuildOutputRoot
      : app.routes?.publicSurface?.outputRoot;
  if (typeof relativeDir !== 'string') {
    throw new Error(`${app.id} public surface contract is missing outputRoot for ${target}`);
  }
  const outputDir = path.resolve(workspaceRoot, app.path, relativeDir);
  const appRoot = path.resolve(workspaceRoot, app.path);
  if (!outputDir.startsWith(appRoot + path.sep)) {
    throw new Error(`${app.id} public surface output escaped the app directory`);
  }
  fs.mkdirSync(outputDir, { recursive: true });
  return outputDir;
}

/**
 * @param {SurfaceApp} app
 * @param {unknown} relativePath
 */
function resolveAppRelativePath(app, relativePath) {
  if (
    typeof relativePath !== 'string' ||
    relativePath.trim() === '' ||
    path.isAbsolute(relativePath) ||
    relativePath.split(/[\\/]+/).includes('..')
  ) {
    throw new Error(app.id + ' public content source has an unsafe module path');
  }
  const appRoot = path.resolve(workspaceRoot, app.path);
  const resolved = path.resolve(appRoot, relativePath);
  if (resolved !== appRoot && !resolved.startsWith(appRoot + path.sep)) {
    throw new Error(app.id + ' public content source escaped the app directory');
  }
  return resolved;
}

/** @param {unknown} pathname */
function normalizePublicPath(pathname) {
  if (typeof pathname !== 'string') {
    throw new Error('Public route path must be a string');
  }
  const normalised = pathname
    .trim()
    .replaceAll(/\/+/gu, '/')
    .replace(/\/+$/u, '');
  return normalised.length > 0 && normalised.startsWith('/')
    ? normalised
    : '/' + normalised;
}

/**
 * @param {unknown} pathname
 * @param {string} language
 */
function createLocalisedPublicPath(pathname, language) {
  const publicPath = normalizePublicPath(pathname);
  return publicPath === '/' ? '/' + language : '/' + language + publicPath;
}

/** @param {unknown} pathname */
function splitPublicPathSegments(pathname) {
  return normalizePublicPath(pathname).split('/').filter(Boolean);
}

/** @param {string} segment */
function routePathParamName(segment) {
  if (segment.startsWith(':')) {
    return segment.slice(1).replace(/[?*+]$/u, '');
  }
  if (segment.startsWith('[') && segment.endsWith(']')) {
    return segment.slice(1, -1).replace(/^\.\.\./u, '').replace(/\$$/u, '');
  }
  return undefined;
}

/** @param {string} segment */
function routeSegmentToDirectory(segment) {
  const paramName = routePathParamName(segment);
  if (paramName !== undefined && paramName !== '' && segment.startsWith(':')) {
    return segment.endsWith('?') ? '[' + paramName + '$]' : '[' + paramName + ']';
  }
  return segment;
}

/**
 * @param {string} routeId
 * @param {string} language
 * @param {string} paramName
 * @param {unknown} value
 */
function assertParamValue(routeId, language, paramName, value) {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    throw new Error(routeId + ' ' + language + ' sitemap param ' + paramName + ' must be a string, number, or boolean');
  }
  const text = String(value).trim();
  if (text === '' || text.includes('/')) {
    throw new Error(routeId + ' ' + language + ' sitemap param ' + paramName + ' must be a non-empty path segment');
  }
  return encodeURIComponent(text);
}

/**
 * @param {string} routeId
 * @param {string} language
 * @param {unknown} pattern
 * @param {Record<string, unknown>} params
 */
function expandPublicPathPattern(routeId, language, pattern, params) {
  const segments = splitPublicPathSegments(pattern);
  if (segments.length === 0) {
    return '/';
  }
  const expanded = segments.map(segment => {
    const paramName = routePathParamName(segment);
    if (paramName === undefined || paramName === '') {
      if (segment.includes('*')) {
        throw new Error(routeId + ' ' + language + ' sitemap expansion does not support wildcard path segment ' + segment);
      }
      return segment;
    }
    if (!Object.prototype.hasOwnProperty.call(params, paramName)) {
      throw new Error(routeId + ' ' + language + ' sitemap entry is missing param ' + paramName);
    }
    return assertParamValue(routeId, language, paramName, params[paramName]);
  });
  return '/' + expanded.join('/');
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new Error(label + ' must be an object');
  }
  return value;
}

/**
 * @param {string} routeId
 * @param {Record<string, unknown>} entry
 */
function normalizeSitemapFields(routeId, entry) {
  /** @type {SitemapFields} */
  const normalized = {};
  if (entry['lastModified'] !== undefined) {
    const lastModified = String(entry['lastModified']).trim();
    if (lastModified === '' || Number.isNaN(Date.parse(lastModified))) {
      throw new Error(routeId + ' sitemap entry has invalid lastModified');
    }
    normalized.lastModified = lastModified;
  }
  if (entry['changeFrequency'] !== undefined) {
    const allowed = new Set(['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never']);
    if (typeof entry['changeFrequency'] !== 'string' || !allowed.has(entry['changeFrequency'])) {
      throw new Error(routeId + ' sitemap entry has invalid changeFrequency');
    }
    normalized.changeFrequency = entry['changeFrequency'];
  }
  if (entry['priority'] !== undefined) {
    if (typeof entry['priority'] !== 'number' || entry['priority'] < 0 || entry['priority'] > 1) {
      throw new Error(routeId + ' sitemap entry priority must be a number between 0 and 1');
    }
    normalized.priority = entry['priority'];
  }
  return normalized;
}

/** @param {string} routePath */
function routePathToProviderDirectory(routePath) {
  const segments = splitPublicPathSegments(routePath);
  if (segments.length === 0) {
    return 'src/routes/[lang]';
  }
  return path.posix.join(
    'src/routes/[lang]',
    ...segments.map(routeSegmentToDirectory),
  );
}

/**
 * @param {SurfaceApp} app
 * @param {PublicSurface} publicSurface
 */
function createDiscoveredContentSources(app, publicSurface) {
  const explicitRouteIds = new Set(
    (publicSurface.contentSources ?? []).map(source => source.routeId),
  );
  const discovered = [];
  for (const route of publicSurface.publicRoutes ?? []) {
    if (
      explicitRouteIds.has(route.id) ||
      !Object.values(route.localisedPaths ?? {}).some(routePath =>
        /(?:^|\/):[^/]+|\[[^\]]+\]/u.test(routePath),
      )
    ) {
      continue;
    }
    const providerModule = path.posix.join(
      routePathToProviderDirectory(route.canonicalPath),
      'route.sitemap.mjs',
    );
    if (fs.existsSync(resolveAppRelativePath(app, providerModule))) {
      discovered.push({
        entryExport: 'default-or-entries',
        module: providerModule,
        routeId: route.id,
      });
    }
  }
  return discovered;
}

/**
 * @param {SurfaceApp} app
 * @param {PublicSurface} publicSurface
 */
function resolveContentSources(app, publicSurface) {
  return [
    ...(publicSurface.contentSources ?? []),
    ...createDiscoveredContentSources(app, publicSurface),
  ];
}

/**
 * @param {SurfaceApp} app
 * @param {ContentSource} contentSource
 * @param {string[]} languages
 * @returns {Promise<unknown[]>}
 */
async function loadContentSourceEntries(app, contentSource, languages) {
  if (typeof contentSource?.routeId !== 'string' || contentSource.routeId.trim() === '') {
    throw new Error(app.id + ' public content source is missing routeId');
  }
  const modulePath = resolveAppRelativePath(app, contentSource.module);
  const moduleExports = await import(pathToFileURL(modulePath).href);
  /** @type {unknown} */
  const exported = moduleExports.default ?? moduleExports.entries;
  const rawEntries =
    typeof exported === 'function'
      ? await exported({
          appId: app.id,
          languages,
          routeId: contentSource.routeId,
        })
      : exported;
  if (!Array.isArray(rawEntries)) {
    throw new Error(app.id + ' public content source for ' + contentSource.routeId + ' must export an entries array or loader');
  }
  return rawEntries;
}

/**
 * @param {SurfaceApp} app
 * @param {PublicSurface} publicSurface
 * @param {string[]} languages
 */
async function expandContentSources(app, publicSurface, languages) {
  const routesById = new Map(
    (publicSurface.publicRoutes ?? []).map(route => [route.id, route]),
  );
  const expanded = [];
  for (const contentSource of resolveContentSources(app, publicSurface)) {
    const route = routesById.get(contentSource.routeId);
    if (route === undefined) {
      throw new Error(app.id + ' public content source references unknown route ' + contentSource.routeId);
    }
    const rawEntries = await loadContentSourceEntries(app, contentSource, languages);
    for (const rawEntry of rawEntries) {
      const entry = assertPlainObject(rawEntry, route.id + ' sitemap entry');
      if (entry['draft'] === true || entry['indexable'] === false) {
        continue;
      }
      const baseParams = assertPlainObject(entry['params'], route.id + ' sitemap entry params');
      const localeParams = entry['localeParams'] === undefined
        ? {}
        : assertPlainObject(entry['localeParams'], route.id + ' sitemap entry localeParams');
      /** @type {Record<string, string>} */
      const localeUrlPaths = {};
      for (const language of languages) {
        const params = {
          ...baseParams,
          ...(localeParams[language] ?? {}),
        };
        localeUrlPaths[language] = createLocalisedPublicPath(
          expandPublicPathPattern(route.id, language, route.localisedPaths[language], params),
          language,
        );
      }
      expanded.push({
        ...route,
        ...normalizeSitemapFields(route.id, entry),
        canonicalUrlPath: localeUrlPaths['en'],
        localeUrlPaths,
      });
    }
  }
  return expanded;
}

/**
 * @param {RouteEntry} route
 * @param {string} language
 */
function localeUrlPath(route, language) {
  const urlPath = route.localeUrlPaths?.[language];
  if (typeof urlPath !== 'string') {
    throw new Error(route.id + ' public route entry is missing ' + language + ' locale URL path');
  }
  return urlPath;
}

/**
 * @param {RouteEntry[]} routeEntries
 * @param {RouteEntry[]} expandedRouteEntries
 * @param {string[]} languages
 */
function mergeRouteEntries(routeEntries, expandedRouteEntries, languages) {
  /** @type {Map<string, RouteEntry>} */
  const byKey = new Map();
  /** @type {Map<string, string>} */
  const urlPathOwners = new Map();
  for (const route of [...routeEntries, ...expandedRouteEntries]) {
    const key = route.id + ':' + route.canonicalUrlPath;
    if (byKey.has(key)) {
      throw new Error('Duplicate public sitemap route entry ' + key);
    }
    for (const language of languages) {
      const urlPath = localeUrlPath(route, language);
      const existingOwner = urlPathOwners.get(urlPath);
      if (Boolean(existingOwner) && existingOwner !== route.id) {
        throw new Error('Duplicate public sitemap URL path ' + urlPath + ' from ' + existingOwner + ' and ' + route.id);
      }
      urlPathOwners.set(urlPath, route.id);
    }
    byKey.set(key, route);
  }
  return Array.from(byKey.values()).sort(
    (left, right) => {
      if (left.canonicalUrlPath === undefined) {
        throw new TypeError(left.id + ' public route entry is missing its canonical URL path');
      }
      return left.canonicalUrlPath.localeCompare(String(right.canonicalUrlPath)) ||
        left.id.localeCompare(right.id);
    },
  );
}

/** @param {string[]} values */
function uniqueSorted(values) {
  return Array.from(new Set(values)).sort((left, right) =>
    left.localeCompare(right),
  );
}

/**
 * @param {RouteEntry[]} routeEntries
 * @param {string[]} languages
 */
function createConcreteUrlPaths(routeEntries, languages) {
  return uniqueSorted(
    routeEntries.flatMap(route => languages.map(language => localeUrlPath(route, language))),
  );
}

/** @param {string} value */
function escapeXmlText(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** @param {string} value */
function escapeXmlAttribute(value) {
  return escapeXmlText(value).replaceAll('"', '&quot;');
}

/**
 * @param {string[]} urlPaths
 * @param {string | undefined} sitemapUrl
 */
function renderRobotsTxt(urlPaths, sitemapUrl) {
  const lines = ['User-agent: *'];
  if (urlPaths.length === 0) {
    lines.push('Disallow: /');
  } else {
    for (const urlPath of urlPaths) {
      lines.push(`Allow: ${urlPath}$`);
    }
    lines.push('Disallow: /');
    if (Boolean(sitemapUrl)) {
      lines.push(`Sitemap: ${sitemapUrl}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * @param {string} origin
 * @param {RouteEntry[]} routeEntries
 * @param {string[]} languages
 */
function renderSitemapXml(origin, routeEntries, languages) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
  ];

  for (const route of routeEntries) {
    for (const language of languages) {
      lines.push('  <url>');
      lines.push(`    <loc>${escapeXmlText(`${origin}${route.localeUrlPaths[language]}`)}</loc>`);
      for (const alternateLanguage of languages) {
        lines.push(
          `    <xhtml:link rel="alternate" hreflang="${alternateLanguage}" href="${escapeXmlAttribute(
            `${origin}${route.localeUrlPaths[alternateLanguage]}`,
          )}" />`,
        );
      }
      lines.push(
        `    <xhtml:link rel="alternate" hreflang="x-default" href="${escapeXmlAttribute(
          `${origin}${route.localeUrlPaths['en']}`,
        )}" />`,
      );
      if (route.lastModified !== undefined && Boolean(route.lastModified)) {
        lines.push(`    <lastmod>${escapeXmlText(route.lastModified)}</lastmod>`);
      }
      if (route.changeFrequency !== undefined && Boolean(route.changeFrequency)) {
        lines.push(`    <changefreq>${escapeXmlText(route.changeFrequency)}</changefreq>`);
      }
      if (route.priority !== undefined) {
        lines.push(`    <priority>${route.priority.toFixed(1).replace(/\.0$/u, '')}</priority>`);
      }
      lines.push('  </url>');
    }
  }

  lines.push('</urlset>');
  return `${lines.join('\n')}\n`;
}

/**
 * @param {GeneratedApp} app
 * @param {string[]} urlPaths
 */
function renderWebManifest(app, urlPaths) {
  const startUrl = urlPaths[0];
  const manifest = {
    background_color: '#ffffff',
    categories: ['business', 'productivity'],
    display: 'standalone',
    icons: [],
    lang: 'en',
    name: app.marker?.appId ?? app.id,
    short_name: app.marker?.appId ?? app.id,
    theme_color: '#133225',
    ...(Boolean(startUrl) ? { scope: '/', start_url: startUrl } : {}),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * @param {string} outputDir
 * @param {string} fileName
 */
function removeIfExists(outputDir, fileName) {
  fs.rmSync(path.join(outputDir, fileName), { force: true });
}

/**
 * @param {string} outputDir
 * @param {string} fileName
 * @param {string} content
 */
function writeText(outputDir, fileName, content) {
  fs.writeFileSync(path.join(outputDir, fileName), content);
}

/** @param {SurfaceApp} app */
export async function resolvePublicSurface(app) {
  const publicSurface = app.routes?.publicSurface ?? {};
  const languages = publicSurface.languages ?? ['en', 'cs'];
  const routeEntries = mergeRouteEntries(
    publicSurface.routeEntries ?? [],
    await expandContentSources(app, publicSurface, languages),
    languages,
  );
  return {
    ...publicSurface,
    routeEntries,
    concreteUrlPaths: createConcreteUrlPaths(routeEntries, languages),
  };
}

/**
 * @param {GeneratedApp} app
 * @param {string} target
 * @param {boolean} requirePublicOrigin
 */
async function generatePublicSurfaceAssets(app, target, requirePublicOrigin) {
  const publicSurface = await resolvePublicSurface(app);
  const languages = publicSurface.languages ?? ['en', 'cs'];
  const outputDir = ensureOutputDir(app, target);
  const routeEntries = publicSurface.routeEntries;
  const urlPaths = publicSurface.concreteUrlPaths;

  if (routeEntries.length === 0) {
    writeText(outputDir, 'robots.txt', renderRobotsTxt([], undefined));
    removeIfExists(outputDir, 'sitemap.xml');
    removeIfExists(outputDir, 'site.webmanifest');
    return;
  }

  const origin = resolveOrigin(app, requirePublicOrigin);
  if (origin === undefined || origin === '') {
    writeText(outputDir, 'robots.txt', renderRobotsTxt([], undefined));
    removeIfExists(outputDir, 'sitemap.xml');
    removeIfExists(outputDir, 'site.webmanifest');
    return;
  }

  writeText(outputDir, 'sitemap.xml', renderSitemapXml(origin, routeEntries, languages));
  writeText(outputDir, 'site.webmanifest', renderWebManifest(app, urlPaths));
  writeText(outputDir, 'robots.txt', renderRobotsTxt(urlPaths, `${origin}/sitemap.xml`));
}

if (process.argv[1] !== undefined && process.argv[1] !== '' && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help === true) {
      printHelp();
      process.exit(0);
    }
    const contract = await readGeneratedContractView();
    const app = contract.apps?.find(candidate => candidate.id === args.appId);
    if (app === undefined) {
      throw new Error(`Unknown app in UltraModern config: ${args.appId}`);
    }
    await generatePublicSurfaceAssets(app, args.target, args.requirePublicOrigin);
  } catch (error) {
    const message = error !== null && (typeof error === 'object' || typeof error === 'function') && 'message' in error
      ? error.message
      : undefined;
    process.stderr.write(`[public-surface] ${message}\n`);
    process.exitCode = 1;
  }
}
