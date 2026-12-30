import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const defaultReportPath =
  '.codex/reports/performance-readiness/ultramodern-performance-readiness.json';
const configPath = 'scripts/ultramodern-performance-readiness.config.mjs';
const topologyPath = 'topology/reference-topology.json';
const optOutEnv = 'ULTRAMODERN_PERFORMANCE_READINESS_DIAGNOSTICS';
const signalIds = [
  'bfcache',
  'core-web-vitals-rum',
  'duplicate-prefetch-warmup',
  'cache-policy-sanity',
  'save-data-behavior',
  'cloudflare-ssr-cache-hints',
];

/**
 * @typedef {{
 *   id: string, path: string, renderer?: string, surfaceProfile?: string,
 *   api?: {protocol: string},
 *   routes?: {localisedUrls?: Record<string, Record<string, unknown>>},
 *   moduleFederation?: {exposes?: string[], remotes?: {id: string, manifestUrl: string}[]},
 *   cloudflare?: {
 *     routes?: {rpc?: string, apiReadiness?: string, ssr?: string, mfManifest?: string},
 *     qualityGates?: {assets?: {cacheControlRequiredForCss?: boolean}},
 *     compatibilityFlags?: string[]
 *   }
 * }} TopologyApp
 * @typedef {ReturnType<typeof readGeneratedContractView>} Contract
 */

/** @param {string} relativePath */
const readText = relativePath =>
  fs.readFileSync(path.join(root, relativePath), 'utf-8');
/** @param {string} relativePath */
const exists = relativePath => fs.existsSync(path.join(root, relativePath));
/** @param {boolean} condition @param {string} message */
const assert = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};

/** @param {{enabled?: unknown, failOn?: unknown, reportPath?: unknown}} value */
const normalizeConfig = value => ({
  enabled: value?.enabled !== false,
  failOn: value?.failOn === 'never' ? 'never' : 'framework-invariant',
  reportPath:
    typeof value?.reportPath === 'string' && value.reportPath.length > 0
      ? value.reportPath
      : defaultReportPath,
});

const loadConfig = async () => {
  if (!exists(configPath)) {
    return normalizeConfig({});
  }

  const moduleUrl = pathToFileURL(path.join(root, configPath)).href;
  const module = await import(moduleUrl);
  return normalizeConfig(module.default ?? {});
};

/** @param {string} reportPath @param {object} report */
const writeReport = (reportPath, report) => {
  const absoluteReportPath = path.join(root, reportPath);
  fs.mkdirSync(path.dirname(absoluteReportPath), { recursive: true });
  fs.writeFileSync(absoluteReportPath, `${JSON.stringify(report, null, 2)}\n`);
};

/**
 * @param {string} id
 * @param {'configuration-valid' | 'configuration-invalid'} status
 * @param {string[]} evidence
 */
const createSignal = (id, status, evidence) => ({
  id,
  evidenceKind: 'static-source-and-configuration',
  severity: 'configuration',
  status,
  evidence,
});

/** @param {string[]} values */
const unique = values => new Set(values).size === values.length;

const createPerformanceReadinessContract = () => ({
  schemaVersion: 1,
  default: 'enabled',
  mode: 'configuration-validation',
  scope: 'ultramodern-generated-static-configuration',
  report: {
    script: 'scripts/ultramodern-performance-readiness.mts',
    config: 'scripts/ultramodern-performance-readiness.config.mjs',
    defaultPath: defaultReportPath,
    deterministic: true,
  },
  signals: signalIds.map(id => ({ id })),
});

const readGeneratedContractView = () => {
  /** @type {{schemaVersion: number, shell: TopologyApp, verticals: TopologyApp[], shells?: TopologyApp[]}} */
  const topology = JSON.parse(readText(topologyPath));
  assert(topology.schemaVersion === 1 && Boolean(topology.shell) && Array.isArray(topology.verticals), 'Invalid topology/reference-topology.json');
  const apps = [topology.shell, ...topology.verticals, ...(topology.shells ?? [])];
  return {
    sourcePath: topologyPath,
    performanceReadiness: createPerformanceReadinessContract(),
    apps: apps.map(app => {
      assert(typeof app.path === 'string' && app.path.length > 0, `${app.id} topology path is missing`);
      return {
        id: app.id,
        path: app.path,
        api: app.api,
        renderer: app.renderer,
        surfaceProfile: app.surfaceProfile,
        deploy: { cloudflare: app.cloudflare },
        moduleFederation: {
          exposes: app.moduleFederation?.exposes ?? [],
          remotes: app.moduleFederation?.remotes ?? [],
        },
        routes: {
          localisedUrls: app.routes?.localisedUrls ?? {},
          publicSurface: { artifactLifecycle: 'build-and-deploy-output' },
        },
      };
    }),
  };
};

