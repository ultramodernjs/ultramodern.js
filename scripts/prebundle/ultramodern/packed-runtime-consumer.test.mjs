import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import tsgoInvocation from '../../lib/tsgo-invocation.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

/**
 * @typedef {Record<string, string>} Dependencies
 * @typedef {{name?: string, version?: string, main?: string, module?: string, types?: string, dependencies?: Dependencies, optionalDependencies?: Dependencies, peerDependencies?: Dependencies, devDependencies?: Dependencies}} Manifest
 * @typedef {{directory: string, manifest: Manifest}} PackageInfo
 */
/**
 * @param {string} file
 * @returns {Manifest}
 */
function readManifest(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function discoverModernPackages() {
  /** @type {Map<string, PackageInfo>} */
  const packages = new Map();
  /** @param {string} directory */
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        ['node_modules', 'dist', 'compiled', '.git'].includes(entry.name)
      )
        continue;
      const child = join(directory, entry.name);
      const packageJson = join(child, 'package.json');
      if (existsSync(packageJson)) {
        const manifest = readManifest(packageJson);
        if (manifest.name?.startsWith('@modern-js/') === true)
          packages.set(manifest.name, { directory: child, manifest });
      } else visit(child);
    }
  };
  visit(join(root, 'packages'));
  return packages;
}

/**
 * @param {ReadonlyMap<string, PackageInfo>} packages
 */
function firstPartyClosure(packages) {
  const queue = ['@modern-js/runtime', '@modern-js/plugin-tanstack'];
  /** @type {Map<string, PackageInfo>} */
  const result = new Map();
  for (const name of queue) {
    if (result.has(name)) continue;
    const packageInfo = packages.get(name);
    assert.ok(packageInfo, `missing workspace package ${name}`);
    result.set(name, packageInfo);
    for (const dependencyBlock of [
      packageInfo.manifest.dependencies,
      packageInfo.manifest.optionalDependencies,
      packageInfo.manifest.peerDependencies,
    ]) {
      for (const dependency of Object.keys(dependencyBlock ?? {})) {
        if (dependency.startsWith('@modern-js/') && packages.has(dependency))
          queue.push(dependency);
      }
    }
  }
  return result;
}

/**
 * @param {PackageInfo} packageInfo
 * @param {string} tarballsDirectory
 */
function packPackage(packageInfo, tarballsDirectory) {
  const declaredEntries = [
    packageInfo.manifest.main,
    packageInfo.manifest.module,
    packageInfo.manifest.types,
  ].filter(entry => typeof entry === 'string');
  assert.ok(
    existsSync(join(packageInfo.directory, 'dist')) ||
      declaredEntries.some(entry =>
        existsSync(join(packageInfo.directory, entry)),
      ),
    `${packageInfo.manifest.name} has no built dist or declared package entry`,
  );
  const before = new Set(
    readdirSync(tarballsDirectory).filter(entry => entry.endsWith('.tgz')),
  );
  const result = spawnSync(
    pnpm,
    ['pack', '--pack-destination', tarballsDirectory],
    {
      cwd: packageInfo.directory,
      encoding: 'utf8',
      timeout: 180_000,
    },
  );
  assert.equal(
    result.status,
    0,
    `${packageInfo.manifest.name} pnpm pack failed\n${result.stdout}\n${result.stderr}`,
  );
  const created = readdirSync(tarballsDirectory).filter(
    entry => entry.endsWith('.tgz') && !before.has(entry),
  );
  assert.equal(
    created.length,
    1,
    `${packageInfo.manifest.name} pnpm pack did not create exactly one tarball`,
  );
  assert.ok(created[0]);
  return join(tarballsDirectory, created[0]);
}

/**
 * @param {string} name
 * @param {string} fromDirectory
 */
function installedVersion(name, fromDirectory) {
  const require = createRequire(join(fromDirectory, 'package.json'));
  const manifestPath = require.resolve(`${name}/package.json`);
  const { version } = readManifest(manifestPath);
  assert.ok(version, `Missing version for ${name}`);
  return version;
}

/**
 * @param {string} consumerDirectory
 * @param {string} configName
 */
