import type { AppTools, CliPlugin } from '@modern-js/app-tools';
import { createAsyncHook, createPluginManager } from '@modern-js/plugin';
import type { CLIPluginAPI } from '@modern-js/plugin/cli';
import { rstest } from '@rstest/core';
import { composeReactRenderer } from '../../src/renderers/react/composition';

type WorkerBuilder = {
  build: () => Promise<void>;
  removePlugins: (names: string[]) => void;
};
const createBuilderGenerator = rstest.hoisted(() =>
  rstest.fn<() => Promise<() => Promise<WorkerBuilder>>>(),
);
rstest.mock('@modern-js/app-tools/builder', () => ({ createBuilderGenerator }));

const getPlugin = () => {
  const plugin = composeReactRenderer().usePlugins?.find(
    candidate => candidate.name === '@modern-js/headless-cloudflare-worker',
  );
  if (plugin == null) {
    throw new Error('Headless Cloudflare worker plugin is missing.');
  }
  return plugin;
};

describe('headless Cloudflare worker build', () => {
  it('awaits the worker compiler before the release-envelope hook', async () => {
    const events: string[] = [];
    const removePlugins = rstest.fn((names: string[]) => {
      expect(names).toEqual(['builder-plugin-adapter-modern-ssr']);
      events.push('remove-ui-ssr');
    });
    const build = rstest.fn(async () => {
      events.push('worker');
    });
    createBuilderGenerator.mockResolvedValue(
      rstest.fn().mockResolvedValue({ build, removePlugins }),
    );
    const releaseProbe: CliPlugin<AppTools> = {
      name: '@modern-js/ultramodern-release-envelope',
      setup(api) {
        api.onAfterBuild(async () => {
          events.push('envelope');
        });
      },
    };
    const manager = createPluginManager<CLIPluginAPI<AppTools>>();
    manager.addPlugins([getPlugin(), releaseProbe]);
    const plugins = manager.getPlugins();
    expect(plugins.map(plugin => plugin.name)).toEqual([
      '@modern-js/headless-cloudflare-worker',
      '@modern-js/ultramodern-release-envelope',
    ]);
    const composedManager = createPluginManager<CLIPluginAPI<AppTools>>();
    composedManager.addPlugins([composeReactRenderer()]);
    const composedNames = composedManager
      .getPlugins()
      .map(plugin => plugin.name);
    expect(
      composedNames.indexOf('@modern-js/headless-cloudflare-worker'),
    ).toBeLessThan(
      composedNames.indexOf('@modern-js/ultramodern-release-envelope'),
    );

    const onAfterBuild = createAsyncHook<() => Promise<void>>();
    const api = {
      getAppContext: () => ({
        apiOnly: true,
        appDirectory: '/app',
        deployTarget: { target: 'cloudflare', explicit: true },
      }),
      getNormalizedConfig: () => ({}),
      onAfterBuild: onAfterBuild.tap,
    } as unknown as CLIPluginAPI<AppTools>;
    for (const plugin of plugins) {
      await plugin.setup?.(api);
    }
    await onAfterBuild.call();

    expect(events).toEqual(['remove-ui-ssr', 'worker', 'envelope']);
  });

  it('uses the native builder once for API-only Cloudflare before release validation', async () => {
    const build = rstest
      .fn<() => Promise<undefined>>()
      .mockResolvedValue(undefined);
    const removePlugins = rstest.fn(() => undefined);
    const createBuilder = rstest.fn(async () => ({ build, removePlugins }));
    createBuilderGenerator.mockResolvedValue(createBuilder);
    const appContext = {
      apiOnly: true,
      appDirectory: '/app',
      deployTarget: { target: 'cloudflare', explicit: true },
    };
    const normalizedConfig = {};
    let onAfterBuild: (() => Promise<void>) | undefined;
    const plugin = getPlugin();
    expect(plugin.post).toContain('@modern-js/ultramodern-release-envelope');
    await plugin.setup?.({
      getAppContext: () => appContext,
      getNormalizedConfig: () => normalizedConfig,
      onAfterBuild: (handler: () => Promise<void>) => {
        onAfterBuild = handler;
      },
    } as unknown as CLIPluginAPI<AppTools>);

    await onAfterBuild?.();

    expect(createBuilder).toHaveBeenCalledWith({
      appContext,
      normalizedConfig,
    });
    expect(removePlugins).toHaveBeenCalledOnce();
    expect(removePlugins).toHaveBeenCalledWith([
      'builder-plugin-adapter-modern-ssr',
    ]);
    expect(build).toHaveBeenCalledOnce();
  });

  it.each([
    { apiOnly: false, target: 'cloudflare' },
    { apiOnly: true, target: 'node' },
  ])(
    'does not build a worker for $target with apiOnly=$apiOnly',
    async ({ apiOnly, target }) => {
      createBuilderGenerator.mockClear();
      let onAfterBuild: (() => Promise<void>) | undefined;
      await getPlugin().setup?.({
        getAppContext: () => ({
          apiOnly,
          deployTarget: { target, explicit: true },
        }),
        getNormalizedConfig: () => ({}),
        onAfterBuild: (handler: () => Promise<void>) => {
          onAfterBuild = handler;
        },
      } as unknown as CLIPluginAPI<AppTools>);

      await onAfterBuild?.();

      expect(createBuilderGenerator).not.toHaveBeenCalled();
    },
  );
});
