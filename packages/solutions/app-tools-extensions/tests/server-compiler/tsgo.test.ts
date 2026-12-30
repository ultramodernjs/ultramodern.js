import { createRequire } from 'node:module';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { compileServerSources as compile } from '../../src/server-compiler';
import {
  createResolvedTsgoConfig,
  getTsgoBinPath,
} from '../../src/server-compiler/tsgo';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const writeFile = (file: string, source: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, source);
  });
const writeJson = (file: string, value: unknown) =>
  Effect.flatMap(encodeJson(value), source => writeFile(file, source));

/** A server app whose roots and `paths` mirror a generated Modern.js app. */
const createIsolatedTsExample = (prefix = 'server-compiler-tsgo-') =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempRoot = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix }),
    );
    const example = path.join(tempRoot, 'ts-example');
    yield* writeJson(path.join(example, 'tsconfig.json'), {
      compilerOptions: {
        declaration: false,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        paths: { '@/*': ['./src/*'], '@shared/*': ['./shared/*'] },
        types: [],
      },
      include: ['src', 'shared', 'server', 'api', 'modern-app-env.d.ts'],
    });
    yield* writeJson(path.join(example, 'nested/tsconfig.json'), {
      extends: '../tsconfig.json',
    });
    yield* writeFile(
      path.join(example, 'modern-app-env.d.ts'),
      "declare module '@modern-js/runtime/server' {}\n",
    );
    for (const file of [
      'api/index.ts',
      'shared/index.ts',
      'server/index.ts',
      'src/index.ts',
    ]) {
      yield* writeFile(path.join(example, file), 'export const value = 1;\n');
    }
    return example;
  });

const require = createRequire(import.meta.url);

const createProject = () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'server-compiler-tsgo-',
      }),
    );
  });

