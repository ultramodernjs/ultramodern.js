import { merge } from '@modern-js/runtime-utils/merge';
import { createPluginManager } from '../../manager';
import { initPluginAPI } from '../../runtime/api';
import {
  createRuntimeContext,
  initRuntimeContext,
} from '../../runtime/context';
import type {
  RuntimeContext,
  RuntimePluginAPI,
  RuntimePluginExtends,
} from '../../types/runtime';
import type { RuntimeRunOptions } from './types';

export function run<Extends extends RuntimePluginExtends>({
  config,
  plugins: allPlugins,
  handleSetupResult,
}: RuntimeRunOptions<Extends>) {
  const pluginManager = createPluginManager<
    RuntimePluginAPI<Extends> & Extends['extendApi'],
    RuntimeContext & Extends['extendContext']
  >();
  pluginManager.addPlugins(allPlugins);
  const plugins = pluginManager.getPlugins();
  const runtimeContext = createRuntimeContext<Extends>({
    runtimeContext: initRuntimeContext(),
    config,
    plugins,
  });
  const pluginAPI = initPluginAPI<Extends>({
    context: runtimeContext,
    plugins,
  });
  runtimeContext.pluginAPI = pluginAPI;
  for (const plugin of plugins) {
    const setupResult = plugin.setup?.(pluginAPI);
    handleSetupResult?.(setupResult, pluginAPI);
  }
  const configs = runtimeContext.hooks.config
    .call()
    .filter((entry): entry is NonNullable<typeof entry> => entry != null);
  runtimeContext.config = merge({}, ...configs, runtimeContext.config ?? {});
  return { runtimeContext };
}
