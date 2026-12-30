import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { identityCacheKey } from '@modern-js/renderer-core';
import type { NativeRendererCompilerOptions } from '@modern-js/renderer-core/adapter';
import type { RsbuildPlugin, Rspack } from '@rsbuild/core';
import { type PluginSolidOptions, pluginSolid } from '@rsbuild/plugin-solid';
import {
  SOLID_COMPILER_VERSION,
  type SolidAssetManifest,
  type SolidModuleManifest,
  solidModuleManifestFilename,
} from '../manifest';

interface LazyModule {
  key: string;
  filename: string;
  request: string;
  entryName: string;
}

interface LazyDiscoveryDependencies {
  files: { add(filename: string): unknown };
  contexts: { add(directory: string): unknown };
  missing: { add(filename: string): unknown };
}

interface LazyDiscovery {
  compilation: Rspack.Compilation;
  modules: LazyModule[];
  applicationEntries: string[];
  failed: boolean;
}

const nativeDependencySources = [
  /[/\\]node_modules[/\\]\.modern-js[/\\]solid[/\\]/u,
  /[/\\]node_modules[/\\]@modern-js[/\\]renderer-solid[/\\]/u,
];

/** Private loaders remain in the package's shipped src tree in every format. */
export function pluginSourceDirectory(): string {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    const manifest = path.join(directory, 'package.json');
    const compiler = path.join(directory, 'src/plugin');
    if (
      fs.existsSync(manifest) &&
      fs.existsSync(path.join(compiler, 'solid-lazy-loader.cjs'))
    ) {
      return compiler;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error('Cannot locate the UltraModern Solid compiler package');
    }
    directory = parent;
  }
}

/**
 * `solid-loader` runs its own `@solidjs/compiler` dependency. The module
 * manifest names that compiler as its ABI, so both must be the same version.
 */
function assertCompilerVersion(): void {
  const plugin = createRequire(import.meta.url).resolve(
    '@rsbuild/plugin-solid',
  );
  const loader = createRequire(plugin).resolve('solid-loader');
  const compiler = createRequire(loader).resolve('@solidjs/compiler');
  const { version }: { version: string } = JSON.parse(
    fs.readFileSync(path.join(path.dirname(compiler), 'package.json'), 'utf8'),
  );
  if (version !== SOLID_COMPILER_VERSION) {
    throw new Error(
      `solid-loader resolves @solidjs/compiler ${version}, but UltraModern requires ${SOLID_COMPILER_VERSION}. Pin @solidjs/compiler to ${SOLID_COMPILER_VERSION} in the workspace overrides.`,
    );
  }
}

