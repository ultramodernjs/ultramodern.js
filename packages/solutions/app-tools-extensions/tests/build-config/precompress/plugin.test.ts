import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { createRsbuild, type RsbuildConfig } from '@rsbuild/core';
import { describe, expect, it } from '@rstest/core';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { builderPluginAdapterPrecompress } from '../../../src/build-config/precompress/plugin';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const buildCompressedFixture = (
  precompress: Parameters<typeof builderPluginAdapterPrecompress>[0],
  config: RsbuildConfig = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'modern-precompress-',
    });
    const text = yield* encodeJson('compressible fixture text '.repeat(2000));
    yield* fileSystem.writeFileString(
      path.join(directory, 'index.js'),
      `console.log(${text});`,
    );
    const rsbuild = yield* Effect.promise(() =>
      createRsbuild({
        cwd: directory,
        rsbuildConfig: {
          mode: 'production',
          source: { entry: { index: './index.js' } },
          output: { distPath: { root: 'dist' }, minify: false },
          plugins: [builderPluginAdapterPrecompress(precompress)],
          ...config,
        },
      }),
    );
    yield* Effect.promise(() => rsbuild.build());
    const dist = path.join(directory, 'dist');
    const assets = new Map<string, Uint8Array>();
    for (const entry of yield* fileSystem.readDirectory(dist, {
      recursive: true,
    })) {
      const file = path.join(dist, entry);
      if ((yield* fileSystem.stat(file)).type === 'File')
        assets.set(path.basename(entry), yield* fileSystem.readFile(file));
    }
    return assets;
  });

describe('real native Rsbuild precompression output', () => {
  it('emits gzip and Brotli assets that decode to the original JavaScript', () =>
    Effect.gen(function* () {
      const assets = yield* buildCompressedFixture(true);
      const name = [...assets.keys()].find(name => name.endsWith('.js'))!;
      expect(assets.has(`${name}.gz`)).toBe(true);
      expect(assets.has(`${name}.br`)).toBe(true);
      expect(gunzipSync(assets.get(`${name}.gz`)!)).toEqual(assets.get(name));
      expect(brotliDecompressSync(assets.get(`${name}.br`)!)).toEqual(
        assets.get(name),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('preserves codec disablement and user Rspack chain overrides', () =>
    Effect.gen(function* () {
      const assets = yield* buildCompressedFixture(
        { brotli: false, gzip: { threshold: 0 } },
        {
          tools: {
            bundlerChain(chain) {
              chain
                .plugin('modern-precompress-gzip')
                .tap(([options]) => [
                  { ...options, filename: '[path][base].custom.gz' },
                ]);
            },
          },
        },
      );
      const name = [...assets.keys()].find(name => name.endsWith('.js'))!;
      expect(gunzipSync(assets.get(`${name}.custom.gz`)!)).toEqual(
        assets.get(name),
      );
      expect(assets.has(`${name}.gz`)).toBe(false);
      expect([...assets.keys()].some(name => name.endsWith('.br'))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('respects explicit thresholds in real output', () =>
    Effect.gen(function* () {
      const assets = yield* buildCompressedFixture({
        gzip: { threshold: 1000000 },
        brotli: false,
      });
      expect([...assets.keys()].some(name => /\.(gz|br)$/.test(name))).toBe(
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('emits no compressed assets when precompress is not configured', () =>
    Effect.gen(function* () {
      const assets = yield* buildCompressedFixture(undefined);
      expect([...assets.keys()].some(name => name.endsWith('.js'))).toBe(true);
      expect([...assets.keys()].some(name => /\.(gz|br)$/.test(name))).toBe(
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
