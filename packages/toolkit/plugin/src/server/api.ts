import { createDebugger } from '@modern-js/utils/cli-common';
import { assign } from '@modern-js/utils/lodash';
import type { PluginHook } from '../types';
import type { PluginManager } from '../types/plugin';
import type { ServerPluginAPI } from '../types/server/api';
import type {
  InternalServerContext,
  ServerContext,
} from '../types/server/context';
import type { ServerPluginExtends } from '../types/server/plugin';
import type { DeepPartial } from '../types/utils';

export const debug: ReturnType<typeof createDebugger> =
  createDebugger('plugin-server-v2');

export function initPluginAPI<Extends extends ServerPluginExtends>({
  context,
  pluginManager,
}: {
  context: InternalServerContext<Extends>;
  pluginManager: PluginManager;
}): ServerPluginAPI<Extends> {
  const { hooks, extendsHooks, plugins } = context;
  function getServerContext() {
    if (Boolean(context)) {
      const {
        hooks: _hooks,
        extendsHooks: _extendsHooks,
        config: _config,
        pluginAPI: _pluginAPI,
        ...serverContext
      } = context;
      serverContext._internalContext = context;
      return serverContext as ServerContext<Extends> & Extends['extendContext'];
    }
    throw new Error('Cannot access context');
  }

  function getConfig() {
    if (Boolean(context.config)) {
      return context.config;
    }
    throw new Error('Cannot access config');
  }

  function getHooks() {
    return context.hooks;
  }

  const extendsPluginApi: Partial<Record<string, (...args: any[]) => any>> = {};

  plugins.forEach(plugin => {
    const { _registryApi } = plugin;
    if (_registryApi != null) {
      const apis = _registryApi(getServerContext, updateServerContext);
      Object.keys(apis).forEach(apiName => {
        extendsPluginApi[apiName] = apis[apiName];
      });
    }
  });

  if (extendsHooks != null) {
    const registry: Record<
      string,
      PluginHook<(...args: any[]) => any>
    > = extendsHooks;
    Object.keys(registry).forEach(hookName => {
      const hook = registry[hookName];
      if (hook === undefined) {
        throw new TypeError(`Missing registered hook: ${hookName}`);
      }
      extendsPluginApi[hookName] = hook.tap;
    });
  }

  function updateServerContext(
    updateContext: DeepPartial<ServerContext<Extends>>,
  ) {
    context = assign(context, updateContext);
  }

  // TODO: Add type in next major version when remove `Proxy`
  const pluginAPI = {
    isPluginExists: pluginManager.isPluginExists,
    getServerContext,
    getServerConfig: getConfig,
    getHooks,
    updateServerContext,

    modifyConfig: hooks.modifyConfig.tap,
    onPrepare: hooks.onPrepare.tap,
    onReset: hooks.onReset.tap,
    ...extendsPluginApi,
  };

  if (typeof Proxy === 'undefined') {
    return pluginAPI as ServerPluginAPI<Extends>;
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
        debug(`api.${prop.toString()} not exist`);
      };
    },
  }) as ServerPluginAPI<Extends>;
}
