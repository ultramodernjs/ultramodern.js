// Consumer: independent sidecar artifact and qualification acceptance.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const load = () => import('../sidecar-bundle.mjs');
const artifacts = () =>
  import('../lib/prepare-bleedingdev-packages/release-artifacts.mjs');

/**
 * @typedef {{profile:string, inputs:unknown[], tools:object, source:object, sidecars:object, producer:object, probes:object}} FixtureDocument
 * @typedef {(value: FixtureDocument) => unknown} Mutation
 * @typedef {{version:string, publishedAt:string, integrity:string}} Receipt
 */

/**
 * @param {import('node:test').TestContext} t
 * @param {string} [profile]
 * @param {{sourceRepository?:string, packageRepository?:string, probes?:Record<string,boolean>}} [metadata]
 */
async function fixture(t, profile = 'parser', metadata = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundle = await load();
  const { canonicalJson, resolveSourceIdentity, resolveToolVersions } =
    await artifacts();
  const { writeSidecarStagingManifest } = await import(
    '../lib/prepare-bleedingdev-packages/sidecars.mjs'
  );
  const source = {
    ...resolveSourceIdentity(),
    ...(metadata.sourceRepository !== undefined &&
    metadata.sourceRepository !== ''
      ? { repository: metadata.sourceRepository }
      : {}),
  };
  const tools = resolveToolVersions();
  // These are synthetic unit-test invocation IDs, never uploaded as production receipts.
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY_ID: '1151231350',
    GITHUB_REPOSITORY: source.repository,
    GITHUB_SHA: source.commit,
    GITHUB_RUN_ID: '12345',
    GITHUB_RUN_ATTEMPT: '1',
  };
  const output = path.join(root, 'bundle');
  fs.mkdirSync(output);
  const selected = bundle.sidecarProfile(profile);
  const inputs = bundle.readSidecarBundleInputs(profile);
  const staged = inputs.map(input => {
    const stagedDir = path.join(root, input.id);
    fs.mkdirSync(stagedDir);
    fs.writeFileSync(
      path.join(stagedDir, 'index.js'),
      'module.exports = {};\n',
    );
    const packageJson = {
      name: input.name,
      version: input.version,
      main: 'index.js',
      license: 'MIT',
      repository: {
        type: 'git',
        url: `git+https://github.com/${metadata.packageRepository ?? source.repository}.git`,
      },
      publishConfig: {
        access: 'public',
        registry: 'https://registry.npmjs.org/',
      },
    };
    fs.writeFileSync(
      path.join(stagedDir, 'package.json'),
      `${JSON.stringify(packageJson)}\n`,
    );
    return {
      name: input.name,
      version: input.version,
      root: `packages/sidecar/${input.id}`,
      stagedDir,
      packageJson,
    };
  });
  const { descriptor } = writeSidecarStagingManifest(output, staged, {
    publishBefore: selected.publishBefore,
  });
  const accepted = bundle.writeSidecarBundle(output, {
    descriptor,
    source,
    tools,
    env,
    profile,
  });
  const options = { source, tools, env };
  const receiptPath = path.join(root, 'qualification.json');
  const probes =
    metadata.probes ??
    Object.fromEntries(
      selected.probeKeys.map(/** @param {string} key */ key => [key, true]),
    );
  bundle.writeSidecarQualification(output, probes, { env, receiptPath });
  /** @param {string} file @param {Mutation} transform */
  const rewrite = (file, transform) => {
    const before = fs.readFileSync(file);
    const next = transform(JSON.parse(before.toString('utf8')));
    fs.writeFileSync(file, `${canonicalJson(next, 2)}\n`);
    return () => fs.writeFileSync(file, before);
  };
  return { ...bundle, output, accepted, options, receiptPath, probes, rewrite };
}

