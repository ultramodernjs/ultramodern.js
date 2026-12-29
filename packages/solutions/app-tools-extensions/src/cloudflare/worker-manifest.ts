import path from 'node:path';
import type {
  BffEffectDataPlatformUserConfig,
  BffEffectOpenApiUserConfig,
} from '@modern-js/server-runtime-extensions/server-config';
import { fs as fse } from '@modern-js/utils';
import { getCloudflareWorkerRouteDataEntryName } from '../cloudflare-output-contract';
import { readRouteSpec } from './artifacts';
import {
  ASSETS_BINDING,
  BFF_EFFECT_WORKER_DISPATCHER_EXPORT,
  BFF_EFFECT_WORKER_ENTRY,
  CLOUDFLARE_RUNTIME_TYPE,
  CLOUDFLARE_WORKER_BUNDLE_FORMAT,
  EFFECT_BFF_CLOUDFLARE_IMPORT_GUIDANCE,
  LOADABLE_STATS_FILE,
  MODULE_FEDERATION_MANIFEST_FILE,
  PUBLIC_ASSETS_DIRECTORY,
  ROUTE_MANIFEST_FILE,
  ROUTE_SPEC_OUTPUT,
  WORKER_BUNDLE_DIRECTORY,
  WORKER_ENTRY,
} from './constants';
import type { DeliveryUnitStamp } from './delivery-unit';
import { createFederationRouteCss } from './federation';
import { createI18nWorkerManifest } from './i18n-worker';
import { readNativeRendererWorkerResources } from './native-renderer';
import { readWorkerRendererBuild } from './renderer-identity';
import { createCloudflareWorkerSecurityPolicy } from './security-policies';
import type { CloudflareAppContext, CloudflareModernConfig } from './types';
import { isRecord, normalizeRelativePath } from './utils';
import {
  createWorkerManifestServiceBindings,
  createWorkerServiceBindings,
  createWorkerVpcServiceBindings,
  getWorkerEffectBffPrefix,
} from './wrangler-config';

const createMissingEffectBffWorkerError = (
  outputDirectory: string,
  worker: string,
) =>
  new Error(
    `Cloudflare Effect API runtime is configured, but the BFF worker bundle is missing: ${path.join(
      outputDirectory,
      worker,
    )}. ${EFFECT_BFF_CLOUDFLARE_IMPORT_GUIDANCE}`,
  );

const createEffectBffWorkerManifest = (
  modernConfig: CloudflareModernConfig,
) => {
  const bff = modernConfig.bff;
  const configuredPolicy = bff?.crossProjectPolicy;
  if (configuredPolicy?.verifyProducerIdentity !== undefined) {
    throw new Error(
      'Cloudflare Effect BFF cannot serialize bff.crossProjectPolicy.verifyProducerIdentity into the worker manifest. Configure a worker-native identity binding before enabling this policy at the edge.',
    );
  }
  const crossProjectPolicy = {
    ...configuredPolicy,
    enabled: configuredPolicy?.enabled ?? Boolean(bff?.isCrossProjectServer),
    requireEnvelope: configuredPolicy?.requireEnvelope ?? true,
    requireOperationContext: configuredPolicy?.requireOperationContext ?? true,
    requireOperationContextDetails:
      configuredPolicy?.requireOperationContextDetails ?? true,
    requireOperationSchemaHash:
      configuredPolicy?.requireOperationSchemaHash ?? true,
    requireOperationVersion: configuredPolicy?.requireOperationVersion ?? true,
    allowUnknownOperations: configuredPolicy?.allowUnknownOperations ?? false,
    expectedOperationContracts: {
      ...(configuredPolicy?.expectedOperationContracts ?? {}),
    },
  };

  const openapi: BffEffectOpenApiUserConfig | undefined = bff?.effect?.openapi;
  const dataPlatform: BffEffectDataPlatformUserConfig | undefined =
    bff?.effect?.dataPlatform;

  return {
    ...(openapi === undefined ? {} : { openapi }),
    ...(dataPlatform === undefined ? {} : { dataPlatform }),
    crossProjectPolicy,
  };
};

