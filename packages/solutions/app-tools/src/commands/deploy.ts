import type { CLIPluginAPI } from '@modern-js/plugin';
import { publishDeployment } from '../plugins/deploy';
import type { AppTools } from '../types';
import { getServerPlugins } from '../utils/loadPlugins';
import type { DeployOptions } from '../utils/types';

export const deploy = (
  api: CLIPluginAPI<AppTools>,
  options: DeployOptions = {},
) => {
  const hooks = api.getHooks();
  const { metaName } = api.getAppContext();

  return publishDeployment(api, () =>
    getServerPlugins(api, metaName)
      .then(() => hooks.onBeforeDeploy.call(options))
      .then(() => hooks.deploy.call())
      .then(() => hooks.onAfterDeploy.call(options)),
  );
};
