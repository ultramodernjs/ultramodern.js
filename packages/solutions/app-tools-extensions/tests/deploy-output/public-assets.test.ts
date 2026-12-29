import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { createDeployOutputPublicAssetsPlugin } from '../../src/deploy-output/plugin';
import {
  NODE_PUBLIC_ASSET_SCOPE,
  normalizeDeclaredPublicAssets,
  resolveAddedDeclaredPublicAssetPaths,
  stageDeclaredPublicAssets,
} from '../../src/deploy-output/public-assets';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

const createApp = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'deploy-public-assets-',
    });
    for (const [logicalPath, content] of Object.entries(files)) {
      const filePath = path.join(appDirectory, logicalPath);
      yield* fileSystem.makeDirectory(path.dirname(filePath), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(filePath, content);
    }
    return {
      appDirectory,
      outputDirectory: path.join(appDirectory, '.output'),
    };
  });

const stage = (
  appDirectory: string,
  outputDirectory: string,
  publicAssets: { from: string; to: string }[],
) =>
  // Declarations are validated synchronously; callers observe one rejection.
  Promise.try(() =>
    stageDeclaredPublicAssets({
      appDirectory,
      outputDirectory,
      assets: normalizeDeclaredPublicAssets(
        publicAssets,
        NODE_PUBLIC_ASSET_SCOPE,
      ),
      scope: NODE_PUBLIC_ASSET_SCOPE,
    }),
  );

