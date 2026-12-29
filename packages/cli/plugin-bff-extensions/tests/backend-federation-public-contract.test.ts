import * as NodeChildProcessSpawner from '@effect/platform-node-shared/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer, Schema, Stream } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';

const services = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.merge(NodeFileSystem.layer, NodePath.layer),
);

describe('canonical federation public contracts', () => {
  test('the built Node federation entry preserves arbitrary file and data ESM remotes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: 'modern-built-backend-federation-',
      });
      const fileEntry = path.join(tempDirectory, 'file-remote.mjs');
      const createEntrySource = (name: string, brand: string) => `
      export function init() {}
      export function get(id) {
        if (id !== './effect-api') throw new Error('Unexpected expose ' + id);
        return async () => ({
          backendFederationContract: {
            compatibility: { build: 'built-21', unitId: 'built@21' },
            name: '${name}',
            runtimeFramework: 'effect',
            strictEffectApproach: true,
          },
          runtime: { brand: '${brand}' },
        });
      }
    `;

      yield* fs.writeFileString(
        fileEntry,
        createEntrySource('builtFileBackend', 'built-file-esm'),
      );
      const dataEntry = `data:text/javascript;charset=utf-8,${encodeURIComponent(
        createEntrySource('builtDataBackend', 'built-data-esm'),
      )}`;
      const childScript = `
        const specifier = '@modern-js/plugin-bff-extensions/backend-federation/node';
        const { loadBackendFederatedEffectApi } = await import(specifier);
        const remotes = JSON.parse(process.env.MODERN_BUILT_ESM_REMOTES);
        const results = [];
        for (const remote of remotes) {
          const loaded = await loadBackendFederatedEffectApi({
            expected: { buildMarker: 'built-21', unitId: 'built@21' },
            hostName: 'built-node-compatibility-host',
            remote: { ...remote, type: 'module' },
        });
        results.push(loaded.runtime.brand);
      }
      process.stdout.write('MODERN_BUILT_RESULT=' + JSON.stringify({
          results,
        }));
      `;
      const fileUrl = yield* path.toFileUrl(fileEntry);
      const remotes = yield* Schema.encodeEffect(
        Schema.Struct({ entry: Schema.String, name: Schema.String }).pipe(
          Schema.Array,
          Schema.fromJsonString,
        ),
      )([
        { entry: fileUrl.href, name: 'builtFileBackend' },
        { entry: dataEntry, name: 'builtDataBackend' },
      ]);
      const child = yield* ChildProcess.make(
        process.execPath,
        ['--input-type=module', '--eval', childScript],
        {
          cwd: path.resolve(__dirname, '..'),
          env: { MODERN_BUILT_ESM_REMOTES: remotes },
          extendEnv: true,
          stderr: 'inherit',
        },
      );
      const stdout = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.mkString,
      );
      expect(yield* child.exitCode).toBe(0);
      const marker = 'MODERN_BUILT_RESULT=';
      const markerIndex = stdout.indexOf(marker);
      expect(markerIndex).toBeGreaterThanOrEqual(0);
      const output = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({ results: Schema.Array(Schema.String) }),
        ),
      )(stdout.slice(markerIndex + marker.length));

      expect(output.results).toEqual(['built-file-esm', 'built-data-esm']);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
