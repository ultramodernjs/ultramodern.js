import { createCloudflarePreset } from '@modern-js/app-tools-extensions/cloudflare';
import {
  getDeployingTarget,
  getDeployStagingDirectory,
  resolveDeployOutputDirectory,
  withDeployOutput,
} from '@modern-js/app-tools-extensions/deploy-output/target';
import { chalk, logger } from '@modern-js/utils';
import type {
  AppTools,
  AppToolsNormalizedConfig,
  CliPlugin,
} from '../../types';
import type { DeployTarget } from '../../types/config/deploy';
import type { AppToolsContext } from '../../types/plugin';
import { createGhPagesPreset } from './platforms/gh-pages';
import { createNetlifyPreset } from './platforms/netlify';
import { createNodePreset } from './platforms/node';
import { createVercelPreset } from './platforms/vercel';
import type { PluginAPI } from './types';
import { getProjectUsage } from './utils';

const deployPresets = {
  node: createNodePreset,
  vercel: createVercelPreset,
  netlify: createNetlifyPreset,
  ghPages: createGhPagesPreset,
  cloudflare: createCloudflarePreset,
};

// Only advertise a preview after the last hook and the publication swap.
export function publishDeployment(
  api: PluginAPI,
  runHooks: () => Promise<void>,
) {
  return withDeployOutput(api, runHooks).then(target => {
    if (target !== 'node') return;
    const root = resolveDeployOutputDirectory('.', target).replace(/\\/g, '/');
    logger.log(`Static directory: ${chalk.blue(`${root}/static`)}`);
    logger.log(
      `You can preview this build by ${chalk.blue(`node ${root}/index.js`)}`,
    );
  });
}

function getDeployPreset(
  appContext: AppToolsContext,
  modernConfig: AppToolsNormalizedConfig,
  deployTarget: DeployTarget,
  api: PluginAPI,
) {
  const { appDirectory, distDirectory, metaName } = appContext;
  const { useSSR, useAPI, useWebServer } = getProjectUsage(
    appDirectory,
    distDirectory,
    metaName,
  );
  const needModernServer = useSSR || useAPI || useWebServer;

  const options = { appContext, modernConfig, needModernServer, api };
  if (deployTarget === 'node' || deployTarget === 'ghPages') {
    return deployPresets[deployTarget]({
      ...options,
      outputDirectory: getDeployStagingDirectory(appContext, deployTarget),
    });
  }
  return deployPresets[deployTarget](options);
}

export default (): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-deploy',
  setup: api => {
    api.deploy(async () => {
      const appContext = api.getAppContext();
      const deployTarget = getDeployingTarget(appContext);
      if (deployTarget === undefined) {
        return;
      }
      const deployPreset = getDeployPreset(
        appContext,
        api.getNormalizedConfig(),
        deployTarget,
        api,
      );

      deployPreset?.prepare && (await deployPreset?.prepare());
      deployPreset?.writeOutput && (await deployPreset?.writeOutput());
      deployPreset?.genEntry && (await deployPreset?.genEntry());
      deployPreset?.end && (await deployPreset?.end());
    });
  },
});
