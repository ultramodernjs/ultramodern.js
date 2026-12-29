import {
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
} from '@modern-js/backend-federation-contracts';
import type { ServerRoute } from '@modern-js/types';
import { upath as path } from '@modern-js/utils';
import {
  readStaticDocuments,
  type StaticDocument,
  staticDocumentPath,
} from '../deploy-output/static-documents';
import {
  SERVER_EXTENSIONS_PLUGIN_NAME,
  ULTRAMODERN_SERVER_EXTENSIONS_PLUGIN_NAME,
} from '../policy-defaults';
import { collectFiles, readJson } from '../release-envelope/framework-files';
import {
  ROUTE_SPEC_FILE,
  WORKER_BUNDLE_DIRECTORY,
  WORKER_ENTRY,
  WORKER_MANIFEST,
} from './constants';
import { createI18nWorkerManifest } from './i18n-worker';
import { readWorkerRendererBuild } from './renderer-identity';
import type { CloudflareAppContext, CloudflareModernConfig } from './types';
import { isRecord } from './utils';

function unsupported(feature: string): never {
  throw new Error(
    `Cloudflare assets-only cannot serve ${feature}. Remove it or use deploy.worker.mode: 'worker'.`,
  );
}

function assertConfiguration(
  context: CloudflareAppContext,
  { bff, deploy, server }: CloudflareModernConfig,
) {
  if (context.apiOnly) unsupported('an API-only application');
  // Both UltraModern presets set bff.requestId on UI-only apps. The client
  // codegen options and the context's default Hono runtime are not API mounts.
  if (
    bff?.runtimeFramework !== undefined ||
    (bff?.prefix ?? '') !== '' ||
    bff?.effect !== undefined ||
    bff?.isCrossProjectServer === true ||
    bff?.enableHandleWeb === true ||
    bff?.crossProject === true ||
    bff?.crossProjectPolicy?.enabled === true
  )
    unsupported('a configured bff API');
  if (server?.ssr !== undefined && server.ssr !== false)
    unsupported('server.ssr');
  if (Object.values(server?.ssrByEntries ?? {}).some(Boolean))
    unsupported('server.ssrByEntries');
  if ((server?.ssrByRouteIds?.length ?? 0) > 0)
    unsupported('server.ssrByRouteIds');
  if (server?.rsc !== undefined && server.rsc !== false)
    unsupported('server.rsc');
  if ((context.resolveServerCompileSourceDirs?.().length ?? 0) > 0)
    unsupported('custom server middleware or cache configuration');
  if (
    Object.values(server?.telemetry?.exporters ?? {}).some(
      exporter => exporter?.enabled,
    )
  )
    unsupported('server.telemetry.exporters');
  if (
    server?.telemetry?.enabled === true &&
    server.telemetry.health?.enabled === true
  )
    unsupported('server.telemetry.health');
  for (const [name, options] of Object.entries(server?.routes ?? {})) {
    if (typeof options === 'object' && !Array.isArray(options)) {
      if (Object.keys(options.resHeaders ?? {}).length > 0)
        unsupported(`server.routes.${name}.resHeaders`);
      if (options.disableSpa === true)
        unsupported(`server.routes.${name}.disableSpa`);
    }
  }
  const worker = deploy?.worker;
  for (const [field, values] of Object.entries({
    artifacts: worker?.artifacts,
    d1Databases: worker?.d1Databases,
    services: worker?.services,
    vpcServices: worker?.vpcServices,
    'federation.contextProfiles': worker?.federation?.contextProfiles,
  })) {
    if (values !== undefined && (!Array.isArray(values) || values.length > 0))
      unsupported(`deploy.worker.${field}`);
  }
}

