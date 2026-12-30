import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createRsbuild, type EnvironmentConfig } from '@rsbuild/core';
import { Effect } from 'effect';
import { getCloudflareBuilderEnvironments } from '../src/cloudflare-builder';
import { CLOUDFLARE_WORKER_NODE_BUILTINS } from '../src/cloudflare-output-contract';
import { getTemplatePath } from '../src/read-template';

const cloudflareDeployTarget = {
  target: 'cloudflare',
  explicit: true,
} as const;

const createWorkerEnvironments = (
  entry = './src/bootstrap.jsx',
): Record<'client' | 'workerSSR', EnvironmentConfig> => ({
  client: { output: { target: 'web' } },
  workerSSR: {
    output: { target: 'web-worker' },
    source: { entry: { main: [entry] } },
  },
});

describe('Cloudflare builder environments', () => {
  it.each([false, true, { environments: { server: 'workerSSR' } }])(
    'preserves conditional React exports only when worker RSC is enabled: %j',
    async rsc => {
      const appDirectory = fs.mkdtempSync(
        path.join(
          process.env['OWNED_TEMP_DIR'] ?? os.tmpdir(),
          'worker-react-exports-',
        ),
      );
      const runtimeRequire = createRequire(
        path.resolve(__dirname, '../../../runtime/render/package.json'),
      );
      try {
        const defaults: Record<string, string> = {};
        for (const [name, files] of [
          ['react', ['index.js', 'jsx-runtime.js', 'jsx-dev-runtime.js']],
          ['react-dom', ['index.js', 'server.edge.js']],
        ] as const) {
          const owner = path.dirname(
            runtimeRequire.resolve(`${name}/package.json`),
          );
          fs.mkdirSync(path.join(appDirectory, 'node_modules'), {
            recursive: true,
          });
          fs.symlinkSync(
            owner,
            path.join(appDirectory, 'node_modules', name),
            'dir',
          );
          for (const file of files) {
            const alias =
              file === 'index.js'
                ? `${name}$`
                : `${name}/${file.slice(0, -3)}$`;
            defaults[alias] = fs.realpathSync(path.join(owner, file));
          }
        }
        const environments = createWorkerEnvironments(__filename);
        environments.workerSSR.tools = {
          bundlerChain(chain) {
            chain.resolve.alias.set('@fixture/neighbor$', __filename);
          },
        };
        const rsbuild = await createRsbuild({
          cwd: appDirectory,
          rsbuildConfig: {
            environments: getCloudflareBuilderEnvironments({
              appContext: {
                appDirectory,
                apiDirectory: path.join(appDirectory, 'api'),
                deployTarget: cloudflareDeployTarget,
              },
              environments,
              normalizedConfig: { server: { rsc } },
            }),
            tools: {
              htmlPlugin: false,
              // SourceBuild installs consuming-React aliases in root tools.
              bundlerChain(chain) {
                for (const [name, target] of Object.entries(defaults)) {
                  chain.resolve.alias.set(name, target);
                }
              },
            },
          },
        });
        const configs = await rsbuild.initConfigs();
        const worker = configs.find(config => config.name === 'workerSSR');
        if (worker === undefined) throw new Error('Worker config is missing');
        for (const [name, target] of Object.entries(defaults)) {
          if (rsc !== false)
            expect(worker.resolve?.alias).not.toHaveProperty(name);
          else expect(worker.resolve?.alias).toHaveProperty(name, target);
        }
        expect(worker.resolve?.alias).toHaveProperty(
          '@fixture/neighbor$',
          __filename,
        );
        expect(worker.resolve?.conditionNames).not.toContain('react-server');
        expect(worker.optimization?.runtimeChunk).toEqual(
          rsc === false ? { name: '__modern_worker_runtime' } : false,
        );
      } finally {
        fs.rmSync(appDirectory, { force: true, recursive: true });
      }
    },
  );

  it.each([
    { deployTarget: { target: 'cloudflare', explicit: true }, enabled: true },
    { deployTarget: { target: 'cloudflare', explicit: false }, enabled: true },
    { deployTarget: { target: 'node', explicit: true }, enabled: false },
    { deployTarget: undefined, enabled: false },
  ] as const)(
    'selects Cloudflare worker output from the resolved deploy target',
    ({ deployTarget, enabled }) => {
      const environments = createWorkerEnvironments(
        './src/bootstrap.server.jsx',
      );
      const result = getCloudflareBuilderEnvironments({
        appContext: {
          apiDirectory: '/app/api',
          appDirectory: '/app',
          ...(deployTarget === undefined ? {} : { deployTarget }),
        },
        environments,
        normalizedConfig: {},
      });

      if (!enabled) {
        expect(result).toBe(environments);
        return;
      }

      expect(result).not.toBe(environments);
      expect(result['workerSSR']?.output).toMatchObject({
        module: true,
        target: 'web',
      });
      expect(result['workerSSR']?.source?.entry).toEqual({
        main: ['./src/index.server.jsx'],
      });
    },
  );

  it('rewrites worker entries and adds an Effect BFF entry before user handlers', () => {
    const appDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'modern-cloudflare-builder-'),
    );
    const apiDirectory = path.join(appDirectory, 'api');

    try {
      fs.mkdirSync(apiDirectory, { recursive: true });
      fs.writeFileSync(path.join(apiDirectory, 'index.ts'), '');
      const result = getCloudflareBuilderEnvironments({
        appContext: {
          apiDirectory,
          appDirectory,
          deployTarget: cloudflareDeployTarget,
        },
        environments: createWorkerEnvironments(),
        normalizedConfig: {
          bff: { runtimeFramework: 'effect' },
        },
      });

      expect(result['workerSSR']?.source?.entry).toEqual({
        main: ['./src/index.server.jsx'],
        __modern_bff_effect: [
          `${path.join(apiDirectory, 'index.ts')}?modern-bff-runtime`,
        ],
      });
      expect(result['workerSSR']?.tools?.htmlPlugin).toBe(false);
    } finally {
      fs.rmSync(appDirectory, { force: true, recursive: true });
    }
  });

  it('creates only a genuine Effect worker environment for a headless Cloudflare API', () => {
    const appDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'modern-cloudflare-headless-builder-'),
    );
    const apiDirectory = path.join(appDirectory, 'api');

    try {
      fs.mkdirSync(apiDirectory, { recursive: true });
      fs.writeFileSync(path.join(apiDirectory, 'index.ts'), '');
      const result = getCloudflareBuilderEnvironments({
        appContext: {
          apiOnly: true,
          apiDirectory,
          appDirectory,
          deployTarget: cloudflareDeployTarget,
        },
        environments: {
          client: { output: { target: 'web' }, source: { entry: {} } },
          server: { output: { target: 'node' }, source: { entry: {} } },
        },
        normalizedConfig: {
          bff: { runtimeFramework: 'effect' },
        },
      });

      expect(Object.keys(result)).toEqual(['workerSSR']);
      expect(result['workerSSR']?.output).toMatchObject({
        module: true,
        target: 'web',
      });
      expect(result['workerSSR']?.source?.entry).toEqual({
        __modern_bff_effect: [
          `${path.join(apiDirectory, 'index.ts')}?modern-bff-runtime`,
        ],
      });
    } finally {
      fs.rmSync(appDirectory, { force: true, recursive: true });
    }
  });

  it('leaves Node built-ins and @loadable/server to externals and the real package', () =>
    Effect.gen(function* () {
      const appDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'modern-cloudflare-builder-alias-'),
      );

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          fs.rmSync(appDirectory, { force: true, recursive: true });
        }),
      );

      fs.mkdirSync(path.join(appDirectory, 'src'));
      fs.writeFileSync(path.join(appDirectory, 'src/index.server.jsx'), '');
      const environments = getCloudflareBuilderEnvironments({
        appContext: {
          apiDirectory: '/app/api',
          appDirectory,
          deployTarget: cloudflareDeployTarget,
        },
        environments: createWorkerEnvironments(),
        normalizedConfig: {},
      });
      const { workerSSR } = environments;
      if (workerSSR === undefined)
        throw new Error('Worker environment is missing');
      const rsbuild = yield* Effect.promise(() =>
        createRsbuild({
          cwd: appDirectory,
          rsbuildConfig: { environments: { workerSSR } },
        }),
      );
      const [config] = yield* Effect.promise(() => rsbuild.initConfigs());
      if (config === undefined) throw new Error('Worker config is missing');
      const aliases = config.resolve?.alias;
      if (aliases === undefined) throw new Error('Worker aliases are missing');
      const aliasKeys = Object.keys(aliases).map(key =>
        key.replace(/\$$/u, ''),
      );
      const builtinRequests = CLOUDFLARE_WORKER_NODE_BUILTINS.flatMap(
        builtin => [builtin, `node:${builtin}`],
      );

      expect(aliasKeys.filter(key => builtinRequests.includes(key))).toEqual(
        [],
      );
      expect(aliasKeys).not.toContain('@loadable/server');
      // RSC and TanStack SSR entries resolve through package export
      // conditions (`workerd`), never through pinned dist files.
      expect(aliasKeys.filter(key => key.endsWith('.node'))).toEqual([]);
      expect(
        aliasKeys.filter(key =>
          /^(?:@modern-js\/render|@modern-js\/runtime\/rsc|@tanstack\/router-core)/u.test(
            key,
          ),
        ),
      ).toEqual([]);
      expect(config.resolve?.conditionNames).toContain('workerd');
      expect(
        Object.values(aliases).filter(
          target =>
            typeof target === 'string' &&
            target.startsWith(getTemplatePath('')),
        ),
      ).toEqual([]);
      // Module Federation's SSR runtime plugins resolve to its no-op worker
      // entries through the `worker` condition (module-federation/core#5155),
      // not through aliases to a local stub.
      expect(
        aliasKeys.filter(key => key.startsWith('@module-federation/')),
      ).toEqual([]);
      expect(config.resolve?.conditionNames).toContain('worker');
      expect(config.resolve?.fallback ?? {}).not.toHaveProperty('fs');
      expect(config.externals).toMatchObject({
        fs: 'module-import node:fs',
        'node:path': 'module-import node:path',
      });
    }).pipe(Effect.scoped, Effect.runPromise));
});
