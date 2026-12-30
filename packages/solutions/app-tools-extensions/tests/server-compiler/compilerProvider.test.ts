import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import type { RsbuildPlugin } from '@rslib/core';
import { Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import {
  compileServerSources as compile,
  type DeclarationPluginOptions,
  type ServerCompiler,
} from '../../src/server-compiler';
import {
  createResolvedTsgoConfig,
  getTsgoBinPath,
  runTsgo,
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

const unrequestedDeclarations = (): never => {
  throw new Error('Declarations were not requested');
};

/**
 * A provider-bound declaration emitter: a real Rsbuild plugin that runs the
 * stable TS-Go over the build's tsconfig after the JavaScript output.
 */
const declarationProvider = (appDirectory: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const tsgo = getTsgoBinPath(appDirectory);
    const requested: DeclarationPluginOptions[] = [];
    let emits = 0;
    const compiler: ServerCompiler = {
      command: { executable: process.execPath, args: [tsgo] },
      readConfig: tsconfigPath =>
        runTsgo(tsgo, ['--showConfig', '-p', tsconfigPath], {
          cwd: path.dirname(tsconfigPath),
        }).then(({ stdout }) => JSON.parse(stdout)),
      declarationPlugin: (options): RsbuildPlugin => {
        requested.push(options);
        return {
          name: 'test:provider-declarations',
          setup(api) {
            let tsconfigPath = '';
            api.onBeforeEnvironmentCompile(({ environment }) => {
              tsconfigPath = environment.config.source.tsconfigPath ?? '';
            });
            api.onAfterBuild(() => {
              emits += 1;
              return runTsgo(
                tsgo,
                [
                  '-p',
                  tsconfigPath,
                  '--emitDeclarationOnly',
                  '--outDir',
                  options.distPath,
                ],
                { cwd: appDirectory, reject: false },
              ).then(result => {
                if (result.code !== 0 && options.abortOnError) {
                  throw new Error(
                    `Provider declarations failed:\n${result.stdout}`,
                  );
                }
              });
            });
          },
        };
      },
    };
    return { compiler, requested, emits: () => emits };
  });

const declarationApp = (prefix: string, noEmitOnError = true) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix }),
    );
    yield* writeFile(
      path.join(appDirectory, 'tsconfig.json'),
      yield* encodeJson({
        compilerOptions: {
          declaration: true,
          module: 'nodenext',
          target: 'es2022',
          types: [],
          noEmitOnError,
        },
        include: ['api'],
      }),
    );
    return appDirectory;
  });

const resolvedConfigs = (directory: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const files = yield* fileSystem.readDirectory(directory);
    return files.filter(file => file.endsWith('.resolved.json'));
  });