/** @param {Contract['apps'][number]} app */
const appGeneratedFiles = app => [
  `${app.path}/modern.config.ts`,
  `${app.path}/module-federation.config.ts`,
  `${app.path}/src/modern.runtime.ts`,
  `${app.path}/src/routes/ultramodern-route-metadata.ts`,
  `${app.path}/src/routes/ultramodern-route-head.tsx`,
].filter(exists);

/** @param {ReturnType<typeof createSignal>} signal @param {string} failOn */
const assertConfigurationValid = (signal, failOn) => {
  if (failOn === 'framework-invariant') {
    assert(
      signal.status === 'configuration-valid',
      `${signal.id} static configuration invariant failed`,
    );
  }
};

/** @param {Contract['apps'][number]} app @param {Contract} contract @param {string} failOn */
const evaluateApp = (app, contract, failOn) => {
  const files = appGeneratedFiles(app);
  const generatedSource = files.map(readText).join('\n');
  const localisedUrls = Object.values(app.routes?.localisedUrls ?? {}).flatMap(
    value =>
      value !== null && typeof value === 'object'
        ? Object.values(value).filter(entry => typeof entry === 'string')
        : [],
  );
  const remotes = app.moduleFederation?.remotes ?? [];
  const apiOnly = app.surfaceProfile === 'api-only';
  // Headless units (renderer `none`) render no UI, so they have no router.
  const rendersUi = !apiOnly && app.renderer !== 'none';
  // A shell that only consumes remotes publishes no browser manifest.
  const exposesModules = app.moduleFederation.exposes.length > 0;
  const cloudflareRoutes = app.deploy?.cloudflare?.routes;
  const apiRouteKey = app.api?.protocol === 'rpc' ? 'rpc' : 'apiReadiness';
  const otherApiRouteKey = apiRouteKey === 'rpc' ? 'apiReadiness' : 'rpc';
  const cloudflareRoutesValid = apiOnly
    ? Boolean(app.api) &&
      typeof cloudflareRoutes?.[apiRouteKey] === 'string' &&
      cloudflareRoutes[apiRouteKey].startsWith('/') &&
      cloudflareRoutes?.[otherApiRouteKey] === undefined &&
      cloudflareRoutes?.ssr === undefined &&
      cloudflareRoutes?.mfManifest === undefined
    : Boolean(cloudflareRoutes?.ssr) &&
      (!exposesModules || Boolean(cloudflareRoutes?.mfManifest));
  const signals = [
    createSignal(
      'bfcache',
      /\b(?:beforeunload|unload)\b/u.test(generatedSource)
        ? 'configuration-invalid'
        : 'configuration-valid',
      [
        `scanned:${files.length}`,
        'generated-files-do-not-install-unload-handlers',
      ],
    ),
    createSignal(
      'core-web-vitals-rum',
      contract.performanceReadiness?.scope ===
        'ultramodern-generated-static-configuration'
        ? 'configuration-valid'
        : 'configuration-invalid',
      [
        'performance-signal-contract-declared',
        'runtime-rum-measurement-not-performed',
      ],
    ),
    createSignal(
      'duplicate-prefetch-warmup',
      unique(localisedUrls) &&
        unique(remotes.map(remote => remote.id)) &&
        unique(remotes.map(remote => remote.manifestUrl))
        ? 'configuration-valid'
        : 'configuration-invalid',
      [
        `localised-url-count:${localisedUrls.length}`,
        `remote-count:${remotes.length}`,
      ],
    ),
    createSignal(
      'cache-policy-sanity',
      app.deploy?.cloudflare?.qualityGates?.assets
        ?.cacheControlRequiredForCss === true &&
        app.routes?.publicSurface?.artifactLifecycle ===
          'build-and-deploy-output'
        ? 'configuration-valid'
        : 'configuration-invalid',
      [
        'css-cache-control-required',
        'public-surface-generated-as-build-output',
      ],
    ),
    createSignal(
      'save-data-behavior',
      (!rendersUi || /\btanstackRouterPlugin\b/u.test(generatedSource)) &&
        contract.performanceReadiness?.signals?.some(
          signal => signal.id === 'save-data-behavior',
        )
        ? 'configuration-valid'
        : 'configuration-invalid',
      [
        rendersUi ? 'tanstack-router-plugin-declared' : 'ui-router-absent',
        'runtime-save-data-behavior-not-measured',
      ],
    ),
    createSignal(
      'cloudflare-ssr-cache-hints',
      cloudflareRoutesValid &&
        app.deploy?.cloudflare?.compatibilityFlags?.includes('nodejs_compat') === true
        ? 'configuration-valid'
        : 'configuration-invalid',
      [
        ...(apiOnly
          ? [
              apiRouteKey === 'rpc'
                ? 'rpc-route-present'
                : 'api-readiness-route-present',
              'ui-routes-absent',
            ]
          : [
              'ssr-route-present',
              ...(exposesModules ? ['mf-manifest-route-present'] : []),
            ]),
        'nodejs-compat',
      ],
    ),
  ];

  for (const signal of signals) {
    assertConfigurationValid(signal, failOn);
  }

  return {
    id: app.id,
    path: app.path,
    signals,
  };
};

