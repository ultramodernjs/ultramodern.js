import {
  logger,
  mergeRsbuildConfig,
  type ResolveConfig,
  type RsbuildConfig,
  type RsbuildPlugin,
} from '@rsbuild/core';
import { pluginCssMinimizer } from '@rsbuild/plugin-css-minimizer';
import { pluginLess } from '@rsbuild/plugin-less';
import { pluginSass } from '@rsbuild/plugin-sass';
import { pluginDevtool } from '../plugins/devtools';
import { pluginEmitRouteFile } from '../plugins/emitRouteFile';
import { pluginEnvironmentDefaults } from '../plugins/environmentDefaults';
import { pluginGlobalVars } from '../plugins/globalVars';
import { pluginHtmlMinifierTerser } from '../plugins/htmlMinify';
import { pluginRuntimeChunk } from '../plugins/runtimeChunk';
import type { BuilderConfig, CreateBuilderCommonOptions } from '../types';
import { transformToRsbuildServerOptions } from './devServer';
import {
  normalizeLessOptions,
  normalizeSassOptions,
  resolveSvgrOptions,
} from './pluginOptions';
import { withTsgoDefaults } from './tsgo';
import { NODE_MODULES_REGEX, SERVICE_WORKER_ENVIRONMENT_NAME } from './utils';

const CSS_MODULES_REGEX = /\.modules?\.\w+$/i;
const GLOBAL_CSS_REGEX = /\.global\.\w+$/;
const DEFAULT_CSS_MINIFIER_OPTIONS = {
  minimizerOptions: {
    preset: [
      'default',
      {
        calc: false,
        mergeLonghand: false,
      },
    ],
  },
};

/** Determine if a file path is a CSS module when disableCssModuleExtension is enabled. */
export const isLooseCssModules = (path: string) => {
  if (NODE_MODULES_REGEX.test(path)) {
    return CSS_MODULES_REGEX.test(path);
  }
  return !GLOBAL_CSS_REGEX.test(path);
};

function removeUndefinedKey(obj: { [key: string]: any }) {
  Object.keys(obj).forEach(key => {
    if (obj[key] === undefined) {
      delete obj[key];
    }
  });

  return obj;
}

