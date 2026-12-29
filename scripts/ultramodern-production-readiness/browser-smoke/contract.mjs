import fs from 'node:fs';
import path from 'node:path';
import cliKit from '../../lib/cli-kit.js';
import fsKit from '../../lib/fs-kit.js';

const repoRoot = path.resolve(new URL('../../..', import.meta.url).pathname);
const { parseCliArgs, rejectInlineOptionValues } = cliKit;
const { readJsonFile } = fsKit;
const defaultArtifactDir = '.modern/production-readiness/browser-smoke/local';
const defaultReportPath =
  '.modern/production-readiness/browser-smoke/summary.json';
const topologyRelativePath = 'topology/reference-topology.json';
const overlayRelativePath = 'topology/local-overlays/development.json';

export class BrowserSmokeError extends Error {
  /** @param {string} message */
  constructor(message, details = {}) {
    super(message);
    this.name = 'BrowserSmokeError';
    this.details = details;
  }
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  rejectInlineOptionValues(argv, [
    '--project-dir',
    '--artifact-dir',
    '--out',
    '--mode',
    '--artifact-mode',
    '--platform',
    '--public-url',
    '--shell-runtime',
    '--timeout-ms',
    '--continue-from',
    '--backend-report',
  ]);

  const parsed = parseCliArgs(argv, {
    defaults: {
      artifactDir: defaultArtifactDir,
      mode: 'local',
      artifactMode: undefined,
      out: defaultReportPath,
      publicUrlEntries: [],
      requirePublicUrls: false,
      shellRuntime: 'node',
      timeoutMs: '60000',
    },
    options: {
      'project-dir': {
        key: 'projectDir',
        requiredValue: false,
      },
      'artifact-dir': {
        key: 'artifactDir',
        requiredValue: false,
      },
      out: {
        requiredValue: false,
      },
      mode: {
        requiredValue: false,
      },
      'artifact-mode': {
        key: 'artifactMode',
        requiredValue: false,
      },
      platform: {
        requiredValue: false,
      },
      'public-url': {
        key: 'publicUrlEntries',
        multiple: true,
        requiredValue: false,
      },
      'require-public-urls': {
        key: 'requirePublicUrls',
        type: 'boolean',
      },
      'shell-runtime': {
        key: 'shellRuntime',
        requiredValue: false,
      },
      'timeout-ms': {
        key: 'timeoutMs',
        requiredValue: false,
      },
      'continue-from': {
        key: 'continueFrom',
        requiredValue: true,
      },
      'backend-report': {
        key: 'backendReport',
        requiredValue: true,
      },
    },
  });

  /** @type {Map<string,string>} */
  const publicUrls = new Map();
  for (const entry of parsed['publicUrlEntries']) {
    if (entry === undefined) {
      throw new Error('--public-url must be appId=url');
    }
    const separatorIndex = entry.indexOf('=');
    if (separatorIndex === -1) {
      throw new Error('--public-url must be appId=url');
    }
    publicUrls.set(
      entry.slice(0, separatorIndex),
      entry.slice(separatorIndex + 1),
    );
  }
  const {
    publicUrlEntries,
    timeoutMs: rawTimeout,
    continueFrom,
    backendReport,
    ...resolvedOptions
  } = parsed;
  const timeoutMs =
    rawTimeout === undefined ? Number.NaN : Number.parseInt(rawTimeout, 10);

  if (typeof parsed['projectDir'] !== 'string' || parsed['projectDir'] === '') {
    throw new Error('--project-dir is required');
  }
  if (
    parsed.mode === undefined ||
    !['local', 'public'].includes(parsed['mode'])
  ) {
    throw new Error('--mode must be local or public');
  }
  if (
    parsed['artifactMode'] !== undefined &&
    !['source', 'published'].includes(parsed['artifactMode'])
  ) {
    throw new Error('--artifact-mode must be source or published');
  }
  if (
    parsed['platform'] !== undefined &&
    !['node', 'workerd'].includes(parsed['platform'])
  ) {
    throw new Error('--platform must be node or workerd');
  }
  if (
    (parsed['artifactMode'] === undefined) !==
    (parsed['platform'] === undefined)
  ) {
    throw new Error(
      '--artifact-mode and --platform must be provided together for strict release smoke',
    );
  }
  if (
    parsed.shellRuntime === undefined ||
    !['node', 'workerd'].includes(parsed['shellRuntime'])
  ) {
    throw new Error('--shell-runtime must be node or workerd');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('--timeout-ms must be a positive integer');
  }
  const hasReport = typeof backendReport === 'string' && backendReport !== '';
  const hasContinuation =
    typeof continueFrom === 'string' && continueFrom !== '';
  if (hasReport && !hasContinuation) {
    throw new Error('--backend-report requires --continue-from');
  }
  if (
    hasContinuation &&
    (parsed['mode'] !== 'local' ||
      parsed['artifactMode'] !== 'source' ||
      parsed['platform'] !== 'node' ||
      parsed['shellRuntime'] !== 'node')
  ) {
    throw new Error('--continue-from requires local source/node release smoke');
  }

