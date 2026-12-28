import type {
  InternalRuntimeContext,
  RuntimeContext,
} from '../types/runtime/context';
import type {
  RuntimePlugin,
  RuntimePluginExtends,
} from '../types/runtime/plugin';
import { initHooks } from './hooks';

export interface RuntimeConfig<Extends extends RuntimePluginExtends> {
  plugins?: RuntimePlugin<Extends>[];
}

export function initRuntimeContext(): RuntimeContext {
  return {};
}

export function createRuntimeContext<Extends extends RuntimePluginExtends>({
  runtimeContext,
  config,
  plugins,
}: {
  runtimeContext: RuntimeContext & Extends['extendContext'];
  config: Extends['config'];
  plugins: RuntimePlugin<Extends>[];
}): InternalRuntimeContext<Extends> {
  const extendsHooks: NonNullable<RuntimePlugin<Extends>['registryHooks']> = {};
  plugins.forEach(plugin => {
    const { registryHooks = {} } = plugin;
    Object.assign(extendsHooks, registryHooks);
  });
  return {
    ...runtimeContext,
    hooks: {
      ...initHooks<
        Extends['config'],
        RuntimeContext & Extends['extendContext']
      >(),
      ...extendsHooks,
    },
    extendsHooks,
    config,
  };
}
