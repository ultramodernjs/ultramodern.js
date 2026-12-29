const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

/** @type {typeof import('../published-create-proof/acceptance-contract.mjs')} */
let acceptanceContract;
/** @type {typeof import('../published-create-proof/dependency-closure-audit.mjs')} */
let dependencyClosureAudit;
/** @type {typeof import('../published-create-proof/acceptance-assertions.mjs')} */
let acceptanceAssertions;
/** @type {typeof import('../published-create-proof/acceptance-profile.mjs')} */
let acceptanceProfile;

test.before(async () => {
  acceptanceContract = await import(
    '../published-create-proof/acceptance-contract.mjs'
  );
  dependencyClosureAudit = await import(
    '../published-create-proof/dependency-closure-audit.mjs'
  );
  acceptanceAssertions = await import(
    '../published-create-proof/acceptance-assertions.mjs'
  );
  acceptanceProfile = await import(
    '../published-create-proof/acceptance-profile.mjs'
  );
});

/** @param {string} prefix */
function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const provenanceFixture = {
  source: { commit: 'a'.repeat(40), repository: 'BleedingDev/modern.js' },
  manifestSha256: 'b'.repeat(64),
};

/**
 * @param {string} stdout
 * @returns {import('../published-create-proof/dependency-closure-audit.mjs').YamlRunner}
 */
function yamlProcess(stdout) {
  return (command, args, options) => {
    assert.equal(command, 'pnpm');
    assert.equal(args[0], 'dlx');
    assert.equal(options.encoding, 'utf8');
    return { status: 0, stdout, stderr: '' };
  };
}

test('source and published ERP-10 require the same complete runtime acceptance', () => {
  const { requiredAcceptanceResultIdsForMode } = acceptanceContract;
  const required = [
    'registry-cohort-integrity',
    'native-create',
    'vertical-additions',
    'generate-lockfile',
    'dependency-closure-audit',
    'install',
    'pnpm-check',
    'build',
    'cloudflare-build',
    'topology',
    'module-federation',
    'api',
    'backend',
    ...['node', 'workerd'].flatMap(platform =>
      [
        'ssr',
        'browser-mf',
        'api',
        'backend',
        'backend-driven-ui',
        'failure-isolation',
        'release-identity',
      ].map(dimension => `${platform}-${dimension}`),
    ),
    'operational-independence',
  ];
  for (const mode of ['source', 'published']) {
    assert.deepEqual(requiredAcceptanceResultIdsForMode(mode), required);
  }
});

test('pinned YAML file parsing keeps lockfile document merging by default', () => {
  const { parseYamlFile } = dependencyClosureAudit;
  const packageManager = {
    importers: { '.': { packageManagerDependencies: { pnpm: '12.11.2' } } },
    lockfileVersion: '9.0',
    packages: { 'pnpm@12.11.2': {} },
    snapshots: { 'pnpm@12.11.2': {} },
  };
  const workspace = {
    importers: { '.': { dependencies: { effect: '3.19.0' } } },
    lockfileVersion: '9.0',
    packages: { 'effect@3.19.0': {} },
    snapshots: { 'effect@3.19.0': {} },
  };
  const spawnImpl = yamlProcess(JSON.stringify([packageManager, workspace]));
  assert.deepEqual(parseYamlFile('pnpm-lock.yaml', spawnImpl), {
    importers: {
      '.': {
        ...packageManager.importers['.'],
        ...workspace.importers['.'],
      },
    },
    lockfileVersion: '9.0',
    packages: { ...packageManager.packages, ...workspace.packages },
    snapshots: { ...packageManager.snapshots, ...workspace.snapshots },
  });
  assert.throws(
    () => parseYamlFile('pnpm-lock.yaml', spawnImpl, { singleDocument: true }),
    /Expected one YAML document/u,
  );
});

test('single-document YAML file parsing preserves mappings and parser errors', () => {
  const { parseYamlFile } = dependencyClosureAudit;
  const workspace = {
    catalog: {
      '@modern-js/runtime': 'npm:@bleedingdev/modern-js-runtime@1.0.0',
    },
  };
  /** @param {string} stdout */
  const parseOutput = stdout =>
    parseYamlFile('pnpm-workspace.yaml', yamlProcess(stdout), {
      singleDocument: true,
    });
  assert.deepEqual(parseOutput(JSON.stringify(workspace)), workspace);
  assert.equal(parseOutput('null'), null);
  assert.throws(() => parseOutput('[]'), /Expected one YAML document/u);
  assert.throws(
    () => parseOutput('invalid-json'),
    /Pinned YAML parser returned invalid JSON/u,
  );
});