test('independent bundle accepts only its unchanged v2 artifact and exact same-run qualification', async t => {
  const f = await fixture(t);
  assert.equal(f.accepted.sidecars.packages.length, 1);
  assert.equal(f.accepted.sidecars.manifest.schemaVersion, 2);
  assert.equal(
    f.accepted.sidecars.manifest.publishBefore,
    '@bleedingdev/modern-js-utils',
  );
  assert.equal(
    f.verifySidecarQualification(f.output, f.receiptPath, f.options)
      .bundleSha256,
    f.accepted.bundleSha256,
  );
  assert.throws(
    () =>
      f.verifySidecarBundle(f.output, {
        ...f.options,
        env: { ...f.options.env, GITHUB_RUN_ATTEMPT: '2' },
      }),
    /run and attempt/,
  );
  assert.throws(
    () =>
      f.verifySidecarBundle(f.output, {
        ...f.options,
        env: { ...f.options.env, GITHUB_RUN_ID: '98765' },
      }),
    /run and attempt/,
  );
  assert.throws(
    () =>
      f.verifySidecarBundle(f.output, {
        ...f.options,
        env: { ...f.options.env, GITHUB_SHA: 'f'.repeat(40) },
      }),
    /workflow source/,
  );
  assert.throws(
    () =>
      f.writeSidecarQualification(f.output, f.probes, {
        env: {},
        receiptPath: path.join(f.output, 'bad.json'),
      }),
    /GitHub workflow/,
  );
});

test('bundle rejects schema widening, checkout/tool/input drift, extra files and symlinks', async t => {
  const f = await fixture(t);
  const file = path.join(f.output, f.sidecarBundleFile);
  /** @type {[Mutation, RegExp][]} */
  const cases = [
    [
      value => ({ ...value, cohortVersion: '3.8.2-ultramodern.29' }),
      /unknown or missing/,
    ],
    [value => ({ ...value, mode: 'cohort' }), /schema or mode/],
    [
      value => ({
        ...value,
        sidecars: { ...value.sidecars, manifestPath: '../sidecars.json' },
      }),
      /Unsafe/,
    ],
    [
      value => ({ ...value, tools: { ...value.tools, npm: '99.0.0' } }),
      /toolchain/,
    ],
    [value => ({ ...value, inputs: value.inputs.slice(1) }), /recipe or patch/],
    [
      value => ({
        ...value,
        source: { ...value.source, commit: 'f'.repeat(40) },
      }),
      /workflow source/,
    ],
  ];
  for (const [transform, message] of cases) {
    const restore = f.rewrite(file, transform);
    assert.throws(() => f.verifySidecarBundle(f.output, f.options), message);
    restore();
  }
  const extra = path.join(f.output, 'manifest.json');
  fs.writeFileSync(extra, '{}');
  assert.throws(() => f.verifySidecarBundle(f.output, f.options), /file set/);
  fs.rmSync(extra);
  const [packed] = f.accepted.sidecars.manifest.packages;
  assert.ok(packed);
  const tarball = path.join(f.output, packed.tarballPath);
  const bytes = fs.readFileSync(tarball);
  fs.writeFileSync(tarball, Buffer.concat([bytes, Buffer.from('drift')]));
  assert.throws(
    () => f.verifySidecarBundle(f.output, f.options),
    /size mismatch/,
  );
  fs.writeFileSync(tarball, bytes);
  const renamed = `${tarball}.original`;
  fs.renameSync(tarball, renamed);
  fs.symlinkSync(renamed, tarball);
  assert.throws(
    () => f.verifySidecarBundle(f.output, f.options),
    /regular file/,
  );
});

test('qualification cannot substitute probes, producer, source or accepted packed digest', async t => {
  const f = await fixture(t);
  /** @type {Mutation[]} */
  const mutations = [
    value => ({
      ...value,
      probes: { ...value.probes, 'packed-install': false },
    }),
    value => ({ ...value, probes: { ...value.probes, extra: true } }),
    value => ({ ...value, producer: { ...value.producer, runAttempt: '2' } }),
    value => ({ ...value, bundleSha256: 'f'.repeat(64) }),
    value => ({
      ...value,
      source: { ...value.source, commit: 'f'.repeat(40) },
    }),
    value => ({
      ...value,
      sidecars: { ...value.sidecars, sha256: 'f'.repeat(64) },
    }),
  ];
  for (const transform of mutations) {
    const restore = f.rewrite(f.receiptPath, transform);
    assert.throws(
      () => f.verifySidecarQualification(f.output, f.receiptPath, f.options),
      /does not bind/,
    );
    restore();
  }
  assert.throws(
    () =>
      f.writeSidecarQualification(
        f.output,
        { ...f.probes, 'packed-install': false },
        { env: f.options.env, receiptPath: path.join(f.output, 'bad.json') },
      ),
    /required probe/,
  );
});