describe('declared deploy public assets', () => {
  it('stages directory trees and files beside generated public output', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { appDirectory, outputDirectory } = yield* createApp({
        'staging/decks/intro/index.html': '<!doctype html>intro',
        'staging/decks/intro/assets/app.js': 'app();',
        'staging/decks/intro/deck.pdf': '%PDF-1.7',
        'generated/sitemap.xml': '<urlset/>',
        '.output/public/robots.txt': 'User-agent: *',
      });
      const publicAssets = [
        { from: './staging/decks/', to: 'decks' },
        { from: 'generated/sitemap.xml', to: 'sitemap.xml' },
      ];

      yield* Effect.promise(() =>
        expect(
          stage(appDirectory, outputDirectory, publicAssets),
        ).resolves.toEqual([
          'public/decks/intro/assets/app.js',
          'public/decks/intro/deck.pdf',
          'public/decks/intro/index.html',
          'public/sitemap.xml',
        ]),
      );
      expect(
        yield* fileSystem.readFileString(
          path.join(outputDirectory, 'public/decks/intro/assets/app.js'),
        ),
      ).toBe('app();');
      expect(
        yield* fileSystem.readFileString(
          path.join(outputDirectory, 'public/robots.txt'),
        ),
      ).toBe('User-agent: *');
      yield* Effect.promise(() =>
        expect(
          resolveAddedDeclaredPublicAssetPaths({
            appDirectory,
            assets: normalizeDeclaredPublicAssets(
              publicAssets,
              NODE_PUBLIC_ASSET_SCOPE,
            ),
            generatedRoot: path.join(appDirectory, 'dist'),
            scope: NODE_PUBLIC_ASSET_SCOPE,
          }),
        ).resolves.toEqual([
          'public/decks/intro/assets/app.js',
          'public/decks/intro/deck.pdf',
          'public/decks/intro/index.html',
          'public/sitemap.xml',
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('stages a directory into the public root', () =>
    Effect.gen(function* () {
      const { appDirectory, outputDirectory } = yield* createApp({
        'surface/humans.txt': 'team',
        'surface/.well-known/security.txt': 'Contact: security@example.test',
      });

      yield* Effect.promise(() =>
        expect(
          stage(appDirectory, outputDirectory, [{ from: 'surface', to: '.' }]),
        ).resolves.toEqual([
          'public/.well-known/security.txt',
          'public/humans.txt',
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('replaces generated public files without declaring them', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { appDirectory, outputDirectory } = yield* createApp({
        'surface/robots.txt': 'User-agent: *\nDisallow: /',
        'surface/humans.txt': 'team',
        'dist/public/robots.txt': 'User-agent: *\nAllow: /',
        '.output/public/robots.txt': 'User-agent: *\nAllow: /',
      });
      const publicAssets = [{ from: 'surface', to: '.' }];

      // A replaced generated file keeps its generated release classification.
      yield* Effect.promise(() =>
        expect(
          stage(appDirectory, outputDirectory, publicAssets),
        ).resolves.toEqual(['public/humans.txt']),
      );
      expect(
        yield* fileSystem.readFileString(
          path.join(outputDirectory, 'public/robots.txt'),
        ),
      ).toBe('User-agent: *\nDisallow: /');
      yield* Effect.promise(() =>
        expect(
          resolveAddedDeclaredPublicAssetPaths({
            appDirectory,
            assets: normalizeDeclaredPublicAssets(
              publicAssets,
              NODE_PUBLIC_ASSET_SCOPE,
            ),
            generatedRoot: path.join(appDirectory, 'dist'),
            scope: NODE_PUBLIC_ASSET_SCOPE,
          }),
        ).resolves.toEqual(['public/humans.txt']),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects ambiguous or unsafe declarations', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { appDirectory, outputDirectory } = yield* createApp({
        'one/deck/index.html': 'one',
        'two/index.html': 'two',
        'single.txt': 'single',
      });
      yield* fileSystem.symlink(
        path.join(appDirectory, 'one'),
        path.join(appDirectory, 'linked'),
      );

      yield* Effect.promise(() =>
        expect(
          stage(appDirectory, outputDirectory, [
            { from: 'missing/nested.txt', to: 'x' },
          ]),
        ).rejects.toThrow(
          'deploy.node.publicAssets[0].from does not exist: missing/nested.txt',
        ),
      );
      yield* Effect.promise(() =>
        expect(
          stage(appDirectory, outputDirectory, [
            { from: '../outside', to: 'x' },
          ]),
        ).rejects.toThrow('deploy.node.publicAssets[0].from'),
      );
      yield* Effect.promise(() =>
        expect(
          stage(appDirectory, outputDirectory, [{ from: 'one', to: '../x' }]),
        ).rejects.toThrow('deploy.node.publicAssets[0].to'),
      );
      yield* Effect.promise(() =>
        expect(
          stage(appDirectory, outputDirectory, [{ from: 'linked', to: 'x' }]),
        ).rejects.toThrow(
          'deploy.node.publicAssets[0].from must not contain symbolic links: linked',
        ),
      );
      yield* Effect.promise(() =>
        expect(
          stage(appDirectory, outputDirectory, [
            { from: 'one', to: 'decks' },
            { from: 'two', to: 'decks/deck' },
          ]),
        ).rejects.toThrow(
          'deploy.node.publicAssets[1] and deploy.node.publicAssets[0] both stage "public/decks/deck/index.html".',
        ),
      );
      yield* Effect.promise(() =>
        expect(
          stage(appDirectory, outputDirectory, [
            { from: 'single.txt', to: '.' },
          ]),
        ).rejects.toThrow(
          'deploy.node.publicAssets[0].to must name a file when deploy.node.publicAssets[0].from is a file.',
        ),
      );
      expect(yield* fileSystem.exists(outputDirectory)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('stages deploy.node.publicAssets after the Node deploy output', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { appDirectory } = yield* createApp({
        'staging/deck/index.html': 'deck',
        '.output/.node-test/index.js': 'server();',
      });
      const outputDirectory = path.join(appDirectory, '.output', '.node-test');
      const handlers: (() => Promise<void>)[] = [];
      createDeployOutputPublicAssetsPlugin().setup({
        getAppContext: () => ({
          appDirectory,
          metaName: 'modern-js',
          deployTarget: { target: 'node', explicit: true },
          deployOutput: { target: 'node', stagingDirectory: outputDirectory },
        }),
        getNormalizedConfig: () => ({
          deploy: {
            node: { publicAssets: [{ from: 'staging', to: 'decks' }] },
          },
        }),
        onAfterDeploy: handler => handlers.push(handler),
      });

      expect(handlers).toHaveLength(1);
      yield* Effect.promise(() => handlers[0]!());
      expect(
        yield* fileSystem.readFileString(
          path.join(outputDirectory, 'public/decks/deck/index.html'),
        ),
      ).toBe('deck');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('leaves other deploy targets to their own presets', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { appDirectory, outputDirectory } = yield* createApp({
        'staging/deck/index.html': 'deck',
      });
      const handlers: (() => Promise<void>)[] = [];
      createDeployOutputPublicAssetsPlugin().setup({
        getAppContext: () => ({
          appDirectory,
          metaName: 'modern-js',
          deployTarget: { target: 'cloudflare', explicit: true },
        }),
        getNormalizedConfig: () => ({
          deploy: {
            node: { publicAssets: [{ from: 'staging', to: 'decks' }] },
          },
        }),
        onAfterDeploy: handler => handlers.push(handler),
      });

      yield* Effect.promise(() => handlers[0]!());
      expect(yield* fileSystem.exists(outputDirectory)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
