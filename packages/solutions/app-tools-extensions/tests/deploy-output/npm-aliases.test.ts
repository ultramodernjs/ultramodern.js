import { createRequire } from 'node:module';
import * as NodeChildProcessSpawner from '@effect/platform-node-shared/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node-shared/NodeFileSystem';
import * as NodePath from '@effect/platform-node-shared/NodePath';
import { Effect, Layer, Schema, Stream } from 'effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import { nodeDepEmit } from 'ndepe';
import {
  preserveNpmAliases,
  readPackageIdentity,
} from '../../src/deploy-output/npmAliases';
import { createDeployOutputAliasesPlugin } from '../../src/deploy-output/plugin';
import { traceDeployFiles } from '../../src/deploy-output/trace-files';

const services = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.merge(NodeFileSystem.layer, NodePath.layer),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeStrings = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      dependencies: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);

const writeJson = (filePath: string, value: unknown) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(filePath), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(filePath, yield* encodeJson(value));
  });

/** Runs Node without inherited module paths or options. */
const runNode = (args: string[], cwd: string) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make(process.execPath, args, {
      cwd,
      extendEnv: true,
      env: { NODE_PATH: '', NODE_OPTIONS: '' },
      stdin: 'ignore',
    });
    const [stdout, stderr, status] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: 3 },
    );
    return { stdout, stderr, status };
  }).pipe(Effect.scoped);