  if (parsed.artifactDir === undefined || parsed.artifactDir === '') {
    throw new Error('--artifact-dir requires a value');
  }
  if (parsed.out === undefined || parsed.out === '') {
    throw new Error('--out requires a value');
  }
  return {
    ...resolvedOptions,
    mode: parsed.mode,
    shellRuntime: parsed.shellRuntime,
    timeoutMs,
    artifactDir: path.resolve(repoRoot, parsed['artifactDir']),
    out: path.resolve(repoRoot, parsed['out']),
    publicUrls: Object.fromEntries(publicUrls),
    projectDir: path.resolve(parsed['projectDir']),
    ...(hasContinuation ? { continueFrom: path.resolve(continueFrom) } : {}),
    ...(hasReport ? { backendReport: path.resolve(backendReport) } : {}),
  };
}

/**
 * @typedef {{config?:{source?:{siteUrl?:{defaultLocalhostPort?:number,envFallbackOrder?:readonly string[]}}}}} PortApp
 * @typedef {{ssr?:string, effectReadiness?:string, apiReadiness?:string, locale?:string, mfManifest?:string,rpc?:string}} Routes
 * @typedef {{id?:string,method?:string,route:string,body?:unknown,expect?:Record<string,unknown>}} JsonCheck
 * @typedef {{publicUrlEnv?:string,workerName?:string,routes?:Routes,distributedSsrProofRoutes?:string[],jsonSmokeChecks?:JsonCheck[],security?:{enabled?:boolean,contentSecurityPolicy?:{mode?:string}}}} Cloudflare
 * @typedef {{deploy?:{cloudflare?:Cloudflare},i18n?:{namespace?:string}}} RoutedApp
 * @typedef {{id:string,exposes?:unknown,moduleFederation?:{exposes?:unknown,role?:string,verticalRefs?:readonly string[],remotes?:{id:string}[]}}} BrowserApp
 * @typedef {BrowserApp & {kind:string,domain?:string,api?:{prefix:string,stem:string,protocol?:string}}} NamespaceApp
 * @typedef {NamespaceApp & RoutedApp & {surfaceProfile?:string,package:string,version:string,path:string,port:number,portEnv:string,packageSuffix:string,deliveryUnit?:{buildMarker?:string,appId?:string,packageName?:string,version?:string,unitId?:string}}} TopologyApp
 */

/** Only actual exposes require a publicly reachable browser manifest. A
 * container name, a shell consuming remotes, and an API are not producers.
 * @param {BrowserApp} app */
export function isBrowserProducer(app) {
  return [app.exposes, app.moduleFederation?.exposes].some(
    value =>
      value !== null &&
      typeof value === 'object' &&
      Object.keys(value).length > 0,
  );
}

/** @param {BrowserApp} app */
export function isBrowserConsumer(app) {
  return Boolean(
    app.moduleFederation?.verticalRefs?.length ||
      app.moduleFederation?.remotes?.length,
  );
}

/** @param {PortApp} app */
export function appPort(app) {
  return app.config?.source?.siteUrl?.defaultLocalhostPort;
}

/** @param {PortApp} app */
export function appPortEnv(app) {
  return app.config?.source?.siteUrl?.envFallbackOrder?.find(name =>
    String(name).endsWith('_PORT'),
  );
}

/** @param {RoutedApp} app */
export function appPublicUrlEnv(app) {
  return app.deploy?.cloudflare?.publicUrlEnv;
}

/** @param {string|undefined} selector */
export function expectedAppIdFromRootSelector(selector) {
  return selector?.match(/data-app-id="([^"]+)"/u)?.[1];
}

/** @param {RoutedApp} app */
export function routesForApp(app) {
  const cloudflareRoutes = app.deploy?.cloudflare?.routes ?? {};
  const distributedSsrProofRoutes = Array.isArray(
    app.deploy?.cloudflare?.distributedSsrProofRoutes,
  )
    ? app.deploy.cloudflare.distributedSsrProofRoutes
    : [];
  return {
    distributedSsr:
      distributedSsrProofRoutes.at(-1) ?? cloudflareRoutes.ssr ?? '/en',
    effectReadiness:
      cloudflareRoutes.effectReadiness ?? cloudflareRoutes.apiReadiness,
    locale:
      cloudflareRoutes.locale ?? `/locales/en/${app.i18n?.namespace}.json`,
    mfManifest: cloudflareRoutes.mfManifest ?? '/mf-manifest.json',
    ssr: cloudflareRoutes.ssr ?? '/en',
  };
}

