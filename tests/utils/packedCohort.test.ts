import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePnpmLockfile } from '../../scripts/lib/parse-pnpm-lockfile.mjs';
import { inspectNpmTarball } from '../../scripts/ultramodern-publish/lib/prepare-bleedingdev-packages/release-artifacts.mjs';
import { startSidecarRegistry } from '../../scripts/ultramodern-publish/qualify-sidecar-bundle.mjs';
import {
  assertPackedRegistrySidecars,
  bleedingdevOverrides,
} from './generatedWorkspaceDependencies';
import { packTestSidecars, runPnpmAsync } from './runWithPrerequisites.mjs';

const recipes: Array<{ fork: { name: string; version: string } }> = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../../scripts/ultramodern-supply/sidecars.json'),
    'utf8',
  ),
);

test('the harness packs exactly the sidecars the release publishes', async () => {
  const outputDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'modern-test-sidecars-'),
  );
  try {
    const packed: Record<
      string,
      { tarball: string; version: string; integrity: string }
    > = await packTestSidecars(outputDir);
    expect(
      Object.fromEntries(
        Object.entries(packed).map(([name, { version }]) => [name, version]),
      ),
    ).toEqual(
      Object.fromEntries(recipes.map(({ fork }) => [fork.name, fork.version])),
    );
    for (const { tarball } of Object.values(packed)) {
      expect(fs.statSync(tarball).isFile()).toBe(true);
    }
    const braces = packed['@bleedingdev/braces'];
    if (braces === undefined) {
      throw new Error('Missing packed @bleedingdev/braces');
    }
    const bytes = fs.readFileSync(braces.tarball);
    const registry = await startSidecarRegistry([
      {
        name: '@bleedingdev/braces',
        version: braces.version,
        packageJson: JSON.parse(
          inspectNpmTarball(bytes).packageJsonBytes.toString('utf8'),
        ),
        bytes,
        integrity:
          'sha512-' + createHash('sha512').update(bytes).digest('base64'),
        shasum: createHash('sha1').update(bytes).digest('hex'),
      },
    ]);
    try {
      const consumer = path.join(outputDir, 'consumer');
      fs.mkdirSync(consumer);
      const options: Parameters<typeof runPnpmAsync>[1] = {
        cwd: consumer,
        stdio: 'pipe',
        env: {
          ...process.env,
          CI: 'true',
          PNPM_CONFIG_CACHE_DIR: path.join(outputDir, 'cache'),
          PNPM_CONFIG_STORE_DIR: path.join(outputDir, 'store'),
        },
      };
      fs.writeFileSync(
        path.join(consumer, 'package.json'),
        JSON.stringify({
          name: 'native-override-consumer',
          private: true,
          dependencies: { braces: '3.0.3' },
        }),
      );
      fs.writeFileSync(
        path.join(consumer, '.npmrc'),
        '@bleedingdev:registry=' + registry.registryUrl + '\n',
      );
      const policy =
        "packages: []\nminimumReleaseAge: 0\ntrustPolicy: no-downgrade\ntrustPolicyIgnoreAfter: 1440\nverifyDepsBeforeRun: error\npackageImportMethod: clone-or-copy\noverrides:\n  'braces@>=3.0.0 <3.0.4': 'npm:@bleedingdev/braces@" +
        braces.version +
        "'\n  'sharp@>=0.35.0 <0.35.6': '0.35.6'\n";
      fs.writeFileSync(path.join(consumer, 'pnpm-workspace.yaml'), policy);
      await runPnpmAsync(['install', '--ignore-scripts'], options);
      const lockPath = path.join(consumer, 'pnpm-lock.yaml');
      const lockBytes = fs.readFileSync(lockPath, 'utf8');
      const lock = parsePnpmLockfile(lockBytes);
      assertPackedRegistrySidecars(lock.packages, packed, registry.registryUrl);
      expect(
        fs.readFileSync(path.join(consumer, 'pnpm-workspace.yaml'), 'utf8'),
      ).toBe(policy);
      const assertInstalledBraces = () => {
        const installedRoot = fs.realpathSync(
          path.join(consumer, 'node_modules/braces'),
        );
        expect(
          installedRoot.startsWith(fs.realpathSync(consumer) + path.sep),
        ).toBe(true);
        for (const [file, expected] of inspectNpmTarball(bytes).fileContents) {
          const installed = path.join(installedRoot, file);
          expect(fs.lstatSync(installed).isFile()).toBe(true);
          expect(fs.readFileSync(installed).equals(expected)).toBe(true);
        }
      };
      assertInstalledBraces();
      await runPnpmAsync(
        ['install', '--frozen-lockfile', '--ignore-scripts', '--offline'],
        options,
      );
      for (const version of ['0.0.0', '99.0.0']) {
        fs.writeFileSync(
          path.join(consumer, 'pnpm-workspace.yaml'),
          policy.replace('braces@' + braces.version, 'braces@' + version),
        );
        await expect(
          runPnpmAsync(
            ['install', '--lockfile-only', '--ignore-scripts'],
            options,
          ),
        ).rejects.toThrow();
      }
      fs.writeFileSync(path.join(consumer, 'pnpm-workspace.yaml'), policy);
      // pnpm keys cached metadata by registry URL. Keep the scoped route in
      // this disposable consumer even after the registry stops serving it.
      await registry.stop();
      expect(registry.isClosed()).toBe(true);
      fs.rmSync(path.join(consumer, 'node_modules'), { recursive: true });
      await runPnpmAsync(
        ['install', '--frozen-lockfile', '--ignore-scripts', '--offline'],
        options,
      );
      expect(fs.readFileSync(lockPath, 'utf8')).toBe(lockBytes);
      assertInstalledBraces();
      await runPnpmAsync(
        [
          '--offline',
          'exec',
          process.execPath,
          '-e',
          `require('node:assert/strict').deepEqual(
            [require('braces/package.json').name, require('braces/package.json').version],
            ['@bleedingdev/braces', ${JSON.stringify(braces.version)}]
          );`,
        ],
        options,
      );
    } finally {
      await registry.stop();
    }
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
}, 300_000);

