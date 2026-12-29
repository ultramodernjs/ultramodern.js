import fs from 'node:fs';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { loadEffectSourceModule } from '../src/effect-source-loader/loader';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const writeFile = (filename: string, source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(filename), { recursive: true });
    yield* fs.writeFileString(filename, source);
  });

const writeTsconfig = (appDir: string, compilerOptions: object = {}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const config = yield* encodeJson({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        paths: {},
        ...compilerOptions,
      },
    });
    yield* writeFile(path.join(appDir, 'tsconfig.json'), config);
  });

const symlinkDir = (target: string, linkPath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(linkPath), {
      recursive: true,
    });
    yield* Effect.promise(() =>
      fs.promises.symlink(
        target,
        linkPath,
        process.platform === 'win32' ? 'junction' : 'dir',
      ),
    );
  });

const writeEsmPackage = (dir: string, name: string, index: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const manifest = yield* encodeJson({
      name,
      type: 'module',
      exports: './index.js',
    });
    yield* writeFile(path.join(dir, 'package.json'), manifest);
    yield* writeFile(path.join(dir, 'index.js'), index);
  });

describe('Effect source graph loading', () => {
  test('resolves the most specific TypeScript path alias, not the broader prefix', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDir = yield* fs.makeTempDirectoryScoped({
        prefix: 'modern-plugin-bff-effect-alias-',
      });

      const entryFile = path.join(appDir, 'api', 'index.ts');
      const specificFile = path.join(appDir, 'specific', 'value.ts');
      const broadFile = path.join(appDir, 'fallback', 'specific', 'value.ts');
      yield* writeTsconfig(appDir, {
        baseUrl: '.',
        paths: { '@/*': ['fallback/*'], '@/specific/*': ['specific/*'] },
      });
      yield* writeFile(broadFile, `export const selected = 'broad-alias';`);
      yield* writeFile(
        specificFile,
        `export const selected = 'specific-alias';`,
      );
      yield* writeFile(
        entryFile,
        `export { selected } from '@/specific/value';`,
      );

      const dependencies: string[] = [];
      const loaded = yield* Effect.promise(() =>
        loadEffectSourceModule({
          appDir,
          resourcePath: entryFile,
          onDependency: dependency => dependencies.push(dependency),
        }),
      );

      expect(loaded).toMatchObject({ selected: 'specific-alias' });
      expect(dependencies).not.toContain(broadFile);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test('keeps workspace-owned transitive dependencies executable after relocating the entry', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixtureDir = yield* fs.makeTempDirectoryScoped({
        prefix: 'modern-plugin-bff-effect-workspace-dependency-',
      });
      const appDir = path.join(fixtureDir, 'app');
      const workspacePackageDir = path.join(fixtureDir, 'workspace-package');

      yield* writeTsconfig(appDir);
      yield* writeEsmPackage(
        workspacePackageDir,
        'workspace-package',
        `import { suffix } from 'workspace-transitive-dependency';
export const message = \`workspace-\${suffix}\`;`,
      );
      yield* writeEsmPackage(
        path.join(
          workspacePackageDir,
          'node_modules',
          'workspace-transitive-dependency',
        ),
        'workspace-transitive-dependency',
        `export const suffix = 'dependency';`,
      );
      yield* symlinkDir(
        workspacePackageDir,
        path.join(appDir, 'node_modules', 'workspace-package'),
      );

      const entryFile = path.join(appDir, 'api', 'index.ts');
      yield* writeFile(
        entryFile,
        `export { message } from 'workspace-package';`,
      );

      const loaded = yield* Effect.promise(() =>
        loadEffectSourceModule({
          appDir,
          resourcePath: entryFile,
        }),
      );

      expect(loaded).toMatchObject({ message: 'workspace-dependency' });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
