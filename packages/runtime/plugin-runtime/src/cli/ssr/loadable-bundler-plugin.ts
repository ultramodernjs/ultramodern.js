// @effect-diagnostics nodeBuiltinImport:off unnecessaryArrowBlock:off
/**
 * The following code is modified based on
 * https://github.com/gregberge/loadable-components
 *
 * MIT Licensed
 * Author Greg Bergé
 * Copyright 2019 Greg Bergé
 * https://github.com/gregberge/loadable-components/blob/main/LICENSE
 */

// The Rspack stas & compilation lacks some fields, so `loadable-webpack-plugin` can not run normally in Rspack.
// So that we write a `loadable-bundler-plugin` based on it.

import type { Rspack } from '@modern-js/app-tools';
import { fs } from '@modern-js/utils';
import path from 'path';

interface LoadablePluginOptions {
  filename: string;
  path?: string;
  writeToDisk?: boolean;
  outputAsset?: boolean;
  chunkLoadingGlobal?: string;
}

const DEFAULT_CHUNK_LOADING_GLOBAL = '__LOADABLE_LOADED_CHUNKS__';

type Compiler = Rspack.Compiler;

type Compilation = Rspack.Compilation;

// Chunk IDs reported by Rspack 2.0 can be numeric strings (for example `"1"`)
// while the emitted runtime registers them as numbers, so they need converting.
// The conversion must stay lossless: `compact-hashed` ids such as `"01"` only
// match themselves as strings, and `Number()` would collapse them to `1`, which
// then never satisfies `loadableReady`'s strict `indexOf` lookup.
const normalizeChunkId = (id: string | number | null | undefined) => {
  if (typeof id !== 'string' || !/^\d+$/.test(id)) {
    return id;
  }
  const num = Number(id);
  return String(num) === id ? num : id;
};

// `ChunkExtractor` joins `publicPath` into server-rendered tags verbatim, and
// Rspack's `auto` is only resolvable in the browser. Serialize the app root,
// as the route manifest does, so SSR never emits `auto/<file>` URLs.
const normalizeStatsPublicPath = (publicPath: string | undefined) =>
  publicPath === 'auto' || publicPath === 'auto/' ? '/' : publicPath;

const normalizeChunkGroups = (
  groups: Record<string, { chunks?: (string | number | null)[] }> | undefined,
) =>
  Object.fromEntries(
    Object.entries(groups ?? {}).map(([name, group]) => [
      name,
      { ...group, chunks: (group.chunks ?? []).map(normalizeChunkId) },
    ]),
  );

class LoadablePlugin {
  opts: LoadablePluginOptions;

  compiler: Compiler | null;

  constructor(
    {
      filename = 'loadable-stats.json',
      outputAsset = true,
      ...options
    }: LoadablePluginOptions = { filename: 'loadable-stats.json' },
  ) {
    this.opts = { filename, outputAsset, ...options };
    this.compiler = null;
  }

  apply(compiler: Compiler) {
    this.compiler = compiler;

    if (
      this.opts.chunkLoadingGlobal !== undefined &&
      this.opts.chunkLoadingGlobal !== ''
    ) {
      compiler.options.output.chunkLoadingGlobal = this.opts.chunkLoadingGlobal;
    }

    // Read the final value after all Rspack plugins have been applied, because
    // another plugin may update chunkLoadingGlobal directly on the compiler.
    compiler.hooks.initialize.tap(
      {
        name: LoadablePlugin.name,
        stage: Number.POSITIVE_INFINITY,
      },
      () => {
        const configured = compiler.options.output.chunkLoadingGlobal;
        const chunkLoadingGlobal =
          configured === '' || configured === undefined
            ? DEFAULT_CHUNK_LOADING_GLOBAL
            : configured;

        new compiler.webpack.DefinePlugin({
          __MODERN_CHUNK_LOADING_GLOBAL__: JSON.stringify(chunkLoadingGlobal),
        }).apply(compiler);
      },
    );

    if (this.opts.outputAsset === true || this.opts.writeToDisk === true) {
      compiler.hooks.make.tap(
        LoadablePlugin.name,
        (compilation: Compilation) => {
          compilation.hooks.processAssets.tap(
            {
              name: LoadablePlugin.name,
              stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
            },
            () => {
              const asset = this.handleEmit(compilation);
              if (asset !== null) {
                compilation.emitAsset(
                  this.opts.filename,
                  new compiler.webpack.sources.RawSource(asset.source()),
                );
              }
            },
          );
        },
      );
    }
  }

  handleEmit(compilation: Compilation) {
    const options = {
      all: false,
      assets: true,
      // rspack not support cachedAssets,
      cachedAssets: true,
      chunks: true,
      chunkGroups: true,
      entrypoints: true,
      // rspack not support chunkGroupChildren.
      chunkGroupChildren: true,
      hash: true,
      ids: true,
      outputPath: true,
      publicPath: true,
    };
    const stats = compilation.getStats().toJson(options);
    const namedChunkGroups = normalizeChunkGroups(stats.namedChunkGroups);
    const entrypoints = normalizeChunkGroups(stats.entrypoints);

    const output = {
      ...stats,
      publicPath: normalizeStatsPublicPath(stats.publicPath),
      namedChunkGroups,
      entrypoints,
      generator: 'loadable-components',
      chunks: [...(stats.chunks ?? [])].map(chunk => {
        return {
          id: normalizeChunkId(chunk.id),
          files: [...(chunk.files ?? [])],
        };
      }),
    };

    const result = JSON.stringify(output, null, 2);

    if (this.opts.writeToDisk === true) {
      this.writeAssetsFile(result);
    }
    if (this.opts.outputAsset === true) {
      return {
        source() {
          return result;
        },
        size() {
          return result.length;
        },
      };
    }

    return null;
  }

  writeAssetsFile(manifest: string) {
    const outputFolder = this.compiler?.options.output.path;
    const outputFile = path.resolve(outputFolder ?? '', this.opts.filename);

    fs.outputFileSync(outputFile, manifest);
  }
}

export default LoadablePlugin;
