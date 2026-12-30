import { pathToFileURL } from 'node:url';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { logger } from '@modern-js/utils';
import * as actualRslib from '@rslib/core' with { rstest: 'importActual' };
import type { LibConfig } from '@rslib/core';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { compileServerSources as compile } from '../../src/server-compiler';

const services = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const writeFile = (file: string, source: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, source);
  });

const builds: LibConfig[][] = [];
let omittedOutput: string | undefined;

rstest.mock('@rslib/core', () => ({
  ...actualRslib,
  createRslib: (options: Parameters<typeof actualRslib.createRslib>[0]) => {
    const input = options?.config;
    if (input === undefined || typeof input === 'function' || !('lib' in input))
      throw new Error('Expected inline Rslib libraries');
    builds.push(input.lib);
    return actualRslib.createRslib({
      ...options,
      config: {
        ...input,
        plugins: [
          ...(input.plugins ?? []),
          {
            name: 'test:omit-server-output',
            setup(api) {
              api.modifyRspackConfig(
                (config: actualRslib.Rspack.Configuration) => {
                  config.plugins ??= [];
                  config.plugins.push({
                    apply(compiler: actualRslib.Rspack.Compiler) {
                      compiler.hooks.thisCompilation.tap(
                        'test:omit-output',
                        compilation => {
                          compilation.hooks.processAssets.tap(
                            {
                              name: 'test:omit-output',
                              stage:
                                compiler.webpack.Compilation
                                  .PROCESS_ASSETS_STAGE_REPORT,
                            },
                            () => {
                              if (
                                omittedOutput !== undefined &&
                                omittedOutput !== ''
                              )
                                compilation.deleteAsset(omittedOutput);
                            },
                          );
                        },
                      );
                    },
                  });
                },
              );
            },
          },
        ],
      },
    });
  },
}));

const app = (prefix: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix }),
    );
    return {
      appDirectory,
      distDir: path.join(appDirectory, 'dist'),
      write: (file: string, source: string) =>
        writeFile(path.join(appDirectory, file), source),
    };
  });

/**
 * `api/index.ts` reaches six app modules outside the source directory through
 * `source.alias`, tsconfig `paths`, relative, alias-array and cyclic imports.
 */
const writeChain = (
  write: (file: string, source: string) => ReturnType<typeof writeFile>,
  level5 = "export const l5 = (): string => '5';\n",
) =>
  Effect.gen(function* () {
    yield* write('api/index.ts', "export { l1 } from '@lib/l1';\n");
    yield* write(
      'lib/l1.ts',
      "import { l2 } from '@deep/l2';\nexport const l1 = (): string => '1' + l2();\n",
    );
    yield* write(
      'deep/l2.ts',
      "import { l3 } from './nested/l3';\nexport const l2 = (): string => '2' + l3();\n",
    );
    yield* write(
      'deep/nested/l3.ts',
      "import { l4 } from '~/l4';\nexport const l4Proxy = l4;\nexport const l3 = (): string => '3' + l4();\n",
    );
    yield* write(
      'more/l4.ts',
      "import { l5 } from '../other/l5';\nexport const l4 = (): string => '4' + l5();\n",
    );
    yield* write(
      'other/l5.ts',
      `import { l6 } from '@lib/l6';\n${level5.replace("'5'", "'5' + l6()")}`,
    );
    // l6 closes a cycle back to l1; only its value import is used lazily.
    yield* write(
      'lib/l6.ts',
      "import * as one from './l1';\nexport const l6 = (): string => (typeof one.l1 === 'function' ? '6' : 'x');\n",
    );
  });

const chainConfig = (appDirectory: string, path: Path.Path) => ({
  alias: { '@lib': './lib', '~': ['./missing', './more'] },
  tsconfig: {
    compilerOptions: {
      declaration: true,
      module: 'commonjs',
      target: 'ES2022',
      types: [],
      paths: {
        '@lib/*': ['./lib/*'],
        '@deep/*': ['./deep/*'],
        '~/*': ['./more/*'],
      },
    },
    include: ['api'],
  },
  tsconfigPath: path.join(appDirectory, 'tsconfig.json'),
});

