import type { BffRuntimeFramework } from '@modern-js/plugin/server';
import { fs, ip } from '@modern-js/utils';
import path from 'path';
import type { AppToolsContext } from '../types/plugin';

function isSymlinkedNodeModules(appDirectory: string): boolean {
  try {
    return fs
      .lstatSync(path.resolve(appDirectory, 'node_modules'))
      .isSymbolicLink();
  } catch {
    return false;
  }
}

function getDefaultInternalDirectory(
  appDirectory: string,
  metaName: string,
): string {
  if (isSymlinkedNodeModules(appDirectory)) {
    return path.resolve(appDirectory, `.${metaName}`);
  }
  return path.resolve(appDirectory, `./node_modules/.${metaName}`);
}

type InitialAppContext = Required<
  Pick<
    AppToolsContext,
    | 'runtimeConfigFile'
    | 'port'
    | 'moduleType'
    | 'apiDirectory'
    | 'lambdaDirectory'
    | 'sharedDirectory'
    | 'serverPlugins'
    | 'internalDirectory'
    | 'htmlTemplates'
    | 'serverRoutes'
    | 'entrypoints'
    | 'checkedEntries'
    | 'apiOnly'
    | 'internalDirAlias'
    | 'internalSrcAlias'
    | 'bffRuntimeFramework'
  >
> & { ip: AppToolsContext['ip'] };

export const initAppContext = ({
  metaName,
  appDirectory,
  runtimeConfigFile,
  options,
  tempDir,
}: {
  metaName: string;
  appDirectory: string;
  runtimeConfigFile: string;
  options?: {
    srcDir?: string;
    apiDir?: string;
    distDir?: string;
    sharedDir?: string;
    bffRuntimeFramework?: BffRuntimeFramework;
  };
  tempDir?: string | undefined;
}): InitialAppContext => {
  const {
    apiDir = 'api',
    sharedDir = 'shared',
    bffRuntimeFramework = 'hono',
  } = options || {};
  const pkgPath = path.resolve(appDirectory, './package.json');

  const packageType = fs.existsSync(pkgPath)
    ? fs.readJSONSync(pkgPath).type
    : undefined;
  const moduleType = Boolean(packageType) ? packageType : 'commonjs';

  return {
    runtimeConfigFile,
    ip: ip(),
    port: 0,
    moduleType,
    apiDirectory: path.resolve(appDirectory, apiDir),
    lambdaDirectory: path.resolve(appDirectory, apiDir, 'lambda'),
    sharedDirectory: path.resolve(appDirectory, sharedDir),
    serverPlugins: [],
    internalDirectory:
      typeof tempDir === 'string' && tempDir !== ''
        ? path.resolve(appDirectory, tempDir)
        : getDefaultInternalDirectory(appDirectory, metaName),
    htmlTemplates: {},
    serverRoutes: [],
    entrypoints: [],
    checkedEntries: [],
    apiOnly: false,
    internalDirAlias: `@_${metaName.replace(/-/g, '_')}_internal`,
    internalSrcAlias: `@_${metaName.replace(/-/g, '_')}_src`,
    bffRuntimeFramework,
  };
};
