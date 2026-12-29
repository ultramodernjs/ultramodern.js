import { createRequire } from 'node:module';
import os from 'node:os';
import * as NodeChildProcessSpawner from '@effect/platform-node-shared/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer, Schema, Stream } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import type { ChildProcessSpawner } from 'effect/process/ChildProcessSpawner';
import { createBffGenerator } from '../../../cli/plugin-bff/src/cli/generator';
import serverBuildPlugin from '../../app-tools/src/plugins/serverBuild';
import { resolveEffectTsrsCompiler } from '../src/build-config/build-environment';
import { nativeServerCompiler } from '../src/native-server-compiler';
import {
  type ServerCompiler as Compiler,
  compileServerSources as compile,
  type ServerCompilerProvider as Provider,
} from '../src/server-compiler';

const require = createRequire(import.meta.url);

const services = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.merge(NodeFileSystem.layer, NodePath.layer),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const writeFile = (file: string, source: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, source);
  });

/** `using` is skipped when a yielded Effect fails, so the scope restores it. */
const stubEnv = (name: string, value: string) =>
  Effect.acquireRelease(
    Effect.sync(() => rstest.stubEnv(name, value)),
    stub => Effect.sync(() => stub[Symbol.dispose]()),
  );

/** Standard output of a command that must succeed. */
const runCommand = (executable: string, args: string[]) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make(executable, args, {
      extendEnv: true,
      stdin: 'ignore',
      stderr: 'inherit',
    });
    const [stdout, status] = yield* Effect.all(
      [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: 2 },
    );
    expect(status).toBe(0);
    return stdout;
  }).pipe(Effect.scoped);

/**
 * The provider's invocation-private adapter directories, observed through a
 * temporary directory owned by one test. The adapter is not public API.
 */
const privateTmp = (appDirectory: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(appDirectory, '.tmp');
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    const entries = (prefix: string) =>
      Effect.map(fileSystem.readDirectory(directory), names =>
        names.filter(name => name.startsWith(prefix)),
      );
    const redirect = Effect.gen(function* () {
      yield* stubEnv(
        process.platform === 'win32' ? 'TEMP' : 'TMPDIR',
        directory,
      );
      expect(yield* fileSystem.realPath(os.tmpdir())).toBe(directory);
    });
    return {
      redirect,
      adapters: Effect.map(entries('modern-server-tsrs-'), names =>
        names.map(name => path.join(directory, name)),
      ),
      /** Compiler-private discovery and declaration directories. */
      scratch: entries('modern-server-compile-'),
    };
  });

const selectCompiler = (from: string) =>
  Effect.suspend(() => {
    const selected = nativeServerCompiler(from);
    return selected instanceof Promise
      ? Effect.promise(() => selected)
      : Effect.succeed(selected);
  });

/** The checker assignment that processes started by this test inherit. */
const inheritedAssignment = runCommand(process.execPath, [
  '-p',
  'process.env.TSRS_CHECKER_ASSIGNMENT',
]);

/** Disposes every selected provider before the application is removed. */
const ownProviders = Effect.acquireRelease(
  Effect.sync((): Compiler[] => []),
  providers =>
    Effect.forEach(
      providers,
      selected =>
        Effect.suspend(() => {
          const pending = selected.dispose?.();
          return pending === undefined
            ? Effect.void
            : Effect.promise(() => pending);
        }),
      { discard: true },
    ),
);

