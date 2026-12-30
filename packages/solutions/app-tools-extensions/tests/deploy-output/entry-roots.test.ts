import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { nodeDepEmit } from 'ndepe';
import {
  createNodeDeployEntryFilter,
  traceDeployFiles,
} from '../../src/deploy-output/trace-files';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const writeFile = (file: string, source: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, source);
  });

for (const entry of ['api/index.ts', 'api/custom.mjs']) {
  it(`traces the bundled Effect entry ${entry} and its genuine imports, not unused source roots`, () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'effect-deploy-roots-',
        }),
      );
      const outputDirectory = path.join(root, '.output');
      const emitted = entry.replace(/\.ts$/u, '.js');
      const write = (relative: string, contents: string) =>
        writeFile(path.join(root, relative), contents);
      yield* write(
        'package.json',
        '{"name":"effect-root-proof","private":true}\n',
      );
      yield* write(entry, 'export default {};\n');
      yield* write('.output/package.json', '{"type":"module"}\n');
      for (const relative of [
        'index.js',
        'server/config.js',
        'api/unreachable.js',
        'shared/unused.js',
        'src/unused.js',
        'static/asset.js',
        'static-other/keep.js',
        'server/config.js.map',
      ])
        yield* write(`.output/${relative}`, 'export default {};\n');
      yield* write(`.output/${emitted}`, "import '../shared/used.js';\n");
      yield* write('.output/shared/used.js', "import '../src/reached.js';\n");
      yield* write('.output/src/reached.js', 'export default 42;\n');
      const entryFilter = yield* Effect.promise(() =>
        createNodeDeployEntryFilter({
          appDirectory: root,
          outputDirectory,
          apiDirectory: path.join(root, 'api'),
          sharedDirectory: path.join(root, 'shared'),
          bff: {
            runtimeFramework: 'effect',
            effect: { entry },
          },
        }),
      );
      let entries: string[] = [];
      let traced = new Set<string>();
      yield* Effect.promise(() =>
        nodeDepEmit({
          appDir: root,
          sourceDir: outputDirectory,
          entryFilter,
          traceFiles: options => {
            entries = options.entryFiles;
            return traceDeployFiles(options).then(result => {
              traced = new Set(
                [...result.fileList].map(file =>
                  path
                    .relative(
                      outputDirectory,
                      path.resolve(options.base ?? '/', file),
                    )
                    .split(path.sep)
                    .join('/'),
                ),
              );
              return result;
            });
          },
        }),
      );
      expect(
        entries
          .map(file =>
            path.relative(outputDirectory, file).split(path.sep).join('/'),
          )
          .sort(),
      ).toEqual(
        [
          emitted,
          'index.js',
          'server/config.js',
          'static-other/keep.js',
        ].sort(),
      );
      expect(traced).toContain('shared/used.js');
      expect(traced).toContain('src/reached.js');
      expect(traced).not.toContain('shared/unused.js');
      expect(traced).not.toContain('src/unused.js');
      expect(traced).not.toContain('api/unreachable.js');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
}

it('retains ordinary, server-only and external Effect SDK source roots', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'ordinary-deploy-roots-',
      }),
    );
    const outputDirectory = path.join(root, '.output');
    const outside = path.join(root, 'node_modules/sdk/index.js');
    yield* writeFile(outside, 'export default {};\n');
    for (const bff of [
      undefined,
      { runtimeFramework: 'hono' },
      { runtimeFramework: 'effect' },
      {
        runtimeFramework: 'effect',
        effect: { entry: outside },
      },
      { runtimeFramework: 'effect', isCrossProjectServer: true },
    ]) {
      const filter = yield* Effect.promise(() =>
        createNodeDeployEntryFilter({
          appDirectory: root,
          outputDirectory,
          apiDirectory: path.join(root, 'api'),
          sharedDirectory: path.join(root, 'shared'),
          bff,
        }),
      );
      for (const relative of ['api/index.js', 'shared/data.js', 'src/route.js'])
        expect(filter(path.join(outputDirectory, relative))).toBe(true);
      expect(filter(path.join(outputDirectory, 'static/asset.js'))).toBe(false);
      expect(filter(path.join(outputDirectory, 'server/config.js.map'))).toBe(
        false,
      );
    }
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
