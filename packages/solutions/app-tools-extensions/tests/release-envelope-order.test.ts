import os from 'node:os';
import { createAsyncHook, createPluginManager } from '@modern-js/plugin';
import { fs, upath } from '@modern-js/utils';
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

it('seals the build after MCP Apps and Module Federation write their output', async () => {
  const events: string[] = [];
  const onAfterBuild = createAsyncHook<() => Promise<void>>();
  const manager = createPluginManager<PluginApi>();
  const writer = (name: string) => ({
    name,
    setup(api: PluginApi) {
      api.onAfterBuild(() => {
        events.push(name);
        return Promise.resolve();
      });
    },
  });
  const mcpApps = '@modern-js/mcp-apps';
  const federation = '@modern-js/plugin-module-federation-ssr';
  // App-tools bundles the deploy plugin that the envelope precedes, while
  // application plugins may follow app-tools itself.
  manager.addPlugins([
    createUltramodernReleaseEnvelopePlugin(),
    {
      name: '@modern-js/app-tools',
      usePlugins: [{ name: '@modern-js/plugin-deploy' }],
    },
    { ...writer(mcpApps), pre: ['@modern-js/app-tools'] },
    {
      name: 'application-federation',
      usePlugins: [{ ...writer(federation), pre: ['@modern-js/app-tools'] }],
    },
  ]);
  rstest
    .mocked(emitFrameworkMicroVerticalReleaseEnvelope)
    .mockImplementation(() => {
      events.push('envelope');
      return Promise.resolve(undefined);
    });
  const api = {
    getAppContext: () => ({ deployTarget: { target: 'node' } }),
    getNormalizedConfig: () => ({}),
    onAfterBuild: onAfterBuild.tap,
    onBeforeDeploy: () => {},
    onAfterDeploy: () => {},
  } as unknown as PluginApi;
  for (const plugin of manager.getPlugins()) await plugin.setup?.(api);
  await onAfterBuild.call();
  expect(events).toEqual([mcpApps, federation, 'envelope']);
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
      }),
      getNormalizedConfig: () => ({ output: { ssg }, server: {} }),
      modifyFileSystemRoutes: () => {},
      onBeforeDeploy: () => {},
      onAfterDeploy: () => {},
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
      .then(() => onAfterBuild.call())
      .then(() => {
        expect(events).toEqual(order);
      })
      .finally(() => {
        fs.rmSync(distDirectory, { recursive: true, force: true });
      });
  },
);
