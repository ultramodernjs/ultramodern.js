// Consumer: publish-bleedingdev.yml staging, publication, and registry gates.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { packFixture } = require('./support/pack-fixture');

const repoRoot = path.resolve(__dirname, '../../..');

const makeTempDir = () =>
  fs.mkdtempSync(path.join(os.tmpdir(), 'modern-prepare-publish-'));

/** @param {string} directory */
const removeDir = directory => {
  fs.rmSync(directory, { recursive: true, force: true });
};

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

const releaseSource = {
  commit: 'a'.repeat(40),
  repository: 'BleedingDev/ultramodern.js',
};

const releaseTools = {
  node: process.version,
  npm: 'fixture-npm',
  pnpm: 'fixture-pnpm',
};

const slsaProvenanceV1 = 'https://slsa.dev/provenance/v1';
const trustedOidcIssuer = 'https://token.actions.githubusercontent.com';
const trustedWorkflow = {
  path: '.github/workflows/publish-bleedingdev.yml',
  ref: 'refs/heads/main-ultramodern',
  repository: 'https://github.com/BleedingDev/ultramodern.js',
};

// These mocked publications exercise registry behavior in a release context,
// independently of the pull-request workflow running this test file.
/** @param {import('node:test').TestContext} t */
const mockTrustedWorkflowEnvironment = t => {
  t.mock.property(process, 'env', {
    ...process.env,
    GITHUB_ACTIONS: 'true',
    GITHUB_REF: trustedWorkflow.ref,
    GITHUB_REPOSITORY: releaseSource.repository,
    GITHUB_SHA: releaseSource.commit,
    GITHUB_RUN_ID: '12345',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKFLOW: 'Publish BleedingDev',
    GITHUB_WORKFLOW_REF: `${releaseSource.repository}/${trustedWorkflow.path}@${trustedWorkflow.ref}`,
    GITHUB_WORKFLOW_SHA: releaseSource.commit,
  });
};

/** @typedef {Awaited<ReturnType<typeof createArtifactFixture>>['releaseArtifacts']['packages'][number]} FixtureArtifact */
/** @param {FixtureArtifact} item */
const npmPurl = item => {
  const [scope, name] = item.targetName.slice(1).split('/');
  return `pkg:npm/%40${scope}/${name}@${item.version}`;
};

/** @param {FixtureArtifact} item */
const provenanceStatement = item => ({
  _type: 'https://in-toto.io/Statement/v1',
  predicateType: slsaProvenanceV1,
  subject: [
    {
      name: npmPurl(item),
      digest: {
        sha512: Buffer.from(
          item.integrity.slice('sha512-'.length),
          'base64',
        ).toString('hex'),
      },
    },
  ],
  predicate: {
    buildDefinition: {
      buildType:
        'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1',
      externalParameters: { workflow: structuredClone(trustedWorkflow) },
      resolvedDependencies: [
        {
          uri: `git+https://github.com/BleedingDev/ultramodern.js@${trustedWorkflow.ref}`,
          digest: { gitCommit: releaseSource.commit },
        },
      ],
    },
  },
});

/** @param {ReturnType<typeof provenanceStatement>} statement */
const provenanceDocument = statement => ({
  attestations: [
    {
      predicateType: slsaProvenanceV1,
      bundle: {
        mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
        dsseEnvelope: {
          payloadType: 'application/vnd.in-toto+json',
          payload: Buffer.from(JSON.stringify(statement)).toString('base64'),
          signatures: [{ keyid: '', sig: 'fixture-signature' }],
        },
        verificationMaterial: {},
      },
    },
  ],
});

/** @param {ReturnType<typeof provenanceDocument>} document */
const provenanceResponse = document => {
  const response = new Response();
  response.json = async () => document;
  return response;
};

const provenanceDist = {
  attestations: {
    provenance: { predicateType: slsaProvenanceV1 },
    url: 'https://registry.npmjs.org/-/npm/v1/attestations/@bleedingdev%2fmodern-js-runtime@3.2.0-ultramodern.1',
  },
};

/** @param {{certificateIdentity: string, issuer: string}} expectation */
const sigstoreVerificationResult = expectation => ({
  certificateIdentity: expectation.certificateIdentity,
  issuer: expectation.issuer,
  verifierVersion: 'fixture-sigstore',
});

/** @param {FixtureArtifact} item */
const registryTarballUrl = item => {
  const packageBaseName = item.targetName.slice(
    item.targetName.lastIndexOf('/') + 1,
  );
  return `https://registry.npmjs.org/${item.targetName}/-/${packageBaseName}-${item.version}.tgz`;
};

/** @param {FixtureArtifact} item */
const registryDistFor = item => ({
  ...structuredClone(provenanceDist),
  integrity: item.integrity,
  shasum: item.shasum,
  tarball: registryTarballUrl(item),
});

/** @param {Uint8Array} bytes */
const tarballResponse = bytes => new Response(Uint8Array.from(bytes));

// `@modern-js/ultramodern-create` ships a template workspace the packer must
// keep; if staging drops these files consumers scaffold a broken project.
const createTemplateRequiredFiles = [
  'template-workspace/.agents/agent-reference-repos.json',
  'template-workspace/.codex/rstackjs-agent-skills-LICENSE',
  'template-workspace/.codex/skills-lock.json',
  'template-workspace/.codex/hooks.json',
  'template-workspace/.github/renovate.json',
  'template-workspace/.github/workflows/ultramodern-workspace-gates.yml.handlebars',
  'template-workspace/.gitignore.handlebars',
  'template-workspace/.mise.toml.handlebars',
];

// Builds a real staged cohort and packs it through the production
// `createReleaseArtifacts`, so the tests below verify real tarball bytes.
/**
 * @param {{sourceName: string, targetName: string, dependencies: Record<string, string>}[]} [extraDefinitions]
 * @param {{name: string, version: string, repository?: string, dependencies?: Record<string, string>}[]} [sidecarDefinitions]
 */