// These are registered for every React build, including a standalone SSG.
// The SDK resolves its renderer metadata export to an absolute module path.
const policyPlugins = new Set([
  SERVER_EXTENSIONS_PLUGIN_NAME,
  ULTRAMODERN_SERVER_EXTENSIONS_PLUGIN_NAME,
  '@bleedingdev/modern-js-ultramodern-app-tools/server-plugin',
]);
const reactMetadataPlugin =
  /\/(?:modern-js-)?ultramodern-app-tools\/(?:src|dist\/(?:cjs|esm-node))\/renderers\/react\/build-metadata-server\.[cm]?[jt]s$/u;

function assertServerPlugins(
  context: CloudflareAppContext,
  routes: Record<string, unknown>[],
) {
  for (const plugin of context.serverPlugins) {
    const { name } = plugin;
    if (
      policyPlugins.has(name) ||
      reactMetadataPlugin.test(name.replaceAll('\\', '/'))
    )
      continue;
    // Browser federation always registers this bare Node adapter. Request
    // SSR is already excluded and _headers handles public asset CORS.
    // The separate data-fetch-server-plugin still requires a Worker.
    if (
      name === '@module-federation/modern-js-v3/server' &&
      plugin.options === undefined &&
      plugin.includeEntries === undefined
    )
      continue;
    if (
      name !== '@modern-js/plugin-i18n/server' &&
      name !== '@bleedingdev/modern-js-plugin-i18n/server'
    )
      unsupported(`server plugin ${name}`);
    if (
      createI18nWorkerManifest(
        { routes },
        { ...context, serverPlugins: [plugin] },
      ) !== undefined
    )
      unsupported('i18n localePathRedirect');
  }
}

const staticFields = new Set<string>([
  'entryName',
  'entryPath',
  'urlPath',
  'isSSG',
  'isSPA',
  'isSSR',
  'isRSC',
  'isStream',
  'isApi',
  'hydrate',
  'responseHeaders',
] satisfies (keyof ServerRoute)[]);

/** Workers Static Assets looks up decoded paths but redirects to its own
 * encoded spelling. A document URL must already be canonical. */
function canonicalPath(urlPath: string) {
  const decoded = decodeURIComponent(urlPath);
  const encoded = decoded.split('/').map(encodeURIComponent).join('/');
  if (
    !urlPath.startsWith('/') ||
    new URL(urlPath, 'https://assets.invalid').pathname !== encoded
  )
    unsupported(`non-canonical URL ${urlPath}`);
  return decoded;
}

/** Check both spellings against the actual projection. With auto-trailing-
 * slash, a sibling foo.html wins over the directory foo/ on GET /foo.
 * The platform also treats /foo/index and /foo.html as aliases of /foo/. */
export function assertStaticDocumentUrls(
  documents: readonly StaticDocument[],
  publicPaths: Iterable<string>,
): void {
  const files = new Set(publicPaths);
  const seen = new Set<string>();
  for (const document of documents) {
    const url = canonicalPath(document.urlPath);
    const target = staticDocumentPath(document, 'assets-only');
    const key = target.normalize('NFC').toLowerCase();
    if (seen.has(key)) unsupported(`conflicting document URL ${url}`);
    seen.add(key);
    if (!files.has(target)) unsupported(`missing document ${url} → ${target}`);
    if (url === '/') continue;

    const aliases = [`public${url}`, `public${url}.html`];
    if (url.endsWith('/index') || url.endsWith('/index.html')) {
      const parent = path.posix.dirname(url);
      if (parent !== '/') aliases.push(`public${parent}.html`);
    } else if (url.endsWith('.html')) {
      aliases.push(`public${url.slice(0, -5)}/index.html`);
    }
    for (const alias of aliases) {
      if (files.has(alias))
        unsupported(`conflicting document URL ${url} shadowed by ${alias}`);
    }
  }
}

type Route = Record<string, unknown> & {
  entryName?: unknown;
  urlPath: string;
  entryPath: string;
};

function isRoute(value: unknown): value is Route {
  if (!isRecord(value)) return false;
  const { urlPath, entryPath } = value;
  return typeof urlPath === 'string' && typeof entryPath === 'string';
}

