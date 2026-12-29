import type { InternalServerContext, ResetEvent } from '@modern-js/plugin';
import type {
  AfterMatchContext,
  AfterRenderContext,
  AfterStreamingRenderContext,
} from '@modern-js/types';
import type {
  APIServerStartInput,
  ServerConfig,
  ServerPluginExtends,
  WebServerStartInput,
} from '../../types';
/**
 * old plugin useHookRunners function result
 */
export function getHookRunners(
  context: InternalServerContext<ServerPluginExtends>,
): Record<string, any> {
  const { hooks } = context;
  return {
    config: (params: ServerConfig) => hooks.modifyConfig.call(params),
    prepare: () => hooks.onPrepare.call(),
    reset: (params: { event: ResetEvent }) => hooks.onReset.call(params),
    prepareWebServer: (input: WebServerStartInput) =>
      hooks.prepareWebServer.call(input),
    prepareApiServer: (input: APIServerStartInput) =>
      hooks.prepareApiServer.call(input),
    afterMatch: (ctx: AfterMatchContext) => hooks.afterMatch.call(ctx),
    afterRender: (ctx: AfterRenderContext) => hooks.afterRender.call(ctx),
    afterStreamingRender: (ctx: AfterStreamingRenderContext) =>
      hooks.afterStreamingRender.call(ctx),
  };
}

export function transformHookRunner(hookRunnerName: string) {
  switch (hookRunnerName) {
    case 'config':
      return 'modifyConfig';
    case 'prepare':
      return 'onPrepare';
    case 'reset':
      return 'onReset';
    default:
      return hookRunnerName;
  }
}
export function handleSetupResult(
  setupResult: Record<string, (...args: any) => any>,
  api: Record<string, any>,
) {
  if (setupResult == null) {
    return;
  }
  Object.keys(setupResult).forEach(key => {
    const fn = setupResult[key];
    if (typeof fn === 'function') {
      const newAPI = transformHookRunner(key);
      if (Boolean(api[newAPI])) {
        api[newAPI]((...params: any) => {
          const res = fn(...params);
          return res;
        });
      }
    }
  });
}