const createArtifactFixture = async (
  extraDefinitions = [],
  sidecarDefinitions = [],
) => {
  const { createReleaseArtifacts } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const root = makeTempDir();
  const aliases = {
    '@modern-js/ultramodern-create':
      '@bleedingdev/modern-js-ultramodern-create',
    '@modern-js/runtime': '@bleedingdev/modern-js-runtime',
    '@modern-js/utils': '@bleedingdev/modern-js-utils',
  };
  const definitions = [
    {
      sourceName: '@modern-js/runtime',
      targetName: aliases['@modern-js/runtime'],
      dependencies: {
        '@modern-js/utils':
          'npm:@bleedingdev/modern-js-utils@3.2.0-ultramodern.1',
      },
    },
    {
      sourceName: '@modern-js/utils',
      targetName: aliases['@modern-js/utils'],
      dependencies: {},
    },
    {
      sourceName: '@modern-js/ultramodern-create',
      targetName: aliases['@modern-js/ultramodern-create'],
      dependencies: {},
    },
    ...extraDefinitions,
  ];
  Object.assign(
    aliases,
    Object.fromEntries(
      extraDefinitions.map(({ sourceName, targetName }) => [
        sourceName,
        targetName,
      ]),
    ),
  );
  const packages = definitions.map(definition => {
    const packageDir = path.join(
      root,
      'staged',
      definition.targetName.replaceAll('/', '__'),
    );
    writeJson(path.join(packageDir, 'package.json'), {
      name: definition.targetName,
      version: '3.2.0-ultramodern.1',
      dependencies: definition.dependencies,
      publishConfig: { access: 'public' },
    });
    writeFile(
      path.join(packageDir, 'index.js'),
      `module.exports = ${JSON.stringify(definition.sourceName)};\n`,
    );
    if (definition.sourceName === '@modern-js/ultramodern-create') {
      for (const relativePath of createTemplateRequiredFiles) {
        writeFile(path.join(packageDir, relativePath));
      }
    }
    return {
      packageDir: path.relative(repoRoot, packageDir),
      sourceName: definition.sourceName,
      targetName: definition.targetName,
      version: '3.2.0-ultramodern.1',
    };
  });
  let releaseArtifacts;
  try {
    let sidecars = null;
    if (sidecarDefinitions.length > 0) {
      const { writeSidecarStagingManifest } = await import(
        '../lib/prepare-bleedingdev-packages/sidecars.mjs'
      );
      const stagedSidecars = sidecarDefinitions.map(
        ({
          name,
          version,
          dependencies = {},
          repository = releaseSource.repository,
        }) => {
          const stagedDir = path.join(
            root,
            'sidecars',
            name.replaceAll('/', '__'),
          );
          const packageJson = {
            name,
            version,
            main: 'index.js',
            license: 'MIT',
            repository: {
              type: 'git',
              url: `git+https://github.com/${repository}.git`,
            },
            dependencies,
          };
          writeJson(path.join(stagedDir, 'package.json'), packageJson);
          writeFile(path.join(stagedDir, 'index.js'), 'module.exports = {};\n');
          return {
            name,
            version,
            stagedDir,
            packageJson,
            root: `packages/sidecar/${name.slice('@bleedingdev/'.length)}`,
          };
        },
      );
      sidecars = writeSidecarStagingManifest(
        path.join(root, 'release'),
        stagedSidecars,
        { publishBefore: aliases['@modern-js/runtime'] },
      ).descriptor;
    }
    releaseArtifacts = createReleaseArtifacts({
      aliases,
      command: packFixture,
      outDir: path.join(root, 'release'),
      packages,
      sidecars,
      source: releaseSource,
      tag: 'latest',
      tools: releaseTools,
      version: '3.2.0-ultramodern.1',
    });
  } catch (error) {
    removeDir(root);
    throw error;
  }

  return { aliases, packages, releaseArtifacts, root };
};

test('packed cohort projects every verified sidecar and rejects incomplete or altered records', async () => {
  const { validateReleaseCohortProjection, verifyReleaseArtifacts } =
    await import('../lib/prepare-bleedingdev-packages/release-artifacts.mjs');
  const fixture = await createArtifactFixture(
    [],
    [
      { name: '@bleedingdev/mf-sdk', version: '2.6.0' },
      { name: '@bleedingdev/braces', version: '3.0.3' },
    ],
  );
  try {
    const { manifest, sidecars, cohortProjection } = fixture.releaseArtifacts;
    assert.equal(cohortProjection.value.schemaVersion, 2);
    assert.deepEqual(cohortProjection.value.sidecars, [
      { name: '@bleedingdev/braces', version: '3.0.3' },
      { name: '@bleedingdev/mf-sdk', version: '2.6.0' },
    ]);
    for (const sidecarRecords of [
      [],
      cohortProjection.value.sidecars.slice(0, 1),
      [
        { name: '@bleedingdev/braces', version: '3.0.4' },
        { name: '@bleedingdev/mf-sdk', version: '2.6.0' },
      ],
    ]) {
      assert.throws(
        () =>
          validateReleaseCohortProjection(
            { ...cohortProjection.value, sidecars: sidecarRecords },
            manifest,
            sidecars,
          ),
        /Release cohort projection does not match/,
      );
    }
    assert.ok(sidecars);
    const sidecar = sidecars.packages[0];
    assert.ok(sidecar);
    fs.appendFileSync(sidecar.artifactPath, 'tampered');
    assert.throws(
      () => verifyReleaseArtifacts(fixture.releaseArtifacts.outDir),
      /sidecar tarball size mismatch/,
    );
  } finally {
    removeDir(fixture.root);
  }
});