function compile(consumerDirectory, configName) {
  const invocation = tsgoInvocation.createTsgoInvocation({
    requireFrom: createRequire(import.meta.url),
    args: ['--project', join(consumerDirectory, configName)],
  });
  const result = spawnSync(invocation.command, invocation.argv, {
    cwd: consumerDirectory,
    encoding: 'utf8',
    timeout: 120_000,
    shell: invocation.shell,
  });
  return {
    ...result,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

/**
 * @param {string} consumerDirectory
 * @param {string} fileName
 * @param {string} sourceFileName
 */
function writeCompilerConfig(consumerDirectory, fileName, sourceFileName) {
  writeFileSync(
    join(consumerDirectory, fileName),
    `${JSON.stringify(
      {
        compilerOptions: {
          lib: ['DOM', 'ESNext'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noUncheckedSideEffectImports: true,
          noEmit: true,
          skipLibCheck: false,
          strict: true,
          target: 'ES2024',
          jsx: 'react-jsx',
          types: ['node', 'react', 'react-dom'],
        },
        include: [sourceFileName],
      },
      null,
      2,
    )}\n`,
  );
}

test('packed runtime registry and TanStack runtime declarations resolve for a TypeScript consumer', {
  skip:
    (process.env['ULTRAMODERN_RELEASE_LANE'] ?? '') === '' &&
    'release-lane only: performs a real pnpm pack + registry install',
}, () => {
  const fixture = realpathSync(
    mkdtempSync(join(tmpdir(), 'packed-runtime-consumer-')),
  );
  const tarballsDirectory = join(fixture, 'tarballs');
  const consumerDirectory = join(fixture, 'consumer');
  const packages = discoverModernPackages();
  const closure = firstPartyClosure(packages);

  try {
    mkdirSync(tarballsDirectory, { recursive: true });
    mkdirSync(consumerDirectory, { recursive: true });

    /** @type {Map<string, string>} */
    const tarballs = new Map();
    for (const [name, packageInfo] of closure)
      tarballs.set(name, packPackage(packageInfo, tarballsDirectory));

    const overrides = Object.fromEntries(
      [...tarballs].map(([name, tarball]) => [
        name,
        `file:${relative(consumerDirectory, tarball)}`,
      ]),
    );
    const dependencies = { ...overrides };
    // The consumer opts out of implicit peers. Use the same authenticated
    // router pair as the owning plugin rather than registry substitutes.
    const tanstack = packages.get('@modern-js/plugin-tanstack');
    assert.ok(tanstack);
    for (const name of ['@tanstack/react-router', '@tanstack/router-core']) {
      /** @type {string | undefined} */
      const request = tanstack.manifest.devDependencies?.[name];
      assert.ok(request, `Missing router fixture dependency: ${name}`);
      dependencies[name] = request;
    }
    dependencies['react'] = installedVersion('react', tanstack.directory);
    dependencies['react-dom'] = installedVersion(
      'react-dom',
      tanstack.directory,
    );
    const devDependencies = {
      '@types/node': installedVersion('@types/node', tanstack.directory),
      '@types/react': installedVersion('@types/react', tanstack.directory),
      '@types/react-dom': installedVersion(
        '@types/react-dom',
        tanstack.directory,
      ),
    };

    writeFileSync(
      join(consumerDirectory, 'package.json'),
      `${JSON.stringify(
        {
          name: 'packed-runtime-consumer',
          private: true,
          type: 'module',
          dependencies,
          devDependencies,
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(consumerDirectory, 'pnpm-workspace.yaml'),
      stringify({
        packages: ['.'],
        overrides,
        minimumReleaseAge: 0,
      }),
    );

    const install = spawnSync(
      pnpm,
      [
        'install',
        '--ignore-scripts',
        '--no-frozen-lockfile',
        '--prefer-offline',
        '--config.auto-install-peers=false',
      ],
      {
        cwd: consumerDirectory,
        encoding: 'utf8',
        timeout: 300_000,
      },
    );
    assert.equal(
      install.status,
      0,
      `packed consumer install failed\n${install.stdout}\n${install.stderr}`,
    );
    /** @type {{packages?: Record<string, {resolution?: {tarball?: string}}>}} */
    const lockfile = parse(
      readFileSync(join(consumerDirectory, 'pnpm-lock.yaml'), 'utf8'),
    );
    const resolvedPackages = Object.entries(lockfile.packages ?? {});
    for (const [name, tarball] of Object.entries(overrides)) {
      const resolved = resolvedPackages.filter(([key]) =>
        key.startsWith(`${name}@`),
      );
      assert.ok(
        resolved.length,
        `${name} is missing from the installed closure`,
      );
      for (const [key, entry] of resolved) {
        assert.equal(entry.resolution?.tarball, tarball, `${key} provenance`);
      }
    }

    writeFileSync(
      join(consumerDirectory, 'positive.ts'),
      `import '@modern-js/runtime/registry';
import '@modern-js/runtime/registry/shell';
import {
  getModernTanstackRouterFastDefaults,
  Link,
  NavLink,
  Outlet,
  tanstackRouterPlugin,
  type RouterConfig,
} from '@modern-js/plugin-tanstack/runtime';

const config: RouterConfig = { routesConfig: { routes: [] } };
getModernTanstackRouterFastDefaults(config);
tanstackRouterPlugin(config);
void [Link, NavLink, Outlet];
`,
    );
    writeCompilerConfig(
      consumerDirectory,
      'tsconfig-positive.json',
      'positive.ts',
    );
    const positive = compile(consumerDirectory, 'tsconfig-positive.json');
    assert.equal(positive.status, 0, positive.output);
  } finally {
    rmSync(fixture, { force: true, recursive: true });
  }
});