test('independent CLI arguments fail closed on cross-mode inputs and unsafe output roots', async () => {
  const { parseArgs } = await import('../publish-sidecars.mjs');
  const { resolveSidecarOutput } = await load();
  assert.throws(() => parseArgs(['--mode', 'unknown']), /cohort or sidecars/);
  assert.throws(() => parseArgs(['--mode', 'sidecars']), /--qualification/);
  assert.throws(
    () => parseArgs(['--qualification', 'x']),
    /independent-sidecar-only/,
  );
  assert.throws(
    () => resolveSidecarOutput('/tmp/sidecar-bundle'),
    /must be inside/,
  );
});

test('SDK bundle and qualification reject substituted profiles', async t => {
  const f = await fixture(t, 'mf-sdk');
  assert.throws(
    () =>
      f.verifySidecarBundle(f.output, {
        ...f.options,
        env: { ...f.options.env, BLEEDINGDEV_SIDECAR_PROFILE: 'parser' },
      }),
    /workflow selection/,
  );
  for (const profile of ['unknown', '__proto__', 'constructor', null]) {
    assert.throws(() => f.sidecarProfile(profile), /Unknown sidecar profile/);
  }
  /** @type {Mutation[]} */
  const mutations = [
    value => ({ ...value, profile: 'parser' }),
    value => ({ ...value, profile: 'unknown' }),
  ];
  for (const transform of mutations) {
    const restore = f.rewrite(
      path.join(f.output, f.sidecarBundleFile),
      transform,
    );
    assert.throws(
      () => f.verifySidecarBundle(f.output, f.options),
      /recipe or patch|Unknown sidecar profile/,
    );
    restore();
  }
  const restore = f.rewrite(f.receiptPath, value => ({
    ...value,
    profile: 'parser',
  }));
  assert.throws(
    () => f.verifySidecarQualification(f.output, f.receiptPath, f.options),
    /does not bind/,
  );
  restore();
});

/** @type {[string,string,string,Record<string,boolean>][]} */
const profiles = [
  [
    'mf-sdk',
    '@bleedingdev/modern-js-federation-runtime',
    'fb4b0dfd33a0588ad3821f1d56e2316044ae0b721c515a69080d7d9d9de72e3e',
    { 'packed-install': true, 'mf-sdk-cjs-api': true, 'mf-sdk-esm-api': true },
  ],
  [
    'tanstack-redact',
    '@bleedingdev/modern-js-ultramodern-app-tools',
    '031100f7084c26395580efca95d0767790e2e27871258299d1b1d3da0b8d5125',
    {
      'packed-install': true,
      'redact-patch-marker': true,
      'redact-server-render': true,
    },
  ],
];
for (const [profile, publishBefore, patch, probes] of profiles) {
  test(`${profile} qualification binds the reviewed patch and probes`, async t => {
    const f = await fixture(t, profile, { probes });
    const accepted = f.verifySidecarQualification(
      f.output,
      f.receiptPath,
      f.options,
    );
    assert.deepEqual(
      accepted.sidecars.packages.map(
        /** @param {{name:string}} item */ item => item.name,
      ),
      [`@bleedingdev/${profile}`],
    );
    assert.equal(accepted.sidecars.manifest.publishBefore, publishBefore);
    assert.equal(accepted.manifest.inputs[0].patch.sha256, patch);
  });
}

