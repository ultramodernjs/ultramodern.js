// Consumer: publish-bleedingdev.yml version-preserving sidecar staging lane.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const makeTempDir = () =>
  fs.mkdtempSync(
    path.join(
      process.env['OWNED_TEMP_DIR'] ?? os.tmpdir(),
      'modern-sidecar-publish-',
    ),
  );

/** @param {string} filePath @param {unknown} value */
const writeJson = (filePath, value) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
};

/** @param {string} filePath */
const writeFile = (filePath, contents = 'fixture\n') => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
};

const fixtureRoots = [
  'packages/sidecar/ipx',
  'packages/sidecar/leaf',
  'packages/sidecar/dependent',
];

const importSidecars = async () => {
  const sidecars = await import(
    '../lib/prepare-bleedingdev-packages/sidecars.mjs'
  );
  return {
    ...sidecars,
    /** @param {string} root */
    collectSidecarPackages: (root, options = {}) =>
      sidecars.collectSidecarPackages(root, {
        roots: fixtureRoots,
        ...options,
      }),
  };
};

const ipxManifest = (overrides = {}) => ({
  name: '@bleedingdev/ipx',
  version: '3.2.0',
  license: 'MIT',
  bin: './bin/ipx.mjs',
  dependencies: {
    sharp: '^0.35.3',
  },
  publishConfig: { access: 'public' },
  ...overrides,
});

const leafManifest = (overrides = {}) => ({
  name: '@bleedingdev/leaf',
  version: '2.1.0',
  license: 'MIT',
  publishConfig: { access: 'public' },
  ...overrides,
});

const dependentManifest = (overrides = {}) => ({
  name: '@bleedingdev/dependent',
  version: '0.1.0',
  license: 'MIT',
  dependencies: {
    leaf: 'npm:@bleedingdev/leaf@2.1.0',
  },
  publishConfig: { access: 'public' },
  ...overrides,
});

const makeSidecarFixture = ({
  ipx = ipxManifest(),
  leaf = leafManifest(),
  dependent = dependentManifest(),
} = {}) => {
  const root = makeTempDir();
  writeJson(path.join(root, 'packages/sidecar/ipx/package.json'), ipx);
  writeFile(
    path.join(root, 'packages/sidecar/ipx/bin/ipx.mjs'),
    '#!/usr/bin/env node\n',
  );
  writeFile(
    path.join(root, 'packages/sidecar/ipx/dist/index.mjs'),
    'export {};\n',
  );
  writeJson(path.join(root, 'packages/sidecar/leaf/package.json'), leaf);
  writeJson(
    path.join(root, 'packages/sidecar/dependent/package.json'),
    dependent,
  );
  writeFile(
    path.join(root, 'packages/sidecar/dependent/dist/index.js'),
    'module.exports = {};\n',
  );
  return root;
};

const stagedImageManifest = (overrides = {}) => ({
  name: '@bleedingdev/modern-js-image',
  packageJson: {
    name: '@bleedingdev/modern-js-image',
    version: '3.8.3-ultramodern.9',
    dependencies: {
      '@modern-js/utils':
        'npm:@bleedingdev/modern-js-utils@3.8.3-ultramodern.9',
      '@rsbuild-image/core': '0.0.1-next.36',
      '@rsbuild-image/react': '0.0.1-next.36',
      ipx: 'npm:@bleedingdev/ipx@3.2.0',
      sharp: '^0.35.3',
      ...overrides,
    },
  },
});

const cohortTargetNames = new Set([
  '@bleedingdev/modern-js-image',
  '@bleedingdev/modern-js-utils',
]);

test('stable sidecars are collected and staged verbatim', async () => {
  const { collectSidecarPackages, stageSidecarPackage } =
    await importSidecars();
  const root = makeSidecarFixture();
  const sidecars = collectSidecarPackages(root);

  const stageDir = path.join(root, '.modern/bleedingdev-publish/sidecars');
  fs.mkdirSync(stageDir, { recursive: true });
  const staged = await Promise.all(
    sidecars.map(sidecar =>
      stageSidecarPackage(sidecar, stageDir, { repoRoot: root }),
    ),
  );

  for (const item of staged) {
    const stagedManifestPath = path.join(item.stagedDir, 'package.json');
    assert.equal(
      fs.readFileSync(stagedManifestPath, 'utf8'),
      fs.readFileSync(item.packageJsonPath, 'utf8'),
      `${item.name} must stage byte-identically`,
    );
  }
  const stagedIpx = staged.find(item => item.name === '@bleedingdev/ipx');
  assert.ok(stagedIpx);
  assert.ok(fs.existsSync(path.join(stagedIpx.stagedDir, 'bin/ipx.mjs')));
});

