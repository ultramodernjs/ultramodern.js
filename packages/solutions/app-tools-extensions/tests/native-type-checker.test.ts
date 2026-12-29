import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as NodeChildProcessSpawner from '@effect/platform-node-shared/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import {
  createRsbuild,
  type RsbuildPluginAPI,
  type Rspack,
  rspack,
} from '@rsbuild/core';
import { Data, Effect, Layer, Schema } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as ChildProcess from 'effect/process/ChildProcess';
import { resolveNativeCompilerEnvironment } from '../src/build-config/native-compiler-profile';
import {
  configureUltramodernTypeChecker,
  missingJsxRuntimeHint,
  resolveNativeTypeCheckerCommand,
  UltramodernNativeTypeChecker,
} from '../src/native-type-checker';

const require = createRequire(import.meta.url);
const tsrsManifest = require('tsrs/package.json');
const effectManifest = require.resolve('@effect/tsgo/package.json');
const effect = JSON.parse(fs.readFileSync(effectManifest, 'utf8'));
const effectPlatform = createRequire(effectManifest).resolve(
  `@effect/tsgo-${process.platform}-${process.arch}/package.json`,
);
const effectGo = fs.realpathSync(
  path.join(
    path.dirname(effectPlatform),
    'lib',
    process.platform === 'win32' ? 'tsc.exe' : 'tsc',
  ),
);

const services = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.merge(NodeFileSystem.layer, NodePath.layer),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Windows runners expose short temporary paths; native resolution expands them.
const makeRoot = (prefix: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix });
    return fs.realpathSync.native(directory);
  });

const writeFile = (file: string, value: string | object) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(
      file,
      typeof value === 'string' ? value : yield* encodeJson(value),
    );
  });

/** Restores each variable, including its absence, when the test ends. */
const ownEnvironment = (env: NodeJS.ProcessEnv, names: string[]) =>
  Effect.acquireRelease(
    Effect.sync(() => names.map(name => [name, env[name]] as const)),
    previous =>
      Effect.sync(() => {
        for (const [name, value] of previous)
          if (value === undefined) delete env[name];
          else env[name] = value;
      }),
  );

const compilerCommand = resolveNativeTypeCheckerCommand(import.meta.filename);

test('the native checker selects the official Effect tsrs binary and matching API', () => {
  const selected = compilerCommand;
  const expected = path.join(
    path.dirname(effectPlatform),
    'artifacts',
    'tsrs',
    tsrsManifest.version,
    process.platform === 'win32' ? 'tsrs.exe' : 'tsrs',
  );
  expect(selected.configApi).toBe(require.resolve('tsrs/sync'));
  expect(selected.executable).toBe(fs.realpathSync(expected));
  const version = execFileSync(selected.executable, ['--version'], {
    encoding: 'utf8',
  });
  expect(version).toContain(`+effect-tsgo.${effect.version}`);
  expect(version).toContain(`tsrs ${tsrsManifest.version}`);
  expect(selected.args).toEqual([]);
});

test('the checker preserves real TypeScript and Effect failures and their exit codes', () =>
  Effect.gen(function* () {
    const root = yield* makeRoot('native-checker-effect-');
    const configFile = path.join(root, 'tsconfig.json');
    const source = path.join(root, 'index.ts');
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.symlinkSync(
      path.dirname(require.resolve('effect/package.json')),
      path.join(root, 'node_modules/effect'),
      'dir',
    );
    yield* writeFile(configFile, {
      compilerOptions: {
        target: 'ESNext',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        types: [],
        plugins: [
          {
            name: '@effect/language-service',
            diagnosticSeverity: { floatingEffect: 'error' },
          },
        ],
      },
      files: ['index.ts'],
    });
    const selected = compilerCommand;
    const checker = new UltramodernNativeTypeChecker({
      compiler: () => selected,
      configFile,
      build: false,
      configOverwrite: { compilerOptions: { strict: true } },
    });
    for (const [authored, diagnostic] of [
      ['export const broken: string = 1;', 'TS2322'],
      ['import { Effect } from "effect"; Effect.succeed(1);', 'floatingEffect'],
    ] as const) {
      yield* writeFile(source, authored);
      const direct = yield* ChildProcess.make(
        selected.executable,
        ['--project', configFile, '--noEmit', '--pretty', 'false'],
        {
          extendEnv: true,
          env: { TSRS_CHECKER_ASSIGNMENT: 'locality' },
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
        },
      );
      const status = yield* direct.exitCode;
      expect(status).toBeGreaterThan(0);
      const failure = yield* Effect.promise(() =>
        checker.check().then(
          () => undefined,
          (error: Error & { code: number; cause: { code: number } }) => error,
        ),
      );
      expect(failure?.message).toContain(diagnostic);
      expect(failure?.code).toBe(status);
      expect(failure?.cause.code).toBe(status);
      expect(
        fs
          .readdirSync(root)
          .filter(file => file.startsWith('.ultramodern-native-checker.')),
      ).toEqual([]);
    }
    yield* writeFile(source, 'export const valid: string = "checked";');
    yield* Effect.promise(() => checker.check());
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

const decodeChild = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      assignment: Schema.optionalKey(Schema.String),
      fast: Schema.optionalKey(Schema.String),
      args: Schema.Array(Schema.String),
    }),
  ),
);