/** @param {unknown} value */
export function toKebabCase(value) {
  return String(value)
    .trim()
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .replace(/[^a-zA-Z0-9._-]+/gu, '-')
    .replace(/[._]+/gu, '-')
    .toLowerCase()
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

/** @param {unknown} value */
export function toEnvSegment(value) {
  return toKebabCase(value).replace(/-/gu, '_').toUpperCase();
}

/** @param {unknown} value */
export function normalizeRelativePath(value) {
  return String(value ?? '')
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '');
}

/** @param {NamespaceApp} app */
export function appNamespace(app) {
  return app.kind === 'shell' ? 'shell' : (app.domain ?? app.id);
}

/** @param {NamespaceApp} app @returns {Routes} */
export function createCloudflareRoutes(app) {
  return {
    ssr: '/en',
    ...(isBrowserProducer(app) ? { mfManifest: '/mf-manifest.json' } : {}),
    locale: `/locales/en/${appNamespace(app)}.json`,
    ...(app.api !== undefined
      ? {
          apiReadiness: `${app.api.prefix}/${app.api.stem}/readiness`,
          effectReadiness: `${app.api.prefix}/${app.api.stem}/readiness`,
        }
      : {}),
  };
}

/** @param {{workspace:{packageScope?:string}}} config @param {TopologyApp} app */
function createSmokeContractApp(config, app) {
  if (
    app.surfaceProfile !== undefined &&
    !['api-only', 'ui-only', 'full-stack'].includes(app.surfaceProfile)
  )
    throw new BrowserSmokeError(
      `${app.id} has an invalid declared surface profile.`,
    );
  const packageScope =
    typeof config.workspace?.packageScope === 'string'
      ? config.workspace.packageScope
      : path.basename(process.cwd());
  const deliveryUnit = app.deliveryUnit;
  if (
    deliveryUnit === null ||
    typeof deliveryUnit !== 'object' ||
    Array.isArray(deliveryUnit) ||
    typeof deliveryUnit.buildMarker !== 'string' ||
    deliveryUnit.buildMarker.trim() === ''
  )
    throw new BrowserSmokeError(
      `${app.id} requires a stamped deliveryUnit.buildMarker.`,
    );
  if (
    (Object.hasOwn(deliveryUnit, 'appId') && deliveryUnit.appId !== app.id) ||
    deliveryUnit.packageName !== app.package ||
    deliveryUnit.version !== app.version ||
    deliveryUnit.unitId !== `${packageScope}/${app.domain ?? app.id}`
  )
    throw new BrowserSmokeError(
      `${app.id} stamped delivery-unit identity must match its topology and app manifest.`,
    );

  return {
    id: app.id,
    kind: app.kind,
    ...(app.surfaceProfile === undefined
      ? {}
      : { surfaceProfile: app.surfaceProfile }),
    ...(typeof app.domain === 'string' ? { domain: app.domain } : {}),
    api: app.api,
    package: app.package,
    path: app.path,
    config: {
      source: {
        siteUrl: {
          defaultLocalhostPort: app.port,
          envFallbackOrder: [
            'MODERN_PUBLIC_SITE_URL',
            `ULTRAMODERN_PUBLIC_URL_${toEnvSegment(app.id)}`,
            app.portEnv,
          ],
        },
      },
    },
    deploy: {
      cloudflare: {
        ...(Array.isArray(app.deploy?.cloudflare?.jsonSmokeChecks)
          ? { jsonSmokeChecks: app.deploy.cloudflare.jsonSmokeChecks }
          : {}),
        ...(Array.isArray(app.deploy?.cloudflare?.distributedSsrProofRoutes)
          ? {
              distributedSsrProofRoutes:
                app.deploy.cloudflare.distributedSsrProofRoutes,
            }
          : {}),
        ...app.deploy?.cloudflare,
        workerName:
          app.deploy?.cloudflare?.workerName ??
          `${toKebabCase(packageScope)}-${app.packageSuffix}`.slice(0, 63),
        publicUrlEnv:
          app.deploy?.cloudflare?.publicUrlEnv ??
          `ULTRAMODERN_PUBLIC_URL_${toEnvSegment(app.id)}`,
        routes: app.deploy?.cloudflare?.routes ?? createCloudflareRoutes(app),
      },
    },
    deliveryUnit: { ...deliveryUnit },
    i18n: {
      namespace: appNamespace(app),
    },
    marker: {
      appId: app.id,
      build: deliveryUnit.buildMarker,
    },
    moduleFederation: {
      ...app.moduleFederation,
      ...(app.exposes === undefined ? {} : { exposes: app.exposes }),
    },
    styling: {
      federation: {
        rootSelector: `[data-app-id="${app.id}"]`,
      },
    },
  };
}

/**
 * @template { {apps:readonly unknown[],sourcePath?:string} } T
 * @param {T} contract
 * @param {{sourcePath?:string|undefined}} options
 */
