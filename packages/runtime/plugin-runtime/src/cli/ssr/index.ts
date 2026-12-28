// @effect-diagnostics globalConsole:off nodeBuiltinImport:off processEnv:off unnecessaryArrowBlock:off
import type {
  AppTools,
  AppToolsNormalizedConfig,
  CliPlugin,
} from '@modern-js/app-tools';
import type { CLIPluginAPI } from '@modern-js/plugin';
import type { Entrypoint } from '@modern-js/types';
import { isUseSSRBundle, LOADABLE_STATS_FILE } from '@modern-js/utils';
import { getResourceStagesBundleId } from '@modern-js/utils/universal';
import type { RsbuildPlugin, RspackChain } from '@rsbuild/core';
import path from 'path';
import LoadableBundlerPlugin from './loadable-bundler-plugin';
import { resolveSSRMode } from './mode';

/**
 * Check if any entry uses string SSR mode.
 * Returns true if at least one entry uses 'string' SSR mode.
 */
const checkUseStringSSR = (
  config: AppToolsNormalizedConfig,
  appDirectory?: string,
  entrypoints?: Entrypoint[],
): boolean => {
  // If entrypoints are provided, check each entry
  if (entrypoints !== undefined && entrypoints.length > 0) {
    for (const entrypoint of entrypoints) {
      const ssrMode = resolveSSRMode({
        entry: entrypoint.entryName,
        config,
        appDirectory,
        nestedRoutesEntry: entrypoint.nestedRoutesEntry,
      });
      if (ssrMode === 'string') {
        return true;
      }
    }
    return false;
  }

  return true;
};

const isNodeEnvironmentTarget = (target: unknown): boolean =>
  typeof target === 'string' &&
  (target === 'node' || target === 'async-node' || target.startsWith('node'));

const ssrBuilderPlugin = (
  modernAPI: CLIPluginAPI<AppTools>,
  outputModule: boolean,
  exportLoadablePath: string,
): RsbuildPlugin => ({
  name: '@modern-js/builder-plugin-ssr',

  setup(api) {
    api.modifyEnvironmentConfig((config, { name, mergeEnvironmentConfig }) => {
      const isServerEnvironment =
        isNodeEnvironmentTarget(config.output.target) || name === 'workerSSR';
      const userConfig = modernAPI.getNormalizedConfig();
      // Maybe we can enable it for node 18 and above, but we can't ensure it in the compilation.
      const workerSSR = Boolean(userConfig.deploy?.worker?.ssr);
      const rsc = Boolean(userConfig.server?.rsc);
      const ssrEnv = workerSSR || rsc ? 'edge' : 'node';

      const appContext = modernAPI.getAppContext();
      const { appDirectory, entrypoints } = appContext;

      const outputConfig = {
        module: isServerEnvironment && outputModule,
      };

      const useLoadableComponents =
        isUseSSRBundle(userConfig) &&
        checkUseStringSSR(userConfig, appDirectory, entrypoints);

      const useResourceStages = Boolean(userConfig.performance?.resourceStages);

      return mergeEnvironmentConfig(config, {
        source: {
          define: {
            'process.env.MODERN_TARGET': isServerEnvironment
              ? JSON.stringify('node')
              : JSON.stringify('browser'),
            'process.env.MODERN_SSR_ENV': JSON.stringify(ssrEnv),
            'process.env.MODERN_ENABLE_HYDRATION': JSON.stringify(
              isUseSSRBundle(userConfig),
            ),
            'process.env.MODERN_ENABLE_RSC': JSON.stringify(rsc),
            __MODERN_ENABLE_RSC__: JSON.stringify(rsc),
            'process.env.MODERN_RESOURCE_STAGES': JSON.stringify(
              useResourceStages ? 'true' : '',
            ),
            'process.env.MODERN_RESOURCE_STAGES_ID': JSON.stringify(
              getResourceStagesBundleId(
                appContext.packageName !== '' &&
                  appContext.packageName !== undefined
                  ? appContext.packageName
                  : appContext.appDirectory,
              ),
            ),
          },
        },
        output: outputConfig,
        tools: {
          // A loader can preload a route before SSR renders it. If module
          // initialization throws, subsequent imports must rethrow that error
          // instead of returning the partially initialized module's exports.
          ...(isServerEnvironment && isUseSSRBundle(userConfig)
            ? { rspack: { output: { strictModuleErrorHandling: true } } }
            : {}),
          ...(useLoadableComponents
            ? {
                bundlerChain: (chain: RspackChain) => {
                  if (!isServerEnvironment) {
                    chain
                      .plugin('loadable')
                      .use(LoadableBundlerPlugin, [
                        { filename: LOADABLE_STATS_FILE },
                      ]);
                  }
                  // `loadable(stagedImport.<stage>(() => import()))`, with or
                  // without `performance.resourceStages`: loadable needs the
                  // annotation to render it on the server. Before the SWC
                  // loader, so the loadable SWC plugin sees it.
                  chain.module
                    .rule('loadable-staged-import')
                    .test(/\.[cm]?[jt]sx?$/)
                    .exclude.add(/[\\/]node_modules[\\/]/)
                    .end()
                    .enforce('pre')
                    .use('loadable-staged-import')
                    .loader(
                      path.join(
                        __dirname,
                        process.env['MODERN_LIB_FORMAT'] === 'esm'
                          ? 'loadableStagedImport.mjs'
                          : 'loadableStagedImport.js',
                      ),
                    )
                    .options({
                      sources: ['@loadable/component', exportLoadablePath],
                    });
                },
                swc: {
                  jsc: {
                    experimental: {
                      plugins: [
                        [
                          require.resolve('@swc/plugin-loadable-components'),
                          {
                            signatures: [
                              { name: 'default', from: '@loadable/component' },
                              { name: 'lazy', from: '@loadable/component' },
                              {
                                name: 'default',
                                from: exportLoadablePath,
                              },
                              {
                                name: 'lazy',
                                from: exportLoadablePath,
                              },
                            ],
                          },
                        ],
                      ],
                    },
                  },
                },
              }
            : {}),
        },
      });
    });
  },
});

export const ssrPlugin = (): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-ssr',

  required: ['@modern-js/runtime'],

  setup: api => {
    const appContext = api.getAppContext();
    const exportLoadablePath = `@${appContext.metaName}/runtime/loadable`;
    const runtimeUtilsPath = require.resolve('@modern-js/runtime-utils/node');
    const aliasPath = runtimeUtilsPath
      .replace(`${path.sep}cjs${path.sep}`, `${path.sep}esm${path.sep}`)
      .replace(/\.js$/, '.mjs');

    api.config(() => {
      return {
        builderPlugins: [
          ssrBuilderPlugin(
            api,
            appContext.moduleType === 'module',
            exportLoadablePath,
          ),
        ],
        resolve: {
          alias: {
            // ensure that all packages use the same storage in @modern-js/runtime-utils/node
            '@modern-js/runtime-utils/node$': aliasPath,
          },
        },
      };
    });
  },
});

export default ssrPlugin;
