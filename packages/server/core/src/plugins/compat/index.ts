import { createAsyncPipelineHook } from '@modern-js/plugin';
import type {
  AfterMatchFn,
  AfterRenderFn,
  AfterStreamingRenderContextFn,
  HandleErrorFn,
  PrepareApiServerFn,
  PrepareWebServerFn,
  ServerPlugin,
} from '../../types';
import { getHookRunners } from './hooks';

export { handleSetupResult } from './hooks';
export const compatPlugin = (): ServerPlugin => ({
  name: '@modern-js/server-compat',
  registryHooks: {
    handleError: createAsyncPipelineHook<HandleErrorFn>(),
    prepareWebServer: createAsyncPipelineHook<PrepareWebServerFn>(),
    prepareApiServer: createAsyncPipelineHook<PrepareApiServerFn>(),
    afterMatch: createAsyncPipelineHook<AfterMatchFn>(),
    afterRender: createAsyncPipelineHook<AfterRenderFn>(),
    afterStreamingRender:
      createAsyncPipelineHook<AfterStreamingRenderContextFn>(),
  },
  _registryApi: (getServerContext, updateServerContext) => {
    const getInternalContext = () => getServerContext()._internalContext!;
    return {
      useConfigContext: () => getInternalContext().config,
      useAppContext: () => {
        const { _internalContext, ...serverContext } = getServerContext();
        return serverContext;
      },
      setAppContext: context => updateServerContext(context),
      useHookRunners: () => getHookRunners(getInternalContext()),
    };
  },
  setup: () => {},
});