test('@bleedingdev edges resolve to packed tarballs scoped to their exact packed parent', () => {
  const parent = {
    name: '@modern-js/runtime',
    version: '3.8.2-ultramodern.1',
    dependencies: {
      '@module-federation/runtime': 'npm:@bleedingdev/mf-runtime@2.9.1',
      react: '19.2.0',
    },
    devDependencies: { '@bleedingdev/ipx': '3.2.2' },
  };
  expect(
    bleedingdevOverrides(parent, {
      '@bleedingdev/mf-runtime': {
        tarball: '/packed/mf-runtime.tgz',
        version: '2.9.1',
        integrity: '',
      },
      '@bleedingdev/ipx': {
        tarball: '/packed/ipx.tgz',
        version: '3.2.2',
        integrity: '',
      },
    }),
  ).toEqual({
    '@modern-js/runtime@3.8.2-ultramodern.1>@module-federation/runtime':
      'file:/packed/mf-runtime.tgz',
    '@modern-js/runtime@3.8.2-ultramodern.1>@bleedingdev/ipx':
      'file:/packed/ipx.tgz',
  });
});

test('an unpacked @bleedingdev dependency names the supply manifest to fix', () => {
  const parent = {
    name: '@modern-js/app-tools',
    version: '3.8.2',
    dependencies: {
      '@module-federation/node': 'npm:@bleedingdev/mf-node@2.7.51',
    },
  };
  expect(() => bleedingdevOverrides(parent, {})).toThrow(
    'Add it to scripts/ultramodern-supply/sidecars.json / staged cohort',
  );
  expect(() =>
    bleedingdevOverrides(parent, {
      '@bleedingdev/mf-node': {
        tarball: '/packed/mf-node.tgz',
        version: '2.7.50',
        integrity: '',
      },
    }),
  ).toThrow('packed @bleedingdev/mf-node: 2.7.50');
});

test('registry lock evidence rejects changed bytes, foreign registries and unaccepted versions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'packed-registry-lock-'));
  try {
    const tarball = path.join(root, 'braces.tgz');
    const bytes = Buffer.from('authenticated packed sidecar');
    fs.writeFileSync(tarball, bytes);
    const sidecars = {
      '@bleedingdev/braces': {
        tarball,
        version: '3.0.4',
        integrity: createHash('sha256').update(bytes).digest('hex'),
      },
    };
    const registry = 'http://127.0.0.1:12345/';
    const entry = {
      resolution: {
        tarball: registry + 'tarballs/%40bleedingdev%2Fbraces.tgz',
        integrity:
          'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      },
    };
    const key = '@bleedingdev/braces@3.0.4';
    expect(() =>
      assertPackedRegistrySidecars({ [key]: entry }, sidecars, registry),
    ).not.toThrow();
    expect(() =>
      assertPackedRegistrySidecars(
        { '@bleedingdev/braces@3.0.3': entry },
        sidecars,
        registry,
      ),
    ).toThrow('unaccepted sidecar');
    expect(() =>
      assertPackedRegistrySidecars({ [key]: entry }, {}, registry),
    ).toThrow('unaccepted sidecar');
    expect(() =>
      assertPackedRegistrySidecars(
        {
          [key]: {
            resolution: {
              ...entry.resolution,
              tarball: 'https://registry.npmjs.org/braces.tgz',
            },
          },
        },
        sidecars,
        registry,
      ),
    ).toThrow('escaped its packed registry');
    expect(() =>
      assertPackedRegistrySidecars(
        {
          [key]: {
            resolution: { ...entry.resolution, integrity: 'sha512-wrong' },
          },
        },
        sidecars,
        registry,
      ),
    ).toThrow('integrity drift');
    fs.writeFileSync(tarball, 'changed after preparation');
    expect(() =>
      assertPackedRegistrySidecars({ [key]: entry }, sidecars, registry),
    ).toThrow('Packed prerequisite changed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