const main = async () => {
  const config = await loadConfig();
  const envDisabled = process.env[optOutEnv] === 'false';
  const reportPath = config.reportPath;
  const disabled = envDisabled || config.enabled === false;

  if (disabled) {
    writeReport(reportPath, {
      schemaVersion: 2,
      profile: 'ultramodern-performance-configuration-validation-v2',
      result: 'disabled',
      defaultOn: true,
      optOut: envDisabled ? `${optOutEnv}=false` : `${configPath}#enabled=false`,
      runtimeMeasurement: {
        performed: false,
        reason: 'static-source-and-configuration-validation-only',
      },
      signals: signalIds,
      apps: [],
    });
    console.log('UltraModern performance configuration validation disabled');
    return;
  }

  const contract = readGeneratedContractView();
  assert(
    contract.performanceReadiness?.default === 'enabled',
    'Generated contract must keep performance configuration validation default-on',
  );
  assert(
    contract.performanceReadiness?.report?.script ===
      'scripts/ultramodern-performance-readiness.mts',
    'Generated contract must point at the performance configuration validation script',
  );
  const contractSignalIds =
    contract.performanceReadiness?.signals?.map(signal => signal.id) ?? [];
  assert(
    JSON.stringify(contractSignalIds) === JSON.stringify(signalIds),
    'Generated contract signals changed without updating the configuration report shape',
  );

  const apps = [...(contract.apps ?? [])].sort((left, right) =>
    String(left.id).localeCompare(String(right.id)),
  );
  assert(
    apps.length > 0,
    'Performance configuration validation requires at least one generated app',
  );
  assert(unique(apps.map(app => app.id)), 'Generated app ids must be unique');

  const appReports = apps.map(app => evaluateApp(app, contract, config.failOn));
  const configurationValid = appReports.every(app =>
    app.signals.every(signal => signal.status === 'configuration-valid'),
  );
  writeReport(reportPath, {
    schemaVersion: 2,
    profile: 'ultramodern-performance-configuration-validation-v2',
    result: configurationValid
      ? 'configuration-valid'
      : 'configuration-invalid',
    defaultOn: true,
    optOut: {
      env: `${optOutEnv}=false`,
      config: `${configPath}#enabled=false`,
    },
    failOn: config.failOn,
    runtimeMeasurement: {
      performed: false,
      reason: 'static-source-and-configuration-validation-only',
    },
    signals: signalIds,
    apps: appReports,
  });
  console.log('UltraModern performance configuration validation reported');
};

await main();
