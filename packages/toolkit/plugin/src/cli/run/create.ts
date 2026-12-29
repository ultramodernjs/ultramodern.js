import { createDebugger, logger } from '@modern-js/utils';
import { program } from '@modern-js/utils/commander';
import { loadEnv } from '@rsbuild/core';
import { createPluginManager } from '../../manager';
import type { CLIPluginAPI } from '../../types/cli/api';
import type { AppContext, InternalContext } from '../../types/cli/context';
import type { CLIPlugin, CLIPluginExtends } from '../../types/cli/plugin';
import type { DeepPartial } from '../../types/utils';
import { initPluginAPI } from '../api';
import { createContext, initAppContext } from '../context';
import { createLoadedConfig } from './config/createLoadedConfig';
import { createResolveConfig } from './config/createResolvedConfig';
import type { CLIRunOptions } from './types';
import { checkIsDuplicationPlugin } from './utils/checkIsDuplicationPlugin';
import { initCommandsMap, setProgramVersion } from './utils/commander';
import { createFileWatcher } from './utils/createFileWatcher';
import { initAppDir } from './utils/initAppDir';

const debug = createDebugger('plugin');

export function cliEnvOptions(
  metaName: string,
  env: Readonly<Record<string, string | undefined>>,
) {
  const prefix =
    metaName === 'modern-js' ? 'MODERN_' : `${metaName.toUpperCase()}_`;
  const override = env[`${prefix}ENV`];
  const mode =
    override === undefined || override === '' ? env['NODE_ENV'] : override;
  return { prefixes: [prefix], mode: mode ?? '' };
}

export const createCli = <Extends extends CLIPluginExtends>() => {
  let initOptions: CLIRunOptions<Extends>;
  const pluginManager = createPluginManager<
    CLIPluginAPI<Extends> & Extends['extendApi'],
    AppContext<Extends> & Extends['extendContext']
  >();
  const existListenerMap = new Map();

  function createExistListener(
    event: string,
    context: InternalContext<Extends>,
  ) {
    return async function (err: unknown) {
      await context.hooks.onBeforeExit.call();

      let hasError = false;

      if (err instanceof Error) {
        logger.error(err.stack);
        hasError = true;
      } else if (
        Boolean(err) &&
        (event === 'unhandledRejection' || event === 'uncaughtException')
      ) {
        // We should not pass it, if err is not instanceof Error.
        // We can use `console.trace` to follow it call stack,
        console.trace('Unknown Error', err);
        hasError = true;
      }

      process.nextTick(() => {
        process.exit(hasError ? 1 : 0);
      });
    };
  }

  async function init(options: CLIRunOptions<Extends>) {
    pluginManager.clear();
    initOptions = options;
    const {
      metaName = 'modern-js',
      configFile,
      config,
      command,
      version,
      internalPlugins,
      handleSetupResult,
    } = options;

    const appDirectory = await initAppDir(options?.cwd);

    initCommandsMap();

    setProgramVersion(version);

    loadEnv({ cwd: appDirectory, ...cliEnvOptions(metaName, process.env) });

    const loaded = await createLoadedConfig<Extends['config']>(
      appDirectory,
      configFile,
      config,
    );

    const allPlugins = [
      ...(internalPlugins || []),
      ...((loaded.config as unknown as { plugins: CLIPlugin<Extends>[] })
        .plugins || []),
    ];
    checkIsDuplicationPlugin(allPlugins.map(plugin => plugin.name));

    pluginManager.addPlugins(allPlugins);

    const plugins = await pluginManager.getPlugins();

    debug(
      'CLI Plugins:',
      plugins.map(p => p.name),
    );

    const context = await createContext<Extends>({
      appContext: initAppContext<Extends>({
        packageName: loaded.packageName,
        configFile: loaded.configFile,
        command: command,
        appDirectory,
        plugins,
        metaName,
      }),
      config: loaded.config,
      normalizedConfig: {},
    });

    const pluginAPI = initPluginAPI<Extends>({
      context,
      pluginManager,
    });

    context.pluginAPI = pluginAPI;

    for (const plugin of plugins) {
      const setupResult = await plugin.setup?.(pluginAPI);
      if (handleSetupResult != null) {
        await handleSetupResult(setupResult, pluginAPI);
      }
    }

    ['SIGINT', 'SIGTERM', 'unhandledRejection', 'uncaughtException'].forEach(
      event => {
        if (existListenerMap.has(event)) {
          process.off(event, existListenerMap.get(event));
        }
        const existListener = createExistListener(event, context);
        existListenerMap.set(event, existListener);
        process.on(event, existListener);
      },
    );

    const extraConfigs = await context.hooks.config.call();

    const normalizedConfig = await createResolveConfig<
      Extends['config'],
      Extends['normalizedConfig']
    >(loaded, extraConfigs as DeepPartial<Extends['config']>[]);

    const resolved =
      await context.hooks.modifyResolvedConfig.call(normalizedConfig);

    context.normalizedConfig = resolved || normalizedConfig;

    await pluginAPI.updateAppContext(context);

    await context.hooks.onPrepare.call();

    // compat old modernjs hook
    await (context.hooks as any)?.onAfterPrepare?.call();

    return { appContext: context };
  }
  async function run(options: CLIRunOptions<Extends>) {
    const { appContext } = await init(options);
    await appContext.hooks.addCommand.call({ program: initCommandsMap() });

    await createFileWatcher(appContext);

    program.parse(process.argv);
    if (!Boolean(program.commands?.length)) {
      logger.warn(
        'No command found, please make sure you have registered plugins correctly.',
      );
    }
  }
  /** Detach this host's process handlers after its lifecycle cleanup. */
  function dispose() {
    for (const [event, listener] of existListenerMap) {
      process.off(event, listener);
    }
    existListenerMap.clear();
  }
  return {
    init,
    run,
    dispose,
    getPrevInitOptions: () => initOptions,
  };
};