test('recipe-only sidecar closure records exact publication identities and alias edges', async () => {
  const sidecarsModule = await import(
    '../lib/prepare-bleedingdev-packages/sidecars.mjs'
  );
  const publication = await import(
    '../lib/prepare-bleedingdev-packages/sidecar-publication.mjs'
  );
  const sidecars = sidecarsModule.collectSidecarPackages();
  /** @type {{fork: {name: string, version: string}, manifestChanges: Record<string, Record<string, string>>}[]} */
  const recipes = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '../../ultramodern-supply/sidecars.json'),
      'utf8',
    ),
  );
  assert.equal(
    new Set(recipes.map(recipe => recipe.fork.name)).size,
    recipes.length,
    'recipes must have unique publication identities',
  );
  assert.deepEqual(
    sidecars.map(({ name, version }) => [name, version]).sort(),
    recipes.map(({ fork }) => [fork.name, fork.version]).sort(),
  );
  const manifests = new Map(
    sidecars.map(item => [item.name, item.packageJson]),
  );
  for (const { fork, manifestChanges } of recipes) {
    const manifest = manifests.get(fork.name);
    assert.ok(manifest);
    for (const [block, edges] of Object.entries(manifestChanges)) {
      assert.deepEqual(manifest[block], edges, `${fork.name} ${block}`);
    }
  }
  const ordered = sidecarsModule.sidecarPublishOrder(sidecars);
  sidecarsModule.validateAliasConsistency([], ordered);
  publication.assertSidecarPublishOrder(ordered);
  for (const sidecar of ordered) {
    publication.sidecarContentProjection(sidecar.packageJson, sidecar.name);
  }
});

test('prerelease sidecar versions are rejected', async () => {
  const { collectSidecarPackages } = await importSidecars();
  const root = makeSidecarFixture({
    ipx: ipxManifest({ version: '3.8.3-ultramodern.9' }),
  });

  assert.throws(
    () => collectSidecarPackages(root),
    /must be stable semver[\s\S]*prerelease/u,
  );
});

test('cohort-prefixed sidecar names are rejected', async () => {
  const { collectSidecarPackages } = await importSidecars();
  const root = makeSidecarFixture({
    ipx: ipxManifest({ name: '@bleedingdev/modern-js-ipx' }),
  });

  assert.throws(
    () => collectSidecarPackages(root),
    /must not carry the Modern\.js cohort prefix/u,
  );
});

test('non-bleedingdev sidecar names and non-public access are rejected', async () => {
  const { collectSidecarPackages } = await importSidecars();

  assert.throws(
    () =>
      collectSidecarPackages(
        makeSidecarFixture({ ipx: ipxManifest({ name: 'ipx' }) }),
      ),
    /must be named @bleedingdev\/<name>/u,
  );
  assert.throws(
    () =>
      collectSidecarPackages(
        makeSidecarFixture({ ipx: ipxManifest({ publishConfig: {} }) }),
      ),
    /publishConfig\.access "public"/u,
  );
  assert.throws(
    () =>
      collectSidecarPackages(
        makeSidecarFixture({
          dependent: dependentManifest({
            dependencies: { leaf: 'workspace:*' },
          }),
        }),
      ),
    /workspace protocol/u,
  );
});

test('alias targets must match a staged sidecar exactly', async () => {
  const { collectSidecarPackages, validateAliasConsistency } =
    await importSidecars();
  const sidecars = collectSidecarPackages(makeSidecarFixture());

  assert.doesNotThrow(() =>
    validateAliasConsistency([stagedImageManifest()], sidecars, {
      cohortTargetNames,
    }),
  );

  assert.throws(
    () =>
      validateAliasConsistency(
        [stagedImageManifest({ ipx: 'npm:@bleedingdev/ipx@3.1.0' })],
        sidecars,
        { cohortTargetNames },
      ),
    /pins npm:@bleedingdev\/ipx@3\.1\.0 but sidecar @bleedingdev\/ipx stages version 3\.2\.0/u,
  );

  assert.throws(
    () =>
      validateAliasConsistency(
        [
          stagedImageManifest({
            '@rsbuild-image/react':
              'npm:@bleedingdev/rsbuild-image-react@0.1.0',
          }),
        ],
        sidecars,
        { cohortTargetNames },
      ),
    /neither a staged sidecar nor a cohort package/u,
  );
});