test('acceptance topology binds app manifests, federation remotes and API routes', t => {
  const {
    readWorkspaceAcceptanceArtifacts,
    assertTopologyAcceptance,
    assertModuleFederationAcceptance,
    assertApiAcceptance,
  } = acceptanceAssertions;
  const root = tempRoot('acceptance-canonical-topology-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  /**
   * @param {string} relative
   * @param {object} value
   */
  const write = (relative, value) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  write('apps/shell/package.json', { name: '@fixture/shell' });
  write('verticals/inventory/package.json', { name: '@fixture/inventory' });
  write('topology/reference-topology.json', {
    shell: {
      id: 'shell',
      kind: 'shell',
      path: 'apps/shell',
      package: '@fixture/shell',
      verticalRefs: ['inventory'],
      moduleFederation: { sharedContractVersion: 'mf-v1' },
    },
    verticals: [
      {
        id: 'inventory',
        kind: 'vertical',
        path: 'verticals/inventory',
        package: '@fixture/inventory',
        moduleFederation: {
          name: 'inventoryRemote',
          manifestUrl: 'http://localhost:4101/mf-manifest.json',
          exposes: ['./Route'],
          sharedContractVersion: 'mf-v1',
        },
        api: {
          bff: { prefix: '/inventory-api' },
          readiness: { endpoint: '/inventory/readiness' },
        },
        backendFederation: {
          versionBoundary: {
            api: { readiness: '/inventory-api/inventory/readiness' },
          },
        },
      },
    ],
  });
  write('topology/local-overlays/development.json', {
    ports: { shell: 4100, inventory: 4101 },
  });
  const artifacts = readWorkspaceAcceptanceArtifacts(root);
  assert.equal(artifacts.apps[1]?.package, '@fixture/inventory');
  assert.equal(
    assertTopologyAcceptance(artifacts, ['inventory']).appVerticalCount,
    1,
  );
  assert.equal(
    assertModuleFederationAcceptance(artifacts, ['inventory']).remoteCount,
    1,
  );
  assert.deepEqual(
    assertApiAcceptance(artifacts, ['inventory']).readinessRoutes,
    [{ appId: 'inventory', route: '/inventory-api/inventory/readiness' }],
  );
  write('verticals/inventory/package.json', { name: '@foreign/inventory' });
  assert.throws(
    () => readWorkspaceAcceptanceArtifacts(root),
    /package identity/u,
  );
});

test('browser acceptance requires a public manifest from exposed producers, not their consumers', () => {
  const { assertBrowserRuntimeAcceptance } = acceptanceAssertions;
  const shell = {
    id: 'shell',
    kind: 'shell',
    moduleFederation: { remotes: [{ id: 'inventory' }] },
  };
  const inventory = {
    id: 'inventory',
    kind: 'vertical',
    moduleFederation: { exposes: ['./Route', './Widget'] },
  };
  const composition = {
    status: 'pass',
    declaredRemoteIds: ['inventory'],
    matchedRemoteBoundaries: [{ remoteId: 'inventory' }],
  };
  const stylesheet = { type: 'stylesheet-evidence', status: 'pass' };
  const report = {
    shellRuntime: 'workerd',
    status: 'pass',
    skipped: [],
    results: [
      {
        appId: 'shell',
        status: 'pass',
        assertions: [
          stylesheet,
          { type: 'shell-composition-boundary', ...composition },
          { type: 'no-js-shell-composition-boundary', ...composition },
        ],
      },
      {
        appId: 'inventory',
        status: 'pass',
        assertions: [
          stylesheet,
          { type: 'effect-readiness', status: 'pass' },
          {
            type: 'localized-router-navigation',
            status: 'pass',
            documentContinuityPreserved: true,
            source: {
              pathname: '/en',
              htmlLang: 'en',
              text: 'Inventory',
              navigationLabel: 'Stock',
            },
            target: {
              pathname: '/cs',
              htmlLang: 'cs',
              text: 'Inventář',
              navigationLabel: 'Zásoby',
            },
          },
          { type: 'mf-manifest', status: 'pass' },
        ],
      },
    ],
  };
  assert.equal(
    assertBrowserRuntimeAcceptance(report, [shell, inventory]).appCount,
    2,
  );
  assert.throws(
    () =>
      assertBrowserRuntimeAcceptance(report, [
        { ...shell, exposes: { './Search': './Search.tsx' } },
        inventory,
      ]),
    /shell browser\/runtime proof lacks an MF manifest/u,
  );
  const vertical = report.results[1];
  assert.ok(vertical);
  vertical.assertions.pop();
  assert.throws(
    () => assertBrowserRuntimeAcceptance(report, [shell, inventory]),
    /inventory browser\/runtime proof lacks an MF manifest/u,
  );
});

test('workspace check requires the installed backend proof command', t => {
  const { assertWorkspaceCheckContract } = acceptanceAssertions;
  const root = tempRoot('acceptance-installed-proof-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifest = {
    scripts: {
      check:
        'pnpm format:check && pnpm lint && pnpm typecheck && pnpm api:check:files && pnpm contract:check',
      'node:proof': 'ultramodern-create ultramodern backend-federation-proof',
    },
  };
  const file = path.join(root, 'package.json');
  fs.writeFileSync(file, JSON.stringify(manifest));
  assertWorkspaceCheckContract(root);
  manifest.scripts['node:proof'] =
    'pnpm backend-federation:generate && ultramodern-create ultramodern backend-federation-proof';
  fs.writeFileSync(file, JSON.stringify(manifest));
  assert.throws(
    () => assertWorkspaceCheckContract(root),
    /already-built live outputs/u,
  );
});

test('runtime cross-target coherence preserves separate native markers and rejects unit or MF drift', () => {
  const { runtimeIdentityBinding } = acceptanceContract;
  const app = {
    appId: 'inventory',
    unitId: 'acceptance/inventory',
    sourceRevision: 'a'.repeat(40),
    releaseVersion: '0.1.0',
    moduleFederation: { runtime: '2.9.1', enhanced: '2.9.1' },
    buildMarker: '3'.repeat(64),
  };
  const node = { apps: [app] };
  const workerApp = { ...app, buildMarker: '6'.repeat(64) };
  const workerd = { apps: [workerApp] };
  const binding = runtimeIdentityBinding(node, workerd);
  assert.equal(binding.node[0]?.['buildMarker'], '3'.repeat(64));
  assert.equal(binding.workerd[0]?.['buildMarker'], '6'.repeat(64));
  for (const appId of [undefined, '', 42]) {
    const invalid = { apps: [{ ...app, appId }] };
    assert.throws(
      () => runtimeIdentityBinding(invalid, invalid),
      /release-identity details/u,
    );
  }
  const foreignUnit = { apps: [{ ...workerApp, unitId: 'foreign/inventory' }] };
  assert.throws(
    () => runtimeIdentityBinding(node, foreignUnit),
    /release identities differ/u,
  );
  const foreignMf = {
    apps: [
      {
        ...workerApp,
        moduleFederation: { ...workerApp.moduleFederation, runtime: '2.9.2' },
      },
    ],
  };
  assert.throws(
    () => runtimeIdentityBinding(node, foreignMf),
    /release identities differ/u,
  );
  const { unitId: _unitId, ...withoutUnit } = workerApp;
  const absentUnit = { apps: [withoutUnit] };
  assert.throws(
    () => runtimeIdentityBinding(node, absentUnit),
    /release identities differ/u,
  );
  for (const marker of ['', undefined, ' padded ']) {
    const malformed = { apps: [{ ...workerApp, buildMarker: marker }] };
    assert.throws(
      () => runtimeIdentityBinding(node, malformed),
      /build markers must each be present/u,
    );
  }
});

// Guards consumers installing a framework build whose Module Federation
// runtime can float: a range specifier must fail the release binding instead
// of shipping a host and remotes that resolve different runtimes.
test('artifact binding rejects non-exact Module Federation provenance', () => {
  const { createReleaseArtifactBinding } = acceptanceContract;
  const release = {
    source: { commit: 'a'.repeat(40), repository: 'BleedingDev/modern.js' },
    release: { tag: 'latest', version: '3.5.0-ultramodern.50' },
    packages: [
      {
        targetName: '@bleedingdev/modern-js-plugin-bff',
        version: '3.5.0-ultramodern.50',
        integrity: 'sha512-YWNjZXB0YW5jZQ==',
        packageJson: {
          dependencies: { '@module-federation/runtime': '^2.8.0' },
        },
      },
    ],
  };
  assert.throws(
    () => createReleaseArtifactBinding(release),
    /must use one exact Module Federation version/,
  );
});

test('registry proof binds npm pack and dist to the same artifact and registry', async t => {
  const { verifyRegistryCohort } = await import(
    '../published-create-proof/registry-cohort.mjs'
  );
  const workDir = tempRoot('acceptance-registry-proof-');
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const registryUrl = 'https://registry.example.test/';
  const env = { npm_config_cache: path.join(workDir, 'cache') };
  const bytes = Buffer.from('candidate');
  const identity = {
    sourceName: '@modern-js/runtime',
    targetName: '@bleedingdev/modern-js-runtime',
    version: '3.5.0-ultramodern.50',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    shasum: createHash('sha1').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  };
  const release = { packages: [{ ...identity, size: bytes.length }] };
  const options = { registryUrl, release, workDir, env };
  const specifier = `${identity.targetName}@${identity.version}`;
  const filename = 'candidate.tgz';
  let packResult = JSON.stringify([{ filename }]);
  let dist = { shasum: identity.shasum, integrity: identity.integrity };
  /** @type {NonNullable<Parameters<typeof verifyRegistryCohort>[0]['runImpl']>} */
  const runImpl = async (command, args, context) => {
    assert.equal(command, 'npm');
    assert.equal(context?.env, env);
    const cwd = context?.cwd;
    assert.ok(cwd !== undefined);
    if (args[0] === 'pack') {
      assert.deepEqual(args, [
        'pack',
        specifier,
        '--json',
        '--ignore-scripts',
        '--pack-destination',
        cwd,
        '--registry',
        registryUrl,
      ]);
      fs.writeFileSync(path.join(cwd, filename), bytes);
      return packResult;
    }
    assert.deepEqual(args, [
      'view',
      specifier,
      'dist',
      '--json',
      '--registry',
      registryUrl,
    ]);
    return JSON.stringify(dist);
  };
  assert.deepEqual(await verifyRegistryCohort({ ...options, runImpl }), {
    packageCount: 1,
    packages: [identity],
  });
  dist = { ...dist, shasum: '0'.repeat(40) };
  await assert.rejects(
    verifyRegistryCohort({ ...options, runImpl }),
    /identity mismatch.*shasum/u,
  );
  for (const result of [
    [],
    [{ filename }, { filename }],
    [{ filename: '../foreign.tgz' }],
    { 0: { filename }, length: 1 },
  ]) {
    packResult = JSON.stringify(result);
    await assert.rejects(
      verifyRegistryCohort({ ...options, runImpl }),
      /exactly one tarball/u,
    );
  }
  await assert.rejects(
    verifyRegistryCohort({ ...options, runImpl, release: { packages: [] } }),
    /requires release packages/u,
  );
});

// Guards publishing a cohort whose registry bytes are not the bytes that were
// verified: consumers would install a tarball nobody proved.
test('registry cohort verification fails closed when downloaded bytes differ', async () => {
  const { verifyRegistryCohort } = await import(
    '../published-create-proof/registry-cohort.mjs'
  );
  const root = tempRoot('acceptance-registry-cohort-');
  const pkg = {
    integrity: 'sha512-Y2FuZGlkYXRl',
    sha256: 'b'.repeat(64),
    shasum: 'c'.repeat(40),
    size: Buffer.byteLength('stale'),
    sourceName: '@modern-js/runtime',
    targetName: '@bleedingdev/modern-js-runtime',
    version: '3.5.0-ultramodern.50',
  };
  try {
    await assert.rejects(
      verifyRegistryCohort({
        release: { packages: [pkg] },
        registryUrl: 'https://registry.npmjs.org/',
        workDir: root,
        async runImpl(_command, args) {
          const index = args.indexOf('--pack-destination');
          assert.notEqual(index, -1);
          const destination = args[index + 1];
          assert.ok(destination !== undefined);
          fs.writeFileSync(path.join(destination, 'stale.tgz'), 'stale');
          return JSON.stringify([{ filename: 'stale.tgz' }]);
        },
      }),
      /Registry tarball byte mismatch/,
    );
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

// Guards a published release whose lockfile resolves the framework cohort from
// a stale revision or a third-party registry: the consumer install would pull
// packages this release never produced.
test('cohort resolution provenance rejects stale revisions and foreign tarball origins', () => {
  const { assertCohortResolutionProvenance } = acceptanceProfile;
  const root = tempRoot('acceptance-cohort-provenance-');
  const release = {
    ...provenanceFixture,
    packages: [
      {
        targetName: '@bleedingdev/modern-js-runtime',
        version: '3.5.0-ultramodern.50',
        integrity: 'sha512-Y2FuZGlkYXRl',
      },
    ],
    release: { version: '3.5.0-ultramodern.50' },
    sidecars: {
      packages: [
        {
          name: '@bleedingdev/mf-bridge-react',
          version: '1.0.0',
          integrity: 'sha512-c2lkZWNhcg==',
        },
      ],
    },
    targetScope: 'bleedingdev',
  };
  const registryUrl = 'http://127.0.0.1:4879/';
  /** @param {Record<string, {resolution: {integrity: string, tarball?: string}}>} packages */
  const writeLock = packages =>
    fs.writeFileSync(
      path.join(root, 'pnpm-lock.yaml'),
      JSON.stringify({ lockfileVersion: '9.0', packages }),
    );
  /** @param {string} filePath */
  const parseJsonLock = filePath =>
    JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const provenance = () =>
    assertCohortResolutionProvenance(
      root,
      release,
      registryUrl,
      'source',
      parseJsonLock,
    );
  try {
    writeLock({
      '@bleedingdev/modern-js-runtime@3.5.0-ultramodern.49': {
        resolution: { integrity: 'sha512-Y2FuZGlkYXRl' },
      },
    });
    assert.throws(provenance, /is not the release revision/);

    writeLock({
      '@bleedingdev/modern-js-runtime@3.5.0-ultramodern.50': {
        resolution: {
          integrity: 'sha512-Y2FuZGlkYXRl',
          tarball: 'https://registry.evil.test/runtime.tgz',
        },
      },
    });
    assert.throws(provenance, /is not the release registry/);

    writeLock({
      '@bleedingdev/modern-js-runtime@3.5.0-ultramodern.50': {
        resolution: { integrity: 'sha512-Y2FuZGlkYXRl' },
      },
      '@bleedingdev/mf-bridge-react@1.0.0': {
        resolution: { integrity: 'sha512-c2lkZWNhcg==' },
      },
    });
    assert.equal(provenance().cohortPackageCount, 1);
    writeLock({
      '@bleedingdev/modern-js-runtime@3.5.0-ultramodern.50': {
        resolution: { integrity: 'sha512-Y2FuZGlkYXRl' },
      },
      '@bleedingdev/mf-bridge-react@1.0.1': {
        resolution: { integrity: 'sha512-c2lkZWNhcg==' },
      },
    });
    assert.throws(
      provenance,
      /Sidecar package .* is not the release revision/u,
    );
    writeLock({
      '@bleedingdev/modern-js-runtime@3.5.0-ultramodern.50': {
        resolution: { integrity: 'sha512-Y2FuZGlkYXRl' },
      },
      '@bleedingdev/unknown@1.0.0': {
        resolution: { integrity: 'sha512-c2lkZWNhcg==' },
      },
    });
    assert.throws(provenance, /outside the authenticated cohort and sidecars/u);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test('published consumer provenance permits third-party tarballs from npm without relaxing cohort integrity', t => {
  const { assertCohortResolutionProvenance } = acceptanceProfile;
  const root = tempRoot('published-cohort-provenance-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = {
    targetName: '@bleedingdev/modern-js-runtime',
    integrity: 'sha512-Y2FuZGlkYXRl',
  };
  const release = {
    ...provenanceFixture,
    targetScope: 'bleedingdev',
    release: { version: '3.11.3-ultramodern.10' },
    packages: [runtime],
  };
  const cohortKey = '@bleedingdev/modern-js-runtime@3.11.3-ultramodern.10';
  const lock = {
    packages: {
      [cohortKey]: { resolution: { integrity: runtime.integrity } },
      'external@1.0.0': {
        resolution: {
          integrity: 'sha512-ZXh0ZXJuYWw=',
          tarball: 'https://registry.npmjs.org/external/-/external-1.0.0.tgz',
        },
      },
    },
  };
  /** @param {'source' | 'published'} mode */
  const check = mode =>
    assertCohortResolutionProvenance(
      root,
      release,
      'https://registry.npmjs.org/',
      mode,
      () => lock,
    );
  assert.equal(check('published').cohortPackageCount, 1);
  assert.throws(() => check('source'), /Non-cohort package/u);
  lock.packages[cohortKey].resolution.integrity = 'sha512-Zm9yZ2Vk';
  assert.throws(() => check('published'), /authenticated manifest/u);
});