/** Compose the official Solid plugin with UltraModern's lazy asset manifest. */
export function pluginSolidRenderer(
  options: NativeRendererCompilerOptions,
): RsbuildPlugin {
  return {
    name: 'ultramodern:solid:compiler',
    async setup(api) {
      if (typeof options?.rendererIdentities !== 'function') {
        throw new Error(
          'Solid compiler requires identities from the native UltraModern infrastructure. Select renderer: solid through defineConfig.',
        );
      }
      assertCompilerVersion();
      const directory = pluginSourceDirectory();
      const require = createRequire(path.join(directory, 'index.cjs'));
      const { collectLazyModules } = require('./lazy-modules.cjs') as {
        collectLazyModules(
          projectRoot: string,
          entryDirectories?: string[],
          sourceExtensions?: string[],
          dependencies?: LazyDiscoveryDependencies,
        ): LazyModule[];
      };
      const projectRoot = api.context.rootPath;
      api.modifyRsbuildConfig(config => {
        config.html ??= {};
        config.html.scriptLoading = 'module';
        config.source ??= {};
        config.source.include = [
          ...(config.source.include ?? []),
          ...nativeDependencySources,
        ];
        return config;
      });
      // Every client build hydrates, so all output is hydratable.
      await pluginSolid({ ssr: true }).setup(api);
      const isClient = (name: string, target: string) =>
        target === 'web' && name !== options.workerEnvironmentName;
      api.modifyBundlerChain((chain, { CHAIN_ID, environment, target }) => {
        // The official plugin generates SSR output for `node` targets only.
        // The Cloudflare SSR worker is a `web` module bundle that renders
        // server documents, without the browser's refresh runtime.
        if (target === 'node' || isClient(environment.name, target)) return;
        chain.module.rules.delete('solid-refresh');
        for (const rule of [
          chain.module.rule(CHAIN_ID.RULE.JS).oneOf(CHAIN_ID.ONE_OF.JS_MAIN),
          chain.module.rule(CHAIN_ID.RULE.JS_DATA_URI),
        ]) {
          rule.use('solid').tap(loaderOptions => {
            const options = loaderOptions as Pick<PluginSolidOptions, 'solid'>;
            return { ...options, solid: { ...options.solid, generate: 'ssr' } };
          });
        }
      });
      api.modifyRspackConfig((config, { environment, rspack }) => {
        config.resolve ??= {};
        const sourceExtensions = (
          config.resolve.extensions ?? ['.tsx', '.ts', '.jsx', '.js']
        ).filter(extension =>
          ['.tsx', '.ts', '.jsx', '.js'].includes(extension),
        );
        config.module ??= {};
        config.module.rules ??= [];
        // Last among `pre` rules, so it runs before the official refresh loader.
        config.module.rules.push({
          test: /\.[jt]sx?$/u,
          exclude: /\.d\.[cm]?ts$/u,
          // Bundler virtual modules, such as the Module Federation runtime
          // entry, have no source file for the Solid compiler to own.
          include: (filename: string) =>
            path.isAbsolute(filename) &&
            (!filename.includes(`${path.sep}node_modules${path.sep}`) ||
              nativeDependencySources.some(source => source.test(filename))),
          enforce: 'pre',
          use: [
            {
              loader: path.join(directory, 'solid-lazy-loader.cjs'),
              options: { projectRoot, sourceExtensions },
            },
          ],
        });
        if (!isClient(environment.name, environment.config.output.target)) {
          return config;
        }

        config.output = {
          ...config.output,
          module: true,
          chunkFormat: 'module',
          chunkLoading: 'import',
          iife: false,
          scriptType: 'module',
          library: { type: 'module' },
        };
        config.optimization ??= {};
        config.optimization.runtimeChunk = { name: 'runtime' };

        let currentDiscovery: LazyDiscovery | undefined;
        const originalEntry = config.entry;
        config.entry = async () => {
          const discovery = currentDiscovery;
          if (discovery === undefined) {
            throw new Error(
              'Solid lazy discovery requires an active Rspack compilation',
            );
          }
          const entries =
            typeof originalEntry === 'function'
              ? await originalEntry()
              : originalEntry;
          if (
            entries === null ||
            typeof entries !== 'object' ||
            Array.isArray(entries)
          ) {
            throw new Error(
              'Solid lazy modules require named application entries',
            );
          }
          const entryDirectories = Object.values(entries).flatMap(entry => {
            const imports =
              typeof entry === 'object' && !Array.isArray(entry)
                ? entry.import
                : entry;
            return (Array.isArray(imports) ? imports : [imports])
              .filter(
                (file): file is string =>
                  typeof file === 'string' && /\.[jt]sx?$/u.test(file),
              )
              .map(file => path.dirname(path.resolve(projectRoot, file)));
          });
          discovery.applicationEntries = Object.keys(entries);
          for (const directory of entryDirectories) {
            discovery.compilation.contextDependencies.add(directory);
          }
          try {
            discovery.modules = collectLazyModules(
              projectRoot,
              entryDirectories,
              sourceExtensions,
              {
                files: discovery.compilation.fileDependencies,
                contexts: discovery.compilation.contextDependencies,
                missing: discovery.compilation.missingDependencies,
              },
            );
          } catch (error) {
            discovery.failed = true;
            discovery.modules = [];
            discovery.compilation.errors.push(
              error instanceof Error ? error : new Error(String(error)),
            );
            return entries;
          }
          const next = { ...entries };
          for (const module of discovery.modules) {
            if (Object.hasOwn(next, module.entryName)) {
              throw new Error(
                `Reserved Solid lazy entry ${module.entryName} conflicts with an application entry`,
              );
            }
            next[module.entryName] = { import: module.request };
          }
          return next;
        };
        config.plugins ??= [];
        config.plugins.push({
          apply(compiler: Rspack.Compiler) {
            compiler.hooks.thisCompilation.tap(
              'UltraModernSolidModuleManifest',
              compilation => {
                const discovery: LazyDiscovery = {
                  compilation,
                  modules: [],
                  applicationEntries: [],
                  failed: false,
                };
                currentDiscovery = discovery;
                compilation.contextDependencies.add(
                  path.join(projectRoot, 'src'),
                );
                compilation.hooks.processAssets.tap(
                  {
                    name: 'UltraModernSolidModuleManifest',
                    stage: rspack.Compilation.PROCESS_ASSETS_STAGE_SUMMARIZE,
                  },
                  () => {
                    if (discovery.failed || compilation.errors.length > 0) {
                      return;
                    }
                    const assets: SolidAssetManifest = {};
                    const publicPath = compilation.outputOptions.publicPath;
                    if (
                      typeof publicPath === 'string' &&
                      publicPath !== 'auto'
                    ) {
                      assets._base = publicPath;
                    }
                    for (const module of discovery.modules) {
                      const entry = compilation.entrypoints.get(
                        module.entryName,
                      );
                      const files = entry?.getFiles() ?? [];
                      const chunk = entry?.getEntrypointChunk();
                      const entryFiles =
                        chunk !== undefined ? [...chunk.files] : [];
                      const file = entryFiles.find(asset =>
                        /\.(?:m)?js$/u.test(asset),
                      );
                      if (file === undefined || file === '') {
                        throw new Error(
                          `Solid lazy module ${module.key} has no native ESM entry asset`,
                        );
                      }
                      const css = files.filter(asset => /\.css$/u.test(asset));
                      assets[module.key] = {
                        file,
                        ...(Boolean(css.length) ? { css } : {}),
                      };
                    }
                    const identities = options.rendererIdentities();
                    if (
                      identities == null ||
                      typeof identities !== 'object' ||
                      Array.isArray(identities)
                    ) {
                      throw new Error(
                        'Solid compiler requires the current native application entry identity map',
                      );
                    }
                    for (const entryName of discovery.applicationEntries) {
                      const rendererIdentity = identities[entryName];
                      if (
                        rendererIdentity == null ||
                        rendererIdentity.renderer !== 'solid' ||
                        rendererIdentity.entryName !== entryName
                      ) {
                        throw new Error(
                          `Solid compiler requires the current source-build identity for entry ${entryName}`,
                        );
                      }
                      identityCacheKey(rendererIdentity);
                      const manifest: SolidModuleManifest = {
                        schemaVersion: 1,
                        renderer: 'solid',
                        compilerVersion: SOLID_COMPILER_VERSION,
                        rendererIdentity,
                        modules: assets,
                      };
                      compilation.emitAsset(
                        solidModuleManifestFilename(entryName),
                        new rspack.sources.RawSource(
                          JSON.stringify(manifest, null, 2),
                        ),
                      );
                    }
                  },
                );
              },
            );
          },
        });
        return config;
      });
    },
  };
}
