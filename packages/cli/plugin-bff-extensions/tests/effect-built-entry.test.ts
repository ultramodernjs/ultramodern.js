import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { describe, expect, test } from '@rstest/core';
import { Effect, Layer } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

import {
  bundleBuiltEffectEntryForNode,
  resolveEffectEntryPaths,
} from '../src/effect-source-loader/built-entry';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

describe('bundleBuiltEffectEntryForNode', () => {
  test('rejects an Effect entry that escapes the application directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({
          prefix: 'modern-built-entry-app-',
        }),
      );
      const outsideDirectory = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({
          prefix: 'modern-built-entry-outside-',
        }),
      );
      const outsideEntry = path.join(outsideDirectory, 'entry.ts');
      yield* fs.writeFileString(outsideEntry, 'export default {};');

      yield* Effect.promise(() =>
        expect(
          bundleBuiltEffectEntryForNode({
            appDir: appDirectory,
            apiDir: path.join(appDirectory, 'api'),
            distDir: path.join(appDirectory, 'dist'),
            effectEntry: outsideEntry,
            format: 'esm',
          }),
        ).rejects.toThrow(
          `Effect BFF entry must be inside the application directory: ${outsideEntry.replaceAll(path.sep, '/')}`,
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('rejects when the compiler never emitted the entry into the dist directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({
          prefix: 'modern-built-entry-app-',
        }),
      );
      const apiDirectory = path.join(appDirectory, 'api');
      yield* fs.makeDirectory(apiDirectory, { recursive: true });
      const sourceEntry = path.join(apiDirectory, 'index.ts');
      yield* fs.writeFileString(sourceEntry, 'export default {};');
      const distDirectory = path.join(appDirectory, 'dist');

      yield* Effect.promise(() =>
        expect(
          bundleBuiltEffectEntryForNode({
            appDir: appDirectory,
            apiDir: apiDirectory,
            distDir: distDirectory,
            format: 'esm',
          }),
        ).rejects.toThrow(
          `Effect BFF entry was not emitted into ${distDirectory}: ${sourceEntry.replaceAll(path.sep, '/')}`,
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});

describe('resolveEffectEntryPaths', () => {
  test('rewrites the resolved TypeScript entry to its emitted JavaScript path', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({
          prefix: 'modern-built-entry-app-',
        }),
      );
      const apiDirectory = path.join(appDirectory, 'api');
      yield* fs.makeDirectory(apiDirectory, { recursive: true });
      const sourceEntry = path.join(apiDirectory, 'index.ts');
      yield* fs.writeFileString(sourceEntry, 'export default {};');

      const resolved = resolveEffectEntryPaths({
        appDir: appDirectory,
        apiDir: apiDirectory,
      });

      expect(resolved.sourceEffectEntry).toBe(
        sourceEntry.replaceAll(path.sep, '/'),
      );
      expect(resolved.relativeEffectEntry).toBe('api/index.js');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('falls back to an empty relative entry when no Effect entry exists', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({
          prefix: 'modern-built-entry-app-',
        }),
      );
      const resolved = resolveEffectEntryPaths({
        appDir: appDirectory,
        apiDir: path.join(appDirectory, 'api'),
      });

      expect(resolved.sourceEffectEntry).toBeUndefined();
      expect(resolved.relativeEffectEntry).toBe('');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