type UselessOptions = 'handleSetupResult' | 'command';

type CreateConfigOption<Extends extends CLIPluginExtends> = Omit<
  CLIRunOptions<Extends>,
  UselessOptions
> & {
  command: string;
  modifyModernConfig?: (
    config: Extends['config'],
  ) => Extends['config'] | Promise<Extends['config']>;
};

export const createConfigOptions = async <Extends extends CLIPluginExtends>(
  options: CreateConfigOption<Extends>,
) => {
  const pluginManager = createPluginManager<
    CLIPluginAPI<Extends> & Extends['extendApi'],
    AppContext<Extends> & Extends['extendContext']
  >();
  pluginManager.clear();

  const { configFile, cwd, metaName = 'modern-js', command } = options;
  const appDirectory = await initAppDir(cwd);

  const loaded = await createLoadedConfig<Extends['config']>(
    appDirectory,
    configFile,
    options.config,
  );

  loaded.config =
    options.modifyModernConfig != null
      ? await options.modifyModernConfig(loaded.config || {})
      : loaded.config;

  const allPlugins = [
    ...(options.internalPlugins || []),
    ...((loaded.config as unknown as { plugins: CLIPlugin<Extends>[] })
      .plugins || []),
  ];
  checkIsDuplicationPlugin(allPlugins.map(plugin => plugin.name));
  pluginManager.addPlugins(allPlugins);
  const plugins = await pluginManager.getPlugins();

  const context = await createContext<Extends>({
    appContext: initAppContext<Extends>({
      packageName: loaded.packageName,
      configFile: loaded.configFile,
      appDirectory,
      command,
      plugins,
      metaName,
    }),
    config: loaded.config,
    normalizedConfig: {},
  });

  const pluginAPI = initPluginAPI<Extends>({
    context,
    pluginManager,
  });
  context.pluginAPI = pluginAPI;
  // In storybook scenario, we don't need to support old modernjs plugin apis
  for (const plugin of plugins) {
    await plugin.setup?.(pluginAPI);
  }

  const extraConfigs = await context.hooks.config.call();

  const normalizedConfig = await createResolveConfig<
    Extends['config'],
    Extends['normalizedConfig']
  >(loaded, extraConfigs as DeepPartial<Extends['config']>[]);

  const resolved =
    await context.hooks.modifyResolvedConfig.call(normalizedConfig);

  const finalConfig = resolved || normalizedConfig;
  context.normalizedConfig = finalConfig;
  await pluginAPI.updateAppContext(context);

  return {
    config: finalConfig,
    getAppContext: () => pluginAPI.getAppContext(),
  };
};

export const createStorybookOptions = <Extends extends CLIPluginExtends>(
  options: Omit<CreateConfigOption<Extends>, 'command'>,
) =>
  createConfigOptions({
    ...options,
    command: 'storybook',
  });
