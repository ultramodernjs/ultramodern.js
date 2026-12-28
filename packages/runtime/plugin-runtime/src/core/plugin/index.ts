import type {
  RuntimePlugin as BaseRuntimePlugin,
  Plugin,
  RuntimePluginExtends,
} from '@modern-js/plugin';
import type { InternalRuntimeContext } from '@modern-js/plugin/runtime';
import { runtime } from '@modern-js/plugin/runtime';
import { setGlobalInternalRuntimeContext } from '@modern-js/runtime/context';
import { merge } from '@modern-js/runtime-utils/merge';
import { compatPlugin } from '../compat';
import { handleSetupResult } from '../compat/hooks';
import { requestContextPlugin } from '../compat/requestContext';
import type { RuntimeConfig, RuntimeExtends, RuntimePlugin } from './types';

export type { RuntimePlugin };

export function registerPlugin<Extension extends RuntimePluginExtends = {}>(
  internalPlugins: (BaseRuntimePlugin<{}> | RuntimePlugin<Extension>)[],
  runtimeConfig?: RuntimeConfig,
): InternalRuntimeContext<RuntimeExtends> {
  const { plugins = [] } = runtimeConfig || {};
  const { runtimeContext } = runtime.run({
    plugins: [
      compatPlugin(),
      requestContextPlugin(),
      ...internalPlugins,
      ...plugins,
    ] as Plugin[],
    config: runtimeConfig || {},
    handleSetupResult,
  });
  const internalRuntimeContext =
    runtimeContext as unknown as InternalRuntimeContext<RuntimeExtends>;
  setGlobalInternalRuntimeContext(
    internalRuntimeContext as unknown as Parameters<
      typeof setGlobalInternalRuntimeContext
    >[0],
  );
  return internalRuntimeContext;
}

export function mergeConfig(
  config: Record<string, any>,
  ...otherConfig: Record<string, any>[]
) {
  return merge({}, config, ...otherConfig);
}