test('verified artifacts reject incomplete or mismatched owned dependency closure', async () => {
  const leaf = { name: '@bleedingdev/leaf', version: '2.1.0' };
  for (const dependency of [
    { leaf: 'npm:@bleedingdev/missing@2.1.0' },
    { '@bleedingdev/missing': '2.1.0' },
    { leaf: 'npm:@bleedingdev/leaf@2.1.1' },
    { '@bleedingdev/leaf': '2.1.1' },
  ]) {
    await assert.rejects(
      () =>
        createArtifactFixture(
          [
            {
              sourceName: '@modern-js/tooling',
              targetName: '@bleedingdev/modern-js-tooling',
              dependencies: dependency,
            },
          ],
          [leaf],
        ),
      /neither a staged sidecar nor a cohort package|stages version/,
    );
  }
  for (const dependency of [
    { '@bleedingdev/missing': '2.1.0' },
    { leaf: 'npm:@bleedingdev/leaf@2.1.1' },
  ]) {
    await assert.rejects(
      () =>
        createArtifactFixture(
          [],
          [
            leaf,
            {
              name: '@bleedingdev/dependent',
              version: '1.0.0',
              dependencies: dependency,
            },
          ],
        ),
      /neither a staged sidecar nor a cohort package|stages version/,
    );
  }
  await assert.rejects(
    () =>
      createArtifactFixture(
        [],
        [
          {
            name: '@bleedingdev/modern-js-unlisted',
            version: '1.0.0',
          },
        ],
      ),
    /Invalid release cohort sidecar/,
  );
});

test('parseArgs confines destructive preparation to its owned output tree', async () => {
  const { parseArgs } = await import('../prepare-bleedingdev-packages.mjs');
  const ownedOutput = path.join(repoRoot, '.modern', 'bleedingdev-publish');
  const unsafeOutputs = [
    path.parse(repoRoot).root,
    path.dirname(repoRoot),
    repoRoot,
    path.join(repoRoot, '.modern', 'another-tool'),
    path.join(os.tmpdir(), 'arbitrary-publish-output'),
  ];

  for (const output of unsafeOutputs) {
    assert.throws(
      () => parseArgs(['--version', '3.2.0-ultramodern.1', '--out', output]),
      /--out for package preparation must be inside/,
    );
  }

  const { out: defaultOutput } = parseArgs([
    '--version',
    '3.2.0-ultramodern.1',
  ]);
  assert.equal(defaultOutput, ownedOutput);
  const candidate = path.join(ownedOutput, 'candidate');
  const { out: explicitOutput } = parseArgs([
    '--version',
    '3.2.0-ultramodern.1',
    '--out',
    candidate,
  ]);
  assert.equal(explicitOutput, candidate);
});

test('rewritten manifests name their canonical source package', async () => {
  const { rewritePackageJson } = await import(
    '../lib/prepare-bleedingdev-packages/rewrite.mjs'
  );
  const options = {
    scope: 'bleedingdev',
    prefix: 'modern-js-',
    version: '3.2.0-ultramodern.1',
    dependencyVersion: '3.2.0-ultramodern.1',
    homepage: 'https://example.test',
    bugsUrl: 'https://example.test/issues',
    repositoryUrl: 'https://example.test/repo.git',
  };
  const renderer = { name: '@modern-js/renderer-solid', version: '0.0.0' };
  rewritePackageJson(
    renderer,
    renderer.name,
    options,
    new Set([renderer.name]),
  );
  assert.equal(renderer.name, '@bleedingdev/modern-js-renderer-solid');
  assert.ok('ultramodern' in renderer);
  assert.deepEqual(renderer.ultramodern, {
    sourceName: '@modern-js/renderer-solid',
  });
  const create = { name: '@modern-js/ultramodern-create', version: '0.0.0' };
  rewritePackageJson(create, create.name, options, new Set([create.name]));
  assert.ok('ultramodern' in create);
  assert.deepEqual(create.ultramodern, {
    sourceName: '@modern-js/ultramodern-create',
    frameworkVersion: '3.2.0-ultramodern.1',
  });
});

test('verifyRegistryTarball answers an unpinned, forbidden or mismatched body without waiting', async () => {
  const { verifyRegistryTarball } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const { createRegistryPropagationDeadline } = await import(
    '../lib/prepare-bleedingdev-packages/registry-propagation.mjs'
  );
  const fixture = await createArtifactFixture();
  const artifact = fixture.releaseArtifacts.packages[0];
  assert.ok(artifact);
  const bytes = fs.readFileSync(artifact.artifactPath);
  const tampered = Buffer.from(bytes);
  tampered.writeUInt8(tampered.readUInt8(0) ^ 0xff, 0);
  // Every case below is decisive on its first read. The deadline is deliberately
  // unexpired, so reaching the wait at all is the failure.
  const neverWaits = async () => {
    throw new Error('a decisive registry answer must never be retried');
  };
  const decisiveRead = {
    deadline: createRegistryPropagationDeadline({ now: () => 0 }),
    wait: neverWaits,
  };

  try {
    // The wait belongs to the publish set, so there is no per-call window left
    // to fall back on when a caller forgets to pass the set's deadline.
    await assert.rejects(
      () =>
        verifyRegistryTarball(artifact, registryDistFor(artifact), {
          fetchImpl: async () => tarballResponse(bytes),
        }),
      /requires the publish set's propagation deadline/,
    );
    await assert.rejects(
      () =>
        verifyRegistryTarball(
          artifact,
          {
            ...registryDistFor(artifact),
            tarball: `https://evil.example/${path.basename(
              artifact.artifactPath,
            )}`,
          },
          {
            ...decisiveRead,
            fetchImpl: async () => {
              throw new Error('must not fetch an unpinned registry URL');
            },
          },
        ),
      /not the pinned npm endpoint/,
    );
    await assert.rejects(
      () =>
        verifyRegistryTarball(artifact, registryDistFor(artifact), {
          ...decisiveRead,
          fetchImpl: async () => tarballResponse(tampered),
        }),
      /Registry tarball byte mismatch.*sha256.*shasum.*integrity/,
    );
    // 403 is an answer about this artifact, not a propagation state.
    let forbiddenRequests = 0;
    await assert.rejects(
      () =>
        verifyRegistryTarball(artifact, registryDistFor(artifact), {
          ...decisiveRead,
          fetchImpl: async () => {
            forbiddenRequests += 1;
            return new Response(null, { status: 403 });
          },
        }),
      /returned HTTP 403/,
    );
    assert.equal(forbiddenRequests, 1);
  } finally {
    removeDir(fixture.root);
  }
});