export async function parseCommonConfig(
  builderConfig: BuilderConfig,
  options?: CreateBuilderCommonOptions,
): Promise<{
  rsbuildConfig: RsbuildConfig;
  rsbuildPlugins: RsbuildPlugin[];
}> {
  const frameworkConfigPath = options?.frameworkConfigPath;

  const {
    plugins: [...plugins] = [],
    css,
    splitChunks,
    performance: { ...performanceConfig } = {},
    output: {
      module = false,
      enableCssModuleTSDeclaration,
      disableCssModuleExtension,
      disableTsChecker,
      disableSvgr,
      svgDefaultExport,
      assetsRetry,
      enableAssetManifest,
      sourceMap,
      convertToRem,
      polyfill,
      dataUriLimit = 10000,
      distPath = {},
      ...outputConfig
    } = {},
    html: { outputStructure, appIcon, ...htmlOptions } = {},
    source: {
      alias,
      globalVars,
      transformImport,
      reactCompiler,
      ...sourceConfig
    } = {},
    dev = {},
    server = {},
    security: { checkSyntax, sri, ...securityConfig } = {},
    tools: {
      devServer,
      tsChecker,
      minifyCss,
      less,
      sass,
      svgr,
      htmlPlugin,
      autoprefixer,
      ...toolsConfig
    } = {},
    environments = {},
    resolve = {},
  } = builderConfig;

  const { favicon, ...htmlConfig } = htmlOptions;
  let combinedAlias;
  if (Boolean(alias) || Boolean(resolve.alias)) {
    combinedAlias = ([] as unknown[])
      .concat(alias ?? [])
      .concat(resolve.alias ?? []) as ResolveConfig['alias'];
  }

  const rsbuildConfig: RsbuildConfig = {
    plugins,
    ...(css === undefined ? {} : { css }),
    ...(splitChunks === undefined ? {} : { splitChunks }),
    output: {
      polyfill: polyfill === 'ua' ? 'off' : (polyfill ?? 'entry'),
      dataUriLimit,
      sourceMap: sourceMap ?? {},
      module,
      ...outputConfig,
    },
    resolve: {
      ...resolve,
      ...(combinedAlias === undefined ? {} : { alias: combinedAlias }),
    },
    source: sourceConfig,
    performance: performanceConfig,
    html: htmlConfig,
    tools: toolsConfig,
    security: securityConfig,
    environments,
  };

  // In a merged config chain, a bare `true` would replace the HTML options
  // from earlier plugins instead of keeping them for the next callback.
  const normalizeHtmlPluginOption = <T>(option: T) =>
    option === true ? {} : option;
  if (htmlPlugin !== undefined) {
    rsbuildConfig.tools!.htmlPlugin = Array.isArray(htmlPlugin)
      ? htmlPlugin.map(normalizeHtmlPluginOption)
      : normalizeHtmlPluginOption(htmlPlugin);
  }

  rsbuildConfig.tools!.lightningcssLoader ??= false;

  const { html = {}, output = {}, source = {} } = rsbuildConfig;

  if (transformImport !== undefined) {
    source.transformImport =
      transformImport === false ? () => [] : transformImport;
  }

  if (!Boolean(source.decorators)) {
    source.decorators = {
      version: 'legacy',
    };
  }

  output.charset ??= 'ascii';

  /**
   * The default value in Rsbuild of `sourceMap.css` is `false` in development mode
   * In Modern.js, we need to set it to `true` if user not set it
   */
  if (typeof output.sourceMap !== 'boolean') {
    output.sourceMap ||= {};
    output.sourceMap.css ??= process.env['NODE_ENV'] !== 'production';
  }

  const { server: _server, worker, ...rsbuildDistPath } = distPath;

  output.distPath = rsbuildDistPath;
  output.distPath.html ??= 'html';

  const extraConfig: RsbuildConfig = {};
  extraConfig.html ||= {};

  extraConfig.html.outputStructure = outputStructure ?? 'nested';

  html.title ??= '';

  if (appIcon !== undefined) html.appIcon = appIcon;
  if (favicon !== undefined) html.favicon = favicon;

  extraConfig.tools ??= {};

  if (htmlPlugin !== false) {
    // compat template title and meta params
    extraConfig.tools.htmlPlugin = config => {
      const defaultTemplateParameters = {
        title: config.title,
        meta: undefined,
        mountId: html.mountId,
      };

      if (typeof config.templateParameters === 'function') {
        const originFn = config.templateParameters;

        config.templateParameters = async (...args) => {
          const res = await originFn(...args);
          return {
            ...defaultTemplateParameters,
            ...res,
          };
        };
      } else {
        config.templateParameters = {
          ...defaultTemplateParameters,
          ...config.templateParameters,
        };
      }
    };
  }

  if (!Boolean(dev.lazyCompilation)) {
    dev.lazyCompilation = false;
  }

  const { rsbuildDev, rsbuildServer } = transformToRsbuildServerOptions(
    dev || {},
    devServer || {},
    server || {},
  );

  rsbuildConfig.server = removeUndefinedKey(rsbuildServer);
  rsbuildConfig.dev = removeUndefinedKey(rsbuildDev);
  rsbuildConfig.html = html;
  rsbuildConfig.output = output;

  const { sourceBuild } = builderConfig.experiments || {};

  const rsbuildPlugins: RsbuildPlugin[] = [
    pluginGlobalVars(globalVars),
    pluginDevtool(),
    pluginEmitRouteFile(),
    pluginSass(normalizeSassOptions(sass)),
    pluginLess(normalizeLessOptions(less)),
    pluginEnvironmentDefaults(distPath),
    pluginHtmlMinifierTerser(),
  ];

  rsbuildPlugins.push({
    name: 'builder:builtin-css-options',
    setup(api) {
      api.modifyEnvironmentConfig(
        ({ css, output: { target, injectStyles } }) => {
          if (css === undefined || css === false || target !== 'web') {
            return;
          }
          if (injectStyles) {
            logger.warn(
              "Built-in CSS ignores `output.injectStyles`. Use `css: { exportType: 'style' }` instead.",
            );
          }
          if (Boolean(enableCssModuleTSDeclaration)) {
            logger.warn(
              'Built-in CSS does not generate the declaration files of `output.enableCssModuleTSDeclaration`, which needs css-loader.',
            );
          }
        },
      );
    },
  });

  if (Boolean(disableCssModuleExtension)) {
    // priority: output.cssModules.auto -> disableCssModuleExtension
    const useLooseCssModules = output.cssModules?.auto === undefined;
    rsbuildPlugins.push({
      name: 'builder:loose-css-modules',
      setup(api) {
        // css-loader
        api.modifyRsbuildConfig((config, { mergeRsbuildConfig }) =>
          useLooseCssModules
            ? mergeRsbuildConfig(config, {
                output: { cssModules: { auto: isLooseCssModules } },
              })
            : config,
        );
        // built-in CSS, which ignores `output.cssModules`
        api.modifyEnvironmentConfig((config, { mergeEnvironmentConfig }) => {
          const { css } = config;
          if (
            css === undefined ||
            css === false ||
            (css !== true && css.modules === false)
          ) {
            return config;
          }
          return mergeEnvironmentConfig(config, {
            css: { modules: { include: [isLooseCssModules] } },
          });
        });
      },
    });
  }

  if (checkSyntax != null && checkSyntax !== false) {
    const { pluginCheckSyntax } = await import('@rsbuild/plugin-check-syntax');
    rsbuildPlugins.push(
      pluginCheckSyntax(typeof checkSyntax === 'boolean' ? {} : checkSyntax),
    );
  }

  if (!Boolean(disableTsChecker)) {
    const { pluginTypeCheck } = await import('@rsbuild/plugin-type-check');
    rsbuildPlugins.push(
      pluginTypeCheck({
        tsCheckerOptions: withTsgoDefaults(
          tsChecker,
          options?.cwd ?? process.cwd(),
        ),
      }),
    );
  }

  if (convertToRem != null && convertToRem !== false) {
    const { pluginRem } = await import('@rsbuild/plugin-rem');
    rsbuildPlugins.push(
      pluginRem(typeof convertToRem === 'boolean' ? {} : convertToRem),
    );
  }

  if (Boolean(enableCssModuleTSDeclaration)) {
    const { pluginTypedCSSModules } = await import(
      '@rsbuild/plugin-typed-css-modules'
    );
    rsbuildPlugins.push(pluginTypedCSSModules());
  }

  rsbuildPlugins.push(
    pluginRuntimeChunk(builderConfig.output?.disableInlineRuntimeChunk),
  );

  if (sourceBuild != null && sourceBuild !== false) {
    const { pluginSourceBuild } = await import('@rsbuild/plugin-source-build');

    rsbuildPlugins.push(
      pluginSourceBuild(sourceBuild === true ? {} : sourceBuild),
    );
  }

  rsbuildPlugins.push({
    name: 'rsbuild:react',
    async setup(api) {
      const { pluginReact } = await import('@rsbuild/plugin-react');
      return pluginReact().setup(api);
    },
  });

  if (!Boolean(options?.disableReactCompiler) && reactCompiler !== undefined) {
    // Browser code only: server graphs (node, workerSSR, BFF) render once per
    // request, and the compiler overflows the stack on long fluent chains.
    // Cloudflare deploys build workerSSR with target 'web', so the target
    // alone does not identify a browser environment.
    rsbuildPlugins.push({
      name: 'builder:react-compiler',
      setup(api) {
        api.modifyEnvironmentConfig(
          (config, { name, mergeEnvironmentConfig }) =>
            config.output.target === 'web' &&
            name !== SERVICE_WORKER_ENVIRONMENT_NAME
              ? mergeEnvironmentConfig(
                  { tools: { swc: { jsc: { transform: { reactCompiler } } } } },
                  config,
                )
              : config,
        );
      },
    });
  }

  const svgrOptions = resolveSvgrOptions({
    svgr,
    disableSvgr,
    svgDefaultExport,
  });
  if (svgrOptions !== false) {
    rsbuildPlugins.push({
      name: 'rsbuild:svgr',
      pre: ['rsbuild:react'],
      async setup(api) {
        const { pluginSvgr } = await import('@rsbuild/plugin-svgr');
        await pluginSvgr(svgrOptions).setup(api);
      },
    });
  }

  // assetsRetry inject should be later
  if (assetsRetry != null && assetsRetry !== false) {
    const { pluginAssetsRetry } = await import('@rsbuild/plugin-assets-retry');
    rsbuildPlugins.push(pluginAssetsRetry(assetsRetry));
  }

  if (
    frameworkConfigPath != null &&
    frameworkConfigPath !== '' &&
    performanceConfig.buildCache !== false
  ) {
    const buildCache =
      typeof performanceConfig.buildCache === 'object'
        ? performanceConfig.buildCache
        : {};
    rsbuildConfig.performance!.buildCache = {
      ...buildCache,
      buildDependencies: [
        frameworkConfigPath,
        ...(buildCache.buildDependencies || []),
      ],
    };
  }

  rsbuildPlugins.push(
    pluginCssMinimizer({
      pluginOptions: minifyCss ?? DEFAULT_CSS_MINIFIER_OPTIONS,
    }),
  );

  if (Boolean(enableAssetManifest)) {
    const { pluginManifest } = await import('../plugins/manifest');
    rsbuildPlugins.push(pluginManifest());
  }

  return {
    rsbuildConfig: mergeRsbuildConfig(rsbuildConfig, extraConfig),
    rsbuildPlugins,
  };
}