test('repository consumers must pin the signed Redact alias', async () => {
  const { collectModernPackages, targetPackageName } = await import(
    '../lib/prepare-bleedingdev-packages/rewrite.mjs'
  );
  const { assertRepositoryRecipeConsumers } = await import(
    '../../ultramodern-supply/verify-sidecars.mjs'
  );
  const options = { scope: 'bleedingdev', prefix: 'modern-js-' };
  /** @type {{packageJson: {name: string, dependencies?: Record<string, string>}}[]} */
  const packages = collectModernPackages(options).packages;
  const published = packages.map(({ packageJson }) => ({
    ...packageJson,
    name: targetPackageName(packageJson.name, options),
  }));
  assertRepositoryRecipeConsumers(published);
  const appTools = published.find(
    item => item.name === '@bleedingdev/modern-js-ultramodern-app-tools',
  );
  assert.ok(appTools?.dependencies);
  assert.equal(
    appTools.dependencies['@tanstack/redact'],
    'npm:@bleedingdev/tanstack-redact@0.3.5',
  );
  appTools.dependencies = {
    ...appTools.dependencies,
    '@tanstack/redact': '0.3.1',
  };
  assert.throws(
    () => assertRepositoryRecipeConsumers(published),
    /dependencies\.@tanstack\/redact is 0\.3\.1; declare npm:@bleedingdev\/tanstack-redact@0\.3\.5 in source/u,
  );
});

