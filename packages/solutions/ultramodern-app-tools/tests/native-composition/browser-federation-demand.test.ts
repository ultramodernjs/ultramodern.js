import { createRequire } from 'node:module';
import os from 'node:os';
import { readBrowserExecution } from '@modern-js/app-tools-extensions/release-envelope/browser-output';
import { createConfigOptions } from '@modern-js/plugin/cli';
import { fs, upath } from '@modern-js/utils';
import { Command } from '@modern-js/utils/commander';
import { createRsbuild, type RsbuildInstance } from '@rsbuild/core';
import { afterEach, expect, it, rstest } from '@rstest/core';
import {
  createDefineConfig,
  resolveUltramodernConfig,
} from '../../src/native-composition/config';
import { presetUltramodern } from '../../src/native-composition/preset';
import type { UltramodernConfigLoader } from '../../src/native-composition/types';
import { composeReactRenderer } from '../../src/renderers/react/composition';

const path = process.platform === 'win32' ? upath.win32 : upath.posix;

// Give each composition its own Commander instance instead of registering
// commands on the process-wide CLI singleton shared by other builds.
class BuildProgram extends Command {
  get commandsMap() {
    return new Map(this.commands.map(command => [command.name(), command]));
  }
}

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
  role => {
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
    const verifyCompilation = (
      result: Awaited<ReturnType<RsbuildInstance['build']>>,
    ) => {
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
      return readBrowserExecution({
        root,
        files: [...files, 'routes-manifest.json'],
        layout: 'dist',
        documents: [],
        staticOnly: false,
      }).then(evidence => {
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
      });
    };
    return Promise.try(() => {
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
      return resolveUltramodernConfig(selected, {
        command: 'build',
        env: 'production',
      });
    })
      .then(config =>
        createConfigOptions<UltramodernConfigLoader>({
          cwd,
          command: 'build',
          configFile: false,
          config,
        }),
      )
      .then(({ config, getAppContext }) => {
        expect(config.source.enableAsyncEntry).toBe(federated);
        const api = getAppContext()._internalContext.pluginAPI!;
        const hooks = api.getHooks();
        const entry = path.join(cwd, 'src/index.js');
        const verifyCommands = () => {
          if (federated) return;
          const program = new BuildProgram();
          return hooks.addCommand.call({ program }).then(() => {
            expect(
              program.commandsMap
                .get('build')!
                .parseOptions(['--deploy-target', 'node', '--workspace-local'])
                .unknown,
            ).toEqual([]);
            expect(
              program.commandsMap
                .get('deploy')!
                .parseOptions(['--workspace-local']).unknown,
            ).toEqual(['--workspace-local']);
          });
        };
        return Promise.try(verifyCommands)
          .then(() =>
            hooks.modifyEntrypoints.call({
              entrypoints: [
                {
                  entryName: 'index',
                  entry,
                  absoluteEntryDir: path.dirname(entry),
                  isMainEntry: true,
                  isAutoMount: true,
                },
              ],
            }),
          )
          .then(entries => {
            api.updateAppContext({
              entrypoints: entries.entrypoints,
              checkedEntries: ['index'],
            });
            return hooks.generateEntryCode
              .call(entries)
              .then(() => entries.entrypoints[0]!.internalEntry!);
          })
          .then(internalEntry => {
            expect(path.basename(internalEntry)).toBe(
              federated ? 'bootstrap.jsx' : 'index.jsx',
            );
            expect(fs.existsSync(internalEntry)).toBe(true);
            // Compile a tiny real graph, not the configuration that requested it.
            return createRsbuild({
              cwd,
              rsbuildConfig: {
                mode: 'production',
                environments: {
                  client: { source: { entry: { index: entry } } },
                },
                output: { minify: false },
                performance: { printFileSize: false },
                tools: {
                  bundlerChain: (chain, utils) =>
                    hooks.modifyBundlerChain.call(chain, utils),
                },
              },
            });
          });
      })
      .then(rsbuild => rsbuild.build())
      .then(result =>
        Promise.try(verifyCompilation, result).finally(() => result.close()),
      )
      .finally(() => fs.rmSync(cwd, { force: true, recursive: true }));
  },
);
