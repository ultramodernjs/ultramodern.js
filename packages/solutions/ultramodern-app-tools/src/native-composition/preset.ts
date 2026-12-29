import fs from 'node:fs';
import path from 'node:path';
import { builderPluginAdapterPrecompress } from '@modern-js/app-tools-extensions/build-config/precompress/plugin';
import { resolveDeployTarget } from '@modern-js/app-tools-extensions/deploy-output/target';
import { resolveUltramodernReleaseIdentity } from '@modern-js/app-tools-extensions/release-identity';
import { findHostingModuleDirectory } from '@modern-js/app-tools-extensions/runtime-package-resolution';
import { mergeConfig } from '@modern-js/plugin/cli';
import { type Renderer, resolveRenderer } from '@modern-js/renderer-core';
import { type RsbuildPlugin, type RspackChain, rspack } from '@rsbuild/core';
import { ultramodernModuleFederationSharedPlugin } from '../renderers/react/module-federation-shared-plugin';
import { applyReactSsgPreset } from './preset-ssg';
import { builderPluginServerMinify } from './server-minify';
import { rendererTypeCheckerOptions } from './type-checker';
import type { AppUserConfig } from './types';

const DEFAULT_OTLP_ENDPOINT = 'http://127.0.0.1:4318/v1/logs';
const DEFAULT_VICTORIA_METRICS_ENDPOINT =
  'http://127.0.0.1:8428/api/v1/import/prometheus';

/** API-only bundles retain their release identity; UI owns a compiler binding. */
const RELEASE_IDENTITY_BANNER = Symbol.for(
  '@modern-js/ultramodern-app-tools/release-identity-banner',
);

export class UltramodernReleaseIdentityBannerPlugin extends rspack.BannerPlugin {
  constructor(options: ConstructorParameters<typeof rspack.BannerPlugin>[0]) {
    super(options);
    Object.defineProperty(this, RELEASE_IDENTITY_BANNER, { value: true });
  }
}

/**
 * Raw release identity banner. String statements extend the chunk's directive
 * prologue, so a following `"use strict"` still applies; `void` expressions
 * would end the prologue and silently turn every chunk sloppy.
 */
export const releaseIdentityBanner = (values: readonly string[]): string =>
  values.map(value => `${JSON.stringify(value)};`).join('');

/**
 * Stamp every emitted script with the delivery unit's release identity.
 *
 * A default-order `modifyRspackConfig` hook, never `tools.rspack`: Rsbuild
 * applies `tools.rspack` after every plugin hook, so a renderer that owns the
 * UI unit's identity could not replace this banner from its `post` hook and
 * UI chunks would carry two different build markers.
 */
export const ultramodernReleaseIdentityBannerPlugin = (
  values: readonly string[],
): RsbuildPlugin => ({
  name: 'ultramodern:release-identity-banner',
  setup(api) {
    api.modifyRspackConfig(config => {
      config.plugins ??= [];
      config.plugins.push(
        new UltramodernReleaseIdentityBannerPlugin({
          banner: releaseIdentityBanner(values),
          raw: true,
          // The default additions stage runs before production minimization,
          // which removes side-effect-free identity expressions from browser
          // and Module Federation assets. Inject after minimization but
          // before Rspack derives asset hashes, so the identity survives in
          // browser assets and a changed identity changes [contenthash].
          stage: rspack.Compilation.PROCESS_ASSETS_STAGE_SUMMARIZE,
          test: /\.(?:c|m)?js$/u,
        }),
      );
    });
  },
});

export function isUltramodernReleaseIdentityBannerPlugin(
  plugin: unknown,
): boolean {
  return (
    typeof plugin === 'object' &&
    plugin !== null &&
    Object.getOwnPropertyDescriptor(plugin, RELEASE_IDENTITY_BANNER)?.value ===
      true
  );
}

