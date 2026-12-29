import type { CLIPluginAPI } from '@modern-js/plugin';
import { publishDeployment } from '../plugins/deploy';
import type { AppTools } from '../types';
import { getServerPlugins } from '../utils/loadPlugins';
import type { DeployOptions } from '../utils/types';

export const deploy = async (
  api: CLIPluginAPI<AppTools>,
  options: DeployOptions = {},
) => {
  const hooks = api.getHooks();
  const { metaName } = api.getAppContext();

  await publishDeployment(api, async () => {
    await getServerPlugins(api, metaName);
    await hooks.onBeforeDeploy.call(options);
    await hooks.deploy.call();
    await hooks.onAfterDeploy.call(options);
  });
};