const readBuildJson = (
  distDirectory: string,
  filename: string,
): Promise<unknown> => {
  const filePath = path.join(distDirectory, filename);
  return fse
    .pathExists(filePath)
    .then(exists => (exists ? fse.readJson(filePath) : undefined));
};

// Rendering inputs are fixed at deploy time, so the worker carries them instead
// of reading them back through ASSETS on every render. They stay strings: each
// request parses its own copy and never shares a mutable object with another.
const createWorkerResources = async (
  distDirectory: string,
  routeManifest: unknown,
  federationManifest: unknown,
  routes: { entryPath?: unknown; workerExists: boolean }[],
) => {
  const html: Record<string, string> = {};
  for (const { entryPath, workerExists } of routes) {
    if (!workerExists || typeof entryPath !== 'string') continue;
    const htmlPath = path.join(
      distDirectory,
      normalizeRelativePath(entryPath, 'route.entryPath'),
    );
    if (await fse.pathExists(htmlPath)) {
      html[entryPath] = await fse.readFile(htmlPath, 'utf8');
    }
  }
  const loadableStats = await readBuildJson(distDirectory, LOADABLE_STATS_FILE);

  return {
    html,
    ...(routeManifest === undefined
      ? {}
      : { routeManifest: JSON.stringify(routeManifest) }),
    ...(loadableStats === undefined
      ? {}
      : { loadableStats: JSON.stringify(loadableStats) }),
    ...(isRecord(federationManifest) &&
    Array.isArray(federationManifest['remotes'])
      ? { federationRemotes: JSON.stringify(federationManifest['remotes']) }
      : {}),
  };
};

const createModuleFederationWorkerManifest = (
  manifest: unknown,
  routeManifest: unknown,
) => {
  const name =
    isRecord(manifest) && typeof manifest['name'] === 'string'
      ? manifest['name']
      : undefined;
  const manifestExposes =
    isRecord(manifest) && Array.isArray(manifest['exposes'])
      ? manifest['exposes']
      : [];
  const exposes = manifestExposes.filter(isRecord).flatMap(expose => {
    if (typeof expose['path'] !== 'string') {
      return [];
    }
    const assets = isRecord(expose['assets']) ? expose['assets'] : undefined;
    const css = isRecord(assets?.['css']) ? assets['css'] : undefined;
    return [
      {
        path: expose['path'],
        css: [
          ...(Array.isArray(css?.['sync']) ? css['sync'] : []),
          ...(Array.isArray(css?.['async']) ? css['async'] : []),
        ].filter(
          (asset): asset is string =>
            typeof asset === 'string' && asset.endsWith('.css'),
        ),
      },
    ];
  });

  if (name === undefined || name === '' || exposes.length === 0)
    return undefined;

  // A fragment is rendered by this app's own route, so it depends on the
  // route stylesheets too (for example a global Tailwind sheet no exposed
  // component imports). Bundle them so the worker reports them to the
  // composing shell without reading assets at request time.
  const { css: routeCss } = createFederationRouteCss(routeManifest);
  return { name, exposes, routeCss };
};

