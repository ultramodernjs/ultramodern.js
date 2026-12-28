import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AppTools, AppToolsAPI } from '@modern-js/app-tools';
import { createAsyncHook, createConfigOptions } from '@modern-js/plugin/cli';
import type { Entrypoint } from '@modern-js/types';
import { fs, NESTED_ROUTE_SPEC_FILE } from '@modern-js/utils';
import { routerPlugin } from '../../src/router/cli';
import { getEntrypointRoutesDir } from '../../src/router/cli/entry';
import {
  handleFileChange,
  handleGeneratorEntryCode,
  handleModifyEntrypoints,
} from '../../src/router/cli/handler';
import { updateNestedRoutesSpec } from '../../src/router/cli/nestedRoutesSpec';

function createApi(appDirectory: string, entrypoints: Entrypoint[]) {
  fs.outputJSONSync(path.join(appDirectory, 'package.json'), {
    name: 'test-app',
  });
  let api: AppToolsAPI | undefined;
  const registryHooks: Pick<
    AppTools['extendHooks'],
    | 'checkEntryPoint'
    | 'modifyEntrypoints'
    | 'generateEntryCode'
    | 'modifyFileSystemRoutes'
    | 'onBeforeGenerateRoutes'
  > = {
    checkEntryPoint: createAsyncHook(),
    modifyEntrypoints: createAsyncHook(),
    generateEntryCode: createAsyncHook(),
    modifyFileSystemRoutes: createAsyncHook(),
    onBeforeGenerateRoutes: createAsyncHook(),
  };
  return createConfigOptions<AppTools>({
    cwd: appDirectory,
    command: 'build',
    configFile: false,
    config: {
      output: {},
      server: { ssr: false, ssrByEntries: {}, ssrByRouteIds: [], rsc: false },
    },
    internalPlugins: [
      {
        name: 'test-router-host',
        registryHooks,
        setup(pluginApi) {
          api = pluginApi;
        },
      },
    ],
  }).then(() => {
    if (api === undefined)
      throw new Error('Router host did not register its API');
    api.updateAppContext({
      entrypoints,
      internalSrcAlias: '@_modern_js_src',
      internalDirectory: path.join(appDirectory, 'node_modules', '.modern-js'),
    });
    return api;
  });
}

function modifiedEntry(entryName: string, entry: string, routesDir?: string) {
  return handleModifyEntrypoints(
    [
      {
        entryName,
        entry,
        absoluteEntryDir: entry,
        isMainEntry: entryName === 'main',
        isAutoMount: true,
      },
    ],
    routesDir,
  ).then(([modified]) => {
    if (modified === undefined)
      throw new Error(`Missing modified entry: ${entryName}`);
    return modified;
  });
}