/** @type {[string,[Receipt,Receipt]][]} */
const placeholders = [
  [
    '@bleedingdev/mf-sdk',
    [
      {
        version: '0.0.0-stage',
        publishedAt: '2026-10-11T22:50:37.736Z',
        integrity:
          'sha512-wU6deymL1rA/g7Bafhpi8Fapo2tv1LOvM0zF9Fv/XxGaTMrFQ4+CTdGwfa612Rav39snYxCfTN8PdZe8o4YN0Q==',
      },
      {
        version: '0.0.0-bootstrap',
        publishedAt: '2026-10-11T22:52:44.118Z',
        integrity:
          'sha512-w7s0htCV+el/sZYevmEMA+/JAhwTqYKR2l9FqWypcpW2yhhB6H7zaeIyg0o/55NUT0KmmCL+4Rf96N43p1lLSw==',
      },
    ],
  ],
  [
    '@bleedingdev/tanstack-redact',
    [
      {
        version: '0.0.0-stage',
        publishedAt: '2026-10-28T23:44:23.507Z',
        integrity:
          'sha512-O2lJVu5WmLaAjC9njVTrbXkbywYKN1ScFVD4RGIV7iJra13PxmjgUv6i86OjuarGJIC4K0fS8AGBBIQDKBN9CA==',
      },
      {
        version: '0.0.0-bootstrap',
        publishedAt: '2026-10-28T23:44:58.304Z',
        integrity:
          'sha512-vXq2yWHar3WlXXvKF6ij7O2G+GZCsWmmxlsnBbeB8V/oWOUX+76T0cMgkGpQPgVm2wxZ4293s0Fq3PnAaYdptA==',
      },
    ],
  ],
];
for (const [name, receipts] of placeholders) {
  test(`${name} exempts only the two pinned placeholder receipts`, async () => {
    const { assertSidecarReuseProvenance } = await import(
      '../lib/prepare-bleedingdev-packages/sidecar-publication.mjs'
    );
    const { resolveSourceIdentity } = await artifacts();
    const options = { env: {}, source: resolveSourceIdentity() };
    /** @type {{name:string, versions:Record<string,{name:string,version:string,dist:{integrity:string}}>, time:Record<string,string> & {created:string,modified:string}}} */
    const metadata = {
      name,
      versions: {},
      time: {
        created: receipts[0].publishedAt,
        modified: '2026-11-01T00:00:00.000Z',
      },
    };
    for (const { version, integrity, publishedAt } of receipts) {
      metadata.versions[version] = { name, version, dist: { integrity } };
      metadata.time[version] = publishedAt;
    }
    const integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
    const [, bootstrap] = receipts;
    const sidecar = {
      name,
      version: bootstrap.version,
      integrity: bootstrap.integrity,
    };
    await assertSidecarReuseProvenance(sidecar, metadata, options);
    for (const { version, publishedAt } of receipts) {
      const changed = structuredClone(metadata);
      changed.time[version] = new Date(
        Date.parse(publishedAt) + 1,
      ).toISOString();
      await assert.rejects(
        assertSidecarReuseProvenance(sidecar, changed, options),
        /grandfathered version publication time must be/u,
      );
    }
    for (const { version } of receipts) {
      const changed = structuredClone(metadata);
      const entry = changed.versions[version];
      assert.ok(entry);
      entry.dist.integrity = integrity;
      await assert.rejects(
        assertSidecarReuseProvenance(
          { name, version, integrity },
          changed,
          options,
        ),
        /grandfathered version integrity does not match/u,
      );
    }
    const version = '1.0.0';
    metadata.versions[version] = { name, version, dist: { integrity } };
    metadata.time[version] = metadata.time.modified;
    await assert.rejects(
      assertSidecarReuseProvenance(
        { name, version, integrity },
        metadata,
        options,
      ),
      /missing SLSA v1 provenance and is not a grandfathered version/u,
    );
  });
}

test('new bundles reject stale repository metadata even with authentic packed digests after transfer', async t => {
  await assert.rejects(
    fixture(t, 'parser', {
      sourceRepository: 'ultramodernjs/ultramodern.js',
      packageRepository: 'BleedingDev/ultramodern.js',
    }),
    /package repository does not match its producer source repository/,
  );
});

test('an MF cohort bundle cannot be relabeled as the standalone SDK', async t => {
  const f = await fixture(t, 'mf-cohort');
  f.rewrite(path.join(f.output, f.sidecarBundleFile), value => ({
    ...value,
    profile: 'mf-sdk',
  }));
  assert.throws(
    () => f.verifySidecarBundle(f.output, f.options),
    /recipe or patch/iu,
  );
});
