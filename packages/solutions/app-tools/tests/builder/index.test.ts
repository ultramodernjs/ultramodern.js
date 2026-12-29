import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConfigOptions } from '@modern-js/plugin/cli';
import { type AppTools, type AppUserConfig, appTools } from '../../src';
import { createBuilderGenerator } from '../../src/builder';
import { createBuilderProviderConfig } from '../../src/builder/generator/createBuilderProviderConfig';
import { getBuilderEnvironments } from '../../src/builder/generator/getBuilderEnvironments';

describe('create builder Options', () => {
  it('test create builder environments config', () => {
    const appContext = {
      entrypoints: [
        {
          entryName: 'main',
          entry: './src/index.ts',
        },
        {
          entryName: 'main',
          entry: './src/main.ts',
        },
        {
          entryName: 'next',
          entry: './src/next.ts',
        },
        {
          entryName: 'error',
          entry: '',
        },
      ],
      checkedEntries: ['main', 'next'],
      configFile: 'modern.config.ts',
      appDirectory: 'appDirectory',
    };

    expect(
      getBuilderEnvironments({} as any, appContext as any, {} as any),
    ).toMatchSnapshot();

    expect(
      getBuilderEnvironments(
        {
          server: {
            ssr: true,
          },
        } as any,
        appContext as any,
        {} as any,
      ),
    ).toMatchSnapshot();

    expect(
      getBuilderEnvironments(
        {
          output: {
            ssg: true,
          },
          deploy: {
            worker: {
              ssr: true,
            },
          },
        } as any,
        appContext as any,
        {
          output: {
            copy: [
              {
                from: '**/*',
                to: 'upload',
              },
            ],
          },
        } as any,
      ),
    ).toMatchSnapshot();
  });

  it('aliases React runtimes from the consuming app for source-build packages', () => {
    const appDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'modern-source-build-react-alias-'),
    );
    const reactDirectory = path.join(appDirectory, 'node_modules/react');

    fs.mkdirSync(reactDirectory, { recursive: true });
    for (const file of ['index.js']) {
      fs.writeFileSync(path.join(reactDirectory, file), '');
    }
    fs.writeFileSync(
      path.join(reactDirectory, 'package.json'),
      JSON.stringify({ name: 'react', version: '19.0.0' }),
    );

    try {
      const existingBundlerChain = rstest.fn();
      const tempBuilderConfig = {
        tools: {
          bundlerChain: existingBundlerChain,
        },
      };

      const result = getBuilderEnvironments(
        {
          experiments: {
            sourceBuild: true,
          },
        } as any,
        {
          appDirectory,
          entrypoints: [],
        } as any,
        tempBuilderConfig as any,
      );

      const bundlerChain = result.builderConfig.tools?.bundlerChain;

      expect(Array.isArray(bundlerChain)).toBe(true);

      const aliases = new Map<string, string>();
      const chain = {
        resolve: {
          alias: {
            set: (name: string, value: string) => {
              aliases.set(name, value);
            },
          },
        },
      };

      for (const handler of bundlerChain as any[]) {
        handler(chain, {} as any);
      }

      expect(existingBundlerChain).toHaveBeenCalledWith(chain, {});
      expect(aliases.get('react$')).toBe(
        fs.realpathSync(path.join(reactDirectory, 'index.js')),
      );
    } finally {
      fs.rmSync(appDirectory, { recursive: true, force: true });
    }
  });
});