export const createWorkerManifest = async (
  outputDirectory: string,
  modernConfig: CloudflareModernConfig,
  appContext: CloudflareAppContext,
  deliveryUnitStamp: DeliveryUnitStamp | undefined,
) => {
  const routeSpec = await readRouteSpec(outputDirectory);
  const routes = await Promise.all(
    routeSpec.routes.map(async (route: Record<string, any>) => {
      const isSSG = route['isSSG'] === true;
      const isSSR = !isSSG && Boolean(route['isSSR']);
      const worker =
        !isSSG && typeof route['worker'] === 'string'
          ? route['worker']
          : undefined;
      const routeDataWorker =
        isSSR && typeof route['entryName'] === 'string'
          ? `${WORKER_BUNDLE_DIRECTORY}/${getCloudflareWorkerRouteDataEntryName(
              route['entryName'],
            )}.js`
          : undefined;
      const hasRouteDataWorker =
        routeDataWorker !== undefined
          ? await fse.pathExists(path.join(outputDirectory, routeDataWorker))
          : false;

      return {
        urlPath: route['urlPath'],
        entryName: route['entryName'],
        entryPath: route['entryPath'],
        isSSG,
        isSSR,
        isSPA: route['isSPA'] === true,
        worker,
        workerExists:
          worker !== undefined && worker !== ''
            ? await fse.pathExists(path.join(outputDirectory, worker))
            : false,
        ...(hasRouteDataWorker ? { routeDataWorker } : {}),
        // Native workers apply configured route headers as the Node host does.
        ...(route['responseHeaders'] !== null &&
        typeof route['responseHeaders'] === 'object'
          ? { responseHeaders: route['responseHeaders'] }
          : {}),
      };
    }),
  );
  const rendererBuild = await readWorkerRendererBuild(
    appContext.distDirectory,
    routeSpec.routes,
    deliveryUnitStamp,
  );
  const rendererIdentities = rendererBuild?.identities;
  const nativeRenderer = await readNativeRendererWorkerResources(
    appContext.distDirectory,
    rendererBuild,
  );
  // Native-document renderers serve pages only through their native server
  // handler. Fail deploy before emitting an entry that could only reject.
  for (const route of routes) {
    const renderer =
      typeof route.entryName === 'string' &&
      rendererIdentities !== undefined &&
      Object.hasOwn(rendererIdentities, route.entryName)
        ? rendererIdentities[route.entryName]?.renderer
        : undefined;
    if (
      renderer !== undefined &&
      rendererBuild?.renderer.nativeDocuments === true &&
      (nativeRenderer?.renderer !== renderer || route.workerExists === false)
    )
      throw new Error(
        `Cloudflare worker deploy of the ${renderer} renderer requires its native worker build for entry ${route.entryName}. Set deploy.worker.ssr: true and rebuild with the Cloudflare deploy target.`,
      );
  }

  const isEffectApi =
    Boolean(modernConfig.bff) && modernConfig.bff?.runtimeFramework !== 'hono';
  const effectBffPrefix = getWorkerEffectBffPrefix(modernConfig);
  const effectApiWorkerExists = await fse.pathExists(
    path.join(outputDirectory, BFF_EFFECT_WORKER_ENTRY),
  );
  const typedServiceBindings = createWorkerServiceBindings(
    modernConfig,
    undefined,
  );
  const serviceBindings = createWorkerManifestServiceBindings(
    typedServiceBindings,
    // The wrangler config checks VPC names against every Worker binding; the
    // manifest only needs the framework-owned assets binding reserved.
    createWorkerVpcServiceBindings(
      modernConfig,
      undefined,
      typedServiceBindings,
      new Set([ASSETS_BINDING]),
    ),
  );
  const { distDirectory } = appContext;
  const routeManifest = await readBuildJson(distDirectory, ROUTE_MANIFEST_FILE);
  const federationManifest = await readBuildJson(
    distDirectory,
    MODULE_FEDERATION_MANIFEST_FILE,
  );
  const moduleFederation = createModuleFederationWorkerManifest(
    federationManifest,
    routeManifest,
  );

  if (effectBffPrefix !== undefined && !effectApiWorkerExists) {
    throw createMissingEffectBffWorkerError(
      outputDirectory,
      BFF_EFFECT_WORKER_ENTRY,
    );
  }
  const effectBffManifest = isEffectApi
    ? createEffectBffWorkerManifest(modernConfig)
    : undefined;

  return {
    version: 1,
    runtime: {
      type: CLOUDFLARE_RUNTIME_TYPE,
      entry: WORKER_ENTRY,
      fetchExport: true,
      nodeListen: false,
    },
    assets: {
      binding: ASSETS_BINDING,
      directory: `./${PUBLIC_ASSETS_DIRECTORY}`,
      runWorkerFirst: true,
    },
    routeSpec: {
      file: ROUTE_SPEC_OUTPUT,
      routes,
    },
    workerBundles: {
      directory: WORKER_BUNDLE_DIRECTORY,
      format: CLOUDFLARE_WORKER_BUNDLE_FORMAT,
      importableFromModuleWorker: true,
      requestHandlerExport: 'requestHandler',
    },
    resources: await createWorkerResources(
      distDirectory,
      routeManifest,
      federationManifest,
      routes,
    ),
    security: createCloudflareWorkerSecurityPolicy(modernConfig),
    ...(moduleFederation === undefined ? {} : { moduleFederation }),
    ...(deliveryUnitStamp !== undefined
      ? { deliveryUnit: deliveryUnitStamp }
      : {}),
    ...(rendererBuild !== undefined
      ? { renderer: rendererBuild.renderer, rendererIdentities }
      : {}),
    ...(nativeRenderer !== undefined ? { nativeRenderer } : {}),
    i18n: createI18nWorkerManifest(routeSpec, appContext),
    bff:
      effectBffPrefix !== undefined && effectApiWorkerExists
        ? {
            dispatcherExport: BFF_EFFECT_WORKER_DISPATCHER_EXPORT,
            runtimeFramework: 'effect',
            prefix: effectBffPrefix,
            worker: BFF_EFFECT_WORKER_ENTRY,
            effect: effectBffManifest,
          }
        : undefined,
    ...(serviceBindings === undefined ? {} : { serviceBindings }),
  };
};

