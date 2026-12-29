import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import type { ServerPluginAPI } from '@modern-js/server-core';
import { describe, expect, rs, test } from '@rstest/core';
import { Effect, Layer } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

import { resolveEffectServerEntryFile } from '../src/effect-server/entry';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);

describe('resolveEffectServerEntryFile', () => {
  test('runs an explicit TypeScript entry from output after sources have been removed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: 'modern-effect-output-',
      });
      const distDirectory = path.join(appDirectory, 'dist');
      const builtEntry = path.join(distDirectory, 'api/custom.js');
      yield* fs.makeDirectory(path.dirname(builtEntry), { recursive: true });
      yield* fs.writeFileString(builtEntry, 'module.exports = {};');
      const api = {
        getServerContext: () => ({
          appDirectory,
          apiDirectory: path.join(appDirectory, 'api'),
          distDirectory,
        }),
        getServerConfig: () => ({
          bff: { effect: { entry: 'api/custom.ts' } },
        }),
      } as unknown as ServerPluginAPI;
      using _mode = rs.stubEnv('NODE_ENV', 'production');
      expect(resolveEffectServerEntryFile(api)).toBe(
        builtEntry.replaceAll(path.sep, '/'),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('uses an API directory that already points into production output', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: 'modern-effect-entry-',
      });
      const distDirectory = path.join(appDirectory, 'dist');
      const apiDirectory = path.join(distDirectory, 'api');
      const builtEntry = path.join(apiDirectory, 'index.js');
      yield* fs.makeDirectory(apiDirectory, { recursive: true });
      yield* fs.writeFileString(builtEntry, 'module.exports = {};');

      const api = {
        getServerContext: () => ({
          appDirectory,
          apiDirectory,
          distDirectory,
        }),
        getServerConfig: () => ({}),
      } as unknown as ServerPluginAPI;

      using _mode = rs.stubEnv('NODE_ENV', 'production');
      expect(resolveEffectServerEntryFile(api)).toBe(
        builtEntry.replaceAll(path.sep, '/'),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('preserves an explicit built entry outside the consuming app', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: 'modern-effect-consumer-',
      });
      const producerDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: 'modern-effect-producer-',
      });
      const builtEntry = path.join(
        producerDirectory,
        'dist',
        'api',
        'effect',
        'index.js',
      );
      yield* fs.makeDirectory(path.dirname(builtEntry), { recursive: true });
      yield* fs.writeFileString(builtEntry, 'module.exports = {};');

      const api = {
        getServerContext: () => ({
          appDirectory,
          apiDirectory: path.join(appDirectory, 'api'),
          distDirectory: path.join(appDirectory, 'dist'),
        }),
        getServerConfig: () => ({
          bff: { effect: { entry: builtEntry } },
        }),
      } as unknown as ServerPluginAPI;

      using _mode = rs.stubEnv('NODE_ENV', 'production');
      expect(resolveEffectServerEntryFile(api)).toBe(
        builtEntry.replaceAll(path.sep, '/'),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