test('one propagation deadline bounds the tarball wait of a whole publish set', async () => {
  const { verifyRegistryTarball } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const { createRegistryPropagationDeadline, registryPropagationBudgetMs } =
    await import(
      '../lib/prepare-bleedingdev-packages/registry-propagation.mjs'
    );
  const fixture = await createArtifactFixture();
  const artifact = fixture.releaseArtifacts.packages[0];
  assert.ok(artifact);
  const bytes = fs.readFileSync(artifact.artifactPath);
  try {
    let clockMs = 0;
    /** @param {number} ms */
    const wait = async ms => {
      clockMs += ms;
    };
    const deadline = createRegistryPropagationDeadline({ now: () => clockMs });

    const propagation = { deadline, wait };
    const statuses = [404, 503, 429];
    const verified = await verifyRegistryTarball(
      artifact,
      registryDistFor(artifact),
      {
        ...propagation,
        fetchImpl: async () => {
          const status = statuses.shift();
          return status === undefined
            ? tarballResponse(bytes)
            : new Response(null, { status });
        },
      },
    );
    assert.equal(verified.integrity, artifact.integrity);
    assert.ok(clockMs > 0 && clockMs < registryPropagationBudgetMs);

    // The next member of the same set spends what is left of the one budget,
    // never a fresh window of its own.
    await assert.rejects(
      () =>
        verifyRegistryTarball(artifact, registryDistFor(artifact), {
          ...propagation,
          fetchImpl: async () => new Response(null, { status: 404 }),
        }),
      /returned HTTP 404/,
    );
    assert.equal(clockMs, registryPropagationBudgetMs);

    // A third member inherits the spent deadline and fails on its first read,
    // so 50 cohort members cannot multiply the window.
    let lateRequests = 0;
    await assert.rejects(
      () =>
        verifyRegistryTarball(artifact, registryDistFor(artifact), {
          ...propagation,
          fetchImpl: async () => {
            lateRequests += 1;
            return new Response(null, { status: 404 });
          },
          wait: async () => {
            throw new Error('a spent set deadline must not wait again');
          },
        }),
      /returned HTTP 404/,
    );
    assert.equal(lateRequests, 1);
  } finally {
    removeDir(fixture.root);
  }
});

test('the published cohort verifies every member against one shared deadline', async t => {
  mockTrustedWorkflowEnvironment(t);
  const { createRegistryProvenanceExpectation, validateRegistryCohort } =
    await import('../prepare-bleedingdev-packages.mjs');
  const fixture = await createArtifactFixture();
  try {
    /** @type {{remainingMs: () => number}[]} */
    const deadlines = [];
    const expectations = new Set();
    const provenanceExpectation = createRegistryProvenanceExpectation(
      fixture.releaseArtifacts.manifest,
    );
    assert.ok(provenanceExpectation.invocation);
    provenanceExpectation.invocation.exactAttempt = true;
    const verified = await validateRegistryCohort(
      fixture.releaseArtifacts.manifest,
      { provenanceExpectation, publishConcurrency: 8, tag: 'latest' },
      {
        verifyRegistryDistTag: async () => {},
        verifyRegistryPackage: async (item, expectation, options) => {
          deadlines.push(options?.deadline);
          expectations.add(expectation);
          return { tarball: item.targetName };
        },
      },
    );
    assert.deepEqual(
      [...verified],
      fixture.releaseArtifacts.manifest.packages.map(item => [
        item.targetName,
        { tarball: item.targetName },
      ]),
    );
    assert.deepEqual(
      [...expectations],
      [provenanceExpectation],
      'the caller names the publishing run; the verifier never derives it',
    );
    await assert.rejects(
      validateRegistryCohort(
        fixture.releaseArtifacts.manifest,
        { publishConcurrency: 8, tag: 'latest' },
        {
          verifyRegistryDistTag: async () => {},
          verifyRegistryPackage: async () => ({}),
        },
      ),
      /provenance expectation/,
    );
    assert.equal(
      deadlines.length,
      fixture.releaseArtifacts.manifest.packages.length,
    );
    assert.ok(deadlines.length > 1);
    assert.equal(typeof deadlines[0]?.remainingMs, 'function');
    assert.equal(
      new Set(deadlines).size,
      1,
      'the cohort is one publish set and waits on one deadline',
    );
  } finally {
    removeDir(fixture.root);
  }
});

test('publishPackage outlasts a slow Rekor that answers 409 for its own retried entry', async () => {
  const { publishPackage } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const fixture = await createArtifactFixture();
  const artifact = fixture.releaseArtifacts.packages[0];
  assert.ok(artifact);
  const bytes = fs.readFileSync(artifact.artifactPath);
  const tlogConflict = () =>
    Object.assign(
      new Error(
        'error creating tlog entry - (409) an equivalent entry already exists in the transparency log',
      ),
      { code: 'TLOG_CREATE_ENTRY_ERROR' },
    );
  try {
    let calls = 0;
    /** @type {number[]} */
    const waits = [];
    const published = await publishPackage(
      artifact,
      { dryRun: false, tag: 'latest' },
      {
        artifactReader: () => bytes,
        publishAcceptedPackage: async () => {
          calls += 1;
          if (calls < 6) throw tlogConflict();
        },
        wait: async delay => {
          waits.push(delay);
        },
      },
    );
    assert.equal(published, artifact.targetName);
    assert.equal(calls, 6);
    assert.ok(waits.length > 0 && waits.every(delay => delay > 0));

    calls = 0;
    await assert.rejects(
      () =>
        publishPackage(
          artifact,
          { dryRun: false, tag: 'latest' },
          {
            artifactReader: () => bytes,
            publishAcceptedPackage: async () => {
              calls += 1;
              throw tlogConflict();
            },
            wait: async () => {},
          },
        ),
      /equivalent entry already exists/,
    );
    assert.ok(calls > 1);

    calls = 0;
    await assert.rejects(
      () =>
        publishPackage(
          artifact,
          { dryRun: false, tag: 'latest' },
          {
            artifactReader: () => bytes,
            publishAcceptedPackage: async () => {
              calls += 1;
              throw new Error('E403 forbidden');
            },
            wait: async () => {},
          },
        ),
      /E403 forbidden/,
    );
    assert.equal(calls, 1);
  } finally {
    removeDir(fixture.root);
  }
});