const fixture = () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDirectory = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'native-server-compiler-test-',
      }),
    );
    // A consumer, not a checkout-root fixture: no vanilla TypeScript link.
    for (const name of ['tsrs', '@effect/tsgo', 'effect']) {
      const target = path.join(appDirectory, 'node_modules', name);
      yield* fileSystem.makeDirectory(path.dirname(target), {
        recursive: true,
      });
      yield* fileSystem.symlink(
        path.dirname(require.resolve(`${name}/package.json`)),
        target,
      );
    }
    yield* writeFile(
      path.join(appDirectory, 'package.json'),
      yield* encodeJson({
        private: true,
        type: 'commonjs',
      }),
    );
    yield* writeFile(
      path.join(appDirectory, 'config/preset/base.json'),
      yield* encodeJson({
        compilerOptions: {
          target: 'ESNext',
          module: 'CommonJS',
          moduleResolution: 'NodeNext',
          strict: true,
          declaration: true,
          emitDeclarationOnly: true,
          incremental: true,
          tsBuildInfoFile: './cache/server.tsbuildinfo',
          outDir: './authored-output',
          noEmitOnError: true,
          types: [],
          jsx: 'react-jsx',
          lib: ['ESNext'],
          paths: { '@shared/*': ['../../shared/*'] },
          plugins: [
            {
              name: '@effect/language-service',
              diagnosticSeverity: {
                floatingEffect: 'error',
                unstableApiUsage: 'message',
              },
            },
          ],
        },
      }),
    );
    const tsconfigPath = path.join(appDirectory, 'config/tsconfig.json');
    yield* writeFile(
      tsconfigPath,
      yield* encodeJson({
        extends: './preset/base.json',
        // Keep NodeNext's module/resolution pair valid.
        compilerOptions: { module: 'NodeNext' },
        include: ['../api', '../server', '../shared'],
        references: [{ path: '../referenced' }],
      }),
    );
    yield* writeFile(
      path.join(appDirectory, 'referenced/tsconfig.json'),
      yield* encodeJson({
        compilerOptions: { composite: true },
        files: ['index.ts'],
      }),
    );
    yield* writeFile(
      path.join(appDirectory, 'referenced/index.ts'),
      'export const referenced = 1;\n',
    );
    yield* writeFile(
      path.join(appDirectory, 'api/index.ts'),
      'export const answer: number = 42;\n',
    );
    yield* writeFile(
      path.join(appDirectory, 'server/cache.ts'),
      'export default { max: 42 };\n',
    );
    yield* writeFile(
      path.join(appDirectory, 'shared/index.ts'),
      'export const shared: number = 7;\n',
    );
    yield* writeFile(
      path.join(appDirectory, 'client-only.ts'),
      'export const unchecked: string = 1;\n',
    );
    return { appDirectory, tsconfigPath };
  });

const decodeWorker = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      executable: Schema.String,
      assignment: Schema.optionalKey(Schema.String),
    }),
  ),
);

