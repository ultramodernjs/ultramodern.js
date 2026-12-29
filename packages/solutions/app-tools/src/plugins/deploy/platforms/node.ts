import { createRequire } from 'node:module';
import path from 'node:path';
import {
  createNodeDeployEntryFilter,
  traceDeployFiles,
} from '@modern-js/app-tools-extensions/deploy-output/trace-files';
import { fs as fse, removeModuleSyncFromExports } from '@modern-js/utils';
import { readTemplate, resolveESMDependency } from '../utils';
import { generateHandler } from '../utils/generator';
import type { CreateStagedPreset } from './platform';

export const createNodePreset: CreateStagedPreset = ({
  appContext,
  modernConfig,
  outputDirectory,
}) => {
  const { appDirectory, distDirectory, moduleType, serverPlugins } = appContext;
  const isEsmProject = moduleType === 'module';

  const entryFilePath = path.join(outputDirectory, 'index.js');
  return {
    async writeOutput() {
      await fse.copy(distDirectory, outputDirectory, {
        filter: src => {
          const relativePath = path
            .relative(distDirectory, src)
            .replace(/\\/gu, '/');
          return (
            relativePath !== 'release' && !relativePath.startsWith('release/')
          );
        },
      });
    },
    async genEntry() {
      const template = await readTemplate(
        `node-entry.${isEsmProject ? 'mjs' : 'cjs'}`,
      );

      const code = generateHandler({
        template,
        appContext,
        config: modernConfig,
        isESM: isEsmProject,
      });

      await fse.writeFile(entryFilePath, code);
      // ndepe reads the nearest package before emitting the production one.
      // A manifest in the parent directory must not select the entry format.
      const { name, version } = await fse.readJSON(
        path.join(appDirectory, 'package.json'),
      );
      await fse.writeJSON(path.join(outputDirectory, 'package.json'), {
        name,
        version,
        type: moduleType,
      });
    },
    async end() {
      const filter = await createNodeDeployEntryFilter({
        appDirectory,
        outputDirectory,
        apiDirectory: appContext.apiDirectory || path.join(appDirectory, 'api'),
        sharedDirectory:
          appContext.sharedDirectory || path.join(appDirectory, 'shared'),
        bff: modernConfig.bff,
      });
      // Because @modern-js/prod-server is an implicit dependency of the entry, so we add it to the include here.
      const entry = isEsmProject
        ? await resolveESMDependency('@modern-js/prod-server')
        : require.resolve('@modern-js/prod-server');
      const requireFromApp = createRequire(
        path.join(appDirectory, 'package.json'),
      );
      const pluginEntries = new Set<string>();
      for (const plugin of serverPlugins) {
        for (const specifier of plugin.includeEntries ?? []) {
          pluginEntries.add(requireFromApp.resolve(specifier));
          if (!isEsmProject) continue;
          // The generated ESM server uses Node import conditions when
          // resolving plugin options at runtime. Trace that export as
          // well as the require branch used by the native deploy pass.
          pluginEntries.add(
            await resolveESMDependency(specifier, appDirectory),
          );
        }
      }
      // ndepe is heavy and only needed by `modern deploy`, so load it lazily.
      const { nodeDepEmit: handleDependencies } = await import('ndepe');
      await handleDependencies({
        traceFiles: traceDeployFiles,
        appDir: appDirectory,
        sourceDir: outputDirectory,
        includeEntries: [entry, ...pluginEntries],
        copyWholePackage(pkgName) {
          return pkgName === '@modern-js/utils';
        },
        entryFilter: filter,
        transformPackageJson: ({ pkgJSON }) => {
          if (
            pkgJSON.exports === undefined ||
            pkgJSON.exports === null ||
            pkgJSON.exports === ''
          ) {
            return pkgJSON;
          }

          return {
            ...pkgJSON,
            exports: removeModuleSyncFromExports(
              pkgJSON.exports as Record<string, any>,
            ),
          };
        },
      });
    },
  };
};