describe('single server emit', () => {
  beforeEach(() => {
    builds.length = 0;
    omittedOutput = undefined;
  });

  it('keeps temporary resolved configs out of output when the config is under API sources', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { appDirectory, distDir, write } = yield* app(
        'server-config-asset-',
      );
      const tsconfigPath = path.join(appDirectory, 'api/tsconfig.json');
      yield* writeFile(
        tsconfigPath,
        yield* encodeJson({ compilerOptions: { types: [] } }),
      );
      yield* write('api/index.ts', 'export const value = 42;\n');
      // Another generation may own a resolved config in the same directory.
      yield* write('api/.tsgo.123.456.resolved.json', '{}');
      const result = yield* Effect.promise(() =>
        compile(
          appDirectory,
          { sourceMap: false },
          {
            sourceDirs: [path.join(appDirectory, 'api')],
            distDir,
            tsconfigPath,
            throwErrorInsteadOfExit: true,
          },
        ),
      );
      expect(result.emittedFiles).toEqual([path.join(distDir, 'api/index.js')]);
      expect(
        yield* fileSystem.readDirectory(path.join(distDir, 'api')),
      ).toEqual(['index.js']);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each(['api/index.js', 'lib/child.js'])(
    'rejects a missing emitted source %s and removes the other emitted files',
    missing =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { appDirectory, distDir, write } = yield* app(
          'server-missing-output-',
        );
        const tsconfigPath = path.join(appDirectory, 'tsconfig.json');
        yield* writeFile(
          tsconfigPath,
          yield* encodeJson({
            compilerOptions: { types: [] },
            include: ['api'],
          }),
        );
        yield* write('api/index.ts', "export { value } from '../lib/child';\n");
        yield* write('lib/child.ts', 'export const value = 42;\n');
        omittedOutput = missing;
        yield* Effect.promise(() =>
          expect(
            compile(
              appDirectory,
              { sourceMap: false },
              {
                sourceDirs: [path.join(appDirectory, 'api')],
                distDir,
                tsconfigPath,
                throwErrorInsteadOfExit: true,
              },
            ),
          ).rejects.toThrow('did not emit'),
        );
        for (const file of ['api/index.js', 'lib/child.js'])
          expect(yield* fileSystem.exists(path.join(distDir, file))).toBe(
            false,
          );
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  // These are valid POSIX filenames, but Windows disallows pipes and uses
  // backslash as its path separator.
  (process.platform === 'win32' ? it.skip : it).each(['pipe', 'backslash'])(
    'never reports successful incomplete output for a literal %s filename',
    name =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { appDirectory, distDir, write } = yield* app(
          'server-literal-glob-',
        );
        const tsconfigPath = path.join(appDirectory, 'tsconfig.json');
        yield* writeFile(
          tsconfigPath,
          yield* encodeJson({
            compilerOptions: { types: [] },
            include: ['api'],
          }),
        );
        yield* write(
          'api/index.ts',
          name === 'pipe'
            ? "export { value } from '../lib/a|b';\n"
            : 'export const value = 42;\n',
        );
        if (name === 'pipe')
          yield* write('lib/a|b.ts', 'export const value = 42;\n');
        else yield* write('api/a\\b.ts', 'export const other = 1;\n');
        const result = compile(
          appDirectory,
          { sourceMap: false },
          {
            compiler: () => ({
              command: {
                executable: process.execPath,
                args: ['-e', 'process.exit(0)', '--'],
              },
              readConfig: async () => ({
                files:
                  name === 'pipe'
                    ? ['api/index.ts']
                    : ['api/index.ts', 'api/a\\b.ts'],
              }),
              declarationPlugin: () => {
                throw new Error('Declarations not requested');
              },
            }),
            sourceDirs: [path.join(appDirectory, 'api')],
            distDir,
            tsconfigPath,
            throwErrorInsteadOfExit: true,
          },
        );
        if (name === 'pipe') {
          expect((yield* Effect.promise(() => result)).emittedFiles).toEqual(
            ['api/index.js', 'lib/a|b.js']
              .map(file => path.join(distDir, file))
              .sort(),
          );
          expect(require(path.join(distDir, 'api/index.js')).value).toBe(42);
        } else {
          // Rslib normalizes literal backslashes as separators. That
          // unsupported mapping must fail and clean up, never report success.
          yield* Effect.promise(() =>
            expect(result).rejects.toThrow('did not emit'),
          );
          expect(
            yield* fileSystem.exists(path.join(distDir, 'api/index.js')),
          ).toBe(false);
        }
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('discovers a deep aliased chain once, then emits and declares it once', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { appDirectory, distDir, write } = yield* app(
        'server-single-emit-',
      );
      const { alias, tsconfig, tsconfigPath } = chainConfig(appDirectory, path);
      yield* writeFile(tsconfigPath, yield* encodeJson(tsconfig));
      yield* writeChain(write);
      // A previous build's file is not part of this compilation's inventory.
      yield* writeFile(path.join(distDir, 'api/stale.js'), 'stale');

      const result = yield* Effect.promise(() =>
        compile(
          appDirectory,
          { alias, sourceMap: false },
          {
            sourceDirs: [path.join(appDirectory, 'api')],
            distDir,
            tsconfigPath,
            throwErrorInsteadOfExit: true,
          },
        ),
      );

      expect(builds.map(libs => libs.map(lib => lib.bundle))).toEqual([
        [true],
        [false],
      ]);
      expect(builds.map(libs => libs.some(lib => lib.dts))).toEqual([
        false,
        true,
      ]);
      const modules = [
        'api/index',
        'deep/l2',
        'deep/nested/l3',
        'lib/l1',
        'lib/l6',
        'more/l4',
        'other/l5',
      ];
      expect(result).toEqual({
        rootFiles: [path.join(distDir, 'api/index.js')],
        emittedFiles: modules
          .flatMap(file => [`${file}.d.ts`, `${file}.js`])
          .map(file => path.join(distDir, file))
          .sort(),
      });
      expect(
        yield* fileSystem.readFileString(path.join(distDir, 'other/l5.d.ts')),
      ).toContain('export declare const l5: () => string;');
      expect(require(path.join(distDir, 'api/index.js')).l1()).toBe('123456');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('emits JSON, assets, bracketed routes and every module format', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { appDirectory, distDir, write } = yield* app(
        'server-single-mixed-',
      );
      const tsconfigPath = path.join(appDirectory, 'tsconfig.json');
      yield* writeFile(
        tsconfigPath,
        yield* encodeJson({
          compilerOptions: {
            module: 'nodenext',
            moduleResolution: 'nodenext',
            resolveJsonModule: true,
            target: 'ES2022',
            types: [],
          },
          include: ['api'],
        }),
      );
      yield* write('package.json', '{"type":"commonjs"}\n');
      yield* write('data/config.json', '{"value":7}\n');
      yield* write('api/readme.md', '# routes\n');
      yield* write(
        'api/[id].ts',
        "import data = require('../data/config.json');\nexport const id: number = data.value;\n",
      );
      yield* write('api/esm.mts', "export const format: string = 'esm';\n");
      yield* write(
        'api/legacy.cts',
        "import data = require('../data/config.json');\nexport const legacy: number = data.value + 1;\n",
      );

      const result = yield* Effect.promise(() =>
        compile(
          appDirectory,
          { sourceMap: false },
          {
            sourceDirs: [path.join(appDirectory, 'api')],
            distDir,
            tsconfigPath,
            throwErrorInsteadOfExit: true,
          },
        ),
      );

      expect(builds.map(libs => libs.map(lib => lib.format))).toEqual([
        ['cjs', 'esm', 'cjs'],
        ['cjs', 'esm', 'cjs'],
      ]);
      const roots = ['api/[id].js', 'api/esm.mjs', 'api/legacy.cjs'];
      expect([...result.rootFiles].sort()).toEqual(
        roots.map(file => path.join(distDir, file)),
      );
      expect(result.emittedFiles).toEqual(
        [...roots, 'api/readme.md', 'data/config.json']
          .map(file => path.join(distDir, file))
          .sort(),
      );
      expect(require(path.join(distDir, 'api/[id].js')).id).toBe(7);
      expect(require(path.join(distDir, 'api/legacy.cjs')).legacy).toBe(8);
      expect(
        (yield* Effect.promise(
          () => import(pathToFileURL(path.join(distDir, 'api/esm.mjs')).href),
        )).format,
      ).toBe('esm');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each([true, false])(
    'checks a transitive alias before emitting with noEmitOnError=%s',
    noEmitOnError =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { appDirectory, distDir, write } = yield* app(
          'server-single-blocking-',
        );
        const warn = yield* Effect.acquireRelease(
          Effect.sync(() =>
            rstest.spyOn(logger, 'warn').mockImplementation(() => {}),
          ),
          spy => Effect.sync(() => spy.mockRestore()),
        );
        const { alias, tsconfig, tsconfigPath } = chainConfig(
          appDirectory,
          path,
        );
        yield* writeFile(
          tsconfigPath,
          yield* encodeJson({
            ...tsconfig,
            compilerOptions: { ...tsconfig.compilerOptions, noEmitOnError },
          }),
        );
        yield* writeChain(
          write,
          "export const l5 = (): string => '5';\nexport const wrong: string = 5;\n",
        );
        const result = compile(
          appDirectory,
          { alias },
          {
            sourceDirs: [path.join(appDirectory, 'api')],
            distDir,
            tsconfigPath,
            throwErrorInsteadOfExit: true,
          },
        );
        if (noEmitOnError) {
          yield* Effect.promise(() =>
            expect(result).rejects.toThrow(/other\/l5\.ts.*TS2322/u),
          );
          expect(yield* fileSystem.exists(distDir)).toBe(false);
          // Discovery ran; the emit never started.
          expect(builds).toHaveLength(1);
        } else {
          yield* Effect.promise(() =>
            expect(result).resolves.toMatchObject({
              rootFiles: [path.join(distDir, 'api/index.js')],
            }),
          );
          expect(warn).toHaveBeenCalledWith(
            expect.stringMatching(/other\/l5\.ts.*TS2322/u),
          );
          expect(require(path.join(distDir, 'api/index.js')).l1()).toBe(
            '123456',
          );
        }
        expect(
          (yield* fileSystem.readDirectory(appDirectory)).filter(file =>
            file.endsWith('.resolved.json'),
          ),
        ).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );
});
