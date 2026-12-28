import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRsbuild, type RsbuildPlugin } from '@rsbuild/core';
import ssrPlugin from '../../../../runtime/plugin-runtime/src/cli/ssr';
import { ultramodernSSRIntegrationPlugin } from '../../src/renderers/react/ssr-integration-plugin';

type PlainObject = Record<string, any>;

const deepMerge = <T extends PlainObject>(
  target: T,
  source: PlainObject,
): T => {
  const result = { ...target } as PlainObject;

  Object.keys(source).forEach(key => {
    const sourceValue = source[key];
    const targetValue = result[key];
    const shouldDeepMerge =
      sourceValue !== null &&
      targetValue !== null &&
      typeof sourceValue === 'object' &&
      typeof targetValue === 'object' &&
      !Array.isArray(sourceValue) &&
      !Array.isArray(targetValue);

    result[key] = shouldDeepMerge
      ? deepMerge(targetValue, sourceValue)
      : sourceValue;
  });

  return result as T;
};

const createEnvironmentConfigTransformer = ({
  outputModule = true,
  normalizedConfig = {
    server: {
      ssr: {
        mode: 'stream',
      },
    },
  },
}: {
  outputModule?: boolean;
  normalizedConfig?: Record<string, any>;
} = {}) => {
  const builderPlugins = createBuilderPlugins(outputModule, normalizedConfig);
  const transformers: ((config: any, utils: any) => any)[] = [];
  for (const plugin of builderPlugins) {
    plugin.setup({
      modifyEnvironmentConfig: (handler: (config: any, utils: any) => any) => {
        transformers.push(handler);
      },
    } as any);
  }

  return (environmentConfig: any, name = 'server') =>
    transformers.reduce(
      (config, transform) =>
        transform(config, {
          name,
          mergeEnvironmentConfig: (base: any, next: any) =>
            deepMerge(base, next),
        }),
      environmentConfig,
    );
};

const createBuilderPlugins = (
  outputModule: boolean,
  normalizedConfig: Record<string, any>,
): RsbuildPlugin[] => {
  const plugins: RsbuildPlugin[] = [];
  const api = {
    getAppContext: () => ({
      moduleType: outputModule ? 'module' : 'commonjs',
      metaName: 'modern',
      appDirectory: '/app',
      entrypoints: [],
    }),
    getNormalizedConfig: () => normalizedConfig,
    config: (factory: () => any) => plugins.push(...factory().builderPlugins),
  };
  for (const plugin of [ssrPlugin(), ultramodernSSRIntegrationPlugin()]) {
    if (plugin.setup === undefined)
      throw new Error(`Missing setup for ${plugin.name}`);
    plugin.setup(api as any);
  }
  return plugins;
};
describe('module federation SSR policy', () => {
  afterEach(() => {
    delete process.env['MF_SSR_PRJ'];
  });

  // The policy follows server.ssr.moduleFederationAppSSR only. Module
  // Federation's markers (the MF_SSR_PRJ variable, its source defines, a
  // plugin named *ModuleFederation*) change nothing, and the federation
  // plugin owns its server splitChunks (module-federation/core#5156).
  it('resolves the same environment config with and without federation markers', () => {
    const markers = {
      source: { define: { REMOTE_IP_STRATEGY: '"inherit"' } },
      tools: {
        rspack: { plugins: [new (class ModuleFederationPlugin {})()] },
      },
    };
    for (const server of [
      { ssr: { mode: 'stream' } },
      { ssr: { mode: 'stream', moduleFederationAppSSR: true } },
    ]) {
      const transform = createEnvironmentConfigTransformer({
        normalizedConfig: { server },
      });
      const plain = transform({ output: { target: 'node' } });
      process.env['MF_SSR_PRJ'] = 'true';
      const marked = transform({ output: { target: 'node' }, ...markers });
      delete process.env['MF_SSR_PRJ'];

      expect({ ...marked, tools: plain.tools }).toEqual({
        ...plain,
        source: {
          ...plain.source,
          define: { ...markers.source.define, ...plain.source.define },
        },
      });
      expect(plain.splitChunks).toBeUndefined();
      expect(plain.output.module).toBe(true);
      expect(plain.source.define['process.env.MODERN_MF_APP_SSR']).toBe(
        JSON.stringify(String(server.ssr.moduleFederationAppSSR === true)),
      );
    }
  });

  it('preserves false opt-outs and entry-specific SSR capabilities', () => {
    for (const [server, expected] of [
      [{ ssr: false }, false],
      [{ ssr: { moduleFederationAppSSR: false } }, false],
      [{ ssrByEntries: { main: { moduleFederationAppSSR: true } } }, true],
    ] as const) {
      const result = createEnvironmentConfigTransformer({
        normalizedConfig: { server },
      })({ output: { target: 'node' } });
      expect(result.source.define['process.env.MODERN_MF_APP_SSR']).toBe(
        JSON.stringify(String(expected)),
      );
      expect(result.splitChunks).toBeUndefined();
    }
  });
});