type WorkerLoaderInventory = {
  readonly routeSpec: {
    readonly routes: readonly {
      readonly worker?: string | undefined;
      readonly workerExists?: boolean;
      readonly routeDataWorker?: string | undefined;
    }[];
  };
  readonly bff?: { readonly worker?: string } | undefined;
};

export const createWorkerModuleLoaders = (manifest: WorkerLoaderInventory) => {
  const imports = new Map<string, string>();

  for (const route of manifest.routeSpec.routes) {
    for (const worker of [
      route.workerExists === true ? route.worker : undefined,
      route.routeDataWorker,
    ]) {
      if (worker !== undefined && worker !== '') {
        const importPath = `../${worker.replace(/^\/+/u, '')}`;
        imports.set(worker, `() => import(${JSON.stringify(importPath)})`);
      }
    }
  }

  const bffWorker = manifest.bff?.worker;
  if (bffWorker !== undefined && bffWorker !== '') {
    const importPath = `../${bffWorker.replace(/^\/+/u, '')}`;
    imports.set(bffWorker, `() => import(${JSON.stringify(importPath)})`);
  }

  if (imports.size === 0) {
    return '{}';
  }

  const loaders = [...imports.entries()].map(
    ([worker, loader]) => `${JSON.stringify(worker)}: ${loader}`,
  );

  return `{\n${loaders.join(',\n')}\n}`;
};

export const shouldCopyToWorkerBundle = (
  src: string,
  workerBundleDirectory: string,
) => {
  const relativePath = path.relative(workerBundleDirectory, src);

  if (!Boolean(relativePath)) {
    return true;
  }

  const normalizedRelativePath = relativePath.replace(/\\/g, '/');
  const basename = path.basename(normalizedRelativePath);

  if (basename.startsWith('.') || normalizedRelativePath.includes('/.')) {
    return false;
  }

  if (fse.statSync(src).isDirectory()) {
    return true;
  }

  return ['.cjs', '.js', '.mjs'].includes(path.extname(normalizedRelativePath));
};