test('verifyRegistryProvenance validates npm DSSE SLSA subject bytes and trusted source', async () => {
  const { createRegistryProvenanceExpectation, verifyRegistryProvenance } =
    await import('../prepare-bleedingdev-packages.mjs');
  const fixture = await createArtifactFixture();
  const artifact = fixture.releaseArtifacts.packages.find(
    item => item.sourceName === '@modern-js/runtime',
  );
  assert.ok(artifact);
  const expectation = createRegistryProvenanceExpectation(
    fixture.releaseArtifacts.manifest,
    {
      GITHUB_REF: trustedWorkflow.ref,
      GITHUB_REPOSITORY: 'BleedingDev/ultramodern.js',
    },
  );
  const statement = provenanceStatement(artifact);
  const document = provenanceDocument(statement);
  const [subject] = statement.subject;
  const [attestation] = document.attestations;
  assert.ok(subject && attestation);
  const fetchCalls = [];
  /** @type {{bundle: unknown, expectation: typeof expectation}[]} */
  const sigstoreCalls = [];

  try {
    const result = await verifyRegistryProvenance(
      artifact,
      provenanceDist,
      expectation,
      async (url, options) => {
        fetchCalls.push({ options, url });
        return provenanceResponse(document);
      },
      async (bundle, verifiedExpectation) => {
        sigstoreCalls.push({ bundle, expectation: verifiedExpectation });
        return sigstoreVerificationResult(verifiedExpectation);
      },
    );

    assert.equal(result.subject, npmPurl(artifact));
    assert.equal(result.sourceCommit, releaseSource.commit);
    assert.equal(result.subjectSha512, subject.digest.sha512);
    assert.equal(fetchCalls.length, 1);
    assert.equal(sigstoreCalls.length, 1);
    assert.ok(sigstoreCalls[0]);
    assert.equal(sigstoreCalls[0].bundle, attestation.bundle);
    assert.equal(sigstoreCalls[0].expectation, expectation);
    assert.deepEqual(expectation, {
      certificateIdentity:
        'https://github.com/BleedingDev/ultramodern.js/.github/workflows/publish-bleedingdev.yml@refs/heads/main-ultramodern',
      issuer: trustedOidcIssuer,
      source: releaseSource,
      workflow: {
        path: trustedWorkflow.path,
        ref: trustedWorkflow.ref,
        repository: 'BleedingDev/ultramodern.js',
      },
    });
  } finally {
    removeDir(fixture.root);
  }
});

test('buffer publisher exchanges GitHub OIDC and sends only accepted bytes to libnpmpublish', async () => {
  const { publishAcceptedPackage } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const fixture = await createArtifactFixture();
  const artifact = fixture.releaseArtifacts.packages[0];
  assert.ok(artifact);
  const acceptedBytes = fs.readFileSync(artifact.artifactPath);
  /** @type {Request[]} */
  const requests = [];
  /** @typedef {{name: string, version: string}} PublishedManifest */
  /** @typedef {{access: string, defaultTag: string, provenance: boolean, timeout: number, "//registry.npmjs.org/:_authToken": string}} PublishOptions */
  /** @type {{bytes: Uint8Array, manifest: PublishedManifest, options: PublishOptions} | undefined} */
  let published;

  try {
    await publishAcceptedPackage(
      artifact,
      acceptedBytes,
      {
        acceptedTools: {
          node: process.version,
          npm: '11.17.0',
          pnpm: '10.28.2',
        },
        tag: 'latest',
      },
      {
        env: {
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-request-token',
          ACTIONS_ID_TOKEN_REQUEST_URL:
            'https://pipelines.actions.githubusercontent.com/example/oidc?api-version=2.0',
          GITHUB_ACTIONS: 'true',
        },
        fetchImpl: async (url, options) => {
          requests.push(new Request(url, options));
          return Response.json(
            requests.length === 1
              ? { value: 'github.oidc.token' }
              : { token: 'npm-publish-token' },
          );
        },
        loadRuntime: () => ({
          libnpmpublishVersion: '11.2.0',
          npmVersion: '11.17.0',
          /** @param {PublishedManifest} manifest @param {Uint8Array} bytes @param {PublishOptions} options */
          publish: async (manifest, bytes, options) => {
            published = {
              bytes,
              manifest,
              options,
            };
          },
        }),
      },
    );

    assert.equal(requests.length, 2);
    const [oidc, exchange] = requests;
    assert.ok(oidc && exchange);
    assert.match(oidc.url, /audience=npm%3Aregistry\.npmjs\.org/u);
    assert.equal(
      oidc.headers.get('authorization'),
      'Bearer github-request-token',
    );
    assert.equal(exchange.method, 'POST');
    assert.equal(
      new URL(exchange.url).pathname,
      `/-/npm/v1/oidc/token/exchange/package/${artifact.targetName.replace('/', '%2f')}`,
    );
    assert.equal(
      exchange.headers.get('authorization'),
      'Bearer github.oidc.token',
    );
    assert.ok(published);
    assert.deepEqual(published.bytes, acceptedBytes);
    assert.equal(published.manifest.name, artifact.targetName);
    assert.equal(published.manifest.version, artifact.version);
    assert.equal(published.options.access, 'public');
    assert.equal(published.options.defaultTag, 'latest');
    assert.equal(published.options.provenance, true);
    assert.equal(published.options.timeout, 300_000);
    assert.equal(
      published.options['//registry.npmjs.org/:_authToken'],
      'npm-publish-token',
    );
  } finally {
    removeDir(fixture.root);
  }
});

