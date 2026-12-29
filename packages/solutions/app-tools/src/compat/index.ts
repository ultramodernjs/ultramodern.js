import type { AppTools, CliPlugin } from '../types';
import { getHookRunners } from './hooks';

export const compatPlugin = (): CliPlugin<AppTools> => ({
  name: '@modern-js/app-tools-compat',
  _registryApi: (getAppContext, updateAppContext) => {
    const getInternalContext = () => getAppContext()._internalContext!;
    return {
      useAppContext: () => {
        const { _internalContext, ...appContext } = getAppContext();
        return appContext;
      },
      setAppContext: context => updateAppContext(context),
      useConfigContext: () => getInternalContext().config,
      useResolvedConfigContext: () => getInternalContext().normalizedConfig,
      useHookRunners: () => getHookRunners(getInternalContext()),
    };
  },
  setup: api => {
    api.updateAppContext({
      toolsType: 'app-tools',
    });
  },
});
