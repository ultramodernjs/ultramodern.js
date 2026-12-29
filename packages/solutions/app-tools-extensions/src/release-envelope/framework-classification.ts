import { isDeepStrictEqual } from 'node:util';
import {
  BACKEND_FEDERATION_MANIFEST_FILE,
  BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  ULTRAMODERN_BUILD_ARTIFACT_FILE,
} from '@modern-js/backend-federation-contracts';
import { upath as path } from '@modern-js/utils';
import {
  LOADABLE_STATS_FILE,
  MODULE_FEDERATION_MANIFEST_FILE,
  RENDERER_BUILD_FILE,
  ROUTE_MANIFEST_FILE,
  ROUTE_SPEC_FILE,
  WORKER_ENTRY,
} from '../cloudflare/constants';
import { NATIVE_RENDERER_WORKER_RESOURCES_FILE } from '../cloudflare/native-renderer';
import { assertStaticDocumentUrls } from '../cloudflare/static-capabilities';
import { isRecord } from '../cloudflare/utils';
import {
  readStaticRouteSpec,
  type StaticDocumentEvidence,
  type StaticRouteSpec,
  staticDocumentPath,
} from '../deploy-output/static-documents';
import { resolveBrowserFederationDemand } from '../module-federation-config/demand';
import { readBrowserExecution } from './browser-output';
import { collectFiles, readJson } from './framework-files';
import { assertDeploymentLayout, assertPrivacy } from './framework-staging';
import type {
  MicroVerticalReleaseIdentity,
  MicroVerticalReleaseSurfaces,
  MicroVerticalReleaseTarget,
  MicroVerticalReleaseUi,
  StaticReleaseMode,
} from './types';

const COMPILED_MODULE = /\.[cm]?js$/u;
const EFFECT_ENTRY = /^worker\/__modern_bff_effect\.[cm]?js$/u;
const EFFECT_SUPPORT =
  /^worker\/__modern_worker_(?:runtime|shared)_*\.[cm]?js$/u;
const CRAWLER_POLICY_PATH = 'public/robots.txt';
export const PUBLIC_BUILD_ARTIFACT_PATH = `public/${ULTRAMODERN_BUILD_ARTIFACT_FILE}`;
export const DECLARED_PUBLIC_ASSET_RUNTIME = 'public-asset';
const isPublicMetadata = (file: string) =>
  ['public/_headers', 'public/sitemap.xml', 'public/site.webmanifest'].includes(
    file,
  ) || /^public\/\.well-known\/[^/]+\.json$/u.test(file);
const isBrowserOutput = (file: string) =>
  /^(?:static|html|public)\//u.test(file) ||
  [
    'index.html',
    MODULE_FEDERATION_MANIFEST_FILE,
    'mf-stats.json',
    'remoteEntry.js',
    ROUTE_MANIFEST_FILE,
    LOADABLE_STATS_FILE,
  ].includes(file);
const sortPaths = (paths: Iterable<string>) =>
  [...new Set(paths)].sort((a, b) => a.localeCompare(b));

export type FrameworkProfile = {
  target: MicroVerticalReleaseTarget;
  mode: StaticReleaseMode;
  shellConsumer: boolean;
  apiOnly: boolean;
  uiOnly: boolean;
  identity: MicroVerticalReleaseIdentity;
  ui?: MicroVerticalReleaseUi;
};