export interface PresetUltramodernOptions {
  /** Build environment; defaults to the current process environment. */
  environment?: Readonly<Record<string, string | undefined>>;
  /**
   * Stable producer identity used by BFF cross-project clients.
   * @default "app"
   */
  appId?: string;
  /**
   * Generation-time identity root for a generated delivery unit. When set, the
   * preset derives one build identity from the immutable source revision and
   * injects it into every browser, SSR, API, and backend bundle.
   */
  deliveryUnit?: {
    buildMarker: string;
    unitId: string;
    version: string;
    /** Workspace containing the delivery unit, independent of process cwd. */
    workspaceRoot?: string;
    sourceRevision?: string;
  };
  /**
   * Enable BFF requestId contract by default.
   * @default true
   */
  enableBffRequestId?: boolean;
  /**
   * Enable telemetry contract by default.
   * Exporters are still configured separately by applications.
   * @default true
   */
  enableTelemetry?: boolean;
  /**
   * Enable telemetry exporters.
   *
   * By default each exporter is enabled only when its endpoint is explicitly
   * configured (via the matching option or environment variable), so a bare
   * preset app boots in production without local collectors.
   * Set `true` to force both exporters on with their default localhost
   * endpoints, or `false` to disable exporters entirely.
   * @default undefined (endpoint-driven)
   */
  enableTelemetryExporters?: boolean;
  /**
   * OTLP exporter endpoint. Setting it (or the environment variable)
   * enables the OTLP exporter unless `enableTelemetryExporters` is `false`.
   * The localhost endpoint is used only when exporters are forced on with
   * `enableTelemetryExporters: true` and no endpoint was provided.
   * @default process.env['MODERN_TELEMETRY_OTLP_ENDPOINT']
   */
  otlpEndpoint?: string;
  /**
   * VictoriaMetrics exporter endpoint. Setting it (or the environment
   * variable) enables the VictoriaMetrics exporter unless
   * `enableTelemetryExporters` is `false`.
   * The localhost endpoint is used only when exporters are forced on with
   * `enableTelemetryExporters: true` and no endpoint was provided.
   * @default process.env['MODERN_TELEMETRY_VICTORIA_ENDPOINT']
   */
  victoriaMetricsEndpoint?: string;
  /**
   * Enable fail-loud startup probing for telemetry exporters.
   * Probes only run for exporters that are actually enabled.
   * @default false
   */
  telemetryFailLoudStartup?: boolean;
  /**
   * Enable app-level Module Federation SSR handshake by default.
   * @default true
   */
  enableModuleFederationSSR?: boolean;
}

const resolveReactRouterPackageDir = (appDirectory: string) => {
  const findPackage = (name: string, from: string) => {
    const modules = findHostingModuleDirectory(name, from);
    return modules !== undefined && modules.length > 0
      ? fs.realpathSync(path.join(modules, name))
      : undefined;
  };
  const direct = findPackage('react-router', appDirectory);
  if (direct !== undefined) return direct;
  const dom = findPackage('react-router-dom', appDirectory);
  return dom !== undefined ? findPackage('react-router', dom) : undefined;
};

// Dependency-driven opt-in surface for apps that explicitly install
// react-router/react-router-dom. Default TanStack workspaces install neither,
// so resolveReactRouterPackageDir returns undefined and this must no-op.
// Do not remove as dead code: it is the supported escape hatch for apps that
// bring their own react-router dependency.
const setReactRouterBridgeSafeAliases = (
  chain: RspackChain,
  { isProd }: { isProd: boolean },
) => {
  const chainContext = chain.get('context');
  const appDirectory =
    typeof chainContext === 'string' && chainContext.length > 0
      ? chainContext
      : process.cwd();
  const reactRouterPackageDir = resolveReactRouterPackageDir(appDirectory);
  if (reactRouterPackageDir === undefined) {
    return;
  }

  // Keep the bridge and application on the same installed ESM entry. The
  // package owns its export conditions and filenames (v8 uses .js, not .mjs).
  for (const mode of ['production', 'development']) {
    const resolver = new rspack.experiments.resolver.ResolverFactory({
      conditionNames: [mode, 'import'],
      symlinks: true,
    });
    const entry = resolver.sync(reactRouterPackageDir, 'react-router').path;
    if (entry === undefined || entry === '') {
      throw new Error(
        `Cannot resolve the ${mode} react-router export in ${reactRouterPackageDir}.`,
      );
    }
    if (mode === (isProd ? 'production' : 'development')) {
      chain.resolve.alias.set('react-router$', entry);
    }
    chain.resolve.alias.set(`react-router/dist/${mode}/index.js`, entry);
  }
};

