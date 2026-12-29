import type {
  RsbuildConfig,
  RsbuildInstance,
  RsbuildPlugin,
} from '@rsbuild/core';
import { createRsbuild, mergeRsbuildConfig } from '@rsbuild/core';
import { getRscPlugins } from './plugins/rscConfig';
import { parseCommonConfig } from './shared/parseCommonConfig';
import { rscClientBrowserFallbackPlugin } from './shared/rsc/rscClientBrowserFallback';
import type {
  BuilderConfig,
  CreateBuilderCommonOptions,
  CreateBuilderOptions,
} from './types';

export async function parseConfig(
  builderConfig: BuilderConfig,
  options: CreateBuilderCommonOptions,
): Promise<{
  rsbuildConfig: RsbuildConfig;
  rsbuildPlugins: RsbuildPlugin[];
}> {
  builderConfig.performance ??= {};
  builderConfig.performance.buildCache ??= true;

  const { rsbuildConfig, rsbuildPlugins } = await parseCommonConfig(
    builderConfig,
    options,
  );

  const { sri } = builderConfig.security || {};
  if (sri !== undefined && sri !== false) {
    if (sri === true) {
      rsbuildConfig.security!.sri = {
        enable: 'auto',
      };
    } else {
      const algorithm = Array.isArray(sri.hashFuncNames)
        ? sri.hashFuncNames[0]
        : undefined;

      rsbuildConfig.security!.sri = {
        ...(sri.enabled !== undefined && { enable: sri.enabled }),
        ...(algorithm !== undefined && {
          algorithm: algorithm as 'sha256' | 'sha384' | 'sha512',
        }),
      };
    }
  }

  if (Boolean(rsbuildConfig.tools!.lightningcssLoader) === false) {
    const { pluginPostcss } = await import('./plugins/postcss');
    rsbuildPlugins.push(
      pluginPostcss({ autoprefixer: builderConfig.tools?.autoprefixer }),
    );
  }

  const rscConfig = builderConfig.server?.rsc ?? false;
  const enableRsc = Boolean(rscConfig);
  if (enableRsc) {
    const rscEnvironments =
      typeof rscConfig === 'object' ? rscConfig.environments : undefined;
    const rscPlugins = await getRscPlugins(
      enableRsc,
      options.internalDirectory!,
      rscEnvironments,
    );
    rsbuildPlugins.push(...rscPlugins);
  } else {
    rsbuildPlugins.push(rscClientBrowserFallbackPlugin());
  }

  return {
    rsbuildConfig,
    rsbuildPlugins,
  };
}

export type BuilderInstance = RsbuildInstance;

export async function createRspackBuilder(
  options: CreateBuilderOptions,
): Promise<BuilderInstance> {
  const { cwd = process.cwd(), config, ...rest } = options;

  const { rsbuildConfig, rsbuildPlugins } = await parseConfig(config, {
    ...rest,
    cwd,
  });

  // builder plugins should be registered earlier than user plugins
  rsbuildConfig.plugins = [...rsbuildPlugins, ...(rsbuildConfig.plugins || [])];

  const rsbuild = await createRsbuild({
    cwd,
    rsbuildConfig: mergeRsbuildConfig(
      {
        tools: {
          rspack: {
            module: { parser: { javascript: { createRequire: true } } },
          },
        },
      },
      rsbuildConfig,
    ),
  });

  return {
    ...rsbuild,
  };
}
