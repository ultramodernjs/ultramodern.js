import type { IncomingMessage } from 'node:http';
import { DEFAULT_API_PREFIX } from '@modern-js/utils';
import type { AppNormalizedConfig } from '../../types';
import type { AppToolsContext } from '../../types/plugin';
import { createUploadPattern } from './createCopyPattern';

function modifyOutputConfig(
  config: AppNormalizedConfig,
  appContext: AppToolsContext,
) {
  const defaultCopyPattern = createUploadPattern(appContext, config);
  const { copy } = config.output;
  const copyOptions = Array.isArray(copy) ? copy : copy?.patterns;
  const builderCopy = [...(copyOptions || []), defaultCopyPattern];

  config.output = {
    ...config.output,
    copy: builderCopy,
  };
}

// Modern.js consumes both options before passing performance to the builder.
function omitFrameworkPerformanceOptions(
  performance: AppNormalizedConfig['performance'],
): AppNormalizedConfig['performance'] {
  if (
    performance == null ||
    !('parallelBuild' in performance || 'resourceStages' in performance)
  ) {
    return performance;
  }
  const {
    parallelBuild: _parallelBuild,
    resourceStages: _resourceStages,
    ...rest
  } = performance;
  return rest;
}

export function createBuilderProviderConfig(
  resolveConfig: AppNormalizedConfig,
  appContext: AppToolsContext,
): Omit<AppNormalizedConfig, 'plugins'> {
  const builderDevConfig = { ...resolveConfig.dev };
  delete builderDevConfig.mockDir;

  const htmlConfig = { ...resolveConfig.html };
  if (htmlConfig.template == null || htmlConfig.template === '') {
    htmlConfig.template = ({ entryName }) =>
      appContext.htmlTemplates[entryName];
  }

  const serverConfig: any = {
    ...resolveConfig.server,
  };

  // If dev.cors is configured, map it to server.cors
  if (resolveConfig.dev?.server?.cors !== undefined) {
    serverConfig.cors = resolveConfig.dev?.server?.cors;
  }

  const config: AppNormalizedConfig & {
    dev: { port: AppToolsContext['port'] };
  } = {
    ...resolveConfig,
    plugins: [],
    resolve: {
      ...resolveConfig.resolve,
    },
    source: {
      ...resolveConfig.source,
    },
    dev: {
      ...builderDevConfig,
      port: appContext.port,
    },
    server: serverConfig,
    html: htmlConfig,
    performance: omitFrameworkPerformanceOptions(resolveConfig.performance),
    output: {
      ...resolveConfig.output,
      // We need to do this in the app-tools prepare hook because some files will be generated into the dist directory in the analyze process
      cleanDistPath: false,
    },
    tools: {
      ...resolveConfig.tools,
      devServer: {
        ...resolveConfig.tools?.devServer,
        compress: {
          filter: (req: IncomingMessage) => {
            const bffPrefix = resolveConfig.bff?.prefix || DEFAULT_API_PREFIX;
            const bffPrefixes = Array.isArray(bffPrefix)
              ? bffPrefix
              : [bffPrefix];
            const url = req.url;

            if (bffPrefixes.some(prefix => url?.startsWith(prefix))) {
              return false;
            }

            return true;
          },
        },
      },
    },
  };

  // Only works with `enableAsyncEntry`:
  // when both are enabled, `preEntry` should be handled by Modern.js entry code
  // generation (inject into `index.jsx`), not by builder.
  if (
    config.source?.enableAsyncEntry === true &&
    config.source?.enableAsyncPreEntry === true
  ) {
    delete config.source.preEntry;
  }

  modifyOutputConfig(config, appContext);

  return config;
}
