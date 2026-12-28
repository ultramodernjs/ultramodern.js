// @effect-diagnostics asyncFunction:off nodeBuiltinImport:off
/// <reference types="node" />

import type {
  AppToolsContext,
  AppToolsFeatureHooks,
  AppToolsNormalizedConfig,
} from '@modern-js/app-tools';
import type { Entrypoint } from '@modern-js/types';
import type { ServerRoute } from '@modern-js/types/server';
import { formatImportPath, fs } from '@modern-js/utils';
import path from 'path';
import {
  ENTRY_BOOTSTRAP_FILE_NAME,
  ENTRY_POINT_FILE_NAME,
  ENTRY_POINT_REGISTER_FILE_NAME,
  ENTRY_POINT_RUNTIME_GLOBAL_CONTEXT_FILE_NAME,
  ENTRY_POINT_RUNTIME_REGISTER_FILE_NAME,
  ENTRY_SERVER_BOOTSTRAP_FILE_NAME,
  INDEX_FILE_NAME,
  SERVER_ENTRY_POINT_FILE_NAME,
} from './constants';
import { resolveSSRMode } from './ssr/mode';
import * as template from './template';
import * as serverTemplate from './template.server';

const normalizePreEntry = (preEntry: unknown): string[] => {
  if (Array.isArray(preEntry)) {
    return preEntry.filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
  }
  if (typeof preEntry === 'string') {
    return preEntry.length > 0 ? [preEntry] : [];
  }
  return [];
};

const resolvePreEntryImportPath = ({
  preEntry,
  appDirectory,
  srcDirectory,
  internalSrcAlias,
}: {
  preEntry: string;
  appDirectory: string;
  srcDirectory: string;
  internalSrcAlias: string;
}) => {
  const absPath = path.isAbsolute(preEntry)
    ? preEntry
    : path.resolve(appDirectory, preEntry);

  // Prefer importing via the internal src alias to keep imports shorter and stable.
  if (absPath.startsWith(srcDirectory)) {
    return formatImportPath(absPath.replace(srcDirectory, internalSrcAlias));
  }
  return formatImportPath(absPath);
};