describe('create builder provider config', () => {
  it('should add default config', () => {
    const config = {
      output: {
        assetPrefix: '/x',
        copy: [{ from: 'xxx', to: 'yyy' }],
      },
      source: {},
      performance: {},
      dev: {},
      html: {},
    };
    const appContext = {
      appDirectory: path.join(__dirname, '../fixtures'),
      configDir: './icons',
    };

    const builderConfig = createBuilderProviderConfig(
      config as any,
      appContext as any,
    );

    expect(builderConfig).toMatchSnapshot();
  });

  it('should passing dev.startUrl config', () => {
    const config = {
      source: {},
      output: {},
      dev: {
        startUrl: '/xxx',
      },
    };
    const appContext = {
      appDirectory: `/fixtrues`,
      configDir: './icons',
    };

    const builderConfig = createBuilderProviderConfig(
      config as any,
      appContext as any,
    );

    expect(builderConfig.dev?.startUrl).toEqual('/xxx');
  });

  it('should not pass dev.mockDir to Builder', () => {
    const config = {
      source: {},
      output: {},
      dev: {
        mockDir: './mocks',
      },
    };
    const appContext = {
      appDirectory: `/fixtures`,
      configDir: './icons',
    };

    const builderConfig = createBuilderProviderConfig(
      config as any,
      appContext as any,
    );

    expect(builderConfig.dev?.mockDir).toBeUndefined();
    expect(config.dev.mockDir).toBe('./mocks');
  });

  it('should not mutate source.preEntry when removing it from builder config', () => {
    const config = {
      source: {
        enableAsyncEntry: true,
        enableAsyncPreEntry: true,
        preEntry: ['./src/pre.ts'],
      },
      output: {},
      dev: {},
      html: {},
    };
    const appContext = {
      appDirectory: `/fixtrues`,
      configDir: './icons',
    };

    const builderConfig = createBuilderProviderConfig(
      config as any,
      appContext as any,
    );

    expect(builderConfig.source?.preEntry).toBeUndefined();
    expect(config.source.preEntry).toEqual(['./src/pre.ts']);
  });
});

const cwd = path.join(__dirname, '../fixtures/subcommand');

async function createAppBuilder(config: AppUserConfig) {
  const { config: normalizedConfig, getAppContext } =
    await createConfigOptions<AppTools>({
      command: 'dev',
      cwd,
      configFile: path.join(cwd, 'config.ts'),
      config: { ...config, plugins: [appTools()] },
    });
  const createBuilder = await createBuilderGenerator();
  const builder = await createBuilder({
    normalizedConfig,
    appContext: {
      ...getAppContext(),
      entrypoints: [
        { entryName: 'main', entry: './index.jsx', isMainEntry: true },
        { entryName: 'main', entry: './bootstrap.jsx', isMainEntry: true },
        { entryName: 'ignored', entry: './other.ts', isMainEntry: false },
      ],
      checkedEntries: ['main'],
    },
  });
  return {
    rsbuildConfig: builder.getRsbuildConfig('original'),
    normalizedConfig,
  };
}

describe('createBuilderGenerator', () => {
  it('groups the selected entries and their server counterparts for SSR', async () => {
    const { rsbuildConfig } = await createAppBuilder({ server: { ssr: true } });
    const { client, server } = rsbuildConfig.environments!;
    expect(client?.source?.entry).toEqual({
      main: ['./index.jsx', './bootstrap.jsx'],
    });
    expect(server?.source?.entry).toEqual({
      main: ['./index.server.jsx', './bootstrap.server.jsx'],
    });
    expect(server?.output?.target).toBe('node');
  });

  it('copies user assets and the framework upload directory only on the client', async () => {
    const pattern = { from: 'extra', to: 'assets' };
    const { rsbuildConfig } = await createAppBuilder({
      deploy: { worker: { ssr: true } },
      output: { ssg: true, copy: [pattern] },
    });
    const { client, workerSSR } = rsbuildConfig.environments!;
    expect(client?.output?.copy).toEqual({
      patterns: [
        pattern,
        expect.objectContaining({
          context: path.join(cwd, 'config/upload').replaceAll('\\', '/'),
          to: 'upload',
        }),
      ],
    });
    expect(workerSSR?.output?.target).toBe('web-worker');
    expect(workerSSR?.output?.copy).toBeUndefined();
    expect(rsbuildConfig.output?.copy).toBeUndefined();
  });

  it('keeps mockDir and asynchronous preEntry in the Modern config only', async () => {
    const { rsbuildConfig, normalizedConfig } = await createAppBuilder({
      dev: { mockDir: './mocks' },
      source: {
        enableAsyncEntry: true,
        enableAsyncPreEntry: true,
        preEntry: ['./src/pre.ts'],
      },
    });
    expect(rsbuildConfig.dev).not.toHaveProperty('mockDir');
    expect(normalizedConfig.dev.mockDir).toBe('./mocks');
    expect(rsbuildConfig.source?.preEntry).toBeUndefined();
    expect(normalizedConfig.source.preEntry).toEqual(['./src/pre.ts']);
  });

  it('disables lazy compilation by default for RSC', async () => {
    const { rsbuildConfig } = await createAppBuilder({ server: { rsc: true } });
    expect(rsbuildConfig.dev?.lazyCompilation).toBe(false);
  });
});
