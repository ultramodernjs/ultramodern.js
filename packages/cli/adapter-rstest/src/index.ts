import { resolve } from 'node:path';
import type { ResolveModernRsbuildConfigOptions } from '@modern-js/app-tools';
import type { ExtendConfigFn } from '@rstest/core';

type AdapterInitOptions = Pick<
  ResolveModernRsbuildConfigOptions,
  'cwd' | 'configPath'
> & {
  /**
   * The environment name in `environments` field to use, will be merged with the common config.
   * Set to a string to use the environment config with matching name.
   * @default 'client'
   */
  environmentName?: string;
};

export function withModernConfig(
  options: AdapterInitOptions = {},
): ExtendConfigFn {
  return async () => {
    const { loadEnv } = await import('@rsbuild/core');
    const cwd = options.cwd || process.cwd();
    const mode = process.env['MODERN_ENV'] || process.env['NODE_ENV'];
    loadEnv({
      cwd,
      ...(mode === undefined ? {} : { mode }),
      prefixes: ['MODERN_'],
    });

    const { resolveModernRsbuildConfig } = await import('@modern-js/app-tools');
    const { rsbuildConfig } = await resolveModernRsbuildConfig({
      ...options,
      command: 'rstest',
      disableReactCompiler: true,
      modifyModernConfig: async config => {
        const { server } = config;
        if (server?.rsc != null && server.rsc !== false) {
          console.warn(
            'RSC is not fully supported in rstest environment, some features may not work as expected.\n',
          );
          server.rsc = false;
        }
        // remove unsupported plugins in rstest environment, such as bff plugin, which may cause errors when running rstest.
        if (config.plugins != null) {
          config.plugins = config.plugins.filter(
            plugin => plugin.name !== '@modern-js/plugin-bff',
          );
        }

        return config;
      },
    }).catch((error: unknown) => {
      if (error instanceof Error) {
        const location =
          options.cwd == null || options.cwd === '' ? '' : ` in ${options.cwd}`;
        error.message = `Error loading Modern.js config${location}: ${error.message}`;
      }
      throw error;
    });

    const { toRstestConfig } = await import('@rstest/adapter-rsbuild');

    const rstestExtendConfig = toRstestConfig({
      rsbuildConfig,
      ...(options.configPath == null || options.configPath === ''
        ? {}
        : { configPath: resolve(cwd, options.configPath) }),
      environmentName: options.environmentName || 'client',
      modifyRsbuildConfig: buildConfig => ({
        ...buildConfig,
        output: {
          ...buildConfig.output,
          module: true,
        },
      }),
    });

    return rstestExtendConfig;
  };
}