describe('router cli extension points', () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  test('generates routes for a non-TanStack plugin-owned entry and returns routes by entry', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'modern-router-cli-'));
    const appDirectory = tempDir;
    const srcDirectory = path.join(tempDir, 'src');
    const entryDir = path.join(srcDirectory, 'main');
    const viewsDir = path.join(entryDir, 'views');
    await mkdir(viewsDir, { recursive: true });
    await writeFile(
      path.join(viewsDir, 'layout.tsx'),
      'export default function Layout() { return null; }',
    );
    await writeFile(
      path.join(viewsDir, 'page.tsx'),
      'export default function Page() { return null; }',
    );

    const entrypoint = await modifiedEntry('main', entryDir, 'views');
    const api = await createApi(appDirectory, [entrypoint]);
    api.updateAppContext({
      serverRoutes: [{ entryName: 'main', urlPath: '/' }],
    });
    const routesByEntry = await handleGeneratorEntryCode(api, [entrypoint], {
      entrypointsKey: '@modern-js/plugin-fake-router',
    });

    const { main: routes } = routesByEntry;
    expect(routes).toHaveLength(1);
    const rootRoute = routes?.[0];
    expect(rootRoute).toMatchObject({
      id: 'layout',
      children: [
        expect.objectContaining({
          id: 'page',
          _component: '@_modern_js_src/main/views/page',
        }),
      ],
    });
  });

  test('regenerates only the scoped route entries for file changes', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'modern-router-cli-'));
    const appDirectory = tempDir;
    const srcDirectory = path.join(tempDir, 'src');
    const pluginEntryDir = path.join(srcDirectory, 'main');
    const builtInEntryDir = path.join(srcDirectory, 'dashboard');
    await mkdir(path.join(pluginEntryDir, 'views'), { recursive: true });
    await mkdir(path.join(builtInEntryDir, 'routes'), { recursive: true });

    const pluginEntry = await modifiedEntry('main', pluginEntryDir, 'views');
    const builtInEntry = await modifiedEntry('dashboard', builtInEntryDir);
    const api = await createApi(appDirectory, [pluginEntry, builtInEntry]);

    type Regenerate = NonNullable<
      NonNullable<Parameters<typeof handleFileChange>[2]>['regenerate']
    >;
    const regeneratePlugin = rstest
      .fn<Regenerate>()
      .mockResolvedValue(undefined);
    const regenerateBuiltIn = rstest
      .fn<Regenerate>()
      .mockResolvedValue(undefined);
    const filename = path.relative(
      appDirectory,
      path.join(pluginEntryDir, 'views', 'page.tsx'),
    );

    await handleFileChange(
      api,
      { filename, eventType: 'add' },
      {
        entrypointsKey: 'fake-router-file-change',
        includeEntry: entrypoint =>
          getEntrypointRoutesDir(entrypoint) === 'views',
        regenerate: regeneratePlugin,
      },
    );
    await handleFileChange(
      api,
      { filename, eventType: 'add' },
      {
        entrypointsKey: 'built-in-router',
        includeEntry: entrypoint =>
          getEntrypointRoutesDir(entrypoint) === 'routes',
        regenerate: regenerateBuiltIn,
      },
    );

    expect(regeneratePlugin).toHaveBeenCalledTimes(1);
    const pluginRegenerateParams = regeneratePlugin.mock.calls[0]?.[0];
    if (pluginRegenerateParams === undefined)
      throw new Error('Missing regeneration parameters');
    expect(pluginRegenerateParams.entrypoints).toHaveLength(1);
    expect(pluginRegenerateParams.entrypoints[0]).toMatchObject({
      entryName: pluginEntry.entryName,
      nestedRoutesEntry: pluginEntry.nestedRoutesEntry,
    });
    expect(regenerateBuiltIn).not.toHaveBeenCalled();
  });

  test('built-in router ignores plugin-owned routes and merges route spec json', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'modern-router-cli-'));
    const appDirectory = tempDir;
    const srcDirectory = path.join(tempDir, 'src');
    const distDirectory = path.join(tempDir, 'dist');
    const pluginEntryDir = path.join(srcDirectory, 'main');
    const builtInEntryDir = path.join(srcDirectory, 'dashboard');
    await mkdir(path.join(pluginEntryDir, 'views'), { recursive: true });
    await mkdir(path.join(builtInEntryDir, 'routes'), { recursive: true });

    const pluginEntry = await modifiedEntry('main', pluginEntryDir, 'views');
    const builtInEntry = await modifiedEntry('dashboard', builtInEntryDir);
    const api = await createApi(appDirectory, [pluginEntry, builtInEntry]);

    api.updateAppContext({
      distDirectory,
      runtimeConfigFile: 'modern.runtime',
      serverRoutes: [{ entryName: 'dashboard', urlPath: '/dashboard' }],
    });
    await routerPlugin().setup?.(api);
    const hooks = api.getHooks();
    const [routerConfig] = await hooks.config.call();
    const include = routerConfig?.source?.include;
    if (!Array.isArray(include))
      throw new Error('Missing router source includes');
    expect(
      include.some(
        (item: unknown) =>
          item instanceof RegExp && item.test('/node_modules/react-router/'),
      ),
    ).toBe(true);
    expect(
      include.some(
        (item: unknown) =>
          item instanceof RegExp &&
          item.test('/node_modules/react-router-dom/'),
      ),
    ).toBe(false);

    const specPath = path.join(distDirectory, NESTED_ROUTE_SPEC_FILE);
    fs.outputJSONSync(specPath, {
      main: [{ id: 'plugin-owned-route' }],
    });

    await hooks.modifyFileSystemRoutes.call({
      entrypoint: pluginEntry,
      routes: [{ id: 'plugin-route', type: 'nested', origin: 'file-system' }],
    });
    await hooks.modifyFileSystemRoutes.call({
      entrypoint: builtInEntry,
      routes: [
        {
          id: 'dashboard-route',
          type: 'nested',
          origin: 'file-system',
        },
      ],
    });
    await hooks.onBeforeGenerateRoutes.call({
      entrypoint: builtInEntry,
      code: '',
    });

    expect(await fs.readJSON(specPath)).toEqual({
      main: [{ id: 'plugin-owned-route' }],
      dashboard: [
        {
          id: 'dashboard-route',
          type: 'nested',
          origin: 'file-system',
        },
      ],
    });
  });

  test('atomically conserves built-in and TanStack routes', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'modern-router-cli-'));
    const specPath = path.join(tempDir, 'dist', NESTED_ROUTE_SPEC_FILE);

    fs.outputJSONSync(specPath, {
      existing: [{ id: 'keep-me' }],
    });
    await Promise.all([
      updateNestedRoutesSpec(specPath, {
        dashboard: [{ id: 'built-in-route' }],
      }),
      updateNestedRoutesSpec(specPath, {
        main: [{ id: 'tanstack-route' }],
      }),
    ]);

    expect(await fs.readJSON(specPath)).toEqual({
      existing: [{ id: 'keep-me' }],
      dashboard: [{ id: 'built-in-route' }],
      main: [{ id: 'tanstack-route' }],
    });
  });

  test('snapshots nested route updates before the async write queue runs', async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'modern-router-cli-'));
    const specPath = path.join(tempDir, 'dist', NESTED_ROUTE_SPEC_FILE);
    const nextRoutes: { main: { id: string }[]; late?: { id: string }[] } = {
      main: [{ id: 'initial-route' }],
    };

    const update = updateNestedRoutesSpec(specPath, nextRoutes);

    nextRoutes.main.push({ id: 'late-route' });
    nextRoutes.late = [{ id: 'late-entry' }];

    await update;

    expect(await fs.readJSON(specPath)).toEqual({
      main: [{ id: 'initial-route' }],
    });
  });
});