function ssrReferences(
  routes: Record<string, unknown>[],
  modules: string[],
  target: MicroVerticalReleaseTarget,
  evidence: StaticDocumentEvidence | undefined,
  backendProducer: boolean,
) {
  const field = target === 'node' ? 'bundle' : 'worker';
  const references = new Set<string>();
  const fail = (reference: unknown): never => {
    throw new Error(
      `[ultramodern-release-envelope] route manifest references no emitted ${target === 'node' ? 'Node' : 'Cloudflare'} SSR execution module for ${field} ${JSON.stringify(reference)}.`,
    );
  };
  for (const route of routes) {
    if (
      route['isSSG'] === true ||
      route['isApi'] === true ||
      route['isSSR'] === false
    )
      continue;
    const reference = route[field];
    if (
      reference === undefined &&
      route['isSSR'] !== true &&
      route['isRSC'] !== true &&
      route['isStream'] !== true
    )
      continue;
    if (typeof reference !== 'string' || !modules.includes(reference))
      return fail(reference);
    references.add(reference);
  }
  if (references.size === 0) {
    if (
      backendProducer &&
      evidence !== undefined &&
      evidence.documents.length > 0
    )
      throw new Error(
        '[ultramodern-release-envelope] An SSG site with an API/BFF requires a live SSR route. Enable request-time SSR or move the API to a separate unit and declare a UI-only static site.',
      );
    if (evidence !== undefined && evidence.unresolved.length > 0) {
      const paths = evidence.unresolved.map(route => route.urlPath).join(', ');
      throw new Error(
        `[ultramodern-release-envelope] No live SSR renderer for unresolved SSG routes: ${paths}. Supply concrete paths or ssgParams for static pages, or remove request-only routes from the static site.`,
      );
    }
    return fail(undefined);
  }
  return references;
}

type ClassificationOptions = {
  root: string;
  phase: 'build' | 'staged';
  profile: FrameworkProfile;
  declaredPublicAssets?: readonly string[];
  topologyApp?: Record<string, unknown>;
};

/** A single, read-only classifier for dist, Node staging and both Cloudflare
 * layouts. Each required input records its exact deployment destination: the
 * optional build inventory is not a list of files to publish. */
export function classifyFrameworkOutput(options: ClassificationOptions) {
  const {
    root,
    phase,
    profile: { target, mode },
  } = options;
  const node = target === 'node';
  const layout = phase === 'staged' ? mode : 'dist';
  const cloudflareOutput = phase === 'staged' && !node;
  return collectFiles(root).then(files => {
    if (node ? mode !== 'node' : mode !== 'worker' && mode !== 'assets-only')
      throw new Error(
        `[ultramodern-release-envelope] Release mode ${mode} does not match target ${target}.`,
      );
    const rendererFile = cloudflareOutput
      ? `server/${RENDERER_BUILD_FILE}`
      : RENDERER_BUILD_FILE;
    return Promise.all([
      readStaticRouteSpec(root, layout),
      files.includes(rendererFile)
        ? readJson(path.join(root, rendererFile))
        : undefined,
    ]).then(([routeSpec, renderer]) =>
      classifyFiles(options, files, routeSpec, renderer),
    );
  });
}