/**
 * Materialize a fresh UltraModern preset config.
 *
 * This is the advanced inspection API. Use `presetUltramodern` when composing
 * an application config so nested records, arrays, and hooks keep the normal
 * Modern.js merge behavior.
 */
const createRendererPreset = (
  options: PresetUltramodernOptions = {},
  renderer: Renderer = 'react',
  configTarget?: string,
): AppUserConfig => {
  const {
    environment = process.env,
    appId = 'app',
    deliveryUnit,
    enableBffRequestId = true,
    enableTelemetry = true,
    enableTelemetryExporters,
    otlpEndpoint = environment['MODERN_TELEMETRY_OTLP_ENDPOINT'],
    victoriaMetricsEndpoint = environment['MODERN_TELEMETRY_VICTORIA_ENDPOINT'],
    telemetryFailLoudStartup = false,
    enableModuleFederationSSR = renderer === 'react',
  } = options;

  if (renderer !== 'react' && enableModuleFederationSSR) {
    throw new Error(
      `unsupported-renderer-capability: renderer ${renderer} does not support Module Federation SSR`,
    );
  }

  const server: NonNullable<AppUserConfig['server']> = {};
  const bundledReleaseIdentity =
    deliveryUnit !== undefined
      ? {
          ...resolveUltramodernReleaseIdentity({
            generationBuildMarker: deliveryUnit.buildMarker,
            unitId: deliveryUnit.unitId,
            ...(deliveryUnit.workspaceRoot !== undefined
              ? { workspaceRoot: deliveryUnit.workspaceRoot }
              : {}),
            ...(deliveryUnit.sourceRevision !== undefined
              ? { sourceRevision: deliveryUnit.sourceRevision }
              : {}),
            environment,
          }),
          releaseVersion: deliveryUnit.version,
        }
      : undefined;

  if (enableTelemetry) {
    server.telemetry = {
      enabled: true,
      failLoudStartup: telemetryFailLoudStartup,
    };

    if (enableTelemetryExporters !== false) {
      const exporters: NonNullable<
        NonNullable<typeof server.telemetry>['exporters']
      > = {};

      if (
        enableTelemetryExporters === true ||
        (otlpEndpoint ?? '').length > 0
      ) {
        exporters.otlp = {
          enabled: true,
          endpoint: otlpEndpoint || DEFAULT_OTLP_ENDPOINT,
        };
      }

      if (
        enableTelemetryExporters === true ||
        (victoriaMetricsEndpoint ?? '').length > 0
      ) {
        exporters.victoriaMetrics = {
          enabled: true,
          endpoint:
            victoriaMetricsEndpoint || DEFAULT_VICTORIA_METRICS_ENDPOINT,
        };
      }

      if (Object.keys(exporters).length > 0) {
        server.telemetry.exporters = exporters;
      }
    }
  }

  if (enableModuleFederationSSR) {
    server.ssr = {
      mode: 'stream',
      moduleFederationAppSSR: true,
    };
  }

  const presetConfig: AppUserConfig = {
    output: {
      // The Node server serves the `.br`/`.gz` copies. Cloudflare Static Assets
      // never reads them: it compresses the original file at the edge.
      precompress:
        resolveDeployTarget({
          ...(configTarget !== undefined ? { configTarget } : {}),
          env: environment['MODERNJS_DEPLOY'] ?? '',
        }).target !== 'cloudflare',
      // Without a retry, one dropped script request leaves the page without
      // interactivity until the bundler gives up on that chunk after 120 s.
      assetsRetry: {},
    },
    // React's Module Federation shares its JSX runtimes and framework
    // contexts; native renderers own their federation shares.
    ...(renderer === 'react'
      ? { plugins: [ultramodernModuleFederationSharedPlugin()] }
      : {}),
    ...(bundledReleaseIdentity !== undefined
      ? {
          builderPlugins: [
            ultramodernReleaseIdentityBannerPlugin([
              bundledReleaseIdentity.buildMarker,
              bundledReleaseIdentity.sourceRevision,
              bundledReleaseIdentity.releaseVersion,
            ]),
          ],
        }
      : {}),
    server,
    source: {
      // Client code only: the builder applies React Compiler to `web`
      // environments and never to node/workerSSR/BFF graphs.
      ...(renderer === 'react' ? { reactCompiler: true } : {}),
      ...(bundledReleaseIdentity !== undefined
        ? {
            globalVars: {
              ULTRAMODERN_BUILD_MARKER: bundledReleaseIdentity.buildMarker,
              ULTRAMODERN_RELEASE_VERSION:
                bundledReleaseIdentity.releaseVersion,
              ULTRAMODERN_SOURCE_REVISION:
                bundledReleaseIdentity.sourceRevision,
            },
          }
        : {}),
    },
    tools: {
      tsChecker: rendererTypeCheckerOptions(renderer),
      bundlerChain: (chain, utils) => {
        if (renderer === 'react') setReactRouterBridgeSafeAliases(chain, utils);
      },
      // Keep generated Tailwind apps on Rsbuild's native CSS pipeline.
      lightningcssLoader: true,
    },
  };

  if (enableBffRequestId) {
    presetConfig.bff = {
      requestId: appId,
    };
  }

  return presetConfig;
};

