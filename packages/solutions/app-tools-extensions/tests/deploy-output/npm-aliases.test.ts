import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nodeDepEmit } from 'ndepe';
import {
  preserveNpmAliases,
  readPackageIdentity,
} from '../../src/deploy-output/npmAliases';
import { createDeployOutputAliasesPlugin } from '../../src/deploy-output/plugin';
import { traceDeployFiles } from '../../src/deploy-output/trace-files';

const writeJson = async (filePath: string, value: unknown) => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
};

describe('Node deployment npm aliases', () => {
  it('preserves ordinary dependency names overridden to scoped forks through real ndepe emission', async () => {
    const appDirectory = await mkdtemp(
      path.join(tmpdir(), 'deploy-override-alias-'),
    );
    const outputDirectory = path.join(appDirectory, '.output');
    const relocationRoot = await mkdtemp(
      path.join(tmpdir(), 'deploy-override-isolated-'),
    );
    const micromatch = path.join(
      appDirectory,
      'node_modules/.pnpm/micromatch@4.0.8/node_modules/micromatch',
    );
    const braces = path.join(
      appDirectory,
      'node_modules/.pnpm/@bleedingdev+braces@3.0.4/node_modules/@bleedingdev/braces',
    );
    try {
      await writeJson(path.join(appDirectory, 'package.json'), {
        name: 'override-alias-app',
        dependencies: { 'import-only': '1.0.0', braces: '^3.0.3' },
      });
      const importOnly = path.join(appDirectory, 'node_modules/import-only');
      await writeJson(path.join(importOnly, 'package.json'), {
        name: 'import-only',
        version: '1.0.0',
        exports: { '.': { import: './index.mjs' } },
        dependencies: { micromatch: '4.0.8' },
      });
      await writeFile(
        path.join(importOnly, 'index.mjs'),
        "export { default } from 'micromatch';\n",
      );
      await writeJson(path.join(micromatch, 'package.json'), {
        name: 'micromatch',
        version: '4.0.8',
        main: 'index.js',
        dependencies: { braces: '^3.0.3' },
      });
      await writeFile(
        path.join(micromatch, 'index.js'),
        "module.exports = require('braces');\n",
      );
      await writeJson(path.join(braces, 'package.json'), {
        name: '@bleedingdev/braces',
        version: '3.0.4',
        main: 'dist/index.js',
        exports: { '.': './dist/index.js' },
      });
      await writeJson(path.join(braces, 'dist/package.json'), {
        type: 'commonjs',
      });
      await writeFile(
        path.join(braces, 'dist/index.js'),
        "module.exports = 'scoped-override-payload';\n",
      );
      const rootAlias = path.join(appDirectory, 'node_modules/micromatch');
      await symlink(
        path.relative(path.dirname(rootAlias), micromatch),
        rootAlias,
        'dir',
      );
      const alias = path.join(path.dirname(micromatch), 'braces');
      await mkdir(path.dirname(alias), { recursive: true });
      await symlink(path.relative(path.dirname(alias), braces), alias, 'dir');
      const rootBraces = path.join(appDirectory, 'node_modules/braces');
      await symlink(
        path.relative(path.dirname(rootBraces), braces),
        rootBraces,
        'dir',
      );
      await mkdir(outputDirectory, { recursive: true });
      await writeFile(
        path.join(outputDirectory, 'index.js'),
        "module.exports = [require('micromatch'), require('braces')];\n",
      );
      await nodeDepEmit({
        traceFiles: traceDeployFiles,
        appDir: appDirectory,
        sourceDir: outputDirectory,
        includeEntries: [path.join(micromatch, 'index.js')],
      });
      const isolatedOutput = path.join(relocationRoot, '.output');
      await rename(outputDirectory, isolatedOutput);
      const childEnv = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' };
      const broken = spawnSync(process.execPath, ['index.js'], {
        cwd: isolatedOutput,
        encoding: 'utf8',
        env: childEnv,
      });
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain("Cannot find module 'braces'");
      await preserveNpmAliases({
        appDirectory,
        outputDirectory: isolatedOutput,
      });
      expect(
        await realpath(
          path.join(
            isolatedOutput,
            'node_modules/micromatch/node_modules/braces',
          ),
        ),
      ).toBe(
        await realpath(
          path.join(isolatedOutput, 'node_modules/@bleedingdev/braces'),
        ),
      );
      const relocatedOutput = path.join(relocationRoot, '.relocated-output');
      await rename(isolatedOutput, relocatedOutput);
      const launched = spawnSync(
        process.execPath,
        ['-e', "console.log(JSON.stringify(require('./index.js')))"],
        { cwd: relocatedOutput, encoding: 'utf8', env: childEnv },
      );
      expect(launched.status).toBe(0);
      expect(JSON.parse(launched.stdout)).toEqual([
        'scoped-override-payload',
        'scoped-override-payload',
      ]);
      const emittedManifest = JSON.parse(
        await readFile(
          path.join(relocatedOutput, 'node_modules/micromatch/package.json'),
          'utf8',
        ),
      );
      expect(emittedManifest.dependencies.braces).toBe('^3.0.3');
      const rootManifest = JSON.parse(
        await readFile(path.join(relocatedOutput, 'package.json'), 'utf8'),
      );
      expect(rootManifest.dependencies.braces).toBe(
        'npm:@bleedingdev/braces@3.0.4',
      );
    } finally {
      await rm(appDirectory, { recursive: true, force: true });
      await rm(relocationRoot, { recursive: true, force: true });
    }
  });
  it('rejects emitted owner versions with conflicting installed alias contexts', async () => {
    const appDirectory = await mkdtemp(
      path.join(tmpdir(), 'deploy-conflicting-aliases-'),
    );
    const outputDirectory = path.join(appDirectory, '.output');
    try {
      await writeJson(path.join(appDirectory, 'package.json'), {
        name: 'conflicting-aliases',
        dependencies: { a: '1.0.0', b: '1.0.0' },
      });
      await writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'output',
      });
      await writeJson(
        path.join(outputDirectory, 'node_modules/consumer/package.json'),
        {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { braces: '^3.0.3' },
        },
      );
      for (const context of ['a', 'b']) {
        const owner = path.join(appDirectory, 'node_modules', context);
        await writeJson(path.join(owner, 'package.json'), {
          name: context,
          version: '1.0.0',
          dependencies: { consumer: '1.0.0' },
        });
        const consumer = path.join(owner, 'node_modules/consumer');
        await writeJson(path.join(consumer, 'package.json'), {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { braces: '^3.0.3' },
        });
        await writeJson(
          path.join(consumer, 'node_modules/braces/package.json'),
          {
            name: `@vendor/braces-${context}`,
            version: '3.0.4',
          },
        );
      }
      await expect(
        preserveNpmAliases({ appDirectory, outputDirectory }),
      ).rejects.toThrow(
        'installed contexts resolve different dependency identities',
      );
    } finally {
      await rm(appDirectory, { recursive: true, force: true });
    }
  });
  it('preserves emitted aliases through the native deployment completion hook', async () => {
    const appDirectory = await mkdtemp(
      path.join(tmpdir(), 'deploy-alias-hook-'),
    );
    const outputDirectory = path.join(appDirectory, '.output', '.node-test');
    const callbacks: (() => Promise<void>)[] = [];
    try {
      await writeJson(path.join(appDirectory, 'package.json'), {
        name: 'alias-hook-app',
        dependencies: { '@app/core': 'npm:@vendor/core@1.0.0' },
      });
      await writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'alias-hook-output',
      });
      await writeJson(
        path.join(outputDirectory, 'node_modules/@vendor/core/package.json'),
        { name: '@vendor/core', version: '1.0.0', main: 'index.js' },
      );
      await writeFile(
        path.join(outputDirectory, 'node_modules/@vendor/core/index.js'),
        'module.exports = "hook-runtime";',
      );
      const identity = await readPackageIdentity(
        createRequire(__filename).resolve('@modern-js/prod-server'),
      );
      await writeJson(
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
      await afterDeploy();
      expect(
        createRequire(path.join(outputDirectory, 'index.js'))('@app/core'),
      ).toBe('hook-runtime');
      const manifest = JSON.parse(
        await readFile(path.join(outputDirectory, 'package.json'), 'utf8'),
      );
      expect(manifest.dependencies['@app/core']).toBe('npm:@vendor/core@1.0.0');
    } finally {
      await rm(appDirectory, { recursive: true, force: true });
    }
  });

  it('does not touch output for other targets or deployments that did not opt in', async () => {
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
      await expect(afterDeploy()).resolves.toBeUndefined();
    }
  });

  it('repairs real ndepe output produced from pnpm-style npm aliases', async () => {
    const appDirectory = await mkdtemp(
      path.join(tmpdir(), 'app-tools-ndepe-alias-'),
    );
    const relocationRoot = await mkdtemp(
      path.join(tmpdir(), 'app-tools-ndepe-relocated-'),
    );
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

    try {
      await writeJson(path.join(appDirectory, 'package.json'), {
        name: 'ndepe-alias-app',
      });
      await writeJson(path.join(prodServerDirectory, 'package.json'), {
        name: '@bleedingdev/modern-js-prod-server',
        version: '1.0.0',
        main: 'index.js',
        dependencies: {
          '@modern-js/server-core':
            'npm:@bleedingdev/modern-js-server-core@1.0.0',
        },
      });
      await writeFile(
        path.join(prodServerDirectory, 'index.js'),
        "module.exports = require('@modern-js/server-core');\n",
      );
      await writeJson(path.join(serverCoreDirectory, 'package.json'), {
        name: '@bleedingdev/modern-js-server-core',
        version: '1.0.0',
        main: 'index.js',
      });
      await writeFile(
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
        await mkdir(path.dirname(aliasPath), { recursive: true });
        await symlink(
          path.relative(path.dirname(aliasPath), targetPath),
          aliasPath,
          'dir',
        );
      }

      await mkdir(outputDirectory, { recursive: true });
      await writeFile(
        path.join(outputDirectory, 'index.js'),
        "module.exports = require('@modern-js/prod-server');\n",
      );
      await nodeDepEmit({
        traceFiles: traceDeployFiles,
        appDir: appDirectory,
        sourceDir: outputDirectory,
        includeEntries: [path.join(prodServerDirectory, 'index.js')],
      });

      await preserveNpmAliases({
        appDirectory,
        outputDirectory,
        implicitAliases: [
          {
            aliasName: '@modern-js/prod-server',
            targetName: '@bleedingdev/modern-js-prod-server',
            targetVersion: '1.0.0',
          },
        ],
      });

      const relocatedOutput = path.join(relocationRoot, '.relocated-output');
      await rename(outputDirectory, relocatedOutput);
      const requireFromOutput = createRequire(
        path.join(relocatedOutput, 'index.js'),
      );
      expect(requireFromOutput('./index.js')).toBe('real-ndepe-alias-ran');
    } finally {
      await rm(appDirectory, { recursive: true, force: true });
      await rm(relocationRoot, { recursive: true, force: true });
    }
  });

  it('preserves direct and transitive aliases in runnable and reinstallable output', async () => {
    const appDirectory = await mkdtemp(
      path.join(tmpdir(), 'app-tools-npm-alias-'),
    );
    const outputDirectory = path.join(appDirectory, '.output');
    const physicalRoot = path.join(
      outputDirectory,
      'node_modules/@bleedingdev',
    );

    try {
      await writeJson(path.join(appDirectory, 'package.json'), {
        name: 'alias-app',
        dependencies: {
          '@modern-js/plugin-example':
            'npm:@bleedingdev/modern-js-plugin-example@1.0.0',
        },
      });
      await writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'alias-app-prod',
        version: '1.0.0',
        private: true,
        dependencies: {
          '@bleedingdev/modern-js-plugin-example': '1.0.0',
          '@bleedingdev/modern-js-prod-server': '1.0.0',
          '@bleedingdev/modern-js-server-core': '1.0.0',
        },
      });
      await writeJson(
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
      await writeFile(
        path.join(physicalRoot, 'modern-js-plugin-example/index.js'),
        "module.exports = require('@modern-js/server-core');\n",
      );
      await writeJson(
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
      await writeFile(
        path.join(physicalRoot, 'modern-js-prod-server/index.js'),
        "module.exports = require('@modern-js/server-core');\n",
      );
      await writeJson(
        path.join(physicalRoot, 'modern-js-server-core/package.json'),
        {
          name: '@bleedingdev/modern-js-server-core',
          version: '1.0.0',
          main: 'index.js',
        },
      );
      await writeFile(
        path.join(physicalRoot, 'modern-js-server-core/index.js'),
        "module.exports = 'alias-chain-ran';\n",
      );

      await preserveNpmAliases({
        appDirectory,
        outputDirectory,
        implicitAliases: [
          {
            aliasName: '@modern-js/prod-server',
            targetName: '@bleedingdev/modern-js-prod-server',
            targetVersion: '1.0.0',
          },
        ],
      });

      const relocatedOutput = path.join(appDirectory, '.relocated-output');
      await rename(outputDirectory, relocatedOutput);
      const requireFromOutput = createRequire(
        path.join(relocatedOutput, 'index.js'),
      );
      expect(requireFromOutput('@modern-js/plugin-example')).toBe(
        'alias-chain-ran',
      );
      expect(requireFromOutput('@modern-js/prod-server')).toBe(
        'alias-chain-ran',
      );

      const outputPackageJson = JSON.parse(
        await readFile(path.join(relocatedOutput, 'package.json'), 'utf8'),
      );
      expect(outputPackageJson.dependencies).toMatchObject({
        '@modern-js/plugin-example':
          'npm:@bleedingdev/modern-js-plugin-example@1.0.0',
        '@modern-js/prod-server':
          'npm:@bleedingdev/modern-js-prod-server@1.0.0',
      });

      await expect(
        readPackageIdentity(
          path.join(
            relocatedOutput,
            'node_modules/@bleedingdev/modern-js-prod-server/index.js',
          ),
        ),
      ).resolves.toEqual({
        name: '@bleedingdev/modern-js-prod-server',
        version: '1.0.0',
      });
    } finally {
      await rm(appDirectory, { recursive: true, force: true });
    }
  });

  it.each(['dependencies', 'devDependencies'] as const)(
    'resolves installed %s catalog aliases into relocatable deployment aliases',
    async dependencyKey => {
      const appDirectory = await mkdtemp(
        path.join(tmpdir(), 'app-tools-catalog-alias-'),
      );
      const relocationRoot = await mkdtemp(
        path.join(tmpdir(), 'app-tools-catalog-relocated-'),
      );
      const outputDirectory = path.join(appDirectory, '.output');
      const installedDirectory = path.join(
        appDirectory,
        'installed-rpc-runtime',
      );
      const aliasName = '@modern-js/rpc-runtime';
      const targetName = '@bleedingdev/rpc-runtime';

      try {
        await writeJson(path.join(appDirectory, 'package.json'), {
          name: 'catalog-alias-app',
          [dependencyKey]: { [aliasName]: 'catalog:ultramodern' },
        });
        await writeJson(path.join(installedDirectory, 'package.json'), {
          name: targetName,
          version: '1.2.3',
        });
        await mkdir(path.join(appDirectory, 'node_modules/@modern-js'), {
          recursive: true,
        });
        await symlink(
          path.relative(
            path.join(appDirectory, 'node_modules/@modern-js'),
            installedDirectory,
          ),
          path.join(appDirectory, 'node_modules', aliasName),
          'dir',
        );
        await writeJson(path.join(outputDirectory, 'package.json'), {
          name: 'catalog-alias-output',
        });
        await writeJson(
          path.join(
            outputDirectory,
            'node_modules',
            targetName,
            'package.json',
          ),
          { name: targetName, version: '1.2.3', main: 'index.js' },
        );
        await writeFile(
          path.join(outputDirectory, 'node_modules', targetName, 'index.js'),
          "module.exports = 'deployed-rpc-runtime';\n",
        );

        await preserveNpmAliases({ appDirectory, outputDirectory });
        const relocatedOutput = path.join(relocationRoot, '.relocated-output');
        await rename(outputDirectory, relocatedOutput);
        const requireFromOutput = createRequire(
          path.join(relocatedOutput, 'index.js'),
        );
        expect(requireFromOutput(aliasName)).toBe('deployed-rpc-runtime');
        const outputPackageJson = JSON.parse(
          await readFile(path.join(relocatedOutput, 'package.json'), 'utf8'),
        );
        expect(outputPackageJson.dependencies[aliasName]).toBe(
          `npm:${targetName}@1.2.3`,
        );
      } finally {
        await rm(appDirectory, { recursive: true, force: true });
        await rm(relocationRoot, { recursive: true, force: true });
      }
    },
  );

  it('preserves each owner-specific target in an ndepe multi-version layout', async () => {
    const appDirectory = await mkdtemp(
      path.join(tmpdir(), 'app-tools-multi-alias-'),
    );
    const outputDirectory = path.join(appDirectory, '.output');
    const ownerRoot = path.join(outputDirectory, 'node_modules/@bleedingdev');
    const storeRoot = path.join(outputDirectory, 'node_modules/.ndepe');

    try {
      await writeJson(path.join(appDirectory, 'package.json'), {
        name: 'multi-alias-app',
      });
      await writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'multi-alias-app-prod',
        version: '1.0.0',
      });

      for (const [owner, range] of [
        ['owner-one', '^1.0.0'],
        ['owner-two', '^2.0.0'],
      ] as const) {
        await writeJson(path.join(ownerRoot, owner, 'package.json'), {
          name: `@bleedingdev/${owner}`,
          version: '1.0.0',
          main: 'index.js',
          dependencies: {
            '@logical/core': `npm:@vendor/core@${range}`,
          },
        });
        await writeFile(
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
        await writeJson(path.join(targetDirectory, 'package.json'), {
          name: '@vendor/core',
          version,
          main: 'index.js',
        });
        await writeFile(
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
        await mkdir(path.dirname(physicalLink), { recursive: true });
        await symlink(
          path.relative(path.dirname(physicalLink), targetDirectory),
          physicalLink,
          'dir',
        );
      }

      await preserveNpmAliases({ appDirectory, outputDirectory });

      const requireOwnerOne = createRequire(
        path.join(ownerRoot, 'owner-one/index.js'),
      );
      const requireOwnerTwo = createRequire(
        path.join(ownerRoot, 'owner-two/index.js'),
      );
      expect(requireOwnerOne('@logical/core')).toBe('1.5.0');
      expect(requireOwnerTwo('@logical/core')).toBe('2.5.0');
    } finally {
      await rm(appDirectory, { recursive: true, force: true });
    }
  });

  it('traverses scoped owners in the real ndepe multi-version store layout', async () => {
    const appDirectory = await mkdtemp(
      path.join(tmpdir(), 'app-tools-scoped-store-alias-'),
    );
    const outputDirectory = path.join(appDirectory, '.output');
    const ownerDirectory = path.join(
      outputDirectory,
      'node_modules/.ndepe/@bleedingdev/owner@1.0.0/node_modules/@bleedingdev/owner',
    );
    const targetDirectory = path.join(
      outputDirectory,
      'node_modules/@vendor/core',
    );

    try {
      await writeJson(path.join(appDirectory, 'package.json'), {
        name: 'scoped-store-alias-app',
      });
      await writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'scoped-store-alias-app-prod',
        version: '1.0.0',
      });
      await writeJson(path.join(ownerDirectory, 'package.json'), {
        name: '@bleedingdev/owner',
        version: '1.0.0',
        main: 'index.js',
        dependencies: {
          '@logical/core': 'npm:@vendor/core@1.0.0',
        },
      });
      await writeFile(
        path.join(ownerDirectory, 'index.js'),
        "module.exports = require('@logical/core');\n",
      );
      await writeJson(path.join(targetDirectory, 'package.json'), {
        name: '@vendor/core',
        version: '1.0.0',
        main: 'index.js',
      });
      await writeFile(
        path.join(targetDirectory, 'index.js'),
        "module.exports = 'scoped-store-alias-ran';\n",
      );

      await preserveNpmAliases({ appDirectory, outputDirectory });

      const relocatedOutput = path.join(appDirectory, '.relocated-output');
      await rename(outputDirectory, relocatedOutput);
      const relocatedOwner = path.join(
        relocatedOutput,
        'node_modules/.ndepe/@bleedingdev/owner@1.0.0/node_modules/@bleedingdev/owner',
      );
      const requireFromOwner = createRequire(
        path.join(relocatedOwner, 'index.js'),
      );
      expect(requireFromOwner('./index.js')).toBe('scoped-store-alias-ran');
    } finally {
      await rm(appDirectory, { recursive: true, force: true });
    }
  });

  it('rejects npm alias targets that resolve outside the deployment output', async () => {
    const appDirectory = await mkdtemp(
      path.join(tmpdir(), 'app-tools-external-alias-'),
    );
    const outputDirectory = path.join(appDirectory, '.output');
    const externalTarget = path.join(appDirectory, 'external-target');
    const emittedTarget = path.join(
      outputDirectory,
      'node_modules/@vendor/core',
    );

    try {
      await writeJson(path.join(appDirectory, 'package.json'), {
        name: 'external-alias-app',
        dependencies: {
          '@logical/core': 'npm:@vendor/core@1.0.0',
        },
      });
      await writeJson(path.join(outputDirectory, 'package.json'), {
        name: 'external-alias-app-prod',
        version: '1.0.0',
      });
      await writeJson(path.join(externalTarget, 'package.json'), {
        name: '@vendor/core',
        version: '1.0.0',
      });
      await mkdir(path.dirname(emittedTarget), { recursive: true });
      await symlink(
        path.relative(path.dirname(emittedTarget), externalTarget),
        emittedTarget,
        'dir',
      );

      await expect(
        preserveNpmAliases({ appDirectory, outputDirectory }),
      ).rejects.toThrow('resolves outside deployment output');
    } finally {
      await rm(appDirectory, { recursive: true, force: true });
    }
  });
});