test('the staged Redact sidecar packs the reviewed stream marker', async () => {
  const { collectSidecarPackages, packStagedSidecar, stageSidecarPackages } =
    await import('../lib/prepare-bleedingdev-packages/sidecars.mjs');
  const { inspectNpmTarball } = await import(
    '../lib/prepare-bleedingdev-packages/release-artifacts.mjs'
  );
  const directory = makeTempDir();
  try {
    const staged = await stageSidecarPackages(
      collectSidecarPackages().filter(
        item => item.name === '@bleedingdev/tanstack-redact',
      ),
      directory,
    );
    assert.ok(staged[0]);
    const packed = packStagedSidecar(
      staged[0],
      path.join(directory, 'tarballs'),
    );
    const inspection = inspectNpmTarball(
      fs.readFileSync(path.join(directory, packed.artifact.tarballPath)),
    );
    assert.equal(inspection.packageJson.name, '@bleedingdev/tanstack-redact');
    assert.equal(inspection.packageJson.version, '0.3.5');
    const stream = inspection.fileContents.get('dist/server/stream.js');
    assert.ok(stream);
    assert.equal(
      stream.toString().split('\n')[0],
      '// ultramodern-redact-patch: v1',
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('staging changes no third-party dependency edge of a cohort package', async () => {
  const { collectModernPackages, rewritePackageJson } = await import(
    '../lib/prepare-bleedingdev-packages/rewrite.mjs'
  );
  const options = {
    homepage: 'https://github.com/ultramodernjs/ultramodern.js#readme',
    bugsUrl: 'https://github.com/ultramodernjs/ultramodern.js/issues',
    repositoryUrl: 'git+https://github.com/ultramodernjs/ultramodern.js.git',
    dependencyVersion: '3.9.0-ultramodern.99',
    prefix: 'modern-js-',
    scope: 'bleedingdev',
    version: '3.9.0-ultramodern.99',
  };
  const { packages, sourceNames } = collectModernPackages(options);
  for (const { packageJson: source } of packages) {
    /** @type {Parameters<typeof rewritePackageJson>[0]} */
    const staged = structuredClone(source);
    rewritePackageJson(staged, source.name, options, sourceNames);
    /** @type {('dependencies' | 'optionalDependencies' | 'peerDependencies')[]} */
    const blocks = ['dependencies', 'optionalDependencies', 'peerDependencies'];
    for (const block of blocks) {
      for (const [name, specifier] of Object.entries(source[block] ?? {})) {
        if (name.startsWith('@modern-js/')) continue;
        assert.equal(
          staged[block]?.[name],
          specifier,
          `${source.name} ${block}.${name}`,
        );
      }
    }
  }
});

test('sidecar-internal aliases are validated and ordered before their dependents', async () => {
  const {
    collectSidecarPackages,
    validateAliasConsistency,
    writeSidecarStagingManifest,
    stageSidecarPackage,
  } = await importSidecars();

  const mismatched = collectSidecarPackages(
    makeSidecarFixture({
      dependent: dependentManifest({
        dependencies: { leaf: 'npm:@bleedingdev/leaf@2.0.2' },
      }),
    }),
  );
  assert.throws(
    () => validateAliasConsistency([], mismatched, { cohortTargetNames }),
    /pins npm:@bleedingdev\/leaf@2\.0\.2/u,
  );

  const root = makeSidecarFixture();
  const sidecars = collectSidecarPackages(root);
  const outDir = path.join(root, '.modern/bleedingdev-publish');
  const stageDir = path.join(outDir, 'sidecars');
  fs.mkdirSync(stageDir, { recursive: true });
  const staged = await Promise.all(
    sidecars.map(sidecar =>
      stageSidecarPackage(sidecar, stageDir, { repoRoot: root }),
    ),
  );
  const { manifestPath } = writeSidecarStagingManifest(outDir, staged, {
    publishBefore: '@bleedingdev/modern-js-image',
  });
  /** @type {{publishBefore: string, publishOrder: string[], packages: {name: string, version: string}[]}} */
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.publishBefore, '@bleedingdev/modern-js-image');
  assert.deepEqual(
    manifest.publishOrder.filter(name => name !== '@bleedingdev/ipx'),
    ['@bleedingdev/leaf', '@bleedingdev/dependent'],
  );
  assert.deepEqual(
    manifest.packages.map(item => item.name),
    manifest.publishOrder,
  );
  assert.deepEqual(
    manifest.packages.map(item => `${item.name}@${item.version}`).sort(),
    [
      '@bleedingdev/dependent@0.1.0',
      '@bleedingdev/ipx@3.2.0',
      '@bleedingdev/leaf@2.1.0',
    ],
  );
});

test('object-form sidecar bins must still expose the upstream CLI name', async () => {
  const { collectSidecarPackages } = await importSidecars();

  assert.doesNotThrow(() =>
    collectSidecarPackages(
      makeSidecarFixture({
        ipx: ipxManifest({
          name: '@bleedingdev/mf-cli',
          bin: { mf: './bin/ipx.mjs' },
        }),
      }),
    ),
  );
  assert.throws(
    () =>
      collectSidecarPackages(
        makeSidecarFixture({
          ipx: ipxManifest({
            name: '@bleedingdev/mf-cli',
            bin: { 'mf-cli': './bin/ipx.mjs' },
          }),
        }),
      ),
    /must expose the 'mf' bin/u,
  );
  assert.throws(
    () =>
      collectSidecarPackages(
        makeSidecarFixture({
          ipx: ipxManifest({ name: '@bleedingdev/mf-cli', bin: undefined }),
        }),
      ),
    /must keep the upstream 'mf' bin/u,
  );
});

test('release rewriting rejects npm: alias targets that point at upstream names', async () => {
  const { rewritePackageJson } = await import(
    '../lib/prepare-bleedingdev-packages/rewrite.mjs'
  );
  const options = {
    bugsUrl: 'https://github.com/BleedingDev/ultramodern.js/issues',
    dependencyVersion: '3.8.3-ultramodern.9',
    homepage: 'https://github.com/BleedingDev/ultramodern.js',
    prefix: 'modern-js-',
    repositoryUrl: 'git+https://github.com/BleedingDev/ultramodern.js.git',
    scope: 'bleedingdev',
    version: '3.8.3-ultramodern.9',
  };
  const sourceNames = new Set(['@modern-js/image', '@modern-js/utils']);

  assert.throws(
    () =>
      rewritePackageJson(
        {
          name: '@modern-js/image',
          version: '3.8.3',
          dependencies: {
            'image-utils': 'npm:@modern-js/utils@3.8.3',
          },
        },
        '@modern-js/image',
        options,
        sourceNames,
      ),
    /alias specifier npm:@modern-js\/utils@3\.8\.3[\s\S]*never npm: alias targets/u,
  );

  assert.throws(
    () =>
      rewritePackageJson(
        {
          name: '@modern-js/image',
          version: '3.8.3',
          peerDependencies: {
            '@modern-js/utils': 'npm:@modern-js/utils@^3.8.3',
          },
        },
        '@modern-js/image',
        options,
        sourceNames,
      ),
    /peerDependencies\.@modern-js\/utils/u,
  );
});

test('--include-sidecars is opt-in, staging-only, and leaves defaults untouched', async () => {
  const { parseArgs } = await import(
    '../lib/prepare-bleedingdev-packages/options.mjs'
  );

  const baseline = parseArgs(['--version', '3.8.3-ultramodern.9']);
  assert.equal(baseline.includeSidecars, false);

  const withSidecars = parseArgs([
    '--version',
    '3.8.3-ultramodern.9',
    '--include-sidecars',
  ]);
  assert.equal(withSidecars.includeSidecars, true);

  assert.throws(
    () =>
      parseArgs([
        '--version',
        '3.8.3-ultramodern.9',
        '--include-sidecars',
        '--publish',
      ]),
    /staging-only flag/u,
  );
  assert.throws(
    () =>
      parseArgs([
        '--version',
        '3.8.3-ultramodern.9',
        '--include-sidecars',
        '--publish-existing',
      ]),
    /staging-only flag/u,
  );
  assert.throws(
    () =>
      parseArgs([
        '--version',
        '3.8.3-ultramodern.9',
        '--include-sidecars=true',
      ]),
    /Unknown argument: --include-sidecars=true/u,
  );
});
