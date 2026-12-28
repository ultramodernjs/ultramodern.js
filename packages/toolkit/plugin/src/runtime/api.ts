import { merge } from '@modern-js/runtime-utils/merge';
import type { RuntimePluginAPI } from '../types/runtime/api';
import type {
  InternalRuntimeContext,
  RuntimeContext,
} from '../types/runtime/context';
import type {
  RuntimePlugin,
  RuntimePluginExtends,
} from '../types/runtime/plugin';
import type { DeepPartial } from '../types/utils';

export function initPluginAPI<Extends extends RuntimePluginExtends>({
  context,
  plugins,
}: {
  context: InternalRuntimeContext<Extends>;
  plugins: RuntimePlugin<Extends>[];
}): RuntimePluginAPI<Extends> {
  const { hooks, extendsHooks } = context;

  function getRuntimeContext() {
    const {
      hooks: _hooks,
      extendsHooks: _extendsHooks,
      config: _config,
      pluginAPI: _pluginAPI,
      ...runtimeContext
    } = context;
    runtimeContext._internalContext = context;
    return runtimeContext as RuntimeContext & Extends['extendContext'];
  }

  function updateRuntimeContext(
    updateContext: DeepPartial<RuntimeContext & Extends['extendContext']>,
  ) {
    context = merge(context, updateContext);
  }

  function getHooks() {
    return {
      ...hooks,
      ...extendsHooks,
    };
  }

  function getRuntimeConfig() {
    if (context.config !== undefined) {
      return context.config;
    }
    throw new Error('Cannot access config');
  }

  const extendsPluginApi: ReturnType<
    NonNullable<RuntimePlugin<Extends>['_registryApi']>
  > = {};
  for (const { _registryApi } of plugins) {
    if (_registryApi !== undefined) {
      Object.assign(
        extendsPluginApi,
        _registryApi(getRuntimeContext, updateRuntimeContext),
      );
    }
  }

  const registeredHooks: NonNullable<RuntimePlugin<Extends>['registryHooks']> =
    extendsHooks ?? {};
  for (const [hookName, hook] of Object.entries(registeredHooks)) {
    extendsPluginApi[hookName] = hook.tap;
  }

  const pluginAPI = {
    updateRuntimeContext,
    getHooks,
    getRuntimeConfig,
    config: hooks.config.tap,
    onBeforeRender: hooks.onBeforeRender.tap,
    onRenderPrepared: hooks.onRenderPrepared.tap,
    onRequestEnd: hooks.onRequestEnd.tap,
    wrapRoot: hooks.wrapRoot.tap,
    resolveComponent: hooks.resolveComponent.tap,
    pickContext: hooks.pickContext.tap,
    transformRuntimeContext: hooks.transformRuntimeContext.tap,
    extendStringSSRCollectors: hooks.extendStringSSRCollectors.tap,
    extendStreamSSR: hooks.extendStreamSSR.tap,
    ...extendsPluginApi,
  };

  if (typeof Proxy === 'undefined') {
    return pluginAPI as RuntimePluginAPI<Extends>;
  }

  return new Proxy(pluginAPI, {
    get(target: Record<string, any>, prop: string) {
      // hack then function to fix p-defer handle error
      if (prop === 'then') {
        return undefined;
      }
      if (prop in target) {
        return target[prop];
      }
      return () => {
        console.warn(`api.${prop.toString()} not exist`);
      };
    },
  }) as RuntimePluginAPI<Extends>;
}