describe('getTsgoBinPath', () => {
  it('prefers the app-local stable TypeScript 7.1.2 compiler', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmpDir = yield* createProject();
      const pkgDir = path.join(tmpDir, 'node_modules/typescript');
      yield* writeJson(path.join(pkgDir, 'package.json'), {
        name: 'typescript',
        version: '7.1.2',
        exports: { './package.json': './package.json' },
        bin: { tsc: './bin/tsc' },
      });
      yield* writeFile(path.join(pkgDir, 'bin/tsc'), '// stub\n');

      expect(getTsgoBinPath(tmpDir)).toBe(path.join(pkgDir, 'bin/tsc'));
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each(['@typescript/native-preview', '@typescript/native'])(
    'does not select %s instead of the canonical stable package',
    name =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const tmpDir = yield* createProject();
        const pkgDir = path.join(tmpDir, 'node_modules', name);
        yield* writeJson(path.join(pkgDir, 'package.json'), {
          name: 'typescript',
          version: '7.1.2',
          exports: { './package.json': './package.json' },
          bin: { tsc: './bin/tsc' },
        });
        yield* writeFile(path.join(pkgDir, 'bin/tsc'), '// stub\n');

        expect(() => getTsgoBinPath(tmpDir, [tmpDir])).toThrow(
          'Please install "typescript@7.1.2"',
        );
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('uses the declared stable production compiler when the app has none', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* createProject();
      const binPath = getTsgoBinPath(tmpDir);
      const pkgPath = require.resolve('typescript/package.json');
      const pkg = require(pkgPath);

      expect(pkg.name).toBe('typescript');
      expect(binPath).toBe(path.resolve(path.dirname(pkgPath), pkg.bin.tsc));
      expect(yield* fileSystem.exists(binPath)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each(['5.9.3', '6.0.2', '7.0.0-dev.20260707.2'])(
    'rejects an app-local incompatible compiler %s without falling back',
    version =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const tmpDir = yield* createProject();
        const pkgDir = path.join(tmpDir, 'node_modules/typescript');
        yield* writeJson(path.join(pkgDir, 'package.json'), {
          name: 'typescript',
          version,
          bin: { tsc: './bin/tsc' },
        });
        yield* writeFile(path.join(pkgDir, 'bin/tsc'), '// stub\n');

        expect(() => getTsgoBinPath(tmpDir)).toThrow(
          `requires typescript@7.1.2; found typescript@${version}`,
        );
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('does not guess an undeclared compiler launcher', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmpDir = yield* createProject();
      const pkgDir = path.join(tmpDir, 'node_modules/typescript');
      yield* writeJson(path.join(pkgDir, 'package.json'), {
        name: 'typescript',
        version: '7.1.2',
        bin: { tsgo: './bin/tsgo.js' },
      });
      yield* writeFile(path.join(pkgDir, 'bin/tsgo.js'), '// stub\n');

      expect(() => getTsgoBinPath(tmpDir)).toThrow(
        'declares no tsc executable',
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects a declared compiler launcher that is not present', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmpDir = yield* createProject();
      const pkgDir = path.join(tmpDir, 'node_modules/typescript');
      yield* writeJson(path.join(pkgDir, 'package.json'), {
        name: 'typescript',
        version: '7.1.2',
        bin: { tsc: './bin/tsc' },
      });

      expect(() => getTsgoBinPath(tmpDir)).toThrow('executable is missing');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects a compiler launcher outside its declared package owner', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tmpDir = yield* createProject();
      const pkgDir = path.join(tmpDir, 'node_modules/typescript');
      yield* writeJson(path.join(pkgDir, 'package.json'), {
        name: 'typescript',
        version: '7.1.2',
        bin: { tsc: '../../outside-tsc' },
      });
      yield* writeFile(path.join(tmpDir, 'outside-tsc'), '// stub\n');

      expect(() => getTsgoBinPath(tmpDir)).toThrow('outside its package');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('throws an actionable error when the stable compiler cannot be resolved', () =>
    Effect.gen(function* () {
      const tmpDir = yield* createProject();
      expect(() => getTsgoBinPath(tmpDir, [tmpDir])).toThrow(
        'Please install "typescript@7.1.2"',
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});

describe('createResolvedTsgoConfig', () => {
  it('bases the resolved config beside the tsconfig, including nested tsconfig paths', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const example = yield* createIsolatedTsExample();
      const nestedDir = path.join(example, 'nested');
      const tsconfigPath = path.join(nestedDir, 'tsconfig.json');
      const sourceDirs = [
        path.join(example, 'shared'),
        path.join(example, 'api'),
        path.join(example, 'server'),
      ];

      const { config, resolvedConfigPath } = yield* Effect.promise(() =>
        createResolvedTsgoConfig(
          example,
          tsconfigPath,
          sourceDirs,
          getTsgoBinPath(example),
        ),
      );

      // The temp config lives beside the tsconfig so the relative `files`
      // emitted by --showConfig keep their base directory.
      expect(path.dirname(resolvedConfigPath)).toBe(nestedDir);
      expect(yield* fileSystem.exists(resolvedConfigPath)).toBe(true);

      // `files` are relative to the tsconfig directory and must survive the
      // source-dir filtering even when the tsconfig sits in a subdirectory.
      const resolvedFiles = (config.files ?? []).map(file =>
        path.resolve(nestedDir, file),
      );
      expect(resolvedFiles).toContain(path.join(example, 'api/index.ts'));
      expect(resolvedFiles).toContain(path.join(example, 'shared/index.ts'));
      expect(resolvedFiles).toContain(path.join(example, 'server/index.ts'));
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each([
    { name: 'missing', excludeFiles: undefined },
    { name: 'empty', excludeFiles: [] },
  ])('retains declaration roots with $name exclusions', ({ excludeFiles }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const example = yield* createIsolatedTsExample();
      const tsconfigPath = path.join(example, 'tsconfig.json');
      const declaration = path.join(example, 'src/client/register.gen.d.ts');

      yield* writeFile(declaration, 'export interface Client {}\n');
      const { config } = yield* Effect.promise(() =>
        createResolvedTsgoConfig(
          example,
          tsconfigPath,
          [path.join(example, 'api')],
          getTsgoBinPath(example),
          excludeFiles,
        ),
      );
      const resolvedFiles = (config.files ?? []).map(file =>
        path.resolve(example, file),
      );
      expect(resolvedFiles).toContain(declaration);
      expect(resolvedFiles).toContain(
        path.join(example, 'modern-app-env.d.ts'),
      );
      expect(resolvedFiles).toContain(path.join(example, 'api/index.ts'));
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('excludes only exact root paths when the tsconfig is nested', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const example = yield* createIsolatedTsExample();
      const tsconfigDir = path.join(example, 'nested');
      const excluded = path.join(example, 'src/client/register.gen.d.ts');
      const neighbors = [
        path.join(example, 'src/client/register-extra.gen.d.ts'),
        path.join(example, 'src/another-client/register.gen.d.ts'),
      ];
      for (const file of [excluded, ...neighbors]) {
        yield* writeFile(file, 'export interface Client {}\n');
      }
      const { config } = yield* Effect.promise(() =>
        createResolvedTsgoConfig(
          example,
          path.join(tsconfigDir, 'tsconfig.json'),
          [path.join(example, 'api'), path.join(example, 'shared')],
          getTsgoBinPath(example),
          [excluded],
        ),
      );
      const resolvedFiles = (config.files ?? []).map(file =>
        path.resolve(tsconfigDir, file),
      );
      expect(resolvedFiles).not.toContain(excluded);
      for (const file of neighbors) expect(resolvedFiles).toContain(file);
      expect(resolvedFiles).toContain(path.join(example, 'api/index.ts'));
      expect(resolvedFiles).toContain(path.join(example, 'shared/index.ts'));
      expect(resolvedFiles).toContain(
        path.join(example, 'modern-app-env.d.ts'),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('emits executable output for concurrent consumers with app build flags', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const example = yield* createIsolatedTsExample(
        'server-compiler-tsgo-consumer-',
      );
      const consumerDir = path.join(example, 'consumer');
      const tsconfigPath = path.join(example, 'tsconfig.consumer.json');

      yield* writeFile(
        path.join(consumerDir, 'dependency.ts'),
        'export const value = 41;\n',
      );
      yield* writeFile(
        path.join(consumerDir, 'entry.ts'),
        "import { value } from './dependency.ts';\nexport default value + 1;\n",
      );
      yield* writeJson(tsconfigPath, {
        compilerOptions: {
          allowImportingTsExtensions: true,
          composite: true,
          declaration: true,
          declarationMap: true,
          emitDeclarationOnly: true,
          incremental: true,
          module: 'preserve',
          moduleResolution: 'Bundler',
          noEmit: true,
        },
        include: ['consumer'],
      });

      const build = (distName: string) =>
        compile(example, { alias: {} } as any, {
          sourceDirs: [consumerDir],
          distDir: path.join(example, distName),
          moduleType: 'commonjs',
          throwErrorInsteadOfExit: true,
          tsconfigPath,
        });

      yield* Effect.promise(() =>
        Promise.all([build('dist-a'), build('dist-b')]),
      );

      for (const distName of ['dist-a', 'dist-b']) {
        const outputPath = path.join(example, distName, 'consumer/entry.js');
        expect(yield* fileSystem.exists(outputPath)).toBe(true);
        expect(require(outputPath).default).toBe(42);
        expect(yield* fileSystem.readFileString(outputPath)).toContain(
          './dependency.js',
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