test('every checker subprocess uses the workspace typecheck profile without changing the parent environment', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'native-checker-env-',
    });
    const { env } = process;
    yield* ownEnvironment(env, ['TSRS_CHECKER_ASSIGNMENT', 'TSRS_FAST']);
    delete env['TSRS_FAST'];
    const configFile = path.join(root, 'tsconfig.json');
    const probe = path.join(root, 'probe.cjs');
    const log = path.join(root, 'children.jsonl');
    yield* writeFile(configFile, { files: ['index.ts'] });
    yield* writeFile(
      probe,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${yield* encodeJson(log)}, JSON.stringify({ assignment: process.env.TSRS_CHECKER_ASSIGNMENT, fast: process.env.TSRS_FAST, args }) + '\\n');
if (args.includes('--showConfig')) console.log(JSON.stringify({ files: ['index.ts'], references: [{ path: './lib' }] }));
else if (!args.includes('--build')) { console.log('error TS2322: TypeScript diagnostic'); console.error('error TS99999: Effect diagnostic'); process.exit(2); }
`,
    );
    fs.chmodSync(probe, 0o700);
    // Direct paths may be renamed custom candidates. No basename heuristic
    // may decide whether they receive the chosen assignment.
    const commands = [
      { executable: process.execPath, args: [probe] },
      ...(process.platform === 'win32' ? [] : [probe]),
    ];
    for (const assignment of ['locality', '', undefined]) {
      if (assignment === undefined) delete env['TSRS_CHECKER_ASSIGNMENT'];
      else env['TSRS_CHECKER_ASSIGNMENT'] = assignment;
      yield* writeFile(log, '');
      for (const command of commands) {
        const checker = new UltramodernNativeTypeChecker({
          compiler: () => command,
          configFile,
          build: false,
          configOverwrite: { compilerOptions: { strict: true } },
        });
        const failure = yield* Effect.promise(() =>
          checker.check().catch((error: Error & { code: number }) => error),
        );
        expect(failure).toMatchObject({ code: 2 });
        expect((failure as Error).message).toContain('TypeScript diagnostic');
        expect((failure as Error).message).toContain('Effect diagnostic');
        expect(env['TSRS_CHECKER_ASSIGNMENT']).toBe(assignment);
      }
      const children = yield* Effect.forEach(
        fs.readFileSync(log, 'utf8').trim().split('\n'),
        line => decodeChild(line),
      );
      // The fast preset keeps an explicit assignment and otherwise uses its own.
      expect(
        children.every(
          child =>
            child.fast === '1' &&
            child.assignment === (assignment || undefined),
        ),
      ).toBe(true);
      expect(children.some(child => child.args.includes('--showConfig'))).toBe(
        true,
      );
      expect(children.some(child => child.args.includes('--build'))).toBe(true);
      expect(children.some(child => child.args.includes('--noEmit'))).toBe(
        true,
      );
    }
    expect(
      fs
        .readdirSync(root)
        .filter(file => file.startsWith('.ultramodern-native-checker.')),
    ).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test(
  'watch rebuilds on checker-only inputs and removes projections after failure and recovery',
  () =>
    Effect.gen(function* () {
      const root = yield* makeRoot('native-checker-watch-');
      const configFile = path.join(root, 'tsconfig.json');
      const source = path.join(root, 'checked.ts');
      let watcher: ReturnType<Rspack.Compiler['watch']> | undefined;
      yield* writeFile(path.join(root, 'entry.js'), 'console.log("bundled");');
      yield* writeFile(source, 'export const checked: string = "valid";');
      yield* writeFile(configFile, {
        compilerOptions: { types: [], module: 'ESNext', strict: true },
        files: ['checked.ts'],
      });
      const host = yield* Effect.acquireRelease(
        Effect.sync(() =>
          rspack({
            context: root,
            mode: 'development',
            devtool: false,
            entry: './entry.js',
            output: { path: path.join(root, 'dist') },
            plugins: [
              new UltramodernNativeTypeChecker({
                compiler: () => compilerCommand,
                configFile,
                build: false,
                configOverwrite: { compilerOptions: { strict: true } },
              }),
            ],
          }),
        ),
        compiler =>
          Effect.callback<void>(resume => {
            compiler.close(error =>
              resume(error != null ? Effect.die(error) : Effect.void),
            );
          }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.callback<void>(resume => {
          if (watcher === undefined) return resume(Effect.void);
          watcher.close((error?: Error) =>
            resume(error != null ? Effect.die(error) : Effect.void),
          );
        }),
      );
      yield* Effect.callback<void>(resume => {
        let builds = 0;
        watcher = host.watch({ aggregateTimeout: 20 }, (error, stats) => {
          try {
            if (error != null) throw error;
            expect(stats).toBeDefined();
            expect(stats!.compilation.fileDependencies.has(source)).toBe(true);
            expect(
              fs
                .readdirSync(root)
                .filter(file =>
                  file.startsWith('.ultramodern-native-checker.'),
                ),
            ).toEqual([]);
            builds += 1;
            if (builds === 2) {
              expect(stats!.toString({ all: false, errors: true })).toContain(
                'TS2322',
              );
              expect(stats!.hasErrors()).toBe(true);
              fs.writeFileSync(
                source,
                'export const checked: string = "recovered";',
              );
            } else {
              expect(stats!.hasErrors()).toBe(false);
              if (builds === 1)
                fs.writeFileSync(source, 'export const checked: string = 1;');
              else resume(Effect.void);
            }
          } catch (cause) {
            resume(Effect.die(cause));
          }
        });
      }).pipe(
        Effect.timeoutOrElse({
          duration: 15_000,
          orElse: () =>
            Effect.die(
              new Error('Checker-only watch input did not invalidate'),
            ),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  20_000,
);

test(
  'the resolved checker overwrite reaches native JSX and type inputs without changing authored config',
  () =>
    Effect.gen(function* () {
      const root = yield* makeRoot('native-checker-jsx-');
      const configFile = path.join(root, 'tsconfig.json');
      const config = yield* encodeJson({
        compilerOptions: {
          target: 'ESNext',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          jsx: 'preserve',
          allowJs: true,
          checkJs: true,
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          types: ['node'],
        },
        include: ['src'],
      });
      fs.mkdirSync(path.join(root, 'node_modules/@types'), {
        recursive: true,
      });
      for (const name of ['node', 'react'])
        fs.symlinkSync(
          path.dirname(require.resolve(`@types/${name}/package.json`)),
          path.join(root, 'node_modules/@types', name),
          'dir',
        );
      const source = path.join(root, 'src/App.jsx');
      yield* writeFile(
        source,
        'export default function App() { return <main id="native-jsx"><button type="button">Native React</button></main>; }',
      );
      yield* writeFile(configFile, config);
      yield* Effect.promise(() =>
        expect(
          new UltramodernNativeTypeChecker({
            compiler: () => compilerCommand,
            configFile,
            build: false,
          }).check(),
        ).rejects.toThrow('TS7026'),
      );
      // This error is excluded only by the actual resolved checker option.
      yield* writeFile(
        path.join(root, 'src/ignored.ts'),
        'export const ignored: string = 1;',
      );
      yield* writeFile(
        path.join(root, 'main.js'),
        'console.info("native JSX check");',
      );
      const builderRequire = createRequire(
        require.resolve('@modern-js/builder'),
      );
      const { pluginTypeCheck } = yield* Effect.promise(
        () =>
          import(
            pathToFileURL(builderRequire.resolve('@rsbuild/plugin-type-check'))
              .href
          ),
      );
      const completed: Array<{ hasErrors: boolean; diagnostics: string }> = [];
      const host = yield* Effect.promise(() =>
        createRsbuild({
          cwd: root,
          config: {
            mode: 'production',
            source: { entry: { main: path.join(root, 'main.js') } },
            output: { distPath: { root: path.join(root, 'dist') } },
            plugins: [
              pluginTypeCheck({
                tsCheckerOptions: {
                  typescript: {
                    configFile,
                    tsgo: true,
                    configOverwrite: {
                      exclude: ['src/ignored.ts'],
                      compilerOptions: {
                        jsxImportSource: 'react',
                        types: ['node', 'react'],
                      },
                    },
                  },
                },
              }),
              {
                name: 'native-checker-overwrite-regression',
                setup(api: RsbuildPluginAPI) {
                  api.onAfterBuild(({ stats }) => {
                    if (stats === undefined)
                      throw new Error('Missing build stats');
                    completed.push({
                      hasErrors: stats.hasErrors(),
                      diagnostics: stats.toString({
                        all: false,
                        errors: true,
                        errorDetails: true,
                      }),
                    });
                  });
                  api.modifyBundlerChain({
                    order: 'post',
                    handler(chain, { CHAIN_ID }) {
                      configureUltramodernTypeChecker(
                        chain,
                        CHAIN_ID.PLUGIN.TS_CHECKER,
                        () => compilerCommand,
                      );
                    },
                  });
                },
              },
            ],
          },
        }),
      );
      const result = yield* Effect.promise(() => host.build());
      yield* Effect.promise(() => result.close());
      expect(completed).toHaveLength(1);
      expect(completed[0]?.hasErrors).toBe(false);
      expect(fs.readFileSync(configFile, 'utf8')).toBe(config);
      expect(
        fs
          .readdirSync(root)
          .filter(file => file.startsWith('.ultramodern-native-checker.')),
      ).toEqual([]);
      yield* writeFile(
        source,
        'export default function App() { return <main definitelyNotAReactAttribute={true} />; }',
      );
      yield* Effect.promise(() =>
        expect(host.build()).rejects.toThrow('Rspack build failed.'),
      );
      expect(completed).toHaveLength(2);
      expect(completed[1]?.hasErrors).toBe(true);
      expect(completed[1]?.diagnostics).toContain('TS2322');
      expect(completed[1]?.diagnostics).toContain('App.jsx');
      expect(completed[1]?.diagnostics).toContain(
        'definitelyNotAReactAttribute',
      );
      expect(fs.readFileSync(configFile, 'utf8')).toBe(config);
      expect(
        fs
          .readdirSync(root)
          .filter(file => file.startsWith('.ultramodern-native-checker.')),
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  30000,
);

test('the checker overwrite selects inputs before validation and preserves the authored incremental output path', () =>
  Effect.gen(function* () {
    const root = yield* makeRoot('native-checker-input-overwrite-');
    const configFile = path.join(root, 'tsconfig.application.json');
    const buildInfoFile = path.join(root, 'tsconfig.application.tsbuildinfo');
    const source = path.join(root, 'src/index.ts');
    const config = `\uFEFF{
    // The base project has no inputs until the checker overwrite is applied.
    "compilerOptions": {
      "target": "ESNext",
      "module": "ESNext",
      "moduleResolution": "Bundler",
      "incremental": true,
      "strict": true,
      "types": [],
    },
    "include": ["empty-base"],
  }\n`;
    yield* writeFile(source, 'export const value: string = "checked";');
    yield* writeFile(configFile, config);
    const options = {
      build: false,
      compiler: () => compilerCommand,
      configFile,
    };
    yield* Effect.promise(() =>
      expect(new UltramodernNativeTypeChecker(options).check()).rejects.toThrow(
        'TS18003',
      ),
    );
    const checker = new UltramodernNativeTypeChecker({
      ...options,
      configOverwrite: { include: ['src'] },
    });
    yield* Effect.promise(() => checker.check());
    expect(fs.readFileSync(configFile, 'utf8')).toBe(config);
    expect(fs.existsSync(buildInfoFile)).toBe(true);
    expect(fs.readdirSync(root).sort()).toEqual(
      [
        'src',
        'tsconfig.application.json',
        'tsconfig.application.tsbuildinfo',
      ].sort(),
    );
    expect(fs.readdirSync(path.join(root, 'src'))).toEqual(['index.ts']);
    yield* writeFile(source, 'export const value: string = 1;');
    yield* Effect.promise(() =>
      expect(checker.check()).rejects.toThrow('TS2322'),
    );
    expect(fs.readFileSync(configFile, 'utf8')).toBe(config);
    expect(fs.existsSync(buildInfoFile)).toBe(true);
    expect(fs.readdirSync(root).sort()).toEqual(
      [
        'src',
        'tsconfig.application.json',
        'tsconfig.application.tsbuildinfo',
      ].sort(),
    );
    expect(fs.readdirSync(path.join(root, 'src'))).toEqual(['index.ts']);
    yield* writeFile(source, 'export const value: string = "checked";');
    yield* Effect.promise(() => checker.check());
    const buildInfo = fs.readFileSync(buildInfoFile);
    const buildInfoState = fs.statSync(buildInfoFile, { bigint: true });
    yield* Effect.promise(() => checker.check());
    expect(fs.readFileSync(buildInfoFile)).toEqual(buildInfo);
    const unchangedBuildInfo = fs.statSync(buildInfoFile, { bigint: true });
    expect(unchangedBuildInfo.ino).toBe(buildInfoState.ino);
    expect(unchangedBuildInfo.mtimeNs).toBe(buildInfoState.mtimeNs);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(config);
    expect(fs.readdirSync(root).sort()).toEqual(
      [
        'src',
        'tsconfig.application.json',
        'tsconfig.application.tsbuildinfo',
      ].sort(),
    );
    expect(fs.readdirSync(path.join(root, 'src'))).toEqual(['index.ts']);
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test.each([
  {
    description: 'an unquoted property name',
    config: `{
      compilerOptions: { "module": "ESNext", "types": [] },
      "files": ["index.ts"]
    }`,
  },
  {
    description: 'a single-quoted option value',
    config: `{
      "compilerOptions": { "module": 'ESNext', "types": [] },
      "files": ["index.ts"]
    }`,
  },
])(
  'rejects authored JSONC with $description before normalizing a checker overwrite',
  ({ config }) =>
    Effect.gen(function* () {
      const root = yield* makeRoot('native-checker-invalid-jsonc-');
      const configFile = path.join(root, 'tsconfig.json');
      yield* writeFile(
        path.join(root, 'index.ts'),
        'export const value = "valid";',
      );
      yield* writeFile(configFile, config);
      const options = {
        build: false,
        compiler: () => compilerCommand,
        configFile,
      };
      yield* Effect.promise(() =>
        expect(
          new UltramodernNativeTypeChecker(options).check(),
        ).rejects.toThrow(/TS\d+/),
      );
      expect(fs.readFileSync(configFile, 'utf8')).toBe(config);
      yield* Effect.promise(() =>
        expect(
          new UltramodernNativeTypeChecker({
            ...options,
            configOverwrite: { compilerOptions: { strict: true } },
          }).check(),
        ).rejects.toThrow(/requires valid JSONC/),
      );
      expect(fs.readFileSync(configFile, 'utf8')).toBe(config);
      expect(fs.readdirSync(root).sort()).toEqual([
        'index.ts',
        'tsconfig.json',
      ]);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
);

test('checks and rebuilds referenced projects without overriding their emit contracts', () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({
      prefix: 'native-reference-check-',
    });
    const compilerOptions = {
      composite: true,
      declaration: true,
      emitDeclarationOnly: true,
      noEmit: false,
      strict: true,
      types: [],
    };
    yield* writeFile(path.join(root, 'lib/tsconfig.json'), {
      compilerOptions,
      files: ['index.ts'],
    });
    yield* writeFile(
      path.join(root, 'lib/index.ts'),
      'export interface Value { name: string }',
    );
    yield* writeFile(path.join(root, 'app/tsconfig.json'), {
      compilerOptions,
      references: [{ path: '../lib' }],
      files: ['index.ts'],
    });
    yield* writeFile(
      path.join(root, 'app/index.ts'),
      "import type { Value } from '../lib'; export const item: Value = { name: 'ok' };",
    );
    yield* writeFile(path.join(root, 'tsconfig.json'), {
      files: [],
      references: [{ path: './app' }],
    });
    const checker = new UltramodernNativeTypeChecker({
      build: true,
      compiler: () => compilerCommand,
      configFile: path.join(root, 'tsconfig.json'),
      configOverwrite: { compilerOptions: { strict: true, noEmit: true } },
    });
    yield* Effect.promise(() => checker.check());
    expect(fs.existsSync(path.join(root, 'lib/index.d.ts'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'app/index.d.ts'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'app/index.js'))).toBe(false);
    yield* writeFile(
      path.join(root, 'lib/index.ts'),
      'export interface Value { name: number }',
    );
    yield* Effect.promise(() =>
      expect(checker.check()).rejects.toThrow('TS2322'),
    );
    yield* writeFile(
      path.join(root, 'lib/index.ts'),
      'export interface Value { name: string }',
    );
    yield* Effect.promise(() => checker.check());
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

test.each([undefined, { fast: false }])(
  'references prepared by the workspace typecheck (%o) stay current for app checks',
  typecheck =>
    Effect.gen(function* () {
      // tsrs treats tsbuildinfo written under another performance profile as
      // absent. Parallel app builds then rewrote these shared declarations in
      // place while sibling checks read them: TS2306 "is not a module".
      const root = yield* makeRoot('native-reference-profile-');
      const { env } = process;
      yield* ownEnvironment(env, ['TSRS_FAST', 'TSRS_CHECKER_ASSIGNMENT']);
      delete env['TSRS_FAST'];
      delete env['TSRS_CHECKER_ASSIGNMENT'];
      const moduleOptions = {
        allowImportingTsExtensions: true,
        module: 'preserve',
        moduleResolution: 'bundler',
        strict: true,
        types: [],
      };
      yield* writeFile(path.join(root, 'package.json'), {
        private: true,
        ultramodern: { typecheck },
      });
      yield* writeFile(path.join(root, 'packages/shared/tsconfig.json'), {
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          outDir: '../../node_modules/.cache/tsgo/declarations/shared',
          tsBuildInfoFile: '../../node_modules/.cache/tsgo/shared.tsbuildinfo',
          ...moduleOptions,
        },
        include: ['src'],
      });
      yield* writeFile(
        path.join(root, 'packages/shared/src/catalog.ts'),
        'export const products = [{ name: "tractor" }];',
      );
      yield* writeFile(path.join(root, 'apps/web/package.json'), {
        private: true,
      });
      yield* writeFile(path.join(root, 'apps/web/tsconfig.json'), {
        compilerOptions: moduleOptions,
        include: ['src'],
        references: [{ path: '../../packages/shared' }],
      });
      yield* writeFile(
        path.join(root, 'apps/web/src/index.ts'),
        "import { products } from '../../../packages/shared/src/catalog.ts';\nexport const names = products.map(product => product.name);",
      );
      // The installed typecheck command prepares references before app builds.
      execFileSync(
        compilerCommand.executable,
        [
          ...compilerCommand.args,
          '--build',
          path.join(root, 'packages/shared/tsconfig.json'),
          '--pretty',
          'false',
          '--stopBuildOnErrors',
        ],
        { cwd: root, env: resolveNativeCompilerEnvironment(root) },
      );
      const outputs = [
        'node_modules/.cache/tsgo/shared.tsbuildinfo',
        'node_modules/.cache/tsgo/declarations/shared/src/catalog.d.ts',
      ].map(file => path.join(root, file));
      const snapshot = () =>
        outputs.map(file => ({
          file: path.relative(root, file),
          contents: fs.readFileSync(file, 'utf8'),
          mtimeMs: fs.statSync(file).mtimeMs,
        }));
      const prepared = snapshot();
      yield* Effect.promise(() =>
        new UltramodernNativeTypeChecker({
          build: false,
          compiler: () => compilerCommand,
          configFile: path.join(root, 'apps/web/tsconfig.json'),
        }).check(),
      );
      expect(snapshot()).toEqual(prepared);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
);

test.each(['selected', 'effect-go'])(
  '%s ordinary project checks build references but emit no app output and surface compiler failures',
  backend =>
    Effect.gen(function* () {
      const selected =
        backend === 'effect-go'
          ? { executable: effectGo, args: [] }
          : compilerCommand;
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'native-project-check-',
      });
      yield* writeFile(
        path.join(root, 'lib/index.ts'),
        'export interface Value { name: string }',
      );
      yield* writeFile(path.join(root, 'lib/tsconfig.json'), {
        compilerOptions: {
          composite: true,
          declaration: true,
          emitDeclarationOnly: true,
          types: [],
        },
        files: ['index.ts'],
      });
      yield* writeFile(
        path.join(root, 'index.ts'),
        "import type { Value } from './lib'; export const value: Value = { name: 'ok' };",
      );
      yield* writeFile(path.join(root, 'tsconfig.json'), {
        compilerOptions: { types: [] },
        files: ['index.ts'],
        references: [{ path: './lib' }],
      });
      const options = {
        build: false,
        compiler: () => selected,
        configFile: path.join(root, 'tsconfig.json'),
      };
      yield* Effect.promise(() =>
        new UltramodernNativeTypeChecker(options).check(),
      );
      yield* Effect.promise(() =>
        new UltramodernNativeTypeChecker({
          ...options,
          configOverwrite: { compilerOptions: { strict: true } },
        }).check(),
      );
      expect(fs.existsSync(path.join(root, 'index.js'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'index.d.ts'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'lib/index.d.ts'))).toBe(true);
      yield* writeFile(
        path.join(root, 'lib/index.ts'),
        'export interface Value { name: number }',
      );
      yield* Effect.promise(() =>
        expect(
          new UltramodernNativeTypeChecker(options).check(),
        ).rejects.toThrow('TS2322'),
      );
      yield* Effect.promise(() =>
        expect(
          new UltramodernNativeTypeChecker({
            ...options,
            compiler: () => path.join(root, 'missing'),
          }).check(),
        ).rejects.toThrow(/UltramodernNativeTypeChecker failed:\n.*ENOENT/),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
);

function withPluginProject(
  name: string,
  use: (
    root: string,
    write: (relative: string, value: string) => void,
  ) => Effect.Effect<void, Error>,
) {
  return Effect.runPromise(
    Effect.acquireUseRelease(
      Effect.sync(() =>
        fs.mkdtempSync(path.join(os.tmpdir(), `native-plugin-${name}-`)),
      ),
      directory =>
        Effect.suspend(() => {
          const root = fs.realpathSync.native(directory);
          const write = (relative: string, value: string) => {
            const file = path.join(root, relative);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, value);
          };
          return use(root, write);
        }),
      directory =>
        Effect.sync(() =>
          fs.rmSync(directory, { recursive: true, force: true }),
        ),
    ),
  );
}

class MissingStats extends Data.TaggedError('MissingStats') {
  override readonly message = 'Rspack returned no stats';
}

function checkPlugin(
  root: string,
  checker: UltramodernNativeTypeChecker,
  verify: (stats: Rspack.Stats) => void,
) {
  return Effect.acquireUseRelease(
    Effect.sync(() =>
      rspack({
        context: root,
        mode: 'development',
        devtool: false,
        entry: './app/index.ts',
        output: { path: path.join(root, 'dist') },
        module: {
          rules: [
            {
              test: /\.ts$/,
              loader: 'builtin:swc-loader',
              options: { jsc: { parser: { syntax: 'typescript' } } },
            },
          ],
        },
        plugins: [checker],
      }),
    ),
    build =>
      Effect.map(
        Effect.callback<Rspack.Stats, Error>(resume => {
          build.run((error, stats) => {
            if (error != null) return resume(Effect.fail(error));
            if (stats == null) return resume(Effect.fail(new MissingStats()));
            resume(Effect.succeed(stats));
          });
        }),
        verify,
      ),
    build =>
      Effect.callback<void, Error>(resume => {
        build.close(error =>
          resume(error != null ? Effect.fail(error) : Effect.void),
        );
      }),
  );
}

test(
  'the rspack plugin regenerates a generated checker config from the project tsconfig before each check',
  () =>
    withPluginProject('refresh', (root, write) => {
      // The builder writes the checker config to `<app>/.modern-js/tsgo/` once.
      // `references` cannot be inherited through `extends`, so a reference added
      // to the project tsconfig while `modern dev` runs must be restated on the
      // next compilation, and the project tsconfig must be a watched input.
      const compilerOptions = {
        composite: true,
        declaration: true,
        emitDeclarationOnly: true,
        noEmit: false,
        types: [],
      };
      write('lib/index.ts', 'export interface Value { name: string }');
      write(
        'lib/tsconfig.json',
        JSON.stringify({ compilerOptions, files: ['index.ts'] }),
      );
      write(
        'app/index.ts',
        "import type { Value } from '../lib'; export const item: Value = { name: 'ok' };",
      );
      // The project tsconfig as it is when the builder configures the checker: no reference yet.
      write(
        'app/tsconfig.json',
        JSON.stringify({ compilerOptions, files: ['index.ts'] }),
      );
      // The generated checker config, exactly as `withTsgoDefaults` writes it.
      write(
        'app/.modern-js/tsgo/tsconfig.abc.json',
        JSON.stringify({
          extends: '../../tsconfig.json',
          compilerOptions: { baseUrl: null, rootDir: path.join(root, 'app') },
        }),
      );
      // The developer then adds the reference while the dev server is running.
      write(
        'app/tsconfig.json',
        JSON.stringify({
          compilerOptions,
          files: ['index.ts'],
          references: [{ path: '../lib' }],
        }),
      );
      const generated = path.join(
        root,
        'app/.modern-js/tsgo/tsconfig.abc.json',
      );
      // The referenced project is built, as a workspace typecheck step does before
      // `modern build`; with the reference restated, `app` resolves `lib` through
      // its declarations instead of compiling `lib`'s source inside its own program.
      return Effect.andThen(
        Effect.promise(() =>
          new UltramodernNativeTypeChecker({
            build: true,
            compiler: () => compilerCommand,
            configFile: path.join(root, 'lib/tsconfig.json'),
          }).check(),
        ),
        () =>
          checkPlugin(
            root,
            new UltramodernNativeTypeChecker({
              build: false,
              configFile: generated,
              compiler: () => compilerCommand,
            }),
            stats => {
              expect(
                stats.toString({ all: false, errors: true }),
              ).not.toContain('error');
              const refreshed: { references?: Array<{ path: string }> } =
                JSON.parse(fs.readFileSync(generated, 'utf8'));
              expect(refreshed.references).toEqual([
                { path: path.join(root, 'lib').replaceAll(path.sep, '/') },
              ]);
              expect(
                stats.compilation.fileDependencies.has(
                  path.join(root, 'app/tsconfig.json'),
                ),
              ).toBe(true);
            },
          ),
      );
    }),
  30000,
);

test(
  'the rspack plugin keeps a missing project tsconfig registered so its return rebuilds',
  () =>
    withPluginProject('missing', (root, write) => {
      // Mid-edit the project tsconfig can be absent for a compilation. The
      // generated config still names it through `extends`; it must be registered
      // as a file and as a missing dependency (not realpathed, which would throw on
      // Windows), so restoring the file triggers the next compilation on its own.
      write('app/index.ts', 'export const item = 1;');
      write(
        'app/.modern-js/tsgo/tsconfig.abc.json',
        JSON.stringify({
          extends: '../../tsconfig.json',
          compilerOptions: { baseUrl: null },
        }),
      );
      const projectConfigFile = path.join(root, 'app/tsconfig.json');
      return checkPlugin(
        root,
        new UltramodernNativeTypeChecker({
          build: false,
          configFile: path.join(root, 'app/.modern-js/tsgo/tsconfig.abc.json'),
          compiler: () => compilerCommand,
        }),
        stats => {
          // The compiler reports the broken project config; the build is not silent.
          expect(stats.hasErrors()).toBe(true);
          expect(
            stats.compilation.fileDependencies.has(projectConfigFile),
          ).toBe(true);
          expect(
            stats.compilation.missingDependencies.has(projectConfigFile),
          ).toBe(true);
        },
      );
    }),
  30000,
);

test(
  'the rspack plugin keeps a newly referenced project whose tsconfig is absent registered',
  () =>
    withPluginProject('missing-ref', (root, write) => {
      // A reference added to the project tsconfig may point at a project whose
      // tsconfig does not exist yet. `--showConfig` fails for it; the accumulated
      // watch set must survive and the referenced config must be registered as a
      // file and a missing dependency, so creating it re-triggers the compilation.
      write('app/index.ts', 'export const item = 1;');
      write(
        'app/tsconfig.json',
        JSON.stringify({
          compilerOptions: { composite: true, types: [] },
          files: ['index.ts'],
          references: [{ path: '../lib' }],
        }),
      );
      write(
        'app/.modern-js/tsgo/tsconfig.abc.json',
        JSON.stringify({
          extends: '../../tsconfig.json',
          compilerOptions: { baseUrl: null, rootDir: path.join(root, 'app') },
        }),
      );
      return checkPlugin(
        root,
        new UltramodernNativeTypeChecker({
          build: false,
          configFile: path.join(root, 'app/.modern-js/tsgo/tsconfig.abc.json'),
          compiler: () => compilerCommand,
        }),
        stats => {
          expect(stats.hasErrors()).toBe(true);
          const missingReference = path.join(root, 'lib/tsconfig.json');
          expect(stats.compilation.fileDependencies.has(missingReference)).toBe(
            true,
          );
          expect(
            stats.compilation.missingDependencies.has(missingReference),
          ).toBe(true);
          // The inputs collected before the failing reference are not lost.
          expect(
            stats.compilation.fileDependencies.has(
              path.join(root, 'app/index.ts'),
            ),
          ).toBe(true);
        },
      );
    }),
  30000,
);

test(
  'the rspack plugin reports type errors as build errors and registers referenced type-only inputs',
  () =>
    withPluginProject('check', (root, write) => {
      const compilerOptions = {
        composite: true,
        declaration: true,
        emitDeclarationOnly: true,
        noEmit: false,
        types: [],
      };
      for (const [relative, value] of Object.entries({
        'lib/index.ts': 'export interface Value { name: number }',
        'lib/tsconfig.json': JSON.stringify({
          compilerOptions,
          files: ['index.ts'],
        }),
        'app/index.ts':
          "import type { Value } from '../lib'; export const item: Value = { name: 'ok' };",
        'app/tsconfig.json': JSON.stringify({
          compilerOptions,
          files: ['index.ts'],
          references: [{ path: '../lib' }],
        }),
      })) {
        write(relative, value);
      }
      return checkPlugin(
        root,
        new UltramodernNativeTypeChecker({
          build: true,
          configFile: path.join(root, 'app/tsconfig.json'),
          compiler: () => compilerCommand,
        }),
        stats => {
          expect(stats.toString({ all: false, errors: true })).toContain(
            'TS2322',
          );
          // Type-only inputs are outside the module graph; watch rebuilds only if they are registered.
          expect(
            stats.compilation.fileDependencies.has(
              path.join(root, 'lib/index.ts'),
            ),
          ).toBe(true);
          expect(
            stats.compilation.fileDependencies.has(
              path.join(root, 'app/tsconfig.json'),
            ),
          ).toBe(true);
        },
      );
    }),
  30000,
);

test('a missing renderer JSX runtime failure names the selected jsxImportSource', () =>
  Effect.gen(function* () {
    const root = yield* makeRoot('native-checker-jsx-runtime-');
    const configFile = path.join(root, 'tsconfig.json');
    yield* writeFile(
      path.join(root, 'src/page.tsx'),
      'export default function Page() { return <main>authored for another renderer</main>; }',
    );
    yield* writeFile(configFile, {
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        jsx: 'preserve',
        noEmit: true,
        strict: true,
        types: [],
      },
      include: ['src'],
    });
    const failure = yield* Effect.promise(() =>
      new UltramodernNativeTypeChecker({
        compiler: () => compilerCommand,
        configFile,
        build: false,
        configOverwrite: { compilerOptions: { jsxImportSource: 'octane' } },
      })
        .check()
        .then(
          () => undefined,
          (error: Error) => error.message,
        ),
    );
    expect(failure).toContain(
      "error TS2875: This JSX tag requires the module path 'octane/jsx-runtime'",
    );
    expect(failure).toContain(
      "Hint: JSX compiles against jsxImportSource 'octane', the selected renderer's runtime, but 'octane/jsx-runtime' cannot be resolved from this app.",
    );
    expect(missingJsxRuntimeHint('error TS2322: unrelated')).toBe('');
  }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
