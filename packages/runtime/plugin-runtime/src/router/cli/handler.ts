// @effect-diagnostics asyncFunction:off nodeBuiltinImport:off
import type { AppNormalizedConfig, AppTools } from '@modern-js/app-tools';
import type { CLIPluginAPI } from '@modern-js/plugin';
import type {
  Entrypoint,
  NestedRouteForCli,
  PageRoute,
} from '@modern-js/types';
import { getMeta } from '@modern-js/utils';
import { cloneDeep } from '@modern-js/utils/lodash';
import path from 'path';
import * as templates from './code/templates';
import { isPageComponentFile } from './code/utils';
import { modifyEntrypoints } from './entry';

type GeneratedRoutesByEntry = Record<string, (NestedRouteForCli | PageRoute)[]>;

type RegenerateRoutesFn = (params: {
  api: CLIPluginAPI<AppTools>;
  appContext: ReturnType<CLIPluginAPI<AppTools>['getAppContext']>;
  resolvedConfig: AppNormalizedConfig;
  entrypoints: Entrypoint[];
}) => Promise<void>;

type HandleGeneratorEntryCodeOptions = {
  entrypointsKey?: string;
  hydrateRscClientRoutes?: boolean;
  includeRouteServerLoadersInSsrEntry?: boolean;
  isolateRouteDataInRscLayer?: boolean;
  serverRoutesFileName?: string;
};

type HandleFileChangeOptions = {
  includeEntry?: (entrypoint: Entrypoint) => boolean;
  regenerate?: RegenerateRoutesFn;
  entrypointsKey?: string;
};

type HandleModifyEntrypointsOptions = {
  routesOwner?: string;
};

const DEFAULT_ENTRYPOINTS_KEY = '__default_router_entries__';
const originEntrypointsByKey = new Map<string, Entrypoint[]>();

export async function handleModifyEntrypoints(
  entrypoints: Entrypoint[],
  routesDir?: string,
  options: HandleModifyEntrypointsOptions = {},
) {
  return modifyEntrypoints(entrypoints, routesDir, options.routesOwner);
}

export async function handleGeneratorEntryCode(
  api: CLIPluginAPI<AppTools>,
  entrypoints: Entrypoint[],
  options: HandleGeneratorEntryCodeOptions | string = {},
): Promise<GeneratedRoutesByEntry> {
  const normalizedOptions =
    typeof options === 'string' ? { entrypointsKey: options } : options;
  const entrypointsKey =
    normalizedOptions.entrypointsKey || DEFAULT_ENTRYPOINTS_KEY;
  const appContext = api.getAppContext();
  const { internalDirectory } = appContext;
  const resolvedConfig = api.getNormalizedConfig();
  const { generatorRegisterCode, generateCode, generatorServerRegisterCode } =
    await import('./code');
  originEntrypointsByKey.set(entrypointsKey, cloneDeep(entrypoints));
  const enableRsc = Boolean(resolvedConfig?.server?.rsc);
  const routesByEntry = await generateCode(
    appContext,
    resolvedConfig as AppNormalizedConfig,
    entrypoints,
    api,
    normalizedOptions,
  );
  await Promise.all(
    entrypoints.map(async entrypoint => {
      if (
        (entrypoint.nestedRoutesEntry || entrypoint.pageRoutesEntry || '') !==
        ''
      ) {
        const route = appContext.serverRoutes.find(
          r => r.entryName === entrypoint.entryName,
        );
        const basename = route?.urlPath || '/';
        const { nestedRoutesEntry } = entrypoint;
        const globalApp = entrypoint.fileSystemRoutes?.globalApp;
        const context = {
          entryName: entrypoint.entryName,
          metaName: appContext.metaName,
          srcDirectory: appContext.srcDirectory,
          internalSrcAlias: appContext.internalSrcAlias,
          ...(nestedRoutesEntry !== undefined ? { nestedRoutesEntry } : {}),
          ...(globalApp !== undefined ? { globalApp } : {}),
          basename,
        };
        generatorRegisterCode(
          internalDirectory,
          entrypoint.entryName,
          await templates.runtimeGlobalContext({
            ...context,
            rscType: enableRsc ? 'client' : false,
          }),
        );
        if (enableRsc) {
          const { serverRoutesFileName } = normalizedOptions;
          generatorServerRegisterCode(
            internalDirectory,
            entrypoint.entryName,
            await templates.runtimeGlobalContext({
              ...context,
              rscType: 'server',
              ...(serverRoutesFileName !== undefined &&
              serverRoutesFileName !== ''
                ? {
                    routesImportPath: `./${serverRoutesFileName.replace(/\.js$/, '')}`,
                  }
                : {}),
            }),
          );
        }
      }
    }),
  );
  return routesByEntry;
}

export async function handleFileChange(
  api: CLIPluginAPI<AppTools>,
  e: any,
  options: HandleFileChangeOptions = {},
) {
  const {
    includeEntry,
    regenerate,
    entrypointsKey = DEFAULT_ENTRYPOINTS_KEY,
  } = options;
  const appContext = api.getAppContext();
  const { appDirectory, entrypoints } = appContext;
  const activeEntrypoints =
    includeEntry !== undefined ? entrypoints.filter(includeEntry) : entrypoints;
  const { filename, eventType } = e;
  const nestedRouteEntries = activeEntrypoints
    .map(point => point.nestedRoutesEntry)
    .filter(Boolean) as string[];
  const pagesDir = activeEntrypoints
    .map(point => point.entry)
    // should only watch file-based routes
    .filter(entry => Boolean(entry) && path.extname(entry) === '')
    .concat(nestedRouteEntries);

  if (pagesDir.length === 0) {
    return;
  }

  const isPageFile = (name: string) =>
    pagesDir.some(pageDir => name.includes(pageDir));

  const absoluteFilePath = path.resolve(appDirectory, filename);
  const isRouteComponent =
    isPageFile(absoluteFilePath) &&
    Boolean(isPageComponentFile(absoluteFilePath));

  const meta = getMeta(appContext.metaName);
  // Normalize path for cross-platform (Windows backslashes)
  const normalizedFilename = filename.replace(/\\/g, '/');
  const isConfigRoutesFile =
    Boolean(normalizedFilename.includes(`${meta}.routes.`)) &&
    /\.(js|ts|jsx|tsx|mjs|mts)$/i.test(path.extname(filename));

  if (
    (isRouteComponent && (eventType === 'add' || eventType === 'unlink')) ||
    (isConfigRoutesFile &&
      (eventType === 'change' || eventType === 'add' || eventType === 'unlink'))
  ) {
    const resolvedConfig = api.getNormalizedConfig() as AppNormalizedConfig;
    const cachedEntrypoints =
      originEntrypointsByKey.get(entrypointsKey) || activeEntrypoints;
    const entrypoints = cloneDeep(cachedEntrypoints).filter(entrypoint =>
      includeEntry !== undefined ? includeEntry(entrypoint) : true,
    );

    if (regenerate !== undefined) {
      await regenerate({
        api,
        appContext,
        resolvedConfig,
        entrypoints,
      });
      return;
    }

    const { generateCode } = await import('./code');
    await generateCode(appContext, resolvedConfig, entrypoints, api);
  }
}
