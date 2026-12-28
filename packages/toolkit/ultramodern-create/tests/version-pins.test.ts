import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { yaml } from '@modern-js/utils';
import { ULTRAMODERN_WORKSPACE_MODERN_PACKAGES } from '../src/ultramodern-package-source';
import {
  assertReleaseCohortAliasRequest,
  assertReleaseCohortPackageSource,
  parseUltramodernReleaseCohort,
} from '../src/ultramodern-release-cohort';
import { generateUltramodernWorkspace } from '../src/ultramodern-workspace';
import { readSupportArtifacts } from '../src/ultramodern-workspace/package-source';
import { ULTRAMODERN_WORKSPACE_POLICY } from '../src/ultramodern-workspace/policy';
import { readBundledFrameworkManifests } from '../src/ultramodern-workspace/tooling-support';
import { assertWorkspaceDependencyOverrides } from '../src/ultramodern-workspace/validation/workspace';
import { BRACES_FORK_VERSION } from '../src/ultramodern-workspace/versions';
import { createPublishedCreateFixture } from './helpers/published-create-fixture.mjs';

function cohort() {
  return parseUltramodernReleaseCohort({
    aliases: { '@modern-js/runtime': '@bleedingdev/modern-js-runtime' },
    packages: [
      {
        sourceName: '@modern-js/runtime',
        targetName: '@bleedingdev/modern-js-runtime',
        version: '3.9.0',
      },
    ],
    release: { tag: 'latest', version: '3.9.0' },
    schema: 'bleedingdev.ultramodern.release-cohort',
    schemaVersion: 2,
    sidecars: [],
    source: { commit: 'a'.repeat(40), repository: 'https://example.test/repo' },
  });
}