describe('neutral server compiler provider', () => {
  it('clears inherited emit, cache and deprecated options without restoring client roots', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'server-compiler-inherited-',
      });
      const { config } = yield* Effect.promise(() =>
        createResolvedTsgoConfig(
          appDirectory,
          path.join(appDirectory, 'tsconfig.json'),
          [path.join(appDirectory, 'api')],
          {
            readConfig: async () => ({
              extends: './base.json',
              compilerOptions: {
                declaration: true,
                incremental: true,
                composite: true,
                emitDeclarationOnly: true,
                tsBuildInfoFile: './cache/server.tsbuildinfo',
                outDir: './authored-output',
                baseUrl: '.',
                paths: { '@shared/*': ['./shared/*'] },
                moduleResolution: 'node10',
              },
              files: ['api/index.ts', 'client/index.ts'],
              include: ['client'],
              references: [{ path: './referenced' }],
            }),
          },
        ),
      );
      expect(config.compilerOptions).toMatchObject({
        incremental: false,
        composite: false,
        emitDeclarationOnly: false,
        tsBuildInfoFile: null,
        outDir: null,
        baseUrl: null,
        moduleResolution: null,
        paths: { '@shared/*': ['./shared/*'] },
      });
      expect(config.files).toEqual(['api/index.ts']);
      expect(config.include).toEqual([]);
      expect(config.references).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('keeps the real stable TypeScript default when no provider is configured', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'server-compiler-stable-',
        }),
      );
      yield* writeFile(
        path.join(appDirectory, 'api/index.ts'),
        'export const answer: number = 42;',
      );
      yield* writeFile(
        path.join(appDirectory, 'tsconfig.json'),
        yield* encodeJson({
          compilerOptions: {
            module: 'commonjs',
            target: 'es2022',
            declaration: true,
            types: [],
          },
          include: ['api'],
        }),
      );
      yield* Effect.promise(() =>
        compile(
          appDirectory,
          {},
          {
            sourceDirs: [path.join(appDirectory, 'api')],
            distDir: path.join(appDirectory, 'dist'),
            tsconfigPath: path.join(appDirectory, 'tsconfig.json'),
            throwErrorInsteadOfExit: true,
          },
        ),
      );
      expect(require(path.join(appDirectory, 'dist/api/index.js')).answer).toBe(
        42,
      );
      expect(
        yield* fileSystem.readFileString(
          path.join(appDirectory, 'dist/api/index.d.ts'),
        ),
      ).toContain('export declare const answer: number;');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each([true, false])(
    'runs the supplied executable and argument prefix, preserving noEmitOnError=%s',
    noEmitOnError =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'server-compiler-provider-',
        });
        const configFile = path.join(appDirectory, 'tsconfig.json');
        const roots = path.join(appDirectory, 'api');
        const declaration = path.join(roots, 'index.d.ts');
        const disposed = rstest
          .fn<() => Promise<void>>()
          .mockResolvedValue(undefined);
        const readConfig = rstest.fn(async () => ({
          compilerOptions: { noEmitOnError },
          files: [declaration],
        }));
        const provider = rstest.fn(
          (): ServerCompiler => ({
            command: {
              executable: process.execPath,
              args: [
                '-e',
                `
            const fs = require('node:fs');
            const args = process.argv.slice(1);
            if (args[0] !== '-p' || args[2] !== '--noEmit') process.exit(9);
            const config = JSON.parse(fs.readFileSync(args[1], 'utf8'));
            if (config.references || config.compilerOptions.composite) process.exit(8);
            process.stdout.write('api/index.d.ts(1,1): error TS99999: selected provider diagnostic');
            process.exit(2);
          `,
                '--',
              ],
            },
            readConfig,
            // Declarations are not requested, so this must never be called.
            declarationPlugin: unrequestedDeclarations,
            dispose: disposed,
          }),
        );
        yield* writeFile(declaration, 'export declare const answer: number;');
        yield* writeFile(configFile, yield* encodeJson({}));
        const result = compile(
          appDirectory,
          {},
          {
            compiler: provider,
            sourceDirs: [roots],
            distDir: path.join(appDirectory, 'dist'),
            tsconfigPath: configFile,
            throwErrorInsteadOfExit: true,
          },
        );
        if (noEmitOnError) {
          yield* Effect.promise(() =>
            expect(result).rejects.toThrow('selected provider diagnostic'),
          );
        } else {
          // Declarations are not emitted, so nothing is written.
          yield* Effect.promise(() =>
            expect(result).resolves.toEqual({
              rootFiles: [],
              emittedFiles: [],
            }),
          );
        }
        expect(provider).toHaveBeenCalledExactlyOnceWith(appDirectory);
        expect(readConfig).toHaveBeenCalledExactlyOnceWith(configFile);
        expect(disposed).toHaveBeenCalledTimes(1);
        expect(
          (yield* fileSystem.readDirectory(appDirectory)).filter(file =>
            file.endsWith('.resolved.json'),
          ),
        ).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('disposes the provider when native config parsing rejects', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'server-compiler-provider-error-',
      });
      const dispose = rstest
        .fn<() => Promise<void>>()
        .mockResolvedValue(undefined);
      yield* Effect.promise(() =>
        expect(
          compile(
            appDirectory,
            {},
            {
              compiler: () => ({
                command: { executable: process.execPath, args: [] },
                declarationPlugin: unrequestedDeclarations,
                readConfig: async () => {
                  throw new Error('invalid native config');
                },
                dispose,
              }),
              sourceDirs: [path.join(appDirectory, 'api')],
              distDir: path.join(appDirectory, 'dist'),
              tsconfigPath: path.join(appDirectory, 'tsconfig.json'),
              throwErrorInsteadOfExit: true,
            },
          ),
        ).rejects.toThrow('invalid native config'),
      );
      expect(dispose).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each([
    ['a crash without diagnostics', 'segmentation fault', 2, ''],
    ['a config error', 'error TS5023: Unknown compiler option', 1, ''],
    [
      'a config file diagnostic',
      'tsconfig.json(3,5): error TS5024: bad',
      1,
      '',
    ],
    [
      'an unexpected exit status',
      'api/index.ts(1,1): error TS2322: x',
      134,
      '',
    ],
    [
      'a panic after partial diagnostics',
      'api/index.ts(1,1): error TS2322: x',
      2,
      'panic: runtime error: invalid memory address\n',
    ],
  ])(
    'fails on %s even when noEmitOnError=false',
    (_name, output, code, stderr) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const encodedOutput = yield* encodeJson(output);
        const encodedStderr = yield* encodeJson(stderr);
        const appDirectory = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({
            prefix: 'server-compiler-crash-',
          }),
        );
        yield* writeFile(
          path.join(appDirectory, 'api/index.ts'),
          'export const answer = 42;\n',
        );
        yield* Effect.promise(() =>
          expect(
            compile(
              appDirectory,
              {},
              {
                compiler: () => ({
                  command: {
                    executable: process.execPath,
                    args: [
                      '-e',
                      `process.stdout.write(${encodedOutput}); process.stderr.write(${encodedStderr}); process.exit(${code});`,
                      '--',
                    ],
                  },
                  readConfig: async () => ({
                    compilerOptions: { noEmitOnError: false },
                    files: [path.join(appDirectory, 'api/index.ts')],
                  }),
                  declarationPlugin: unrequestedDeclarations,
                }),
                sourceDirs: [path.join(appDirectory, 'api')],
                distDir: path.join(appDirectory, 'dist'),
                tsconfigPath: path.join(appDirectory, 'tsconfig.json'),
                throwErrorInsteadOfExit: true,
              },
            ),
          ).rejects.toThrow(`exit code ${code}`),
        );
        expect(yield* fileSystem.exists(path.join(appDirectory, 'dist'))).toBe(
          false,
        );
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('emits declarations once through each sibling provider plugin across formats', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const apps = yield* Effect.forEach(
        ['server-compiler-dts-a-', 'server-compiler-dts-b-'],
        prefix => declarationApp(prefix),
        { concurrency: 'unbounded' },
      );
      const builds = yield* Effect.forEach(
        apps,
        (appDirectory, index) =>
          Effect.gen(function* () {
            // `api/index.ts` reaches `lib/value.ts`, which discovery finds;
            // `api/esm.mts` adds a second library.
            yield* writeFile(
              path.join(appDirectory, 'api/index.ts'),
              "export { value } from '../lib/value';\n",
            );
            yield* writeFile(
              path.join(appDirectory, 'lib/value.ts'),
              `export const value: number = ${index};\n`,
            );
            yield* writeFile(
              path.join(appDirectory, 'api/esm.mts'),
              'export const format: string = "esm";\n',
            );
            const provider = yield* declarationProvider(appDirectory);
            const result = yield* Effect.promise(() =>
              compile(
                appDirectory,
                {},
                {
                  compiler: () => provider.compiler,
                  sourceDirs: [path.join(appDirectory, 'api')],
                  distDir: path.join(appDirectory, 'dist'),
                  tsconfigPath: path.join(appDirectory, 'tsconfig.json'),
                  throwErrorInsteadOfExit: true,
                },
              ),
            );
            return { ...provider, result };
          }),
        { concurrency: 'unbounded' },
      );
      for (const [index, appDirectory] of apps.entries()) {
        const dist = path.join(appDirectory, 'dist');
        // The plugin writes to a private directory; only its output moves.
        const build = builds[index];
        if (build === undefined) throw new Error('Missing compiler build');
        const [requested, ...others] = build.requested;
        if (requested === undefined)
          throw new Error('Missing declaration request');
        expect(others).toEqual([]);
        expect(requested).toMatchObject({
          abortOnError: true,
          redirect: { extension: false },
        });
        expect(path.relative(appDirectory, requested.distPath)).toMatch(
          /^\.\./u,
        );
        expect(yield* fileSystem.exists(requested.distPath)).toBe(false);
        expect(build.result.emittedFiles).toEqual(
          expect.arrayContaining(
            ['api/index.js', 'api/esm.mjs', 'lib/value.js']
              .concat(['api/index.d.ts', 'api/esm.d.mts', 'lib/value.d.ts'])
              .map(file => path.join(dist, file)),
          ),
        );
        expect(build.result.rootFiles.slice().sort()).toEqual([
          path.join(dist, 'api/esm.mjs'),
          path.join(dist, 'api/index.js'),
        ]);
        expect(build.emits()).toBe(1);
        expect(require(path.join(dist, 'api/index.js')).value).toBe(index);
        expect(
          yield* fileSystem.readFileString(path.join(dist, 'lib/value.d.ts')),
        ).toContain('export declare const value: number;');
        expect(
          yield* fileSystem.readFileString(path.join(dist, 'api/esm.d.mts')),
        ).toContain('export declare const format: string;');
        expect(yield* resolvedConfigs(appDirectory)).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each([true, false])(
    'propagates emit-only declaration diagnostics when noEmitOnError=%s and always cleans up',
    noEmitOnError =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const appDirectory = yield* declarationApp(
          'server-compiler-dts-error-',
          noEmitOnError,
        );
        const provider = yield* declarationProvider(appDirectory);
        const dispose = rstest
          .fn<() => Promise<void>>()
          .mockResolvedValue(undefined);
        const tsconfigPath = path.join(appDirectory, 'tsconfig.json');
        yield* writeFile(
          path.join(appDirectory, 'api/index.ts'),
          'export const broken: string = 42;\n',
        );
        const result = compile(
          appDirectory,
          {},
          {
            // The checker passes, so only the declaration plugin sees the error.
            compiler: () => ({
              ...provider.compiler,
              command: {
                executable: process.execPath,
                args: ['-e', '', '--'],
              },
              dispose,
            }),
            sourceDirs: [path.join(appDirectory, 'api')],
            distDir: path.join(appDirectory, 'dist'),
            tsconfigPath,
            throwErrorInsteadOfExit: true,
          },
        );
        if (noEmitOnError) {
          yield* Effect.promise(() => expect(result).rejects.toThrow('TS2322'));
          // The failed compilation leaves none of its JavaScript behind.
          expect(
            yield* fileSystem.exists(
              path.join(appDirectory, 'dist/api/index.js'),
            ),
          ).toBe(false);
        } else {
          yield* Effect.promise(() =>
            expect(result).resolves.toMatchObject({
              rootFiles: [path.join(appDirectory, 'dist/api/index.js')],
            }),
          );
          expect(
            require(path.join(appDirectory, 'dist/api/index.js')).broken,
          ).toBe(42);
        }
        expect(provider.requested).toEqual([
          expect.objectContaining({ abortOnError: noEmitOnError }),
        ]);
        expect(provider.emits()).toBe(1);
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(yield* resolvedConfigs(appDirectory)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );
});