test('registry preflight rejects a non-forward candidate before publication', async () => {
  const { createRegistryProvenanceExpectation, preflightRegistryPackages } =
    await import('../prepare-bleedingdev-packages.mjs');
  const targetName = '@bleedingdev/modern-js-create';
  const version = '3.5.0-ultramodern.102';

  await assert.rejects(
    () =>
      preflightRegistryPackages(
        [{ targetName, version }],
        { dryRun: false, tag: 'latest', version },
        createRegistryProvenanceExpectation(
          { source: releaseSource },
          {
            GITHUB_REF: trustedWorkflow.ref,
            GITHUB_REPOSITORY: releaseSource.repository,
          },
        ),
        {
          lookupRegistryDistTag: async () => '3.5.0-ultramodern.103',
          lookupRegistryPackageDist: async () => null,
          verifyRegistryPackageDist: async () => {
            throw new Error(
              'absent candidates have no registry bytes to verify',
            );
          },
        },
      ),
    /must be greater than current latest 3\.5\.0-ultramodern\.103/u,
  );
});

test('trusted publishing rejects the entire absent cohort before the first registry mutation', async t => {
  mockTrustedWorkflowEnvironment(t);
  const { publishManifestPackages } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const fixture = await createArtifactFixture();
  /** @type {string[]} */
  const exchangeRequests = [];
  /** @type {string[]} */
  const registryMutations = [];

  try {
    await assert.rejects(
      () =>
        publishManifestPackages(
          fixture.releaseArtifacts,
          {
            dryRun: false,
            publishConcurrency: 1,
            tag: 'latest',
            version: '3.2.0-ultramodern.1',
          },
          {
            lookupRegistryDistTag: async () => '3.1.0-ultramodern.previous',
            lookupRegistryPackageDist: async () => null,
            publishPackage: async artifact => {
              registryMutations.push(artifact.targetName);
              return artifact.targetName;
            },
            trustedPublishing: {
              env: {
                ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-request-token',
                ACTIONS_ID_TOKEN_REQUEST_URL:
                  'https://pipelines.actions.githubusercontent.com/example/oidc?api-version=2.0',
                GITHUB_ACTIONS: 'true',
              },
              /** @param {string | URL} url */
              fetchImpl: async url => {
                const requestUrl = new URL(url);
                if (
                  requestUrl.hostname.endsWith('.actions.githubusercontent.com')
                ) {
                  return {
                    ok: true,
                    json: async () => ({
                      value: `github.oidc.token.${exchangeRequests.length + 1}`,
                    }),
                  };
                }
                exchangeRequests.push(requestUrl.pathname);
                return exchangeRequests.length === 2
                  ? { ok: false, status: 403 }
                  : {
                      ok: true,
                      json: async () => ({
                        token: `discarded-preflight-token-${exchangeRequests.length}`,
                      }),
                    };
              },
            },
          },
        ),
      error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /returned HTTP 403/u);
        assert.match(
          error.message,
          new RegExp(
            `npm trusted publishing preflight failed for 1 of ${fixture.releaseArtifacts.manifest.publishOrder.length} package\\(s\\):`,
            'u',
          ),
        );
        return true;
      },
    );

    assert.deepEqual(
      exchangeRequests.sort(),
      fixture.releaseArtifacts.manifest.publishOrder
        .map(
          packageName =>
            `/-/npm/v1/oidc/token/exchange/package/${packageName.replace('/', '%2f')}`,
        )
        .sort(),
    );
    assert.deepEqual(registryMutations, []);
  } finally {
    removeDir(fixture.root);
  }
});

// utils <- runtime <- plugin-a, then eight independent plugins, then create.
const createPoolFixture = () =>
  createArtifactFixture([
    {
      sourceName: '@modern-js/plugin-a',
      targetName: '@bleedingdev/modern-js-plugin-a',
      dependencies: {
        '@modern-js/runtime':
          'npm:@bleedingdev/modern-js-runtime@3.2.0-ultramodern.1',
      },
    },
    ...'bcdefghi'.split('').map(letter => ({
      sourceName: `@modern-js/plugin-${letter}`,
      targetName: `@bleedingdev/modern-js-plugin-${letter}`,
      dependencies: {},
    })),
  ]);