test('uses one app-bound Effect tsrs executable for native config, checks and real DTS output', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory, tsconfigPath } = yield* fixture();
    const tmp = yield* privateTmp(appDirectory);
    const providers = yield* ownProviders;
    const calls: string[] = [];
    const context = yield* Effect.context<ChildProcessSpawner>();
    const compiler: Provider = from =>
      Effect.runPromiseWith(context)(
        Effect.gen(function* () {
          calls.push(from);
          const assignment = yield* inheritedAssignment;
          const selected = yield* selectCompiler(from);
          providers.push(selected);
          const [adapter, ...others] = yield* tmp.adapters;
          if (adapter === undefined)
            throw new Error('Expected a native compiler adapter');
          expect(others).toEqual([]);
          const expected = resolveEffectTsrsCompiler({
            from: path.join(appDirectory, 'package.json'),
          });
          expect(selected.command.executable).toBe(expected);
          expect(selected.command.args).toEqual([]);
          expect(yield* runCommand(expected, ['--version'])).toContain(
            '+effect-tsgo.0.80.0 (tsrs 7.1.0,',
          );
          expect(require(path.join(adapter, 'compiler.cjs')).version).toBe(
            require('tsrs/package.json').tsrs.typescriptVersion,
          );
          // Rslib calls the adapter in its isolated worker. Check that worker's
          // policy without changing this application's environment.
          const workerResult = yield* decodeWorker(
            yield* runCommand(process.execPath, [
              '-e',
              `delete process.env.TSRS_CHECKER_ASSIGNMENT;
const executable = require(process.argv[1])();
process.stdout.write(JSON.stringify({ executable, assignment: process.env.TSRS_CHECKER_ASSIGNMENT }));`,
              path.join(adapter, 'getExePath.js'),
            ]),
          );
          expect(workerResult).toEqual({
            executable: expected,
            assignment: selected.command.env?.['TSRS_CHECKER_ASSIGNMENT'],
          });
          expect(yield* inheritedAssignment).toBe(assignment);
          const parsed = yield* Effect.promise(() =>
            selected.readConfig(tsconfigPath),
          );
          // Numeric enums and lib filenames from the API are not valid tsconfig JSON.
          expect(parsed.compilerOptions).toMatchObject({
            module: 'nodenext',
            moduleResolution: 'nodenext',
            target: 'esnext',
            jsx: 'react-jsx',
            lib: ['esnext'],
            declaration: true,
          });
          expect(parsed.references).toHaveLength(1);
          expect(parsed.extends).toBe(tsconfigPath);
          expect(parsed.compilerOptions?.['pathsBasePath']).toBeUndefined();
          expect(parsed.compilerOptions?.['plugins']).toBeUndefined();
          expect(parsed.compilerOptions?.paths).toEqual({
            '@shared/*': [path.join(appDirectory, 'shared/*')],
          });
          return selected;
        }),
      );
    const excluded = path.join(appDirectory, 'api/generated.d.ts');
    yield* tmp.redirect;
    yield* writeFile(
      excluded,
      "import type { Missing } from 'not-installed';\n",
    );
    const result = yield* Effect.promise(() =>
      compile(
        appDirectory,
        {},
        {
          compiler,
          sourceDirs: [path.join(appDirectory, 'api')],
          distDir: path.join(appDirectory, 'dist'),
          tsconfigPath,
          excludeFiles: [excluded],
          throwErrorInsteadOfExit: true,
        },
      ),
    );
    expect(calls).toEqual([appDirectory]);
    expect(result).toEqual({
      rootFiles: [path.join(appDirectory, 'dist/api/index.js')],
      emittedFiles: ['api/index.d.ts', 'api/index.js', 'api/index.js.map'].map(
        file => path.join(appDirectory, 'dist', file),
      ),
    });
    expect(yield* tmp.scratch).toEqual([]);
    expect(require(path.join(appDirectory, 'dist/api/index.js')).answer).toBe(
      42,
    );
    expect(
      yield* fileSystem.readFileString(
        path.join(appDirectory, 'dist/api/index.d.ts'),
      ),
    ).toContain('export declare const answer: number;');
    expect(
      yield* fileSystem.exists(
        path.join(appDirectory, 'referenced/index.d.ts'),
      ),
    ).toBe(false);
    expect(
      yield* fileSystem.exists(path.join(appDirectory, 'config/preset/cache')),
    ).toBe(false);
    expect(
      yield* fileSystem.exists(
        path.join(appDirectory, 'config/preset/authored-output'),
      ),
    ).toBe(false);
    expect(
      (yield* fileSystem.readDirectory(path.dirname(tsconfigPath))).filter(
        file => file.endsWith('.resolved.json'),
      ),
    ).toEqual([]);
    expect(yield* tmp.adapters).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('rejects a configured non-Effect provider rather than silently selecting stable TypeScript', () =>
  Effect.gen(function* () {
    const { appDirectory } = yield* fixture();
    yield* stubEnv('EFFECT_TSGO_BIN', process.execPath);
    yield* Effect.promise(() =>
      expect(nativeServerCompiler(appDirectory)).rejects.toThrow(
        'EFFECT_TSGO_BIN must select the official Effect tsrs executable',
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('preserves real TypeScript and Effect diagnostics and cleans adapters after failure', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory, tsconfigPath } = yield* fixture();
    const tmp = yield* privateTmp(appDirectory);
    const providers = yield* ownProviders;
    const context = yield* Effect.context();
    const compiler: Provider = from =>
      selectCompiler(from).pipe(
        Effect.tap(selected =>
          Effect.sync(() => {
            providers.push(selected);
          }),
        ),
        Effect.runPromiseWith(context),
      );
    yield* tmp.redirect;
    yield* writeFile(
      tsconfigPath,
      yield* encodeJson({
        extends: './preset/base.json',
        compilerOptions: {
          module: 'NodeNext',
          declaration: false,
        },
        include: ['../api'],
      }),
    );
    const cases: [string, string][] = [
      ['export const broken: string = 42;', 'TS2322'],
      ['import { Effect } from "effect"; Effect.succeed(1);', 'floatingEffect'],
    ];
    for (const [source, diagnostic] of cases) {
      yield* writeFile(path.join(appDirectory, 'api/index.ts'), source);
      yield* Effect.promise(() =>
        expect(
          compile(
            appDirectory,
            {},
            {
              compiler,
              sourceDirs: [path.join(appDirectory, 'api')],
              distDir: path.join(appDirectory, 'dist'),
              tsconfigPath,
              throwErrorInsteadOfExit: true,
            },
          ),
        ).rejects.toThrow(diagnostic),
      );
    }
    expect(providers).toHaveLength(2);
    expect(yield* tmp.adapters).toEqual([]);
    expect(
      (yield* fileSystem.readDirectory(path.dirname(tsconfigPath))).filter(
        file => file.endsWith('.resolved.json'),
      ),
    ).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('fails on declaration-only diagnostics from the native plugin and cleans the adapter', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory, tsconfigPath } = yield* fixture();
    const tmp = yield* privateTmp(appDirectory);
    const disposed: string[][] = [];
    const context = yield* Effect.context();
    yield* tmp.redirect;
    yield* writeFile(
      tsconfigPath,
      yield* encodeJson({
        extends: './preset/base.json',
        compilerOptions: { module: 'NodeNext' },
        include: ['../api'],
      }),
    );
    yield* writeFile(
      path.join(appDirectory, 'api/index.ts'),
      'export const broken: string = 42;\n',
    );
    yield* Effect.promise(() =>
      expect(
        compile(
          appDirectory,
          {},
          {
            // A passing checker leaves the declaration plugin as the only
            // program that reports the error.
            compiler: from =>
              selectCompiler(from).pipe(
                Effect.map(selected => ({
                  ...selected,
                  command: {
                    executable: process.execPath,
                    args: ['-e', '', '--'],
                  },
                  dispose: () =>
                    Effect.runPromiseWith(context)(tmp.adapters).then(
                      adapters => {
                        disposed.push(adapters);
                        return selected.dispose?.();
                      },
                    ),
                })),
                Effect.runPromiseWith(context),
              ),
            sourceDirs: [path.join(appDirectory, 'api')],
            distDir: path.join(appDirectory, 'dist'),
            tsconfigPath,
            throwErrorInsteadOfExit: true,
          },
        ),
      ).rejects.toThrow('declaration files generation'),
    );
    expect(disposed.map(adapters => adapters.length)).toEqual([1]);
    expect(yield* tmp.adapters).toEqual([]);
    expect(yield* tmp.scratch).toEqual([]);
    // The failed compilation leaves none of its JavaScript behind.
    expect(
      yield* fileSystem.exists(path.join(appDirectory, 'dist/api/index.js')),
    ).toBe(false);
    expect(
      (yield* fileSystem.readDirectory(path.dirname(tsconfigPath))).filter(
        file => file.endsWith('.resolved.json'),
      ),
    ).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('sibling native providers emit real declarations with separate adapters', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const apps = yield* Effect.all([fixture(), fixture()], {
      concurrency: 'unbounded',
    });
    const tmp = yield* privateTmp(apps[0].appDirectory);
    const seen = new Set<string>();
    const context = yield* Effect.context();
    yield* tmp.redirect;
    yield* Effect.forEach(
      apps,
      ({ appDirectory, tsconfigPath }, index) =>
        Effect.gen(function* () {
          yield* writeFile(
            path.join(appDirectory, 'api/index.ts'),
            `export const sibling: ${index === 0 ? 'string' : 'number'} = ${index === 0 ? "'first'" : '2'};\n`,
          );
          yield* Effect.promise(() =>
            compile(
              appDirectory,
              {},
              {
                compiler: from =>
                  Effect.runPromiseWith(context)(
                    Effect.gen(function* () {
                      const selected = yield* selectCompiler(from);
                      for (const adapter of yield* tmp.adapters)
                        seen.add(adapter);
                      return selected;
                    }),
                  ),
                sourceDirs: [path.join(appDirectory, 'api')],
                distDir: path.join(appDirectory, 'dist'),
                tsconfigPath,
                throwErrorInsteadOfExit: true,
              },
            ),
          );
        }),
      { concurrency: 'unbounded', discard: true },
    );
    expect(seen.size).toBe(2);
    expect(
      yield* fileSystem.readFileString(
        path.join(apps[0].appDirectory, 'dist/api/index.d.ts'),
      ),
    ).toContain('export declare const sibling: string;');
    expect(
      yield* fileSystem.readFileString(
        path.join(apps[1].appDirectory, 'dist/api/index.d.ts'),
      ),
    ).toContain('export declare const sibling: number;');
    expect(yield* tmp.adapters).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('inherits Effect severity policy without broadening the selected server roots', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory, tsconfigPath } = yield* fixture();
    yield* writeFile(
      tsconfigPath,
      yield* encodeJson({
        extends: './preset/base.json',
        compilerOptions: {
          module: 'NodeNext',
          // Effect's HTTP declarations use URL, fetch and stream globals.
          lib: ['ESNext', 'DOM', 'DOM.Iterable'],
        },
        include: ['../api', '../client-only.ts'],
      }),
    );
    yield* writeFile(
      path.join(appDirectory, 'api/index.ts'),
      `import { HttpApi } from 'effect/http-api';
import type { Shared } from '@shared/types';
export type ApiValue = Shared;
export const api = HttpApi.make('NativeApi');
`,
    );
    yield* writeFile(
      path.join(appDirectory, 'shared/types.ts'),
      'export interface Shared { readonly value: number }\n',
    );
    yield* Effect.promise(() =>
      compile(
        appDirectory,
        {},
        {
          compiler: nativeServerCompiler,
          sourceDirs: [path.join(appDirectory, 'api')],
          distDir: path.join(appDirectory, 'dist'),
          tsconfigPath,
          throwErrorInsteadOfExit: true,
        },
      ),
    );
    expect(
      yield* fileSystem.exists(path.join(appDirectory, 'dist/api/index.d.ts')),
    ).toBe(true);
    expect(
      yield* fileSystem.exists(path.join(appDirectory, 'dist/client-only.js')),
    ).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('a transitive alias is checked under the inherited Effect policy and its scoped overrides', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory, tsconfigPath } = yield* fixture();
    const tmp = yield* privateTmp(appDirectory);
    yield* tmp.redirect;
    yield* writeFile(
      tsconfigPath,
      yield* encodeJson({
        extends: './preset/base.json',
        compilerOptions: {
          module: 'NodeNext',
          declaration: false,
          // Effect's declarations use URL, fetch and stream globals.
          lib: ['ESNext', 'DOM', 'DOM.Iterable'],
          paths: { '@lib/*': ['../lib/*'] },
        },
        include: ['../api'],
      }),
    );
    yield* writeFile(
      path.join(appDirectory, 'api/index.ts'),
      "export { run } from '@lib/first';\n",
    );
    yield* writeFile(
      path.join(appDirectory, 'lib/first.ts'),
      "export { run } from '@lib/second';\n",
    );
    const second = path.join(appDirectory, 'lib/second.ts');
    const options = {
      compiler: nativeServerCompiler,
      sourceDirs: [path.join(appDirectory, 'api')],
      distDir: path.join(appDirectory, 'dist'),
      tsconfigPath,
      throwErrorInsteadOfExit: true,
    };
    const alias = { alias: { '@lib': './lib' } };
    const scopedSource = yield* fileSystem.readFileString(
      path.join(__dirname, 'floating-effect.ts.txt'),
    );
    const body = scopedSource.slice(scopedSource.indexOf('\n') + 1);
    // Reached only through `source.alias`: the inherited severity applies.
    yield* writeFile(second, body);
    yield* Effect.promise(() =>
      expect(compile(appDirectory, alias, options)).rejects.toThrow(
        /lib\/second\.ts[\s\S]*floatingEffect/u,
      ),
    );
    expect(yield* fileSystem.exists(options.distDir)).toBe(false);
    // A scoped directive in the reached file still governs its own scope.
    yield* writeFile(second, scopedSource);
    const result = yield* Effect.promise(() =>
      compile(appDirectory, alias, options),
    );
    expect(result.rootFiles).toEqual([
      path.join(options.distDir, 'api/index.js'),
    ]);
    expect(result.emittedFiles).toContain(
      path.join(options.distDir, 'lib/second.js'),
    );
    expect(require(path.join(options.distDir, 'api/index.js')).run()).toBe(1);
    expect(yield* tmp.adapters).toEqual([]);
    expect(yield* tmp.scratch).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test('one owner compiles the BFF and server roots with the configured provider', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { appDirectory, tsconfigPath } = yield* fixture();
    const calls: string[] = [];
    const compiler: Provider = from => {
      calls.push(from);
      return nativeServerCompiler(from);
    };
    const afterBuild: Array<() => Promise<void>> = [];
    const results: Array<{ readonly emittedFiles: readonly string[] }> = [];
    let context: Record<string, unknown> = {
      appDirectory,
      apiDirectory: path.join(appDirectory, 'api'),
      sharedDirectory: path.join(appDirectory, 'shared'),
      distDirectory: path.join(appDirectory, 'dist'),
      metaName: 'modern-js',
      moduleType: 'commonjs',
    };
    const config = {
      source: { alias: {} },
      resolve: {},
      output: { sourceMap: false },
      server: { tsconfigPath },
      tools: { serverCompiler: compiler },
    };
    const api = {
      getAppContext: () => context,
      updateAppContext: (update: Record<string, unknown>) => {
        context = { ...context, ...update };
      },
      getNormalizedConfig: () => config,
      getHooks: () => ({
        onBeforeBffCompile: { call: async () => {} },
        onAfterBffCompile: {
          call: async (
            _context: unknown,
            result: { readonly emittedFiles: readonly string[] },
          ) => {
            results.push(result);
          },
        },
      }),
      onAfterBuild: (callback: () => Promise<void>) => {
        afterBuild.push(callback);
      },
    };
    const dist = (file: string) => path.join(appDirectory, 'dist', file);
    serverBuildPlugin().setup!(api as never);
    // Without an owner, the custom-server build compiles server and shared.
    for (const callback of afterBuild) yield* Effect.promise(() => callback());
    expect(calls).toEqual([appDirectory]);
    expect(yield* fileSystem.exists(dist('server/cache.d.ts'))).toBe(true);
    expect(yield* fileSystem.exists(dist('api/index.js'))).toBe(false);

    yield* fileSystem.remove(dist('.'), { recursive: true, force: true });
    calls.length = 0;
    // The BFF build owns the server roots: one compilation, one provider.
    api.updateAppContext({ serverCompileOwner: '@modern-js/plugin-bff' });
    yield* Effect.promise(() =>
      createBffGenerator(api as never).compileApi('build'),
    );
    for (const callback of afterBuild) yield* Effect.promise(() => callback());
    expect(calls).toEqual([appDirectory]);
    expect(results).toHaveLength(1);
    const [result] = results;
    if (result === undefined)
      throw new Error('Expected a BFF compilation result');
    for (const file of [
      'api/index.d.ts',
      'server/cache.d.ts',
      'shared/index.d.ts',
    ]) {
      expect(result.emittedFiles).toContain(dist(file));
      expect(yield* fileSystem.exists(dist(file))).toBe(true);
    }
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