function classifyFiles(
  {
    root,
    phase,
    profile,
    declaredPublicAssets = [],
    topologyApp,
  }: ClassificationOptions,
  files: string[],
  routeSpec: StaticRouteSpec | undefined,
  renderer: unknown,
) {
  const { mode, target, apiOnly, shellConsumer, uiOnly, identity, ui } =
    profile;
  const node = target === 'node';
  const label = node ? 'Node' : 'Cloudflare';
  const staged = phase === 'staged';
  const layout = staged ? mode : 'dist';
  const cloudflareOutput = staged && !node;
  const backendProducer = !uiOnly && !shellConsumer;
  const paths = new Set(files);
  const runtimes = new Map<string, string>();
  const deployment = node ? 'nodejs-deployment' : 'cloudflare-deployment';
  const declared = new Set(declaredPublicAssets);
  const bindings = new Map<string, string>();
  const bind = (file: string, output: string = file) => {
    if (!paths.has(file))
      throw new Error(
        `[ultramodern-release-envelope] ${staged ? `final ${label} staging` : 'build'} is missing ${file}.`,
      );
    if (declared.has(file))
      throw new Error(
        `[ultramodern-release-envelope] Declared public asset cannot replace protected release input ${file}.`,
      );
    const destination = staged || node ? file : output;
    const previous = bindings.get(destination);
    if (previous !== undefined && previous !== file)
      throw new Error(
        `[ultramodern-release-envelope] Conflicting release inputs for ${destination}: ${previous} and ${file}.`,
      );
    bindings.set(destination, file);
  };
  const privatePath = (file: string) =>
    cloudflareOutput ? `server/${file}` : file;
  const publicPath = (file: string) =>
    cloudflareOutput ? `public/${file}` : file;
  for (const file of declared) {
    if (!file.startsWith('public/') || !paths.has(file))
      throw new Error(
        `[ultramodern-release-envelope] final ${label} staging has no declared public asset file ${JSON.stringify(file)}.`,
      );
  }
  const hasEffectEntry = files.some(file => EFFECT_ENTRY.test(file));
  if (node && (hasEffectEntry || files.some(file => EFFECT_SUPPORT.test(file))))
    throw new Error(
      '[ultramodern-release-envelope] Node target conflicts with a Cloudflare Effect API/BFF worker artifact; resolve the canonical deploy target instead of emitting a Node envelope for Cloudflare output.',
    );
  const nodeApi = files.filter(
    file => file.startsWith('api/') && COMPILED_MODULE.test(file),
  );
  const apiBackend = files.filter(file =>
    node
      ? /^(?:api|shared)\//u.test(file) && COMPILED_MODULE.test(file)
      : hasEffectEntry &&
        (EFFECT_ENTRY.test(file) || EFFECT_SUPPORT.test(file)),
  );
  const backendFederation = {
    manifest: publicPath(BACKEND_FEDERATION_MANIFEST_FILE),
    container: publicPath(BACKEND_FEDERATION_REMOTE_ENTRY_FILE),
  };
  const hasBackendOutput = [
    BACKEND_FEDERATION_MANIFEST_FILE,
    BACKEND_FEDERATION_REMOTE_ENTRY_FILE,
  ].some(file => paths.has(file) || paths.has(`public/${file}`));
  if (shellConsumer && hasBackendOutput)
    throw new Error(
      `[ultramodern-release-envelope] Shell ${label} staging cannot contain a backend federation producer artifact.`,
    );
  if (
    uiOnly &&
    (apiBackend.length > 0 || nodeApi.length > 0 || hasBackendOutput)
  )
    throw new Error(
      staged
        ? `[ultramodern-release-envelope] final UI-only ${label} staging contains an undeclared API/backend or backend federation artifact.`
        : '[ultramodern-release-envelope] UI-only application emitted an undeclared API/backend artifact.',
    );
  if (backendProducer && (node ? nodeApi.length === 0 : !hasEffectEntry))
    throw new Error(
      `[ultramodern-release-envelope] ${staged ? `final ${label} staging` : `${target} MicroVertical`} has no actual ${node ? 'compiled Node Effect API artifact' : 'Effect API/BFF worker artifact'}.`,
    );

  const execution = files.filter(
    file =>
      file.startsWith(node ? 'bundles/' : 'worker/') &&
      COMPILED_MODULE.test(file) &&
      !apiBackend.includes(file),
  );
  const publicFile = (file: string) =>
    file !== CRAWLER_POLICY_PATH &&
    !isPublicMetadata(file) &&
    file !== PUBLIC_BUILD_ARTIFACT_PATH &&
    !declared.has(file) &&
    file !== backendFederation.manifest &&
    file !== backendFederation.container;
  const browserFiles = files.filter(
    file =>
      (cloudflareOutput ? file.startsWith('public/') : isBrowserOutput(file)) &&
      publicFile(file),
  );
  if (apiOnly && (browserFiles.length > 0 || execution.length > 0))
    throw new Error(
      staged
        ? `[ultramodern-release-envelope] final API-only ${label} staging contains an undeclared UI/client or SSR surface.`
        : '[ultramodern-release-envelope] API-only MicroVertical emitted an undeclared UI/client or SSR surface.',
    );

  const evidence = routeSpec?.evidence;
  const documents = evidence?.documents ?? [];
  if (layout === 'assets-only') assertStaticDocumentUrls(documents, paths);
  const staticOnly =
    uiOnly && !shellConsumer && !apiOnly && evidence?.complete === true;
  const routes: Record<string, unknown>[] = [];
  const routeFile = privatePath(ROUTE_SPEC_FILE);
  if (!apiOnly || paths.has(routeFile)) {
    bind(routeFile, `server/${ROUTE_SPEC_FILE}`);
    const spec = routeSpec?.spec;
    if (
      !isRecord(spec) ||
      !Array.isArray(spec['routes']) ||
      !spec['routes'].every(isRecord)
    )
      throw new Error(
        '[ultramodern-release-envelope] Invalid route.json routes.',
      );
    routes.push(...spec['routes']);
    if (
      apiOnly &&
      routes.some(
        route =>
          route['isSSG'] ||
          route['isSSR'] ||
          route['bundle'] ||
          route['worker'],
      )
    )
      throw new Error(
        '[ultramodern-release-envelope] API-only release contains an undeclared UI/client or SSR route.',
      );
  }
  const ssr: string[] = [];
  if (!apiOnly && !staticOnly) {
    const references = ssrReferences(
      routes,
      execution,
      target,
      evidence,
      backendProducer,
    );
    // In a mixed build an unreferenced Node prerender bundle is not a live
    // renderer. Worker support chunks, however, execute alongside the entry.
    for (const file of execution) {
      if (node && documents.length > 0 && !references.has(file)) continue;
      bind(file);
      ssr.push(file);
    }
    if (staged) ssr.push(node ? 'index.js' : WORKER_ENTRY);
  }
  if (mode === 'assets-only' && !staticOnly)
    throw new Error(
      '[ultramodern-release-envelope] Cloudflare assets-only requires complete, topology-backed UI-only static documents.',
    );

  const inputs = apiOnly
    ? Promise.resolve(undefined)
    : readBrowserExecution({ root, files, layout, documents, staticOnly });
  return inputs.then(browser => {
    const producer = browser?.producer ?? false;
    const consumer = browser?.consumer ?? false;
    assertPrivacy(paths, mode, producer);
    if (topologyApp !== undefined && !apiOnly) {
      const demand = resolveBrowserFederationDemand({ app: topologyApp });
      if ((demand.producer && !producer) || (demand.consumer && !consumer))
        throw new Error(
          '[ultramodern-release-envelope] Compiled browser federation manifest does not satisfy the topology producer/consumer demand.',
        );
    }
    const clientExecution = sortPaths(browser?.clientExecutionPaths ?? []);
    if (
      !apiOnly &&
      (!staticOnly ||
        producer ||
        consumer ||
        documents.some(doc => doc.hydrate)) &&
      clientExecution.length === 0
    )
      throw new Error(
        '[ultramodern-release-envelope] UI/client manifest references no compiled execution module.',
      );
    const uiClient = new Set(staticOnly ? [] : browserFiles);
    const documentPaths = documents.map(doc => staticDocumentPath(doc, layout));
    for (const document of documents) {
      const file = staticDocumentPath(document, layout);
      bind(file, staticDocumentPath(document, mode));
      uiClient.add(file);
    }
    for (const file of [
      ...clientExecution,
      ...(browser?.clientAssetPaths ?? []),
    ]) {
      if (!publicFile(file))
        throw new Error(
          `[ultramodern-release-envelope] Protected browser input cannot be replaced by a declared public asset: ${file}.`,
        );
      bind(file, file.startsWith('public/') ? file : `public/${file}`);
      uiClient.add(file);
    }
    // Live Worker templates are private inputs. Only the route's actual
    // template participates, never unrelated prerender scratch output.
    for (const route of routes) {
      const file = route['entryPath'];
      if (
        route['isSSG'] === true ||
        route['entryName'] === undefined ||
        typeof file !== 'string' ||
        !/\.html?$/iu.test(file)
      )
        continue;
      const hasWorker = Boolean(route['worker']);
      const output = hasWorker ? `server/${file}` : `public/${file}`;
      const input = cloudflareOutput ? output : file;
      if (paths.has(input)) {
        bind(input, output);
        if (!cloudflareOutput || !hasWorker) uiClient.add(input);
        else if (paths.has(`public/${file}`))
          throw new Error(
            `[ultramodern-release-envelope] Private Worker template leaked into public/${file}.`,
          );
      }
    }
    for (const file of [
      ROUTE_SPEC_FILE,
      ROUTE_MANIFEST_FILE,
      RENDERER_BUILD_FILE,
      MODULE_FEDERATION_MANIFEST_FILE,
      LOADABLE_STATS_FILE,
      NATIVE_RENDERER_WORKER_RESOURCES_FILE,
    ]) {
      const published = file === MODULE_FEDERATION_MANIFEST_FILE && producer;
      const input = published ? publicPath(file) : privatePath(file);
      if (!paths.has(input)) continue;
      if (
        (file !== LOADABLE_STATS_FILE &&
          file !== NATIVE_RENDERER_WORKER_RESOURCES_FILE) ||
        mode === 'worker' ||
        (node && !staticOnly)
      )
        bind(input, published ? `public/${file}` : `server/${file}`);
      if (published) uiClient.add(input);
      runtimes.set(input, deployment);
    }
    if (paths.has(privatePath(RENDERER_BUILD_FILE))) {
      if (
        ui === undefined ||
        !isRecord(renderer) ||
        renderer['buildId'] !== identity.buildMarker ||
        (renderer['sourceRevision'] !== undefined &&
          renderer['sourceRevision'] !== identity.sourceRevision) ||
        (renderer['entries'] !== undefined &&
          (!isRecord(renderer['entries']) ||
            !isDeepStrictEqual(
              renderer['entries'][ui.rendererIdentity.entryName],
              ui.rendererIdentity,
            )))
      )
        throw new Error(
          '[ultramodern-release-envelope] renderer-build.json differs from the release identity.',
        );
    }
    const buildFile = publicPath(ULTRAMODERN_BUILD_ARTIFACT_FILE);
    bind(buildFile, PUBLIC_BUILD_ARTIFACT_PATH);
    if (node && paths.has(PUBLIC_BUILD_ARTIFACT_PATH))
      bind(PUBLIC_BUILD_ARTIFACT_PATH);
    if (backendProducer) {
      bind(
        backendFederation.manifest,
        `public/${BACKEND_FEDERATION_MANIFEST_FILE}`,
      );
      bind(
        backendFederation.container,
        `public/${BACKEND_FEDERATION_REMOTE_ENTRY_FILE}`,
      );
      runtimes.set(backendFederation.manifest, 'module-federation-manifest');
      runtimes.set(
        backendFederation.container,
        node ? 'nodejs' : 'commonjs-module',
      );
    }
    for (const file of apiBackend) {
      bind(file);
      runtimes.set(file, node ? 'nodejs' : 'workerd-effect');
    }
    for (const file of ssr) runtimes.set(file, node ? 'nodejs' : 'workerd');
    for (const file of uiClient) runtimes.set(file, 'browser');
    for (const file of files) {
      if (
        file === ULTRAMODERN_BUILD_ARTIFACT_FILE ||
        file === PUBLIC_BUILD_ARTIFACT_PATH
      )
        runtimes.set(file, 'release-identity-metadata');
      else if (declared.has(file))
        runtimes.set(file, DECLARED_PUBLIC_ASSET_RUNTIME);
      else if (file === CRAWLER_POLICY_PATH)
        runtimes.set(file, 'crawler-policy');
      else if (isPublicMetadata(file)) runtimes.set(file, 'public-metadata');
      else if (
        (staged || shellConsumer || isBrowserOutput(file)) &&
        !runtimes.has(file)
      )
        runtimes.set(file, deployment);
    }
    const surfaces: MicroVerticalReleaseSurfaces = {
      uiClient: sortPaths(uiClient),
      ssr: sortPaths(ssr),
      apiBackend: sortPaths(apiBackend),
      ...(backendProducer ? { backendFederation } : {}),
      ...(staticOnly
        ? {
            staticDocuments: {
              mode,
              phase,
              documents,
              clientExecution,
              producer,
              consumer,
            },
          }
        : {}),
    };
    const result = {
      surfaces,
      runtimes,
      bindings,
      clientExecution,
      carrierPaths: {
        uiClient: sortPaths([
          ...documentPaths,
          ...surfaces.uiClient.filter(file => COMPILED_MODULE.test(file)),
        ]),
        ssr: surfaces.ssr.filter(
          file => file !== 'index.js' && file !== WORKER_ENTRY,
        ),
        apiBackend: surfaces.apiBackend,
        backendFederation: backendProducer
          ? Object.values(backendFederation)
          : [],
      },
    };
    if (!staged) return result;
    return assertDeploymentLayout({
      root,
      paths,
      mode,
      identity,
      staticOnly,
      producer,
      routes,
    }).then(() => result);
  });
}

export type FrameworkClassification = Awaited<
  ReturnType<typeof classifyFrameworkOutput>
>;