export const generateCode = async (
  entrypoints: Entrypoint[],
  appContext: AppToolsContext,
  config: AppToolsNormalizedConfig,
  hooks: AppToolsFeatureHooks,
) => {
  const { mountId } = config.html;
  const { enableAsyncEntry, enableAsyncPreEntry, preEntry } = config.source;
  const shouldInjectAsyncPreEntry =
    enableAsyncEntry === true && enableAsyncPreEntry === true;
  const {
    appDirectory,
    runtimeConfigFile,
    internalDirectory,
    internalSrcAlias,
    metaName,
    srcDirectory,
    serverRoutes,
  } = appContext;
  await Promise.all(
    entrypoints.map(async entrypoint => {
      const {
        entryName,
        isAutoMount,
        entry,
        customEntry = false,
        customServerEntry = false,
        nestedRoutesEntry,
      } = entrypoint;
      const { plugins: runtimePlugins } =
        await hooks._internalRuntimePlugins.call({
          entrypoint,
          plugins: [],
        });
      if (isAutoMount === true) {
        const ssrMode = resolveSSRMode({
          entry: entryName,
          config,
          ...(nestedRoutesEntry !== undefined ? { nestedRoutesEntry } : {}),
        });
        const enableRsc = Boolean(config.server.rsc);
        const isNestedRouter = Boolean(nestedRoutesEntry);
        let indexCode = '';
        // index.jsx
        if (ssrMode === false && enableRsc && !customEntry) {
          indexCode = template.entryForCSRWithRSC({
            metaName,
            entryName,
            ...(mountId !== undefined ? { mountId } : {}),
            ...(nestedRoutesEntry !== undefined
              ? { isNestedRouter: nestedRoutesEntry }
              : {}),
          });
        } else {
          indexCode = template.index({
            srcDirectory,
            internalSrcAlias,
            metaName,
            entry,
            entryName,
            customEntry,
            ...(mountId !== undefined ? { mountId } : {}),
            enableRsc,
            isNestedRouter,
          });
        }

        // Only works with `enableAsyncEntry`:
        // inject `source.preEntry` to the top of the generated entry file
        // (`index.jsx`), so it runs before the real entry code even when the
        // build entry is `bootstrap.jsx`.
        if (shouldInjectAsyncPreEntry) {
          const preEntries = normalizePreEntry(preEntry);
          if (preEntries.length > 0) {
            const injected = preEntries
              .map(item => {
                const importPath = resolvePreEntryImportPath({
                  preEntry: item,
                  appDirectory,
                  srcDirectory,
                  internalSrcAlias,
                });
                return `import '${importPath}';`;
              })
              .join('\n');
            indexCode = `${injected}\n${indexCode}`;
          }
        }

        const indexFile = path.resolve(
          internalDirectory,
          `./${entryName}/${ENTRY_POINT_FILE_NAME}`,
        );

        await fs.outputFile(indexFile, indexCode, 'utf8');

        if (enableAsyncEntry === true) {
          const bootstrapFile = path.resolve(
            internalDirectory,
            `./${entryName}/${ENTRY_BOOTSTRAP_FILE_NAME}`,
          );
          // bootstrap.jsx
          await fs.outputFile(
            bootstrapFile,
            `import(/* webpackChunkName: "async-${entryName}" */ './${INDEX_FILE_NAME}');`,
            'utf8',
          );

          const bootstrapServerFile = path.resolve(
            internalDirectory,
            `./${entryName}/${ENTRY_SERVER_BOOTSTRAP_FILE_NAME}`,
          );

          if (ssrMode !== false) {
            // bootstrap.server.jsx
            await fs.outputFile(
              bootstrapServerFile,
              `export const requestHandler = import('./${SERVER_ENTRY_POINT_FILE_NAME}').then((m) => m.requestHandler);
// The renderer awaits this promise later; retain its rejection without an early unhandled rejection.
requestHandler.catch(() => {});`,
              'utf8',
            );
          }
        }

        if (ssrMode !== false) {
          // index.server.js
          const indexServerCode = serverTemplate.serverIndex({
            entry,
            entryName,
            internalSrcAlias,
            metaName,
            mode: ssrMode,
            customServerEntry,
            srcDirectory,
            enableRsc,
          });
          const indexServerFile = path.resolve(
            internalDirectory,
            `./${entryName}/${SERVER_ENTRY_POINT_FILE_NAME}`,
          );

          await fs.outputFile(indexServerFile, indexServerCode, 'utf8');
        } else if (enableRsc) {
          const indexServerFile = path.resolve(
            internalDirectory,
            `./${entryName}/${SERVER_ENTRY_POINT_FILE_NAME}`,
          );

          const indexServerCode = serverTemplate.entryForCSRWithRSC({
            entryName,
            metaName,
          });
          await fs.outputFile(indexServerFile, indexServerCode, 'utf8');
        }

        // register.js
        const registerCode = template.register();
        const registerFile = path.resolve(
          internalDirectory,
          `./${entryName}/${ENTRY_POINT_REGISTER_FILE_NAME}`,
        );
        await fs.outputFile(registerFile, registerCode, 'utf8');

        // runtime-register.js
        const registerRuntimeCode = template.runtimeRegister({
          entryName,
          srcDirectory,
          internalSrcAlias,
          metaName,
          runtimeConfigFile,
          runtimePlugins,
        });
        const registerRuntimeFile = path.resolve(
          internalDirectory,
          `./${entryName}/${ENTRY_POINT_RUNTIME_REGISTER_FILE_NAME}`,
        );
        await fs.outputFile(registerRuntimeFile, registerRuntimeCode, 'utf8');

        // runtime-global-context.js
        let contextCode = '';
        if (!enableRsc || isNestedRouter) {
          const urlPath =
            serverRoutes.find(
              (route: ServerRoute) => route.entryName === entryName,
            )?.urlPath ?? '';
          const basename = urlPath.length > 0 ? urlPath : '/';
          contextCode = template.runtimeGlobalContext({
            entryName,
            srcDirectory,
            internalSrcAlias,
            metaName,
            entry,
            customEntry,
            basename,
          });
        } else {
          const AppProxyPath = path.join(
            internalDirectory,
            entryName,
            './AppProxy.jsx',
          );
          const appProxyCode = template.AppProxyForRSC({
            srcDirectory,
            internalSrcAlias,
            entry,
            customEntry,
          });
          await fs.outputFile(AppProxyPath, appProxyCode);
          contextCode = template.runtimeGlobalContextForRSCClient({
            metaName,
            customEntry,
          });
          const contextServerCode = template.runtimeGlobalContextForRSCServer({
            metaName,
          });
          const contextFile = path.resolve(
            internalDirectory,
            `./${entryName}/${ENTRY_POINT_RUNTIME_GLOBAL_CONTEXT_FILE_NAME}.server.js`,
          );
          await fs.outputFile(contextFile, contextServerCode, 'utf8');
        }
        const contextFile = path.resolve(
          internalDirectory,
          `./${entryName}/${ENTRY_POINT_RUNTIME_GLOBAL_CONTEXT_FILE_NAME}.js`,
        );
        await fs.outputFile(contextFile, contextCode, 'utf8');
      }
    }),
  );
};