export function normalizeSmokeContract(contract, options = {}) {
  if (Array.isArray(contract?.apps)) {
    return {
      ...contract,
      sourcePath: contract.sourcePath ?? options.sourcePath,
    };
  }
  throw new BrowserSmokeError(
    'Browser smoke requires an explicit app contract.',
  );
}

/** @param {string} projectDir */
export function readSmokeContract(projectDir) {
  const contractPath = path.join(projectDir, topologyRelativePath);
  const topology = readJsonFile(contractPath);
  const overlay = readJsonFile(path.join(projectDir, overlayRelativePath));
  if (
    typeof topology?.shell !== 'object' ||
    topology.shell === null ||
    !Array.isArray(topology.verticals) ||
    (topology.shells !== undefined && !Array.isArray(topology.shells))
  )
    throw new BrowserSmokeError(
      'Reference topology requires shell, verticals and optional shells.',
    );
  const rootManifest = readJsonFile(path.join(projectDir, 'package.json'));
  const records = [
    topology.shell,
    ...topology.verticals,
    ...(topology.shells ?? []),
  ];
  const ids = new Set();
  const paths = new Set();
  const ports = new Set();
  const workspace = fs.realpathSync(projectDir);
  const apps = records.map((entry, index) => {
    const kind =
      index === 0 || index > topology.verticals.length ? 'shell' : 'vertical';
    if (
      entry?.kind !== kind ||
      typeof entry.id !== 'string' ||
      entry.id === '' ||
      ids.has(entry.id)
    )
      throw new BrowserSmokeError(
        'Reference topology app identity or kind is invalid.',
      );
    ids.add(entry.id);
    /** @type {unknown} */
    const appPath = entry.path;
    if (
      typeof appPath !== 'string' ||
      appPath === '' ||
      path.isAbsolute(appPath) ||
      appPath.split(/[\\/]/u).includes('..')
    )
      throw new BrowserSmokeError(
        `${entry.id} requires a safe explicit topology path.`,
      );
    const appRoot = fs.realpathSync(path.join(projectDir, appPath));
    const relative = path.relative(workspace, appRoot);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new BrowserSmokeError(
        `${entry.id} topology path escapes the workspace.`,
      );
    if (paths.has(appRoot))
      throw new BrowserSmokeError(`${entry.id} topology path is duplicated.`);
    paths.add(appRoot);
    const manifest = readJsonFile(path.join(appRoot, 'package.json'));
    if (
      typeof manifest.name !== 'string' ||
      manifest.name === '' ||
      (entry.package !== undefined && entry.package !== manifest.name) ||
      typeof manifest.version !== 'string' ||
      manifest.version === ''
    )
      throw new BrowserSmokeError(
        `${entry.id} package identity must match its app manifest.`,
      );
    const port = overlay?.ports?.[entry.id];
    if (!Number.isInteger(port) || port < 1 || port > 65535 || ports.has(port))
      throw new BrowserSmokeError(
        `${entry.id} requires a unique development overlay port.`,
      );
    ports.add(port);
    const domain = kind === 'vertical' ? (entry.domain ?? entry.id) : undefined;
    const api =
      entry.api?.runtime === 'effect'
        ? {
            protocol: entry.api.protocol ?? 'rest',
            stem:
              entry.api.stem ??
              entry.api.basePath?.split('/').filter(Boolean).at(-1) ??
              domain,
            prefix: entry.api.bff?.prefix,
          }
        : undefined;
    if (
      api !== undefined &&
      (typeof api.prefix !== 'string' ||
        !api.prefix.startsWith('/') ||
        typeof api.stem !== 'string' ||
        api.stem === '')
    )
      throw new BrowserSmokeError(`${entry.id} Effect API route is invalid.`);
    return {
      ...entry,
      kind,
      package: manifest.name,
      version: manifest.version,
      packageSuffix: manifest.name.split('/').at(-1),
      domain,
      port,
      portEnv:
        entry.portEnv ??
        (kind === 'vertical'
          ? `VERTICAL_${toEnvSegment(domain)}_PORT`
          : entry.id === 'shell-super-app'
            ? 'SHELL_SUPER_APP_PORT'
            : `SHELL_${toEnvSegment(entry.id.replace(/^shell-/u, ''))}_PORT`),
      moduleFederation: {
        ...entry.moduleFederation,
        ...(entry.verticalRefs === undefined
          ? {}
          : { verticalRefs: entry.verticalRefs }),
      },
      api,
      deploy: { cloudflare: entry.cloudflare },
    };
  });
  const config = { workspace: { packageScope: rootManifest.name } };
  return {
    contract: {
      sourcePath: contractPath,
      workspace: config.workspace,
      apps: apps.map(app => createSmokeContractApp(config, app)),
    },
    contractPath,
  };
}
