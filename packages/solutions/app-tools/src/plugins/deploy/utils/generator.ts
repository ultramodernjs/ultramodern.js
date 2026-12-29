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
        ? `import * as plugin_${index}_ns from ${JSON.stringify(name)}`
        : `const plugin_${index}_ns = require(${JSON.stringify(name)})`;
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
  `path.join(__dirname, ${JSON.stringify(SERVER_DIR)}, ${JSON.stringify(`${meta}.server`)})`;

export interface GenerateHandlerOptions {
  template: string;
  appContext: AppToolsContext;
  config: AppToolsNormalizedConfig;
  serverConfig?: Partial<ProdServerOptions['config']>;
  genAppContextTemplate?: typeof serverAppContextTemplate;
  genPluginImports?: typeof genPluginImportsCode;
  isESM?: boolean;
}
export const generateHandler = ({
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

  const prefix = config?.bff?.prefix;
  const serverConfig = merge(
    {
      source: {},
      tools: {},
      server: {},
      html: {},
      dev: {},
      security: {},
      bff: prefix === undefined ? {} : { prefix },
      output: { distPath: { root: '.' } },
    } satisfies ProdServerOptions['config'],
    modifyServerConfig ?? {},
  );

  const pluginImports = genPluginImports(plugins, Boolean(isESM));
  const context = genAppContextTemplate(appContext);
  const serverConfigPath = getServerConfigPath(getMeta(metaName));

  // Each template exports a checked startup function. Bind its deployment
  // inputs once, leaving plugin construction until the route file is loaded.
  const entry =
    /(?:^|\n)(export default |module\.exports(?:\.default)? = )(startServer|createServerlessHandler);\s*$/u.exec(
      template,
    );
  if (entry === null) {
    throw new Error(
      'Expected the deployment template to end with its startup export',
    );
  }
  const [, exportPrefix, start] = entry;
  const invocation =
    start === 'startServer' ? start : `${exportPrefix}${start}`;
  const imports = pluginImports === '' ? '' : `${pluginImports};\n`;
  return `${template.slice(0, entry.index)}
${imports}

${invocation}(${JSON.stringify(ROUTE_SPEC_FILE)}, routes => {
  const dynamicProdOptions = ${JSON.stringify({ config: serverConfig })};
  /** @type {ProdServerOptions} */
  const prodServerOptions = {
    pwd: __dirname,
    routes,
    appContext: {
      sharedDirectory: ${context.sharedDirectory},
      apiDirectory: ${context.apiDirectory},
      lambdaDirectory: ${context.lambdaDirectory},
      bffRuntimeFramework: ${JSON.stringify(context.bffRuntimeFramework)},
    },
    plugins: ${getPluginsCode(plugins)},
    serverConfigPath: ${serverConfigPath},
    ...dynamicProdOptions,
  };
  return prodServerOptions;
});
`;
};
