import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { readBrowserExecution } from '@modern-js/app-tools-extensions/release-envelope/browser-output';
import { createConfigOptions } from '@modern-js/plugin/cli';
import { createRsbuild } from '@rsbuild/core';
import { afterEach, expect, it, rstest } from '@rstest/core';
import { initCommandsMap } from '../../../../toolkit/plugin/src/cli/run/utils/commander';
import {
  createDefineConfig,
  resolveUltramodernConfig,
} from '../../src/native-composition/config';
import { presetUltramodern } from '../../src/native-composition/preset';
import type { UltramodernConfigLoader } from '../../src/native-composition/types';
import { composeReactRenderer } from '../../src/renderers/react/composition';

// The public React adapter uses createRequire, which loads the last built dist.
const defineConfig = createDefineConfig((_, consumerPlugins) =>
  composeReactRenderer({ consumerPlugins }),
);
const applicationRequire = createRequire(
  path.resolve(
    __dirname,
    '../../../../../tests/integration/routes-tanstack-mf/mf-remote/package.json',
  ),
);
const native = applicationRequire('@module-federation/modern-js-v3');

afterEach(() => {
  rstest.unstubAllEnvs();
});

it.each(['standalone', 'producer', 'consumer'])(
  'emits the %s browser graph',
  async role => {
    const producer = role === 'producer';
    const federated = role !== 'standalone';
    const cwd = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'um-browser-demand-')),
    );
    rstest.stubEnv('NODE_ENV', 'production');
    rstest.stubEnv(
      'MODERN_ARGV',
      'node ultramodern build --deploy-target node --workspace-local',
    );
    rstest.stubEnv('MF_SSR_PRJ', undefined);
    try {
      fs.writeFileSync(
        path.join(cwd, 'package.json'),
        JSON.stringify({ name: 'website', version: '1.0.0' }),
      );
      fs.mkdirSync(path.join(cwd, 'src'));
      for (const name of ['index', 'Route', 'Widget'])
        fs.writeFileSync(
          path.join(cwd, `src/${name}.js`),
          `globalThis.${name} = true;`,
        );
      const federation = {
        name: 'website',
        filename: 'remoteEntry.js',
        bridge: { enableBridgeRouter: false },
        dts: false,
        exposes: producer
          ? { './Route': './src/Route.js', './Widget': './src/Widget.js' }
          : {},
        remotes: producer
          ? {}
          : { catalog: 'catalog@https://catalog.example/mf-manifest.json' },
      };
      const selected = defineConfig(
        presetUltramodern(
          federated
            ? {
                plugins: [
                  native.moduleFederationPlugin({
                    config: native.createModuleFederationConfig(federation),
                  }),
                ],
              }
            : {},
        ),
      );
      const { config, getAppContext } =
        await createConfigOptions<UltramodernConfigLoader>({
          cwd,
          command: 'build',
          configFile: false,
          config: await resolveUltramodernConfig(selected, {
            command: 'build',
            env: 'production',
          }),
        });
      expect(config.source.enableAsyncEntry).toBe(federated);
      const api = getAppContext()._internalContext.pluginAPI!;
      const hooks = api.getHooks();
      if (!federated) {
        const program = initCommandsMap();
        await hooks.addCommand.call({ program });
        expect(
          program.commandsMap
            .get('build')!
            .parseOptions(['--deploy-target', 'node', '--workspace-local'])
            .unknown,
        ).toEqual([]);
        expect(
          program.commandsMap.get('deploy')!.parseOptions(['--workspace-local'])
            .unknown,
        ).toEqual(['--workspace-local']);
      }
      const entry = path.join(cwd, 'src/index.js');
      const entries = await hooks.modifyEntrypoints.call({
        entrypoints: [
          {
            entryName: 'index',
            entry,
            absoluteEntryDir: path.dirname(entry),
            isMainEntry: true,
            isAutoMount: true,
          },
        ],
      });
      api.updateAppContext({
        entrypoints: entries.entrypoints,
        checkedEntries: ['index'],
      });
      await hooks.generateEntryCode.call(entries);
      const internalEntry = entries.entrypoints[0]!.internalEntry!;
      expect(path.basename(internalEntry)).toBe(
        federated ? 'bootstrap.jsx' : 'index.jsx',
      );
      expect(fs.existsSync(internalEntry)).toBe(true);
      // Compile a tiny entry through the real browser hooks. Inspect both the
      // selected auto-mount entry above and the compiler's emitted module graph.
      const rsbuild = await createRsbuild({
        cwd,
        rsbuildConfig: {
          mode: 'production',
          environments: { client: { source: { entry: { index: entry } } } },
          output: { minify: false },
          performance: { printFileSize: false },
          tools: {
            bundlerChain: (chain, utils) =>
              hooks.modifyBundlerChain.call(chain, utils),
          },
        },
      });
      const result = await rsbuild.build();
      try {
        const stats = result.stats!.toJson({
          all: false,
          modules: true,
          nestedModules: true,
          assets: true,
          entrypoints: true,
          runtimeModules: true,
        });
        const modules = JSON.stringify(stats.modules);
        const files = stats.assets!.map(asset => asset.name);
        const root = path.join(cwd, 'dist');
        const assets = stats.entrypoints!['index']!.assets!.map(
          asset => asset.name,
        );
        fs.writeFileSync(
          path.join(root, 'routes-manifest.json'),
          JSON.stringify({ routeAssets: { index: { assets } } }),
        );
        const evidence = await readBrowserExecution({
          root,
          files: [...files, 'routes-manifest.json'],
          layout: 'dist',
          documents: [],
          staticOnly: false,
        });
        expect(evidence.producer).toBe(producer);
        expect(evidence.clientExecutionPaths).toEqual(
          expect.arrayContaining(assets.filter(asset => asset.endsWith('.js'))),
        );
        expect(evidence.clientExecutionPaths.includes('remoteEntry.js')).toBe(
          producer,
        );
        expect(files.includes('mf-manifest.json')).toBe(federated);
        expect(files.includes('remoteEntry.js')).toBe(producer);
        expect(modules).toContain('index.js');
        expect(
          /module-federation|consume shared|provide shared|container entry/iu.test(
            modules,
          ),
        ).toBe(federated);
        if (producer) {
          expect(modules).toContain('Route.js');
          expect(modules).toContain('Widget.js');
        }
      } finally {
        await result.close();
      }
    } finally {
      fs.rmSync(cwd, { force: true, recursive: true });
    }
  },
);