describe('native Rsbuild SSR composition', () => {
  it.each([
    {
      name: 'server',
      target: 'node',
      outputModule: false,
      expectedModule: false,
    },
    {
      name: 'server',
      target: 'node',
      outputModule: true,
      expectedModule: true,
    },
    // The Cloudflare builder converts its workerSSR environment to the web target.
    {
      name: 'workerSSR',
      target: 'web',
      outputModule: false,
      expectedModule: true,
    },
    {
      name: 'client',
      target: 'web',
      outputModule: true,
      expectedModule: false,
    },
  ] as const)(
    'runs native SSR before fork policy for $name module=$outputModule',
    async ({ name, target, outputModule, expectedModule }) => {
      const normalizedConfig = {
        deploy: { target: 'cloudflare' },
        server: {
          ssr: { mode: 'stream', moduleFederationAppSSR: true },
          rsc: true,
        },
      };
      const [native, fork] = createBuilderPlugins(
        outputModule,
        normalizedConfig,
      );
      if (native === undefined || fork === undefined)
        throw new Error('Missing SSR builder plugins');
      const observed: Array<Record<string, any>> = [];
      const observedNative: RsbuildPlugin = {
        ...native,
        setup(api) {
          native.setup({
            ...api,
            modifyEnvironmentConfig(handler: any) {
              api.modifyEnvironmentConfig(async (config, utils) => {
                const result = await handler(config, utils);
                observed.push({
                  module: result.output.module,
                  marker:
                    result.source.define?.['process.env.MODERN_MF_APP_SSR'],
                  rsc: result.source.define?.__MODERN_ENABLE_RSC__,
                });
                return result;
              });
            },
          });
        },
      };
      const rsbuild = await createRsbuild({
        rsbuildConfig: {
          mode: 'production',
          plugins: [fork, observedNative],
          environments: {
            [name]: {
              source: { entry: { main: './src/index.ts' } },
              output: { target },
            },
          },
        },
      });
      await rsbuild.initConfigs();
      const result = rsbuild.getNormalizedConfig().environments[name];
      if (result === undefined) throw new Error(`Missing environment ${name}`);
      expect(observed).toEqual([
        {
          module: name !== 'client' && outputModule,
          marker: undefined,
          rsc: 'true',
        },
      ]);
      expect(result.output.module).toBe(expectedModule);
      expect(result.output.target).toBe(target);
      expect(result.source.define).toMatchObject({
        __MODERN_ENABLE_RSC__: 'true',
        'process.env.MODERN_ENABLE_RSC': 'true',
        'process.env.MODERN_MF_APP_SSR': JSON.stringify('true'),
        'process.env.MODERN_TARGET': JSON.stringify(
          name === 'client' ? 'browser' : 'node',
        ),
        'import.meta.env.MODERN_TARGET': JSON.stringify(
          name === 'client' ? 'browser' : 'node',
        ),
      });
      // Module Federation, not this policy, turns server splitChunks off.
      expect(result.splitChunks).not.toBe(false);
    },
  );
});

describe('native build target', () => {
  // Apps branch on import.meta.env.MODERN_TARGET because generated type
  // checking rejects process.env; each bundle must fold it like the native
  // process.env.MODERN_TARGET define.
  it('folds import.meta.env.MODERN_TARGET per bundler environment', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'um-build-target-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(
        path.join(root, 'src/index.js'),
        `if (import.meta.env.MODERN_TARGET === 'browser') console.log('browser-only-marker');
if (import.meta.env.MODERN_TARGET === 'node') console.log('node-only-marker');
`,
      );
      const rsbuild = await createRsbuild({
        cwd: root,
        rsbuildConfig: {
          mode: 'production',
          plugins: createBuilderPlugins(false, {}),
          output: { minify: false, distPath: { root: 'dist' } },
          environments: {
            client: {
              source: { entry: { main: './src/index.js' } },
              output: { target: 'web', distPath: { root: 'dist/client' } },
            },
            server: {
              source: { entry: { main: './src/index.js' } },
              output: { target: 'node', distPath: { root: 'dist/server' } },
            },
          },
        },
      });
      await rsbuild.build();
      const bundle = (environment: string) =>
        fs
          .readdirSync(path.join(root, 'dist', environment), {
            recursive: true,
          })
          .map(String)
          .filter(file => file.endsWith('.js'))
          .map(file =>
            fs.readFileSync(path.join(root, 'dist', environment, file), 'utf8'),
          )
          .join('\n');
      const client = bundle('client');
      const server = bundle('server');
      expect(client).toContain('browser-only-marker');
      expect(client).not.toContain('node-only-marker');
      expect(server).toContain('node-only-marker');
      expect(server).not.toContain('browser-only-marker');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