const createTarget = '@bleedingdev/modern-js-ultramodern-create';
/** @param {number} publishConcurrency */
const poolOptions = (publishConcurrency, dryRun = true) => ({
  dryRun,
  publishConcurrency,
  tag: 'latest',
  version: '3.2.0-ultramodern.1',
});
// Records every upload's start and end; `behaviour[targetName]` replaces the
// default acceptance after 5 ms.
/** @param {Record<string, () => Promise<void>>} [behaviour] */
const recordUploads = (behaviour = {}) => {
  /** @type {['start' | 'end' | 'fail', string][]} */
  const events = [];
  const inFlight = new Set();
  let maxInFlight = 0;
  /** @param {{targetName: string}} artifact */
  const publishPackage = async artifact => {
    events.push(['start', artifact.targetName]);
    inFlight.add(artifact.targetName);
    maxInFlight = Math.max(maxInFlight, inFlight.size);
    try {
      await (
        behaviour[artifact.targetName] ??
        (() => new Promise(resolve => setTimeout(resolve, 5)))
      )();
    } catch (error) {
      events.push(['fail', artifact.targetName]);
      throw error;
    } finally {
      inFlight.delete(artifact.targetName);
    }
    events.push(['end', artifact.targetName]);
    return artifact.targetName;
  };
  /** @param {string} kind @param {string} targetName */
  const indexOf = (kind, targetName) =>
    events.findIndex(
      ([eventKind, name]) => eventKind === kind && name === targetName,
    );
  const started = () =>
    events.filter(([kind]) => kind === 'start').map(([, name]) => name);
  return {
    indexOf,
    maxInFlight: () => maxInFlight,
    publishPackage,
    started,
  };
};
const absentRegistry = {
  lookupRegistryDistTag: async () => '3.1.0-ultramodern.previous',
  lookupRegistryPackageDist: async () => null,
};
// A promise the test settles by hand, so an upload ends exactly when asked.
const gate = () => {
  /** @type {PromiseWithResolvers<void>} */
  const { promise, resolve: open, reject: fail } = Promise.withResolvers();
  return { fail, open, wait: () => promise };
};
const utilsTarget = '@bleedingdev/modern-js-utils';
const runtimeTarget = '@bleedingdev/modern-js-runtime';
const pluginATarget = '@bleedingdev/modern-js-plugin-a';
test('the cohort uploads each member once npm accepted its dependencies, at most N at a time, without level barriers, create last', async t => {
  mockTrustedWorkflowEnvironment(t);
  const { publishManifestPackages } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const fixture = await createPoolFixture();
  const { manifest } = fixture.releaseArtifacts;
  const members = manifest.publishOrder.filter(name => name !== createTarget);
  assert.equal(manifest.publishOrder.at(-1), createTarget);
  const chain = [utilsTarget, runtimeTarget, pluginATarget];
  assert.deepEqual(
    manifest.publishOrder.filter(name => chain.includes(name)),
    chain,
  );

  try {
    for (const concurrency of [2, 8]) {
      // utils is slow, so the independent plugins overtake it.
      const slowUtils = gate();
      const uploads = recordUploads({ [utilsTarget]: slowUtils.wait });
      const published = publishManifestPackages(
        fixture.releaseArtifacts,
        poolOptions(concurrency),
        { ...absentRegistry, publishPackage: uploads.publishPackage },
      );
      // Every plugin that does not depend on utils finishes while it is held.
      const independent = members.filter(name => !chain.includes(name));
      while (!independent.every(name => uploads.indexOf('end', name) !== -1)) {
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      // runtime and plugin-a wait for utils; nothing waits for a level.
      assert.equal(uploads.indexOf('start', runtimeTarget), -1);
      assert.equal(uploads.indexOf('start', pluginATarget), -1);
      slowUtils.open();
      await published;

      for (const [dependency, consumer] of [
        [utilsTarget, runtimeTarget],
        [runtimeTarget, pluginATarget],
      ]) {
        assert.ok(dependency !== undefined && consumer !== undefined);
        assert.ok(
          uploads.indexOf('end', dependency) <
            uploads.indexOf('start', consumer),
          `${consumer} started before npm accepted ${dependency}`,
        );
      }
      // The pool is as wide as the cap and never wider.
      assert.equal(uploads.maxInFlight(), concurrency);
      // create starts only after every other member returned.
      for (const member of members) {
        assert.ok(
          uploads.indexOf('end', member) <
            uploads.indexOf('start', createTarget),
          `create started before ${member} returned at concurrency ${concurrency}`,
        );
      }
      assert.deepEqual(
        uploads.started().sort(),
        [...manifest.publishOrder].sort(),
      );
    }
  } finally {
    removeDir(fixture.root);
  }
});

test('a failed upload leaves no consumer of it on npm: nothing starts after it, its dependents never do, create never does', async t => {
  mockTrustedWorkflowEnvironment(t);
  const { publishManifestPackages } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const fixture = await createPoolFixture();
  const { manifest } = fixture.releaseArtifacts;

  try {
    // utils fails while the independent plugins are still in flight: those
    // finish, its consumers (runtime, plugin-a) never start, nor does
    // anything else, and the failure surfaces.
    const failingUtils = gate();
    const held = gate();
    /** @type {Record<string, typeof held.wait>} */
    const behaviour = { [utilsTarget]: failingUtils.wait };
    for (const name of manifest.publishOrder) {
      if (name !== utilsTarget) {
        behaviour[name] = held.wait;
      }
    }
    const uploads = recordUploads(behaviour);
    const published = publishManifestPackages(
      fixture.releaseArtifacts,
      poolOptions(8),
      { ...absentRegistry, publishPackage: uploads.publishPackage },
    );
    while (uploads.started().length < 8) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    const inFlight = uploads.started();
    assert.ok(inFlight.includes(utilsTarget));
    assert.ok(!inFlight.includes(runtimeTarget));
    failingUtils.fail(new Error('fixture: npm publish failed for utils'));
    await new Promise(resolve => setTimeout(resolve, 5));
    held.open();
    await assert.rejects(published, /fixture: npm publish failed for utils/u);

    assert.deepEqual(uploads.started(), inFlight);
    assert.equal(uploads.indexOf('start', runtimeTarget), -1);
    assert.equal(uploads.indexOf('start', pluginATarget), -1);
    assert.equal(uploads.indexOf('start', createTarget), -1);
    for (const name of inFlight.filter(name => name !== utilsTarget)) {
      assert.notEqual(uploads.indexOf('end', name), -1);
    }
  } finally {
    removeDir(fixture.root);
  }
});

test('a rerun after a failed upload reuses what npm accepted and uploads only the rest, create last', async t => {
  mockTrustedWorkflowEnvironment(t);
  const { publishManifestPackages } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const fixture = await createPoolFixture();
  const { manifest } = fixture.releaseArtifacts;
  const artifacts = new Map(
    fixture.releaseArtifacts.packages.map(item => [item.targetName, item]),
  );
  // The fake registry keeps the integrity npm accepted for each target.
  /** @type {Map<string, string>} */
  const npm = new Map();
  const registry = {
    /** @param {string} name */
    lookupRegistryDistTag: async name =>
      npm.has(name) ? '3.2.0-ultramodern.1' : '3.1.0-ultramodern.previous',
    /** @param {string} name */
    lookupRegistryPackageDist: async name => {
      const integrity = npm.get(name);
      if (integrity === undefined) return null;
      const artifact = artifacts.get(name);
      assert.ok(artifact);
      return { ...registryDistFor(artifact), integrity };
    },
    preflightTrustedPublishingPackages: async () => {},
    /** @type {import('../lib/prepare-bleedingdev-packages/registry.mjs').DistCheck} */
    verifyRegistryPackageDist: async (item, dist) => {
      assert.ok('integrity' in item && typeof item.integrity === 'string');
      assert.equal(
        dist.integrity,
        item.integrity,
        `${item.targetName} drifted`,
      );
    },
  };
  /** @param {import('../lib/prepare-bleedingdev-packages/registry.mjs').PublishArtifact} artifact */
  const accept = artifact => {
    assert.ok(typeof artifact.integrity === 'string');
    npm.set(artifact.targetName, artifact.integrity);
    return artifact.targetName;
  };
  const failing = '@bleedingdev/modern-js-plugin-c';

  try {
    const first = [];
    await assert.rejects(
      publishManifestPackages(fixture.releaseArtifacts, poolOptions(2, false), {
        ...registry,
        publishPackage: async artifact => {
          first.push(artifact.targetName);
          await new Promise(resolve => setTimeout(resolve, 5));
          if (artifact.targetName === failing) {
            throw new Error('fixture: npm publish failed for plugin-c');
          }
          return accept(artifact);
        },
      }),
      /fixture: npm publish failed for plugin-c/u,
    );
    assert.equal(npm.has(failing), false);
    assert.equal(npm.has(createTarget), false);
    const placed = [...npm.keys()];
    assert.ok(placed.length > 0);
    // What the failed attempt left on npm is installable: every package it
    // placed has each of its cohort dependencies there too.
    for (const name of placed) {
      const dependencies = manifest.dependencyGraph[name];
      assert.ok(dependencies);
      for (const dependency of dependencies) {
        assert.ok(
          npm.has(dependency),
          `${name} is on npm without ${dependency}`,
        );
      }
    }

    const readBack = () =>
      assert.fail('live publish must not poll npm after acceptance');
    /** @type {string[]} */
    const second = [];
    await publishManifestPackages(
      fixture.releaseArtifacts,
      poolOptions(2, false),
      {
        ...registry,
        validateRegistryCohort: readBack,
        verifyRegistryDistTag: readBack,
        verifyRegistryPackage: readBack,
        publishPackage: async artifact => {
          second.push(artifact.targetName);
          return accept(artifact);
        },
      },
    );
    assert.deepEqual(
      [...second].sort(),
      manifest.publishOrder.filter(name => !placed.includes(name)).sort(),
    );
    assert.equal(second.at(-1), createTarget);
    assert.deepEqual([...npm.keys()].sort(), [...manifest.publishOrder].sort());
  } finally {
    removeDir(fixture.root);
  }
});

test('dry-run validates the staged package without credentials or publication', async t => {
  const { publishPackage, validateAcceptedPackageDryRun } = await import(
    '../prepare-bleedingdev-packages.mjs'
  );
  const fixture = await createArtifactFixture();
  t.after(() => removeDir(fixture.root));
  const artifact = fixture.releaseArtifacts.packages[0];
  assert.ok(artifact);
  t.mock.method(globalThis, 'fetch', () =>
    assert.fail('unexpected network request'),
  );
  /** @type {ReturnType<typeof validateAcceptedPackageDryRun> | undefined} */
  let validated;
  await publishPackage(
    artifact,
    { acceptedTools: releaseTools, dryRun: true, tag: 'latest' },
    {
      publishAcceptedPackage: () => assert.fail('unexpected live publish'),
      validateAcceptedPackageDryRun: (item, bytes, options) => {
        validated = validateAcceptedPackageDryRun(item, bytes, options, {
          loadRuntime: () => ({
            npmVersion: releaseTools.npm,
            publish: () => assert.fail('unexpected npm publish'),
          }),
        });
      },
    },
  );
  assert.ok(validated);
  assert.deepEqual(validated.manifest, {
    name: artifact.targetName,
    version: artifact.version,
  });
  assert.equal(validated.bytes, fs.statSync(artifact.artifactPath).size);
});

test('registry source checks distinguish an absent package from rate limiting', async () => {
  const api = await import('../prepare-bleedingdev-packages.mjs');
  const packageName = '@bleedingdev/modern-js-ultramodern-create';
  const request = {
    packageName,
    requestedVersion: '3.2.0-ultramodern.1',
    sourceCommit: releaseSource.commit,
    sourceRepository: releaseSource.repository,
    env: {},
  };
  let fetchedUrl;
  const state = await api.assertRegistrySourceCommitUnpublished(request, {
    fetchImpl: async url => {
      fetchedUrl = url;
      return new Response(null, { status: 404 });
    },
  });
  assert.equal(
    fetchedUrl,
    `https://registry.npmjs.org/${encodeURIComponent(packageName)}?write=true`,
  );
  assert.equal(state.versionCount, 0);
  await assert.rejects(
    api.assertRegistrySourceCommitUnpublished(request, {
      fetchImpl: async () => new Response(null, { status: 429 }),
    }),
    /HTTP 429/,
  );
});

test('a coherent registry package passes byte and provenance checks without waiting', async () => {
  const api = await import('../prepare-bleedingdev-packages.mjs');
  const fixture = await createArtifactFixture();
  try {
    const artifact = fixture.releaseArtifacts.packages[0];
    assert.ok(artifact);
    const dist = registryDistFor(artifact);
    const bytes = fs.readFileSync(artifact.artifactPath);
    let provenanceChecks = 0;
    const verified = await api.verifyRegistryPackage(
      artifact,
      api.createRegistryProvenanceExpectation(
        fixture.releaseArtifacts.manifest,
        {
          GITHUB_REF: trustedWorkflow.ref,
          GITHUB_REPOSITORY: releaseSource.repository,
        },
      ),
      {
        wait: () => assert.fail('unexpected propagation wait'),
        lookupRegistryPackageDist: async () => dist,
        verifyRegistryProvenance: async (item, metadata, expectation) => {
          provenanceChecks += 1;
          return api.verifyRegistryProvenance(
            item,
            metadata,
            expectation,
            async () =>
              provenanceResponse(
                provenanceDocument(provenanceStatement(artifact)),
              ),
            async () => sigstoreVerificationResult(expectation),
          );
        },
        verifyRegistryTarball: (item, metadata, options) =>
          api.verifyRegistryTarball(item, metadata, {
            ...options,
            fetchImpl: async () => tarballResponse(bytes),
          }),
      },
    );
    assert.deepEqual(verified, dist);
    assert.equal(provenanceChecks, 1);
  } finally {
    removeDir(fixture.root);
  }
});

test('cohort preparation rejects sidecar repository metadata from a different trusted source path', async () => {
  await assert.rejects(
    createArtifactFixture(
      [],
      [
        {
          name: '@bleedingdev/braces',
          version: '3.0.3',
          repository: 'ultramodernjs/ultramodern.js',
        },
      ],
    ),
    /package repository does not match its producer source repository/,
  );
});