test('local source generation uses native workspace requests without copied release state', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'um-native-source-'));
  const workspaceDir = path.join(tempRoot, 'workspace');
  try {
    await generateUltramodernWorkspace({
      targetDir: workspaceDir,
      packageName: 'workspace',
      modernVersion: '3.2.1',
      enableTailwind: true,
      packageSource: { strategy: 'workspace' },
    });
    const policy = yaml.load(
      fs.readFileSync(path.join(workspaceDir, 'pnpm-workspace.yaml'), 'utf8'),
    ) as Record<string, any>;
    const manifest = JSON.parse(
      fs.readFileSync(path.join(workspaceDir, 'package.json'), 'utf8'),
    );
    assert.equal(
      manifest.devDependencies['@modern-js/ultramodern-create'],
      'workspace:*',
    );
    assert.equal(policy['minimumReleaseAge'], 0);
    assert.equal(Object.hasOwn(policy, 'minimumReleaseAgeExclude'), false);
    assert.deepEqual(
      policy['lockfile'],
      ULTRAMODERN_WORKSPACE_POLICY.pnpm.lockfile,
    );
    assert.deepEqual(
      policy['skills'],
      ULTRAMODERN_WORKSPACE_POLICY.pnpm.skills,
    );
    assert.equal(policy['linkWorkspacePackages'], true);
    assert.equal(policy['injectWorkspacePackages'], true);
    assert.equal(
      fs.existsSync(path.join(workspaceDir, '.modernjs/ultramodern.json')),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(workspaceDir, '.modernjs/release-cohort.json')),
      false,
    );
    assert.equal(fs.existsSync(path.join(workspaceDir, 'patches')), false);
    const support = readSupportArtifacts(manifest);
    assert(support);
    assert.deepEqual(policy['packageExtensions'], {
      '@rslib/core@1.0.7': {
        peerDependencies: {
          'rsbuild-plugin-dts': support.packages['rsbuild-plugin-dts'].version,
        },
      },
    });
    assert.deepEqual(
      policy['overrides'],
      ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('installed producer cohort rejects wrong release and alias identity', () => {
  const expected = cohort();
  assert.doesNotThrow(() =>
    assertReleaseCohortPackageSource(expected, {
      strategy: 'install',
      modernPackageVersion: '3.9.0',
      aliasScope: 'bleedingdev',
      aliasPackageNamePrefix: 'modern-js-',
    }),
  );
  assert.throws(
    () =>
      assertReleaseCohortPackageSource(expected, {
        strategy: 'install',
        modernPackageVersion: '3.8.9',
        aliasScope: 'bleedingdev',
        aliasPackageNamePrefix: 'modern-js-',
      }),
    /does not match authenticated release cohort/u,
  );
  assert.throws(
    () =>
      assertReleaseCohortPackageSource(expected, {
        strategy: 'install',
        modernPackageVersion: '3.9.0',
        aliasScope: 'untrusted',
        aliasPackageNamePrefix: 'modern-js-',
      }),
    /aliases rebind/u,
  );
});

test('local source generation rejects an explicit install request', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'um-install-source-'));
  const workspaceDir = path.join(tempRoot, 'workspace');
  try {
    await assert.rejects(
      async () =>
        await generateUltramodernWorkspace({
          targetDir: workspaceDir,
          packageName: 'workspace',
          modernVersion: '3.2.1',
          packageSource: { strategy: 'install', modernPackageVersion: '3.2.1' },
        }),
      /local @modern-js\/ultramodern-create source checkout cannot satisfy an explicit install/u,
    );
    assert.equal(fs.existsSync(workspaceDir), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('an installed create package admits fresh arbitrary dependencies and authenticates its cohort', async () => {
  const packageRoot = path.resolve(__dirname, '..');
  const installRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'um-installed-producer-')),
  );
  const installed = path.join(
    installRoot,
    '@bleedingdev/modern-js-ultramodern-create',
  );
  const tempRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'um-installed-cohort-')),
  );
  try {
    fs.mkdirSync(installed, { recursive: true });
    for (const entry of ['template', 'template-workspace', 'templates']) {
      fs.cpSync(path.join(packageRoot, entry), path.join(installed, entry), {
        recursive: true,
      });
    }
    const version = '3.9.0-ultramodern.17';
    const recipes = JSON.parse(
      fs.readFileSync(
        new URL(
          '../../../../scripts/ultramodern-supply/sidecars.json',
          import.meta.url,
        ),
        'utf8',
      ),
    );
    const sidecars = recipes
      .map((recipe: { fork: { name: string; version: string } }) => recipe.fork)
      .sort((left: { name: string }, right: { name: string }) =>
        left.name.localeCompare(right.name),
      );
    // modern-js-utils is not a catalog entry: it arrives transitively at the
    // same cohort version and must retain authenticated identity.
    const installedCohort = parseUltramodernReleaseCohort(
      createPublishedCreateFixture({
        installed,
        version,
        sidecars,
        requiredPackages: ULTRAMODERN_WORKSPACE_MODERN_PACKAGES,
      }),
    );
    // Exercise current source even when local dist predates the physical-owner
    // resolver. Every reached owner and exact alias edge must authenticate.
    const owners = readBundledFrameworkManifests(installed, installedCohort);
    assert(owners.has('@modern-js/utils'));
    assert(owners.has('@modern-js/renderer-solid'));
    const generateEnv = { ...process.env };
    delete generateEnv['NODE_PATH'];
    const generate = (workspace: string, modernPackageVersion: string) =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { generateUltramodernWorkspace } = await import(process.argv[1]);
generateUltramodernWorkspace(JSON.parse(process.argv[2]));`,
          pathToFileURL(
            path.join(
              installed,
              'dist/esm-node/ultramodern-workspace/public-api.js',
            ),
          ).href,
          JSON.stringify({
            targetDir: path.join(tempRoot, workspace),
            packageName: workspace,
            modernVersion: version,
            generateAgentFiles: false,
            packageSource: { strategy: 'install', modernPackageVersion },
          }),
        ],
        { cwd: tempRoot, encoding: 'utf8', env: generateEnv },
      );

    const created = generate('fresh', version);
    assert.equal(created.status, 0, created.stderr);
    const policy = yaml.load(
      fs.readFileSync(path.join(tempRoot, 'fresh/pnpm-workspace.yaml'), 'utf8'),
    ) as Record<string, any>;
    assert.equal(policy['minimumReleaseAge'], 0);
    for (const key of [
      'minimumReleaseAgeExclude',
      'minimumReleaseAgeStrict',
      'minimumReleaseAgeIgnoreMissingTime',
    ])
      assert.equal(Object.hasOwn(policy, key), false);
    assert.deepEqual(
      policy['overrides'],
      ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides,
    );
    assert.equal(policy['trustPolicy'], 'no-downgrade');
    assert.equal(policy['trustPolicyIgnoreAfter'], 1440);
    assert.deepEqual(policy['lockfile'], { includeResolutionSettings: true });
    assert.deepEqual(policy['skills'], { dirs: [] });
    assert.equal(policy['linkWorkspacePackages'], undefined);
    assert.equal(policy['injectWorkspacePackages'], undefined);
    assert.equal(
      policy['catalogs'].ultramodern['@modern-js/runtime'],
      `npm:@bleedingdev/modern-js-runtime@${version}`,
    );

    // Fresh registry fixtures exercise admission independently of package identity.
    const sdk = sidecars.find(
      (item: { name: string }) => item.name === '@bleedingdev/mf-sdk',
    );
    const modern = sidecars.find(
      (item: { name: string }) => item.name === '@bleedingdev/mf-modern-js-v3',
    );
    assert(
      sdk && modern,
      'Canonical MF sidecars are required for the transitive dependency proof',
    );
    const definitions = [
      ...sidecars
        .filter((item: { name: string }) =>
          [
            '@bleedingdev/braces',
            '@bleedingdev/mf-modern-js-v3',
            '@bleedingdev/mf-sdk',
          ].includes(item.name),
        )
        .map((item: { name: string; version: string }) => ({
          ...item,
          ...(item === modern
            ? {
                dependencies: {
                  '@module-federation/sdk': `npm:${sdk.name}@${sdk.version}`,
                },
              }
            : {}),
        })),
      { name: '@bleedingdev/modern-js-utils', version },
      { name: 'arbitrary-fresh-dependency', version: '1.0.0' },
    ];
    const snapshots = definitions.map(definition => {
      const dir = path.join(
        tempRoot,
        'registry-fixtures',
        definition.name.replaceAll('/', '__'),
      );
      fs.mkdirSync(dir, { recursive: true });
      const packageJson = { ...definition, license: 'MIT' };
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify(packageJson),
      );
      const result = JSON.parse(
        execFileSync('npm', ['pack', '--ignore-scripts', '--json'], {
          cwd: dir,
          encoding: 'utf8',
        }),
      )[0];
      const bytes = fs.readFileSync(path.join(dir, result.filename));
      return {
        ...definition,
        packageJson,
        bytes,
        integrity: `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`,
        shasum: crypto.createHash('sha1').update(bytes).digest('hex'),
      };
    });
    const { startSidecarRegistry } = await import(
      '../../../../scripts/ultramodern-publish/qualify-sidecar-bundle.mjs'
    );
    const registry = await startSidecarRegistry(snapshots);
    try {
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (/^(?:npm_config_|pnpm_config_)/iu.test(key)) delete env[key];
      }
      const consumer = path.join(tempRoot, 'native-consumer');
      fs.mkdirSync(consumer);
      // Scoped registry configuration otherwise wins over --registry. This
      // routes fixtures only; the generated native dependency policy stays intact.
      fs.writeFileSync(
        path.join(consumer, '.npmrc'),
        `@bleedingdev:registry=${registry.registryUrl}\n`,
      );
      fs.copyFileSync(
        path.join(tempRoot, 'fresh/pnpm-workspace.yaml'),
        path.join(consumer, 'pnpm-workspace.yaml'),
      );
      fs.writeFileSync(
        path.join(consumer, 'package.json'),
        JSON.stringify({
          private: true,
          dependencies: {
            '@modern-js/utils': `npm:@bleedingdev/modern-js-utils@${version}`,
            '@module-federation/modern-js-v3': `npm:${modern.name}@${modern.version}`,
            braces: '3.0.3',
          },
        }),
      );
      const installArgs = [
        'install',
        '--registry',
        registry.registryUrl,
        '--store-dir',
        path.join(tempRoot, 'fresh-store'),
      ];
      // A temporary cwd can make a version-manager shim select another pnpm.
      // Reuse the executable that launched the tests and understands this policy.
      const pnpm = process.env['npm_execpath'];
      assert(pnpm, 'Run the native dependency policy proof through pnpm');
      await promisify(execFile)(pnpm, installArgs, {
        cwd: consumer,
        env,
        maxBuffer: 1024 * 1024,
      });
      const lockfile = path.join(consumer, 'pnpm-lock.yaml');
      const locked = fs.readFileSync(lockfile, 'utf8');
      const frozenArgs = [...installArgs, '--offline', '--frozen-lockfile'];
      await promisify(execFile)(pnpm, frozenArgs, { cwd: consumer, env });
      assert.equal(fs.readFileSync(lockfile, 'utf8'), locked);
      const drift = spawnSync(
        pnpm,
        [...frozenArgs, '--config.linkWorkspacePackages=true'],
        {
          cwd: consumer,
          env,
          encoding: 'utf8',
        },
      );
      assert.notEqual(drift.status, 0);
      assert.match(
        drift.stdout + drift.stderr,
        /ERR_PNPM_LOCKFILE_CONFIG_MISMATCH[\s\S]*settings\.linkWorkspacePackages/u,
      );
      assert.equal(
        JSON.parse(
          fs.readFileSync(
            path.join(consumer, 'node_modules/braces/package.json'),
            'utf8',
          ),
        ).name,
        '@bleedingdev/braces',
      );
      assert(
        registry.servedTarballs.has(sdk.name),
        'A freshly dated transitive SDK must install under the producer policy',
      );
      assert.equal(
        JSON.parse(
          fs.readFileSync(
            path.join(consumer, 'node_modules/@modern-js/utils/package.json'),
            'utf8',
          ),
        ).version,
        version,
      );
      fs.writeFileSync(
        path.join(consumer, 'package.json'),
        JSON.stringify({
          private: true,
          dependencies: { 'arbitrary-fresh-dependency': '1.0.0' },
        }),
      );
      const metadata = await (
        await fetch(`${registry.registryUrl}arbitrary-fresh-dependency`)
      ).json();
      assert(Date.now() - Date.parse(metadata.time['1.0.0']) < 60_000);
      await promisify(execFile)(
        pnpm,
        [...installArgs, '--no-frozen-lockfile'],
        {
          cwd: consumer,
          env,
          maxBuffer: 1024 * 1024,
        },
      );
      assert.equal(
        JSON.parse(
          fs.readFileSync(
            path.join(
              consumer,
              'node_modules/arbitrary-fresh-dependency/package.json',
            ),
            'utf8',
          ),
        ).version,
        '1.0.0',
      );
    } finally {
      await registry.stop();
    }

    // The installed producer cannot authenticate another release, so a failed
    // generation must not publish a workspace with that release's catalog.
    const other = generate('other', '3.9.0-ultramodern.16');
    assert.equal(other.status, 1, other.stderr);
    assert.match(
      other.stderr,
      /(?:catalog request|owned alias) disagrees with the installed release cohort/u,
    );
    assert.equal(fs.existsSync(path.join(tempRoot, 'other')), false);
    const cohortPath = path.join(installed, 'release-cohort.json');
    const validProjection = JSON.parse(fs.readFileSync(cohortPath, 'utf8'));
    for (const name of [
      '@bleedingdev/braces',
      '@bleedingdev/mf-modern-js-v3',
    ]) {
      for (const missing of [false, true]) {
        const sidecars = validProjection.sidecars.flatMap(
          (item: { name: string; version: string }) =>
            item.name !== name
              ? [item]
              : missing
                ? []
                : [{ ...item, version: '0.0.0' }],
        );
        fs.writeFileSync(
          cohortPath,
          JSON.stringify({ ...validProjection, sidecars }),
        );
        const target = `drift-${name.split('/')[1]}-${missing}`;
        const drift = generate(target, version);
        assert.equal(drift.status, 1, drift.stderr);
        assert.match(
          drift.stderr,
          /owned alias disagrees with the installed release cohort/u,
        );
        assert.equal(fs.existsSync(path.join(tempRoot, target)), false);
      }
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(installRoot, { recursive: true, force: true });
  }
});

test('Braces producer policy matches the canonical reviewed sidecar', () => {
  const sidecars = JSON.parse(
    fs.readFileSync(
      new URL(
        '../../../../scripts/ultramodern-supply/sidecars.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const braces = sidecars.find(
    (sidecar: { id: string }) => sidecar.id === 'braces',
  );
  assert.equal(braces.fork.version, BRACES_FORK_VERSION);
  assert.equal(
    ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides['braces@>=3.0.0 <3.0.4'],
    `npm:${braces.fork.name}@${braces.fork.version}`,
  );
});

test('workspace validation permits newer dependency corrections', () => {
  const required = ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides;
  const dompurify = 'dompurify@>=3.0.0 <3.5.1';
  for (const corrections of [
    { [dompurify]: '3.6.0' },
    { 'dompurify@>=3.0.0 <3.5.1': '3.5.1' },
    { tar: '8.1.2' },
    { 'jsdom>undici@>7.0.0 <8.0.0': '7.31.0' },
    // Older majors the producer does not correct stay consumer-owned.
    { 'react-router@^7.0.0': '7.18.7' },
    { 'brace-expansion@^1.0.0': '1.1.21' },
    { 'brace-expansion@>=2.0.0 <3.0.0': '2.1.7' },
  ]) {
    assertWorkspaceDependencyOverrides({
      overrides: { ...required, ...corrections },
    });
  }
});

test('workspace validation requires all reviewed dependency corrections', () => {
  const required = ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides;
  assert.throws(
    () => assertWorkspaceDependencyOverrides({}),
    /must be an object/u,
  );
  for (const selector of Object.keys(required)) {
    const overrides: Record<string, string> = { ...required };
    delete overrides[selector];
    assert.throws(
      () => assertWorkspaceDependencyOverrides({ overrides }),
      /must be/u,
    );
    overrides[selector] = '0.0.0';
    assert.throws(
      () => assertWorkspaceDependencyOverrides({ overrides }),
      /must be/u,
    );
  }
});

test('workspace validation rejects extra overrides below the floor but permits unrelated overrides', () => {
  const required = ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides;
  assert.doesNotThrow(() =>
    assertWorkspaceDependencyOverrides({
      overrides: {
        ...required,
        'unrelated-package@<1.20.0': '1.20.0',
        'braces@3>foo': '1.0.0',
        'sharp@>=0.35.0 > unrelated': '2.0.0',
      },
    }),
  );
  for (const selector of [
    'braces',
    'braces@3',
    'braces@>3.0.0',
    'braces@>v3.0.0',
    'foo > braces@>=3.0.0',
    'micromatch@4>braces',
    'micromatch@4>braces@3',
    'sharp',
    'minimizer-webpack-plugin>sharp@0.35.4',
    'undici',
    'undici@7',
    'jsdom>undici@8',
    'body-parser',
    'express>body-parser',
    'dompurify',
    'mermaid>dompurify',
  ]) {
    assert.throws(
      () =>
        assertWorkspaceDependencyOverrides({
          overrides: { ...required, [selector]: '0.0.0' },
        }),
      /producer floor/u,
    );
  }
});

test('workspace validation rejects non-exact extra dependency corrections', () => {
  for (const value of [
    '^3.6.0',
    '3.6.0-beta.1',
    '3.6.0+build',
    'npm:dompurify@3.6.0',
    '-',
  ]) {
    assert.throws(
      () =>
        assertWorkspaceDependencyOverrides({
          overrides: {
            ...ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides,
            dompurify: value,
          },
        }),
      /override dompurify must be an exact version at or above the producer floor 3\.5\.1/u,
    );
  }
});

test('workspace validation rejects older majors that can reach corrected edges', () => {
  for (const [selector, value] of [
    ['react-router', '7.18.7'],
    ['react-router@>=7.0.0', '7.18.7'],
    ['react-router@>=7.0.0 <9.0.0', '7.18.7'],
    ['react-router@^7.0.0 || ^8.0.0', '7.18.7'],
  ] as const) {
    assert.throws(
      () =>
        assertWorkspaceDependencyOverrides({
          overrides: {
            ...ULTRAMODERN_WORKSPACE_POLICY.pnpm.overrides,
            [selector]: value,
          },
        }),
      /producer floor 8\.5\.3/u,
    );
  }
});

test('authenticated sidecar selectors reject foreign names, ranges and duplicate identities', () => {
  const good = { name: '@bleedingdev/braces', version: BRACES_FORK_VERSION };
  const projected = parseUltramodernReleaseCohort({
    ...cohort(),
    sidecars: [good],
  });
  assert.deepEqual(projected.sidecars, [good]);
  for (const sidecars of [
    [{ name: 'sharp', version: '0.35.5' }],
    [{ name: '@third-party/braces', version: '3.0.4' }],
    [{ ...good, version: '^3.0.4' }],
    [good, good],
    [{ name: '@bleedingdev/modern-js-runtime', version: '3.9.0' }],
    [{ name: '@bleedingdev/modern-js-injected', version: '3.9.0' }],
  ]) {
    assert.throws(() =>
      parseUltramodernReleaseCohort({ ...cohort(), sidecars }),
    );
  }
});

test('emitted owned aliases require exact authenticated cohort identities', () => {
  const producer = parseUltramodernReleaseCohort({
    ...cohort(),
    sidecars: [{ name: '@bleedingdev/braces', version: BRACES_FORK_VERSION }],
  });
  for (const request of [
    'workspace:*',
    'catalog:ultramodern',
    '0.35.5',
    'npm:@bleedingdev/modern-js-runtime@3.9.0',
    `npm:@bleedingdev/braces@${BRACES_FORK_VERSION}`,
  ])
    assert.doesNotThrow(() =>
      assertReleaseCohortAliasRequest(producer, request, 'dependency'),
    );
  for (const request of [
    'npm:@bleedingdev/braces@3.0.3',
    'npm:@bleedingdev/braces@^3.0.4',
    'npm:@bleedingdev/mf-sdk@2.6.0',
    'npm:@bleedingdev/modern-js-runtime@3.8.2',
  ])
    assert.throws(
      () => assertReleaseCohortAliasRequest(producer, request, 'dependency'),
      /owned alias disagrees/u,
    );
});
