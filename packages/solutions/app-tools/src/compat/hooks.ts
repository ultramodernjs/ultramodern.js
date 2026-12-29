import type {
  CliProgram,
  InternalContext,
  RuntimePluginConfig,
  ServerPluginConfig,
} from '@modern-js/plugin';
import type {
  Entrypoint,
  HtmlPartials,
  NestedRouteForCli,
  PageRoute,
  ServerRoute,
} from '@modern-js/types';
import { getModifyHtmlPartials } from '../plugins/analyze/getHtmlTemplate';
import type { AppTools, AppToolsNormalizedConfig } from '../types/config';
import type { AppToolsHookRunners } from '../types/plugin-base';
import {
  transformHookParams,
  transformHookResult,
  transformHookRunner,
} from './utils';

/**
 * old plugin useHookRunners function result
 */
export function getHookRunners(
  context: InternalContext<AppTools>,
): AppToolsHookRunners {
  const { hooks } = context;
  return {
    /**
     * app tools hooks
     */
    afterPrepare: () => Promise.try(() => hooks.onAfterPrepare.call()),
    deploy: () => Promise.try(() => hooks.deploy.call()),
    _internalRuntimePlugins: (params: {
      entrypoint: Entrypoint;
      plugins: RuntimePluginConfig[];
    }) => Promise.try(() => hooks._internalRuntimePlugins.call(params)),
    _internalServerPlugins: (params: { plugins: ServerPluginConfig[] }) =>
      Promise.try(() => hooks._internalServerPlugins.call(params)),
    checkEntryPoint: (params: { path: string; entry: false | string }) =>
      Promise.try(() => hooks.checkEntryPoint.call(params)),
    modifyEntrypoints: (params: { entrypoints: Entrypoint[] }) =>
      Promise.try(() => hooks.modifyEntrypoints.call(params)),
    modifyFileSystemRoutes: (params: {
      entrypoint: Entrypoint;
      routes: (NestedRouteForCli | PageRoute)[];
    }) => Promise.try(() => hooks.modifyFileSystemRoutes.call(params)),
    modifyServerRoutes: (params: { routes: ServerRoute[] }) =>
      Promise.try(() => hooks.modifyServerRoutes.call(params)),
    generateEntryCode: (params: { entrypoints: Entrypoint[] }) =>
      Promise.try(() => hooks.generateEntryCode.call(params)),
    beforeGenerateRoutes: (params: { entrypoint: Entrypoint; code: string }) =>
      Promise.try(() => hooks.onBeforeGenerateRoutes.call(params)),
    beforePrintInstructions: (params: { instructions: string }) =>
      Promise.try(() => hooks.onBeforePrintInstructions.call(params)),
    // garfish plugin hooks
    appendEntryCode: async (params: {
      entrypoint: Entrypoint;
      code: string;
    }) => {
      const result = await (hooks as any)?.appendEntryCode.call(params);
      return result;
    },
    /**
     * common hooks
     */
    config: () => Promise.try(() => hooks.config.call()),
    resolvedConfig: (params: AppToolsNormalizedConfig) =>
      hooks.modifyResolvedConfig.call(params),
    htmlPartials: async (params: {
      entrypoint: Entrypoint;
      partials: HtmlPartials;
    }) => {
      await hooks.modifyHtmlPartials.call({
        entrypoint: params.entrypoint,
        partials: getModifyHtmlPartials(params.partials),
      });
      return { partials: params.partials };
    },
    commands: (params: { program: CliProgram }) =>
      Promise.try(() => hooks.addCommand.call(params)),
    watchFiles: () => Promise.try(() => hooks.addWatchFiles.call()),
    prepare: () => Promise.try(() => hooks.onPrepare.call()),
    fileChange: (params: {
      filename: string;
      eventType: 'add' | 'change' | 'unlink';
      isPrivate: boolean;
    }) => Promise.try(() => hooks.onFileChanged.call(params)),
    beforeCreateCompiler: (params: { bundlerConfigs?: any[] }) =>
      Promise.try(() => hooks.onBeforeCreateCompiler.call(params as any)),
    afterCreateCompiler: (params: { compiler?: any }) =>
      Promise.try(() => hooks.onAfterCreateCompiler.call(params as any)),
    beforeBuild: (params: { bundlerConfigs?: any[] }) =>
      Promise.try(() => hooks.onBeforeBuild.call(params as any)),
    afterBuild: (params: { stats?: any }) =>
      Promise.try(() => hooks.onAfterBuild.call(params as any)),
    beforeDev: () => Promise.try(() => hooks.onBeforeDev.call()),
    afterDev: (params: { isFirstCompile: boolean }) =>
      Promise.try(() => hooks.onDevCompileDone.call(params as any)),
    beforeDeploy: (options: Record<string, any>) =>
      Promise.try(() => hooks.onBeforeDeploy.call(options)),
    afterDeploy: (options: Record<string, any>) =>
      Promise.try(() => hooks.onAfterDeploy.call(options)),
    beforeExit: () => Promise.try(() => hooks.onBeforeExit.call()),
    beforeRestart: () => Promise.try(() => hooks.onBeforeRestart.call()),
  };
}

export function handleSetupResult(
  setupResult: Record<string, (...args: any) => any>,
  api: Record<string, any>,
) {
  if (!Boolean(setupResult)) {
    return;
  }
  Object.keys(setupResult).forEach(key => {
    const fn = setupResult[key];
    if (typeof fn === 'function') {
      const newAPI = transformHookRunner(key);
      if (newAPI !== undefined && newAPI !== '' && Boolean(api[newAPI])) {
        api[newAPI](async (...params: any) => {
          const { isMultiple, params: transformParams } = transformHookParams(
            key,
            params,
          );
          if (isMultiple) {
            return transformHookResult(key, await fn(...transformParams));
          } else {
            return transformHookResult(key, await fn(transformParams));
          }
        });
      }
    }
  });
}
