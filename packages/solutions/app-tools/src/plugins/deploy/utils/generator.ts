import path from 'node:path';
import type { ProdServerOptions } from '@modern-js/prod-server';
import { getMeta, ROUTE_SPEC_FILE, SERVER_DIR } from '@modern-js/utils';
import { merge } from '@modern-js/utils/lodash';
import type { AppToolsNormalizedConfig } from '../../../types';
import type { AppToolsContext } from '../../../types/plugin';
import { normalizePath } from '.';

export const serverAppContextTemplate = (
  appContext: Pick<
    AppToolsContext,
    | 'appDirectory'
    | 'sharedDirectory'
    | 'apiDirectory'
    | 'lambdaDirectory'
    | 'metaName'
    | 'bffRuntimeFramework'
  >,
) => {
  const {
    appDirectory,
    sharedDirectory,
    apiDirectory,
    lambdaDirectory,
    metaName,
    bffRuntimeFramework,
  } = appContext;

  const getRelativePathTemplate = (targetDirectory: string) =>
    `path.join(__dirname, ${JSON.stringify(
      normalizePath(path.relative(appDirectory, targetDirectory)),
    )})`;

  return {
    sharedDirectory: getRelativePathTemplate(sharedDirectory),
    apiDirectory: getRelativePathTemplate(apiDirectory),
    lambdaDirectory: getRelativePathTemplate(lambdaDirectory),
    metaName,
    bffRuntimeFramework: bffRuntimeFramework || 'hono',
  };
};

export type PluginItem = [string, Record<string, any> | undefined];

export const genPluginImportsCode = (plugins: PluginItem[], isESM = false) =>
  plugins
    .map(([name], index) => {
      const im = isESM
        ? `import * as plugin_${index}_ns from '${name}'`
        : `const plugin_${index}_ns = require('${name}')`;
      return `${im};const plugin_${index} = typeof plugin_${index}_ns === 'function' ? plugin_${index}_ns : typeof plugin_${index}_ns.default === 'function' ? plugin_${index}_ns.default : plugin_${index}_ns.default?.default`;
    })
    .join(';\n');

export const getPluginsCode = (plugins: PluginItem[]) =>
  `[${plugins
    .map(
      ([, options], index) =>
        `plugin_${index}(${Boolean(options) ? JSON.stringify(options) : ''})`,
    )
    .join(',')}]`;

export const getServerConfigPath = (meta: string) =>
  `path.join(__dirname, "${SERVER_DIR}", "${meta}.server")`;

export interface GenerateHandlerOptions {
  template: string;
  appContext: AppToolsContext;
  config: AppToolsNormalizedConfig;
  serverConfig?: Partial<ProdServerOptions>;
  genAppContextTemplate?: typeof serverAppContextTemplate;
  genPluginImports?: typeof genPluginImportsCode;
  isESM?: boolean;
}
export const generateHandler = async ({
  template,
  appContext,
  config,
  serverConfig: modifyServerConfig,
  genAppContextTemplate = serverAppContextTemplate,
  genPluginImports = genPluginImportsCode,
  isESM,
}: GenerateHandlerOptions) => {
  const { serverPlugins, metaName } = appContext;

  const plugins: PluginItem[] = serverPlugins.map(plugin => [
    plugin.name,
    plugin.options,
  ]);

  const serverConfig = merge(
    {
      bff: {
        prefix: config?.bff?.prefix,
      },
      output: {
        distPath: {
          root: '.',
        },
      },
    },
    modifyServerConfig || {},
  );

  const meta = getMeta(metaName);

  const pluginImportCode = genPluginImports(plugins || [], Boolean(isESM));
  const dynamicProdOptions = {
    config: serverConfig,
  };

  const serverConfigPath = getServerConfigPath(meta);

  const pluginsCode = getPluginsCode(plugins);

  const serverAppContext = genAppContextTemplate(appContext);

  return template
    .replace('p_genPluginImportsCode', pluginImportCode)
    .replace('p_ROUTE_SPEC_FILE', `"${ROUTE_SPEC_FILE}"`)
    .replace('p_dynamicProdOptions', JSON.stringify(dynamicProdOptions))
    .replace('p_plugins', pluginsCode)
    .replace(
      'p_bffRuntimeFramework',
      `"${serverAppContext.bffRuntimeFramework}"`,
    )
    .replace('p_serverDirectory', serverConfigPath)
    .replace('p_sharedDirectory', serverAppContext.sharedDirectory)
    .replace('p_apiDirectory', serverAppContext.apiDirectory)
    .replace('p_lambdaDirectory', serverAppContext.lambdaDirectory);
};