export const createPresetUltramodernConfig = (
  options: PresetUltramodernOptions = {},
): AppUserConfig => createRendererPreset(options);

/**
 * Compose an application config over the UltraModern preset.
 *
 * The application config is merged after the preset. Nested records are
 * preserved, scalar values and `false` override preset values, and omitted or
 * `undefined` values keep the preset value. Arrays and hooks compose in
 * preset-first order. An empty record does not reset nested preset defaults;
 * use the typed `PresetUltramodernOptions` opt-outs instead.
 */
export const presetUltramodern = (
  config: AppUserConfig,
  options: PresetUltramodernOptions = {},
): AppUserConfig => composePreset(config, options);

export const composePreset = (
  config: AppUserConfig,
  options: PresetUltramodernOptions,
  workspace?: { workerSSR: boolean; ssgAssetPrefix: string },
): AppUserConfig => {
  const renderer = resolveRenderer(config.renderer);
  const merged = mergeConfig<AppUserConfig, AppUserConfig>([
    createRendererPreset(options, renderer, config.deploy?.target),
    config,
  ]);
  if (renderer === 'react') {
    const environment = options.environment ?? process.env;
    applyReactSsgPreset(merged, {
      requestSSR:
        options.enableModuleFederationSSR === undefined &&
        config.server?.ssr === undefined,
      workerSSR: workspace?.workerSSR ?? false,
      assetPrefix:
        workspace?.ssgAssetPrefix ??
        config.output?.assetPrefix ??
        (environment['MODERN_ASSET_PREFIX']?.trim() ||
          environment['ULTRAMODERN_ASSET_PREFIX']?.trim() ||
          '/'),
    });
  }
  merged.builderPlugins = [
    builderPluginAdapterPrecompress(merged.output?.precompress),
    builderPluginServerMinify(merged.output?.minify),
    ...(merged.builderPlugins ?? []),
  ];
  return merged;
};