function assertStaticFields(route: Route | ServerRoute) {
  for (const [field, value] of Object.entries(route)) {
    // Current, in-memory mounts also have unset bundle and worker properties.
    if (value === undefined) continue;
    if (!staticFields.has(field))
      unsupported(`route ${route.urlPath} field ${field}`);
    if (
      field === 'responseHeaders' &&
      (!isRecord(value) || Object.keys(value).length > 0)
    )
      unsupported(`route ${route.urlPath} responseHeaders`);
  }
}

function assertRoutes(
  routes: Route[],
  files: Set<string>,
  mounts: ServerRoute[] = [],
) {
  const byUrl = new Map<string, Route>();
  for (const route of routes) {
    const { urlPath, entryPath, isSSG } = route;
    assertStaticFields(route);
    if (byUrl.has(urlPath)) unsupported(`conflicting URL ${urlPath}`);
    byUrl.set(urlPath, route);
    if (
      isSSG !== true &&
      (entryPath !== `public${canonicalPath(urlPath)}` || !files.has(entryPath))
    )
      unsupported(`missing or remapped public route ${urlPath} → ${entryPath}`);
  }
  // A fresh --skip-build process has the current mounts, not the previous
  // build's expanded SSG pages. A mount may not disappear or change owners.
  for (const mount of mounts) {
    assertStaticFields(mount);
    const route = byUrl.get(mount.urlPath.replace(/\/+$/u, '') || '/');
    if (
      route === undefined ||
      route.entryName !== mount.entryName ||
      mount.isSPA === false ||
      mount.isApi === true ||
      mount.isSSR === true ||
      mount.isStream === true ||
      mount.isRSC === true ||
      (mount.entryName === undefined && route.entryPath !== mount.entryPath)
    )
      unsupported(`live or missing server route ${mount.urlPath}`);
  }
}

const backendArtifacts = new Set([
  WORKER_ENTRY,
  WORKER_MANIFEST,
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  `public/${BACKEND_FEDERATION_MANIFEST_FILE}`,
  `public/${BACKEND_FEDERATION_REMOTE_ENTRY_FILE}`,
]);

export function assertStaticCapabilities(
  appContext: CloudflareAppContext,
  modernConfig: CloudflareModernConfig,
): Promise<void> {
  const { distDirectory } = appContext;
  return Promise.try(assertConfiguration, appContext, modernConfig)
    .then(() => readStaticDocuments(distDirectory))
    .then(evidence => {
      if (evidence?.complete !== true) {
        throw new Error(
          'Cloudflare assets-only requires complete route.json.ssg evidence without skipped, unresolved or live routes.',
        );
      }
      assertStaticDocumentUrls(
        evidence.documents,
        evidence.documents.map(doc => staticDocumentPath(doc, 'assets-only')),
      );
      return Promise.all([
        readJson(path.join(distDirectory, ROUTE_SPEC_FILE)),
        collectFiles(distDirectory),
      ]);
    })
    .then(([spec, inventory]) => {
      const { routes } = isRecord(spec) ? spec : {};
      if (!Array.isArray(routes) || !routes.every(isRoute))
        unsupported('invalid route.json routes');
      const files = new Set(inventory);
      // bundles/ (including *-server-loaders.js) is a build-time SSG input.
      // Worker bundles, API modules and a built custom server are not.
      for (const file of files) {
        if (
          backendArtifacts.has(file) ||
          file.startsWith(`${WORKER_BUNDLE_DIRECTORY}/`) ||
          /^(?:api\/.+|server\/(?:[^/]+\.server|cache))\.[cm]?js$/u.test(file)
        )
          unsupported(`request-time artifact ${file}`);
      }
      assertRoutes(routes, files, appContext.serverRoutes);
      assertServerPlugins(appContext, routes);
      return readWorkerRendererBuild(distDirectory, routes);
    })
    .then(build => {
      if (build?.renderer.nativeDocuments === true)
        unsupported(`${build.renderer.name} native renderer documents`);
    });
}
