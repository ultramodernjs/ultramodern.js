import os from 'node:os';
import { createAsyncHook, createPluginManager } from '@modern-js/plugin';
import { fs, upath } from '@modern-js/utils';
import { createRsbuild } from '@rsbuild/core';
import { ssgPlugin } from '../../../cli/plugin-ssg/src';
import {
  readJSONSpec,
  writeJSONSpec,
} from '../../../cli/plugin-ssg/src/libs/util';
import { createServer } from '../../../cli/plugin-ssg/src/server';
import { readStaticDocuments } from '../src/deploy-output/static-documents';
import { emitFrameworkMicroVerticalReleaseEnvelope } from '../src/release-envelope/framework-output';
import {
  createUltramodernReleaseEnvelopePlugin,
  type ReleaseEnvelopePluginApi,
} from '../src/release-envelope/plugin';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

rstest.mock('../../../cli/plugin-ssg/src/server', () => ({
  createServer: rstest.fn(),
}));
rstest.mock('../src/release-envelope/framework-output', () => ({
  emitFrameworkMicroVerticalReleaseEnvelope: rstest.fn(),
}));

type PluginApi = Parameters<
  NonNullable<ReturnType<typeof ssgPlugin>['setup']>
>[0] &
  ReleaseEnvelopePluginApi;

it('seals only after app-tools writes its last build file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-seal-order-'));
  const entry = path.join(root, 'index.js');
  fs.writeFileSync(entry, 'export default 1;\n');
  const events: string[] = [];
  const deferred = () => Promise.resolve();
  rstest
    .mocked(emitFrameworkMicroVerticalReleaseEnvelope)
    .mockImplementation(() => {
      events.push('envelope');
      return Promise.resolve(undefined);
    });
  return createRsbuild({
    cwd: root,
    config: {
      logLevel: 'silent',
      source: { entry: { index: entry } },
      output: { distPath: { root: path.join(root, 'dist') } },
    },
  })
    .then(builder => {
      const beforeBuild = createAsyncHook<() => Promise<void>>();
      createUltramodernReleaseEnvelopePlugin().setup({
        getAppContext: () => ({
          apiOnly: false,
          appDirectory: root,
          distDirectory: path.join(root, 'dist'),
          metaName: 'modern-js',
          deployTarget: { target: 'node', explicit: true },
          builder,
        }),
        getNormalizedConfig: () => ({}),
        onBeforeBuild: beforeBuild.tap,
        onAfterBuild: deferred,
        onBeforeDeploy: deferred,
        onAfterDeploy: deferred,
      } as unknown as ReleaseEnvelopePluginApi);
      builder.onBeforeBuild(() => beforeBuild.call());
      // The application plugin hooks, then the resolved configuration.
      builder.onAfterBuild(() => {
        events.push('plugins', 'modern.config.json');
      });
      // The build command adds this writer after every plugin is installed.
      builder.onAfterBuild(() => {
        events.push('.env');
      });
      return builder.build();
    })
    .then(result => result.close())
    .then(() => {
      expect(events).toEqual([
        'plugins',
        'modern.config.json',
        '.env',
        'envelope',
      ]);
    })
    .finally(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });
});

it('seals an API-only build after every after-build plugin hook', () => {
  const events: string[] = [];
  const beforeBuild = createAsyncHook<() => Promise<void>>();
  const afterBuild = createAsyncHook<() => Promise<void>>();
  rstest
    .mocked(emitFrameworkMicroVerticalReleaseEnvelope)
    .mockImplementation(() => {
      events.push('envelope');
      return Promise.resolve(undefined);
    });
  createUltramodernReleaseEnvelopePlugin().setup({
    getAppContext: () => ({ apiOnly: true, deployTarget: { target: 'node' } }),
    getNormalizedConfig: () => ({}),
    onBeforeBuild: beforeBuild.tap,
    onAfterBuild: afterBuild.tap,
    onBeforeDeploy: () => {},
    onAfterDeploy: () => {},
  } as unknown as ReleaseEnvelopePluginApi);
  afterBuild.tap(() => {
    events.push('mcp-apps');
    return Promise.resolve();
  });
  return beforeBuild
    .call()
    .then(() => afterBuild.call())
    .then(() => {
      expect(events).toEqual(['mcp-apps', 'envelope']);
    });
});

it.each([
  { ssg: false, bff: false, order: ['envelope'] },
  { ssg: true, bff: false, order: ['ssg', 'envelope'] },
  { ssg: true, bff: true, order: ['bff', 'ssg', 'envelope'] },
])(
  'awaits finalized route.json before envelope emission (SSG: $ssg, BFF: $bff)',
  ({ ssg, bff, order }) => {
    const distDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'modern-ssg-order-'),
    );
    const routes = [
      { entryName: 'main', urlPath: '/', entryPath: 'index.html', isSPA: true },
    ];
    const events: string[] = [];
    const onBeforeBuild = createAsyncHook<() => Promise<void>>();
    const onAfterBuild = createAsyncHook<() => Promise<void>>();
    const manager = createPluginManager<PluginApi>();
    manager.addPlugins([
      createUltramodernReleaseEnvelopePlugin(),
      bff && {
        name: '@modern-js/plugin-bff',
        setup(api) {
          api.onAfterBuild(() =>
            Promise.resolve().then(() => {
              events.push('bff');
            }),
          );
        },
      },
      ssg && ssgPlugin(),
    ]);
    const api = {
      getAppContext: () => ({
        distDirectory,
        deployTarget: { target: 'node', explicit: true },
        entrypoints: [{ entryName: 'main' }],
        serverRoutes: routes,
        builder: {
          onAfterBuild: ({ handler }: { handler: () => Promise<void> }) =>
            onAfterBuild.tap(handler),
        },
      }),
      getNormalizedConfig: () => ({ output: { ssg }, server: {} }),
      modifyFileSystemRoutes: () => {},
      onBeforeDeploy: () => {},
      onAfterDeploy: () => {},
      onBeforeBuild: onBeforeBuild.tap,
      onAfterBuild: onAfterBuild.tap,
    } as unknown as PluginApi;
    rstest.mocked(createServer).mockImplementation(() =>
      Promise.resolve().then(() => {
        events.push('ssg');
        return ['<h1>Ready</h1>'];
      }),
    );
    rstest
      .mocked(emitFrameworkMicroVerticalReleaseEnvelope)
      .mockImplementation(() => {
        const spec = readJSONSpec(distDirectory);
        return readStaticDocuments(distDirectory).then(evidence => {
          if (ssg) {
            expect(evidence?.complete).toBe(true);
            expect(evidence?.documents).toEqual([
              {
                entryName: 'main',
                urlPath: '/',
                entryPath: 'index.html',
                hydrate: true,
              },
            ]);
            expect(
              fs.readFileSync(path.join(distDirectory, 'index.html'), 'utf8'),
            ).toBe('<h1>Ready</h1>');
          } else {
            expect(evidence).toBeUndefined();
            expect(spec).toEqual({ routes });
          }
          events.push('envelope');
          return undefined;
        });
      });
    return Promise.try(() => {
      writeJSONSpec(distDirectory, { routes });
      return Array.fromAsync(manager.getPlugins(), plugin =>
        plugin.setup?.(api),
      );
    })
      .then(() => onBeforeBuild.call())
      .then(() => onAfterBuild.call())
      .then(() => {
        expect(events).toEqual(order);
      })
      .finally(() => {
        fs.rmSync(distDirectory, { recursive: true, force: true });
      });
  },
);