describe('Node deployment npm aliases', () => {
  it('preserves ordinary dependency names overridden to scoped forks through real ndepe emission', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'deploy-override-alias-',
      });
      const outputDirectory = path.join(appDirectory, '.output');
      const relocationRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'deploy-override-isolated-',
      });
      const micromatch = path.join(
        appDirectory,
        'node_modules/.pnpm/micromatch@4.0.8/node_modules/micromatch',
      );
      const braces = path.join(
        appDirectory,
        'node_modules/.pnpm/@bleedingdev+braces@3.0.4/node_modules/@bleedingdev/braces',
      );
      yield* writeJson(path.join(appDirectory, 'package.json'), {
        name: 'override-alias-app',
        dependencies: { 'import-only': '1.0.0', braces: '^3.0.3' },
      });
      const importOnly = path.join(appDirectory, 'node_modules/import-only');
      yield* writeJson(path.join(importOnly, 'package.json'), {
        name: 'import-only',
        version: '1.0.0',
        exports: { '.': { import: './index.mjs' } },
        dependencies: { micromatch: '4.0.8' },
      });
      yield* fileSystem.writeFileString(
        path.join(importOnly, 'index.mjs'),
        "export { default } from 'micromatch';\n",
      );
      yield* writeJson(path.join(micromatch, 'package.json'), {
        name: 'micromatch',
        version: '4.0.8',
        main: 'index.js',
        dependencies: { braces: '^3.0.3' },
      });
      yield* fileSystem.writeFileString(
        path.join(micromatch, 'index.js'),
        "module.exports = require('braces');\n",
      );
      yield* writeJson(path.join(braces, 'package.json'), {
        name: '@bleedingdev/braces',
        version: '3.0.4',
        main: 'dist/index.js',
        exports: { '.': './dist/index.js' },
      });
      yield* writeJson(path.join(braces, 'dist/package.json'), {
        type: 'commonjs',
      });
      yield* fileSystem.writeFileString(
        path.join(braces, 'dist/index.js'),
        "module.exports = 'scoped-override-payload';\n",
      );
      const rootAlias = path.join(appDirectory, 'node_modules/micromatch');
      yield* fileSystem.symlink(
        path.relative(path.dirname(rootAlias), micromatch),
        rootAlias,
      );
      const alias = path.join(path.dirname(micromatch), 'braces');
      yield* fileSystem.makeDirectory(path.dirname(alias), { recursive: true });
      yield* fileSystem.symlink(
        path.relative(path.dirname(alias), braces),
        alias,
      );
      const rootBraces = path.join(appDirectory, 'node_modules/braces');
      yield* fileSystem.symlink(
        path.relative(path.dirname(rootBraces), braces),
        rootBraces,
      );
      yield* fileSystem.makeDirectory(outputDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'index.js'),
        "module.exports = [require('micromatch'), require('braces')];\n",
      );
      yield* Effect.promise(() =>
        nodeDepEmit({
          traceFiles: traceDeployFiles,
          appDir: appDirectory,
          sourceDir: outputDirectory,
          includeEntries: [path.join(micromatch, 'index.js')],
        }),
      );
      const isolatedOutput = path.join(relocationRoot, '.output');
      yield* fileSystem.rename(outputDirectory, isolatedOutput);
      const broken = yield* runNode(['index.js'], isolatedOutput);
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain("Cannot find module 'braces'");
      yield* Effect.promise(() =>
        preserveNpmAliases({
          appDirectory,
          outputDirectory: isolatedOutput,
        }),
      );
      expect(
        yield* fileSystem.realPath(
          path.join(
            isolatedOutput,
            'node_modules/micromatch/node_modules/braces',
          ),
        ),
      ).toBe(
        yield* fileSystem.realPath(
          path.join(isolatedOutput, 'node_modules/@bleedingdev/braces'),
        ),
      );
      const relocatedOutput = path.join(relocationRoot, '.relocated-output');
      yield* fileSystem.rename(isolatedOutput, relocatedOutput);
      const launched = yield* runNode(
        ['-e', "console.log(JSON.stringify(require('./index.js')))"],
        relocatedOutput,
      );
      expect(launched.status).toBe(0);
      expect(yield* decodeStrings(launched.stdout)).toEqual([
        'scoped-override-payload',
        'scoped-override-payload',
      ]);
      const emittedManifest = yield* decodeManifest(
        yield* fileSystem.readFileString(
          path.join(relocatedOutput, 'node_modules/micromatch/package.json'),
        ),
      );
      expect(emittedManifest.dependencies['braces']).toBe('^3.0.3');
      const rootManifest = yield* decodeManifest(
        yield* fileSystem.readFileString(
          path.join(relocatedOutput, 'package.json'),
        ),
      );
      expect(rootManifest.dependencies['braces']).toBe(
        'npm:@bleedingdev/braces@3.0.4',
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
  it('rejects emitted owner versions with conflicting installed alias contexts', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'deploy-conflicting-aliases-',
      });
      const outputDirectory = path.join(appDirectory, '.output');
      yield* writeJson(path.join(appDirectory, 'package.json'), {
        name: 'conflicting-aliases',
        dependencies: { a: '1.0.0', b: '1.0.0' },
      });
      yield* writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'output',
      });
      yield* writeJson(
        path.join(outputDirectory, 'node_modules/consumer/package.json'),
        {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { braces: '^3.0.3' },
        },
      );
      for (const context of ['a', 'b']) {
        const owner = path.join(appDirectory, 'node_modules', context);
        yield* writeJson(path.join(owner, 'package.json'), {
          name: context,
          version: '1.0.0',
          dependencies: { consumer: '1.0.0' },
        });
        const consumer = path.join(owner, 'node_modules/consumer');
        yield* writeJson(path.join(consumer, 'package.json'), {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { braces: '^3.0.3' },
        });
        yield* writeJson(
          path.join(consumer, 'node_modules/braces/package.json'),
          {
            name: `@vendor/braces-${context}`,
            version: '3.0.4',
          },
        );
      }
      yield* Effect.promise(() =>
        expect(
          preserveNpmAliases({ appDirectory, outputDirectory }),
        ).rejects.toThrow(
          'installed contexts resolve different dependency identities',
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
  it('preserves emitted aliases through the native deployment completion hook', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'deploy-alias-hook-',
      });
      const outputDirectory = path.join(appDirectory, '.output', '.node-test');
      const callbacks: (() => Promise<void>)[] = [];
      yield* writeJson(path.join(appDirectory, 'package.json'), {
        name: 'alias-hook-app',
        dependencies: { '@app/core': 'npm:@vendor/core@1.0.0' },
      });
      yield* writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'alias-hook-output',
      });
      yield* writeJson(
        path.join(outputDirectory, 'node_modules/@vendor/core/package.json'),
        { name: '@vendor/core', version: '1.0.0', main: 'index.js' },
      );
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'node_modules/@vendor/core/index.js'),
        'module.exports = "hook-runtime";',
      );
      const identity = yield* Effect.promise(() =>
        readPackageIdentity(
          createRequire(__filename).resolve('@modern-js/prod-server'),
        ),
      );
      yield* writeJson(
        path.join(
          outputDirectory,
          'node_modules',
          identity.name,
          'package.json',
        ),
        identity,
      );

      const plugin = createDeployOutputAliasesPlugin();
      plugin.setup({
        getAppContext: () => ({
          appDirectory,
          metaName: 'modern-js',
          deployTarget: { target: 'node', explicit: true },
          deployOutput: { target: 'node', stagingDirectory: outputDirectory },
        }),
        onAfterDeploy: handler => callbacks.push(handler),
      });
      expect(callbacks).toHaveLength(1);
      const [afterDeploy] = callbacks;
      if (afterDeploy === undefined)
        throw new Error('Missing after-deploy hook');
      yield* Effect.promise(() => afterDeploy());
      expect(
        createRequire(path.join(outputDirectory, 'index.js'))('@app/core'),
      ).toBe('hook-runtime');
      const manifest = yield* decodeManifest(
        yield* fileSystem.readFileString(
          path.join(outputDirectory, 'package.json'),
        ),
      );
      expect(manifest.dependencies['@app/core']).toBe('npm:@vendor/core@1.0.0');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('does not touch output for other targets or deployments that did not opt in', () =>
    Effect.gen(function* () {
      for (const { metaName, deployTarget } of [
        {
          metaName: 'modern-js',
          deployTarget: { target: 'cloudflare', explicit: true },
        },
        {
          metaName: 'custom-framework',
          deployTarget: { target: 'node', explicit: false },
        },
      ] as const) {
        const callbacks: (() => Promise<void>)[] = [];
        createDeployOutputAliasesPlugin().setup({
          getAppContext: () => ({
            appDirectory: '/missing-deployment-output',
            metaName,
            deployTarget,
          }),
          onAfterDeploy: handler => callbacks.push(handler),
        });
        const [afterDeploy] = callbacks;
        if (afterDeploy === undefined)
          throw new Error('Missing after-deploy hook');
        yield* Effect.promise(() =>
          expect(afterDeploy()).resolves.toBeUndefined(),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('repairs real ndepe output produced from pnpm-style npm aliases', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'app-tools-ndepe-alias-',
      });
      const relocationRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'app-tools-ndepe-relocated-',
      });
      const outputDirectory = path.join(appDirectory, '.output');
      const storeDirectory = path.join(appDirectory, 'node_modules/.pnpm');
      const prodServerDirectory = path.join(
        storeDirectory,
        'prod-server/node_modules/@bleedingdev/modern-js-prod-server',
      );
      const serverCoreDirectory = path.join(
        storeDirectory,
        'server-core/node_modules/@bleedingdev/modern-js-server-core',
      );

      yield* writeJson(path.join(appDirectory, 'package.json'), {
        name: 'ndepe-alias-app',
      });
      yield* writeJson(path.join(prodServerDirectory, 'package.json'), {
        name: '@bleedingdev/modern-js-prod-server',
        version: '1.0.0',
        main: 'index.js',
        dependencies: {
          '@modern-js/server-core':
            'npm:@bleedingdev/modern-js-server-core@1.0.0',
        },
      });
      yield* fileSystem.writeFileString(
        path.join(prodServerDirectory, 'index.js'),
        "module.exports = require('@modern-js/server-core');\n",
      );
      yield* writeJson(path.join(serverCoreDirectory, 'package.json'), {
        name: '@bleedingdev/modern-js-server-core',
        version: '1.0.0',
        main: 'index.js',
      });
      yield* fileSystem.writeFileString(
        path.join(serverCoreDirectory, 'index.js'),
        "module.exports = 'real-ndepe-alias-ran';\n",
      );

      const rootProdAlias = path.join(
        appDirectory,
        'node_modules/@modern-js/prod-server',
      );
      const nestedCoreAlias = path.join(
        prodServerDirectory,
        'node_modules/@modern-js/server-core',
      );
      for (const [aliasPath, targetPath] of [
        [rootProdAlias, prodServerDirectory],
        [nestedCoreAlias, serverCoreDirectory],
      ] as const) {
        yield* fileSystem.makeDirectory(path.dirname(aliasPath), {
          recursive: true,
        });
        yield* fileSystem.symlink(
          path.relative(path.dirname(aliasPath), targetPath),
          aliasPath,
        );
      }

      yield* fileSystem.makeDirectory(outputDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(outputDirectory, 'index.js'),
        "module.exports = require('@modern-js/prod-server');\n",
      );
      yield* Effect.promise(() =>
        nodeDepEmit({
          traceFiles: traceDeployFiles,
          appDir: appDirectory,
          sourceDir: outputDirectory,
          includeEntries: [path.join(prodServerDirectory, 'index.js')],
        }),
      );

      yield* Effect.promise(() =>
        preserveNpmAliases({
          appDirectory,
          outputDirectory,
          implicitAliases: [
            {
              aliasName: '@modern-js/prod-server',
              targetName: '@bleedingdev/modern-js-prod-server',
              targetVersion: '1.0.0',
            },
          ],
        }),
      );

      const relocatedOutput = path.join(relocationRoot, '.relocated-output');
      yield* fileSystem.rename(outputDirectory, relocatedOutput);
      const requireFromOutput = createRequire(
        path.join(relocatedOutput, 'index.js'),
      );
      expect(requireFromOutput('./index.js')).toBe('real-ndepe-alias-ran');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('preserves direct and transitive aliases in runnable and reinstallable output', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'app-tools-npm-alias-',
      });
      const outputDirectory = path.join(appDirectory, '.output');
      const physicalRoot = path.join(
        outputDirectory,
        'node_modules/@bleedingdev',
      );

      yield* writeJson(path.join(appDirectory, 'package.json'), {
        name: 'alias-app',
        dependencies: {
          '@modern-js/plugin-example':
            'npm:@bleedingdev/modern-js-plugin-example@1.0.0',
        },
      });
      yield* writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'alias-app-prod',
        version: '1.0.0',
        private: true,
        dependencies: {
          '@bleedingdev/modern-js-plugin-example': '1.0.0',
          '@bleedingdev/modern-js-prod-server': '1.0.0',
          '@bleedingdev/modern-js-server-core': '1.0.0',
        },
      });
      yield* writeJson(
        path.join(physicalRoot, 'modern-js-plugin-example/package.json'),
        {
          name: '@bleedingdev/modern-js-plugin-example',
          version: '1.0.0',
          main: 'index.js',
          dependencies: {
            '@modern-js/server-core':
              'npm:@bleedingdev/modern-js-server-core@1.0.0',
            '@modern-js/types': 'npm:@bleedingdev/modern-js-types@1.0.0',
          },
        },
      );
      yield* fileSystem.writeFileString(
        path.join(physicalRoot, 'modern-js-plugin-example/index.js'),
        "module.exports = require('@modern-js/server-core');\n",
      );
      yield* writeJson(
        path.join(physicalRoot, 'modern-js-prod-server/package.json'),
        {
          name: '@bleedingdev/modern-js-prod-server',
          version: '1.0.0',
          main: 'index.js',
          dependencies: {
            '@modern-js/server-core':
              'npm:@bleedingdev/modern-js-server-core@1.0.0',
          },
        },
      );
      yield* fileSystem.writeFileString(
        path.join(physicalRoot, 'modern-js-prod-server/index.js'),
        "module.exports = require('@modern-js/server-core');\n",
      );
      yield* writeJson(
        path.join(physicalRoot, 'modern-js-server-core/package.json'),
        {
          name: '@bleedingdev/modern-js-server-core',
          version: '1.0.0',
          main: 'index.js',
        },
      );
      yield* fileSystem.writeFileString(
        path.join(physicalRoot, 'modern-js-server-core/index.js'),
        "module.exports = 'alias-chain-ran';\n",
      );

      yield* Effect.promise(() =>
        preserveNpmAliases({
          appDirectory,
          outputDirectory,
          implicitAliases: [
            {
              aliasName: '@modern-js/prod-server',
              targetName: '@bleedingdev/modern-js-prod-server',
              targetVersion: '1.0.0',
            },
          ],
        }),
      );

      const relocatedOutput = path.join(appDirectory, '.relocated-output');
      yield* fileSystem.rename(outputDirectory, relocatedOutput);
      const requireFromOutput = createRequire(
        path.join(relocatedOutput, 'index.js'),
      );
      expect(requireFromOutput('@modern-js/plugin-example')).toBe(
        'alias-chain-ran',
      );
      expect(requireFromOutput('@modern-js/prod-server')).toBe(
        'alias-chain-ran',
      );

      const outputPackageJson = yield* decodeManifest(
        yield* fileSystem.readFileString(
          path.join(relocatedOutput, 'package.json'),
        ),
      );
      expect(outputPackageJson.dependencies).toMatchObject({
        '@modern-js/plugin-example':
          'npm:@bleedingdev/modern-js-plugin-example@1.0.0',
        '@modern-js/prod-server':
          'npm:@bleedingdev/modern-js-prod-server@1.0.0',
      });

      yield* Effect.promise(() =>
        expect(
          readPackageIdentity(
            path.join(
              relocatedOutput,
              'node_modules/@bleedingdev/modern-js-prod-server/index.js',
            ),
          ),
        ).resolves.toEqual({
          name: '@bleedingdev/modern-js-prod-server',
          version: '1.0.0',
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it.each(['dependencies', 'devDependencies'] as const)(
    'resolves installed %s catalog aliases into relocatable deployment aliases',
    dependencyKey =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'app-tools-catalog-alias-',
        });
        const relocationRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: 'app-tools-catalog-relocated-',
        });
        const outputDirectory = path.join(appDirectory, '.output');
        const installedDirectory = path.join(
          appDirectory,
          'installed-rpc-runtime',
        );
        const aliasName = '@modern-js/rpc-runtime';
        const targetName = '@bleedingdev/rpc-runtime';

        yield* writeJson(path.join(appDirectory, 'package.json'), {
          name: 'catalog-alias-app',
          [dependencyKey]: { [aliasName]: 'catalog:ultramodern' },
        });
        yield* writeJson(path.join(installedDirectory, 'package.json'), {
          name: targetName,
          version: '1.2.3',
        });
        yield* fileSystem.makeDirectory(
          path.join(appDirectory, 'node_modules/@modern-js'),
          {
            recursive: true,
          },
        );
        yield* fileSystem.symlink(
          path.relative(
            path.join(appDirectory, 'node_modules/@modern-js'),
            installedDirectory,
          ),
          path.join(appDirectory, 'node_modules', aliasName),
        );
        yield* writeJson(path.join(outputDirectory, 'package.json'), {
          name: 'catalog-alias-output',
        });
        yield* writeJson(
          path.join(
            outputDirectory,
            'node_modules',
            targetName,
            'package.json',
          ),
          { name: targetName, version: '1.2.3', main: 'index.js' },
        );
        yield* fileSystem.writeFileString(
          path.join(outputDirectory, 'node_modules', targetName, 'index.js'),
          "module.exports = 'deployed-rpc-runtime';\n",
        );

        yield* Effect.promise(() =>
          preserveNpmAliases({ appDirectory, outputDirectory }),
        );
        const relocatedOutput = path.join(relocationRoot, '.relocated-output');
        yield* fileSystem.rename(outputDirectory, relocatedOutput);
        const requireFromOutput = createRequire(
          path.join(relocatedOutput, 'index.js'),
        );
        expect(requireFromOutput(aliasName)).toBe('deployed-rpc-runtime');
        const outputPackageJson = yield* decodeManifest(
          yield* fileSystem.readFileString(
            path.join(relocatedOutput, 'package.json'),
          ),
        );
        expect(outputPackageJson.dependencies[aliasName]).toBe(
          `npm:${targetName}@1.2.3`,
        );
      }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise),
  );

  it('preserves each owner-specific target in an ndepe multi-version layout', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'app-tools-multi-alias-',
      });
      const outputDirectory = path.join(appDirectory, '.output');
      const ownerRoot = path.join(outputDirectory, 'node_modules/@bleedingdev');
      const storeRoot = path.join(outputDirectory, 'node_modules/.ndepe');

      yield* writeJson(path.join(appDirectory, 'package.json'), {
        name: 'multi-alias-app',
      });
      yield* writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'multi-alias-app-prod',
        version: '1.0.0',
      });

      for (const [owner, range] of [
        ['owner-one', '^1.0.0'],
        ['owner-two', '^2.0.0'],
      ] as const) {
        yield* writeJson(path.join(ownerRoot, owner, 'package.json'), {
          name: `@bleedingdev/${owner}`,
          version: '1.0.0',
          main: 'index.js',
          dependencies: {
            '@logical/core': `npm:@vendor/core@${range}`,
          },
        });
        yield* fileSystem.writeFileString(
          path.join(ownerRoot, owner, 'index.js'),
          "module.exports = require('@logical/core');\n",
        );
      }

      for (const version of ['1.5.0', '2.5.0']) {
        const targetDirectory = path.join(
          storeRoot,
          `vendor-core@${version}`,
          'node_modules/@vendor/core',
        );
        yield* writeJson(path.join(targetDirectory, 'package.json'), {
          name: '@vendor/core',
          version,
          main: 'index.js',
        });
        yield* fileSystem.writeFileString(
          path.join(targetDirectory, 'index.js'),
          `module.exports = '${version}';\n`,
        );
      }

      for (const [owner, version] of [
        ['owner-one', '1.5.0'],
        ['owner-two', '2.5.0'],
      ] as const) {
        const ownerNodeModules = path.join(ownerRoot, owner, 'node_modules');
        const targetDirectory = path.join(
          storeRoot,
          `vendor-core@${version}`,
          'node_modules/@vendor/core',
        );
        const physicalLink = path.join(ownerNodeModules, '@vendor/core');
        yield* fileSystem.makeDirectory(path.dirname(physicalLink), {
          recursive: true,
        });
        yield* fileSystem.symlink(
          path.relative(path.dirname(physicalLink), targetDirectory),
          physicalLink,
        );
      }

      yield* Effect.promise(() =>
        preserveNpmAliases({ appDirectory, outputDirectory }),
      );

      const requireOwnerOne = createRequire(
        path.join(ownerRoot, 'owner-one/index.js'),
      );
      const requireOwnerTwo = createRequire(
        path.join(ownerRoot, 'owner-two/index.js'),
      );
      expect(requireOwnerOne('@logical/core')).toBe('1.5.0');
      expect(requireOwnerTwo('@logical/core')).toBe('2.5.0');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('traverses scoped owners in the real ndepe multi-version store layout', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'app-tools-scoped-store-alias-',
      });
      const outputDirectory = path.join(appDirectory, '.output');
      const ownerDirectory = path.join(
        outputDirectory,
        'node_modules/.ndepe/@bleedingdev/owner@1.0.0/node_modules/@bleedingdev/owner',
      );
      const targetDirectory = path.join(
        outputDirectory,
        'node_modules/@vendor/core',
      );

      yield* writeJson(path.join(appDirectory, 'package.json'), {
        name: 'scoped-store-alias-app',
      });
      yield* writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'scoped-store-alias-app-prod',
        version: '1.0.0',
      });
      yield* writeJson(path.join(ownerDirectory, 'package.json'), {
        name: '@bleedingdev/owner',
        version: '1.0.0',
        main: 'index.js',
        dependencies: {
          '@logical/core': 'npm:@vendor/core@1.0.0',
        },
      });
      yield* fileSystem.writeFileString(
        path.join(ownerDirectory, 'index.js'),
        "module.exports = require('@logical/core');\n",
      );
      yield* writeJson(path.join(targetDirectory, 'package.json'), {
        name: '@vendor/core',
        version: '1.0.0',
        main: 'index.js',
      });
      yield* fileSystem.writeFileString(
        path.join(targetDirectory, 'index.js'),
        "module.exports = 'scoped-store-alias-ran';\n",
      );

      yield* Effect.promise(() =>
        preserveNpmAliases({ appDirectory, outputDirectory }),
      );

      const relocatedOutput = path.join(appDirectory, '.relocated-output');
      yield* fileSystem.rename(outputDirectory, relocatedOutput);
      const relocatedOwner = path.join(
        relocatedOutput,
        'node_modules/.ndepe/@bleedingdev/owner@1.0.0/node_modules/@bleedingdev/owner',
      );
      const requireFromOwner = createRequire(
        path.join(relocatedOwner, 'index.js'),
      );
      expect(requireFromOwner('./index.js')).toBe('scoped-store-alias-ran');
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  it('rejects npm alias targets that resolve outside the deployment output', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const appDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: 'app-tools-external-alias-',
      });
      const outputDirectory = path.join(appDirectory, '.output');
      const externalTarget = path.join(appDirectory, 'external-target');
      const emittedTarget = path.join(
        outputDirectory,
        'node_modules/@vendor/core',
      );

      yield* writeJson(path.join(appDirectory, 'package.json'), {
        name: 'external-alias-app',
        dependencies: {
          '@logical/core': 'npm:@vendor/core@1.0.0',
        },
      });
      yield* writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'external-alias-app-prod',
        version: '1.0.0',
      });
      yield* writeJson(path.join(externalTarget, 'package.json'), {
        name: '@vendor/core',
        version: '1.0.0',
      });
      yield* fileSystem.makeDirectory(path.dirname(emittedTarget), {
        recursive: true,
      });
      yield* fileSystem.symlink(
        path.relative(path.dirname(emittedTarget), externalTarget),
        emittedTarget,
      );

      yield* Effect.promise(() =>
        expect(
          preserveNpmAliases({ appDirectory, outputDirectory }),
        ).rejects.toThrow('resolves outside deployment output'),
      );
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});
