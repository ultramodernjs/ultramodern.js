const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const {
  createOperationalAcceptanceReceiptFixture,
  fixtureClosureSha256,
} = require('./support/operational-acceptance-fixture');

const repoRoot = path.resolve(__dirname, '../../..');
const receiptCliPath = path.resolve(
  __dirname,
  '../published-create-proof/acceptance-receipt.mjs',
);

/**
 * @typedef {{packageName:string,version:string}} FederationPackage
 * @typedef {{targetName:string,version:string,integrity:string}} ArtifactPackage
 * @typedef {{appId:string,buildMarker:string,releaseVersion:string,sourceRevision:string,moduleFederation:FederationPackage[]}} RuntimeApp
 * @typedef {{id:string,status:string,details:{command?:string,baselineRevision?:string,apps?:RuntimeApp[],closureIdentities?:[{version:string},...{version:string}[]],artifactMode?:string,assertionCount?:number,evidencePath?:string,mutations?:{apiResponse:{value:string}}}}} ReceiptResult
 * @typedef {{schemaVersion:number,profile:{version:number,requiredResults:string[]},binding:{profile:{version:number},manifest:{cohortDigest:string},runtimeIdentity:{node:[RuntimeApp,...RuntimeApp[]],workerd:[RuntimeApp,...RuntimeApp[]]},artifacts:{moduleFederation:FederationPackage[],runtimeModuleFederation:FederationPackage[],packages:[ArtifactPackage,...ArtifactPackage[]]},create:{targetName:string,integrity:string},supplyChain:{closureSha256:string}},results:ReceiptResult[]}} Receipt
 * @typedef {{rendererProfile:{compiler:{version:string},router:{coreVersion:string}},routerBindings:{main:{owner:string}}}} ChangedUi
 */

/** @param {Receipt} receipt @param {string} id */
function requiredResult(receipt, id) {
  const result = receipt.results.find(item => item.id === id);
  assert.ok(result, `Missing fixture result: ${id}`);
  return result;
}

/** @param {string} value */
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

/** @param {string} root */
async function createReceiptFixture(root, mode = 'source') {
  const receiptApi = await import(pathToFileURL(receiptCliPath).href);
  const { bindSupplyChainEvidence, createAcceptanceReceipt } = receiptApi;
  const { createReleaseArtifacts } = await import(
    '../../ultramodern-publish/prepare-bleedingdev-packages.mjs'
  );
  const { readReleaseManifest } = await import(
    '../../ultramodern-publish/lib/source-create-proof/release-manifest.mjs'
  );
  const { createTemplateRequiredFiles } = await import(
    '../../ultramodern-publish/lib/prepare-bleedingdev-packages/constants.mjs'
  );
  const version = '3.4.0-ultramodern.2';
  const aliases = {
    '@modern-js/ultramodern-create':
      '@bleedingdev/modern-js-ultramodern-create',
    '@modern-js/i18n-utils': '@bleedingdev/modern-js-i18n-utils',
  };
  const packages = Object.entries(aliases).map(([sourceName, targetName]) => {
    const packageDir = path.join(root, 'staged', path.basename(sourceName));
    const isCreate = sourceName === '@modern-js/ultramodern-create';
    const exports = {
      '.': './index.js',
      './ultramodern-workspace': './index.js',
      './ultramodern-workspace/codesmith': './index.js',
    };
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({
        name: targetName,
        version,
        exports,
        publishConfig: { access: 'public', exports },
        dependencies: isCreate
          ? {
              '@modern-js/i18n-utils': `npm:${aliases['@modern-js/i18n-utils']}@${version}`,
              '@module-federation/dts-plugin': '2.8.0',
              '@module-federation/modern-js-v3': '2.8.0',
              '@module-federation/runtime': '2.8.0',
            }
          : {},
        ...(isCreate ? { ultramodern: { frameworkVersion: version } } : {}),
      }),
    );
    for (const file of [
      'index.js',
      ...(isCreate ? createTemplateRequiredFiles : []),
    ]) {
      const target = path.join(packageDir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'fixture\n');
    }
    return {
      sourceName,
      targetName,
      version,
      packageDir: path.relative(repoRoot, packageDir),
    };
  });
  const releaseDir = path.join(root, 'release');
  createReleaseArtifacts({
    aliases,
    outDir: releaseDir,
    packages,
    source: {
      commit: '1'.repeat(40),
      repository: 'BleedingDev/ultramodern.js',
    },
    tag: 'latest',
    tools: { node: process.version, npm: '11.0.0', pnpm: '11.17.0' },
    version,
  });
  const manifestPath = path.join(releaseDir, 'manifest.json');
  const release = readReleaseManifest({ manifestPath });
  const runIdentity = 'github:BleedingDev/ultramodern.js:run:123:attempt:1';
  const receipt = createAcceptanceReceipt({
    release,
    mode,
    profile: { id: 'erp-10', verticalCount: 10 },
    createPackage: {
      packageName: release.createPackage.targetName,
      version: release.createPackage.version,
      exactSpecifier: `${release.createPackage.targetName}@${release.createPackage.version}`,
    },
    runtime: {
      arch: 'x64',
      node: '24.0.0',
      npm: '11.0.0',
      platform: 'linux',
      playwright: '1.60.0',
      pnpm: '10.0.0',
      registry: { name: 'npm', version: '11.0.0', integrity: 'sha512-npm' },
      yaml: { name: 'yaml', version: '2.0.0', integrity: 'sha512-yaml' },
    },
    registry: {
      cohortPackages: 'verified',
      sourceCandidateTrustPolicyExclude:
        mode === 'source'
          ? release.packages
              .map(item => `${item.targetName}@${item.version}`)
              .sort()
          : [],
      externalDependencies: 'verified',
      resolution: 'verified',
      url: 'https://registry.npmjs.org/',
    },
    runIdentity,
  });
  bindSupplyChainEvidence(receipt, {
    closureSha256: fixtureClosureSha256,
    lockSha256: digest('lock'),
    registryMetadataSha256: digest('registry'),
    releaseManifestSha256: release.manifestSha256,
  });
  const receiptPath = path.join(root, 'acceptance-receipt.json');
  const operationalEvidence = await createOperationalAcceptanceReceiptFixture({
    evidencePath: path.join(
      root,
      'acceptance-receipt.operational-independence.json',
    ),
    overrides: {
      identity: {
        baselineRevision: '2'.repeat(40),
        changedRevision: '3'.repeat(40),
        releaseVersion: '0.1.0',
        runtimeReleaseVersion: '0.1.0',
        runtimeSourceRevision: '2'.repeat(40),
      },
    },
    receipt,
    receiptApi,
  });
  assert.ok(operationalEvidence.evidencePath !== undefined);
  assert.ok(operationalEvidence.evidenceSource !== undefined);
  const runtimeModuleFederation =
    receipt.binding.artifacts.moduleFederation.filter(
      /** @param {FederationPackage} item */ item =>
        item.packageName === '@module-federation/runtime',
    );
  for (const platform of ['node', 'workerd']) {
    for (const app of receipt.binding.runtimeIdentity[platform]) {
      app.moduleFederation = structuredClone(runtimeModuleFederation);
      app.buildMarker = digest(`${platform}:${app.appId}`);
    }
    requiredResult(receipt, `${platform}-release-identity`).details.apps =
      structuredClone(receipt.binding.runtimeIdentity[platform]);
  }
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return {
    manifestPath,
    operationalEvidencePath: operationalEvidence.evidencePath,
    operationalEvidenceSource: operationalEvidence.evidenceSource,
    receiptPath,
    receiptSource: fs.readFileSync(receiptPath, 'utf8'),
    receiptApi,
    release,
    runIdentity,
  };
}

/** @param {{manifestPath:string,receiptPath:string,runIdentity:string}} fixture */
function verifyReceipt({ manifestPath, receiptPath, runIdentity }) {
  return spawnSync(
    process.execPath,
    [
      receiptCliPath,
      '--verify',
      '--manifest',
      manifestPath,
      '--receipt',
      receiptPath,
      '--run-identity',
      runIdentity,
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
}

test('producer receipt preserves runtime-only MF identity and distinct native target markers', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-receipt-'));
  try {
    const fixture = await createReceiptFixture(root);
    const receipt = JSON.parse(fixture.receiptSource);
    assert.deepEqual(receipt.binding.artifacts.runtimeModuleFederation, [
      { packageName: '@module-federation/runtime', version: '2.8.0' },
    ]);
    const valid = verifyReceipt(fixture);
    assert.equal(valid.status, 0, valid.stderr || valid.stdout);
    assert.match(valid.stdout, /Verified ERP-10 acceptance receipt/);

    /** @type {[string,(receipt:Receipt)=>void,RegExp][]} */
    const mutations = [
      [
        'compile-only local command substituted for Node staging',
        receipt => {
          requiredResult(receipt, 'build').details.command = 'pnpm build';
        },
        /build must prove pnpm node:build/u,
      ],
      [
        'Cloudflare stage reused Node command evidence',
        receipt => {
          requiredResult(receipt, 'cloudflare-build').details.command =
            'pnpm node:build';
        },
        /cloudflare-build must prove pnpm cloudflare:build/u,
      ],
      [
        'operational baseline differs from served application revision',
        receipt => {
          requiredResult(
            receipt,
            'operational-independence',
          ).details.baselineRevision = '9'.repeat(40);
        },
        /runtime identities must match the operational C0 revision/u,
      ],
      [
        'stale schema version',
        receipt => {
          receipt.schemaVersion = 1;
        },
        /Unknown acceptance receipt schema/,
      ],
      [
        'unknown profile version',
        receipt => {
          receipt.profile.version = 999;
          receipt.binding.profile.version = 999;
        },
        /ERP-10 profile identity is invalid/,
      ],
      [
        'manifest identity drift',
        receipt => {
          receipt.binding.manifest.cohortDigest = 'f'.repeat(64);
        },
        /binding does not match the strict release manifest/,
      ],
      [
        'cross-platform MicroVertical delivery drift',
        receipt => {
          receipt.binding.runtimeIdentity.workerd[0].releaseVersion = '0.2.0';
        },
        /Node and workerd release identities differ/,
      ],
      [
        'cross-platform application source drift',
        receipt => {
          receipt.binding.runtimeIdentity.workerd[0].sourceRevision =
            '9'.repeat(40);
        },
        /Node and workerd release identities differ/,
      ],
      [
        'missing cross-platform application',
        receipt => {
          receipt.binding.runtimeIdentity.workerd[0].appId = 'foreign-app';
        },
        /same unique MicroVerticals/,
      ],
      [
        'wrong served runtime version',
        receipt => {
          const [runtime] =
            receipt.binding.runtimeIdentity.workerd[0].moduleFederation;
          assert.ok(runtime);
          runtime.version = '2.9.0';
        },
        /MicroVertical identity is stale or mixed/,
      ],
      [
        'build tools claimed as served runtime',
        receipt => {
          receipt.binding.runtimeIdentity.node[0].moduleFederation =
            structuredClone(receipt.binding.artifacts.moduleFederation);
        },
        /MicroVertical identity is stale or mixed/,
      ],
      [
        'missing selected runtime',
        receipt => {
          receipt.binding.artifacts.runtimeModuleFederation = [];
        },
        /requires one exact Module Federation runtime/,
      ],
      [
        'duplicate selected runtime',
        receipt => {
          assert.ok(receipt.binding.artifacts.runtimeModuleFederation[0]);
          receipt.binding.artifacts.runtimeModuleFederation.push(
            receipt.binding.artifacts.runtimeModuleFederation[0],
          );
        },
        /requires one exact Module Federation runtime/,
      ],
      [
        'invalid selected runtime version',
        receipt => {
          assert.ok(receipt.binding.artifacts.runtimeModuleFederation[0]);
          receipt.binding.artifacts.runtimeModuleFederation[0].version =
            '^2.9.3';
        },
        /requires one exact Module Federation runtime/,
      ],
      [
        'missing authenticated runtime',
        receipt => {
          receipt.binding.artifacts.moduleFederation =
            receipt.binding.artifacts.moduleFederation.filter(
              item => item.packageName !== '@module-federation/runtime',
            );
        },
        /requires one exact Module Federation runtime/,
      ],
      [
        'duplicate authenticated runtime',
        receipt => {
          const runtime = receipt.binding.artifacts.moduleFederation.find(
            item => item.packageName === '@module-federation/runtime',
          );
          assert.ok(runtime);
          receipt.binding.artifacts.moduleFederation.push(
            structuredClone(runtime),
          );
        },
        /requires one exact Module Federation runtime/,
      ],
      [
        'blank target marker',
        receipt => {
          receipt.binding.runtimeIdentity.workerd[0].buildMarker = ' ';
        },
        /build markers must each be present/,
      ],
      [
        'other target marker substituted for its own result',
        receipt => {
          receipt.binding.runtimeIdentity.workerd[0].buildMarker =
            receipt.binding.runtimeIdentity.node[0].buildMarker;
        },
        /does not match independently recorded Node\/workerd results/,
      ],
      [
        'closure identities that do not hash to the bound closure',
        receipt => {
          const { closureIdentities } = requiredResult(
            receipt,
            'dependency-closure-audit',
          ).details;
          assert.ok(closureIdentities);
          closureIdentities[0].version = '9.9.9';
        },
        /closure identities do not match the bound closureSha256/,
      ],
      [
        'operational-independence artifact mode drift',
        receipt => {
          requiredResult(
            receipt,
            'operational-independence',
          ).details.artifactMode = 'published';
        },
        /artifactMode must be source/,
      ],
      [
        'operational-independence mutation expectation drift',
        receipt => {
          const details = requiredResult(
            receipt,
            'operational-independence',
          ).details;
          assert.ok(details.mutations);
          details.mutations.apiResponse.value = 'forged expected value';
        },
        /did not observe the exact C1 API and UI mutations/,
      ],
      [
        'valid evidence copied from a different receipt path',
        receipt => {
          const copy = path.join(root, 'other.operational-independence.json');
          fs.copyFileSync(fixture.operationalEvidencePath, copy);
          requiredResult(
            receipt,
            'operational-independence',
          ).details.evidencePath = copy;
        },
        /not the receipt-owned raw evidence path/u,
      ],
      [
        'operational-independence evidence path drift',
        receipt => {
          requiredResult(
            receipt,
            'operational-independence',
          ).details.evidencePath = 'relative/evidence.json';
        },
        /evidence path is invalid/,
      ],
    ];
    for (const [name, mutate, message] of mutations) {
      const altered = structuredClone(receipt);
      mutate(altered);
      fs.writeFileSync(fixture.receiptPath, JSON.stringify(altered));
      const result = verifyReceipt(fixture);
      assert.notEqual(result.status, 0, name);
      assert.match(result.stderr, message, name);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('receipt validates the recorded source trust exemptions and keeps published trust intact', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-receipt-'));
  try {
    for (const mode of ['source', 'published']) {
      const fixture = await createReceiptFixture(root, mode);
      const receipt = JSON.parse(fixture.receiptSource);
      const { assertAcceptanceReceipt } = fixture.receiptApi;
      assertAcceptanceReceipt(receipt, { expectedMode: mode });
      const expected = receipt.registry.sourceCandidateTrustPolicyExclude;
      const invalid = [undefined, '*', ['*'], ['@bleedingdev/foreign@1.0.0']];
      if (mode === 'source')
        invalid.push(
          [],
          [...expected, ...expected],
          [expected[0].replace('@3.4.0-ultramodern.2', '@3.4.0-ultramodern.1')],
        );
      else
        invalid.push(
          receipt.binding.artifacts.packages.map(
            /** @param {ArtifactPackage} item */ item =>
              `${item.targetName}@${item.version}`,
          ),
        );
      for (const value of invalid) {
        const altered = structuredClone(receipt);
        altered.registry.sourceCandidateTrustPolicyExclude = value;
        assert.throws(
          () => assertAcceptanceReceipt(altered, { expectedMode: mode }),
          /registry|trust exclusions/u,
          `${mode}: ${JSON.stringify(value)}`,
        );
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('published receipt accepts its own closure only with complete runtime and identity proof', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'published-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createReceiptFixture(root, 'published');
  /** @type {Receipt} */
  const published = JSON.parse(fixture.receiptSource);
  const closure = requiredResult(published, 'dependency-closure-audit').details
    .closureIdentities;
  assert.ok(closure);
  closure[0].version = '1.0.1';
  const { canonicalJson, sha256 } = await import(
    '../published-create-proof/dependency-closure-audit.mjs'
  );
  published.binding.supplyChain.closureSha256 = sha256(canonicalJson(closure));
  const {
    assertAcceptanceReceipt,
    verifyAcceptanceReceiptOperationalEvidence,
  } = fixture.receiptApi;
  /** @param {Receipt} receipt */
  const verify = receipt =>
    assertAcceptanceReceipt(receipt, {
      expectedMode: 'published',
      release: fixture.release,
      runIdentity: fixture.runIdentity,
    });
  verify(published);
  verifyAcceptanceReceiptOperationalEvidence(published, fixture.receiptPath);
  for (const id of published.profile.requiredResults) {
    const missing = structuredClone(published);
    missing.results = missing.results.filter(result => result.id !== id);
    assert.throws(() => verify(missing), /every required result/u, id);
    for (const status of ['not-run', 'fail', 'skipped']) {
      const bad = structuredClone(published);
      requiredResult(bad, id).status = status;
      assert.throws(() => verify(bad), `${id}: ${status}`);
    }
  }
  /** @type {[(receipt:Receipt)=>void,RegExp][]} */
  const mutations = [
    [
      receipt => {
        Object.assign(receipt.binding, { runtimeIdentity: null });
      },
      /runtimeIdentity/u,
    ],
    [
      receipt => {
        requiredResult(receipt, 'node-ssr').details.assertionCount = 0;
      },
      /assertion count/u,
    ],
    [
      receipt => {
        requiredResult(receipt, 'workerd-api').details.artifactMode = 'source';
      },
      /wrong artifact mode/u,
    ],
    [
      receipt => {
        receipt.binding.artifacts.packages[0].integrity = 'sha512-Zm9yZ2Vk';
      },
      /strict release manifest/u,
    ],
    [
      receipt => {
        receipt.binding.artifacts.packages[0].version = '0.0.0';
      },
      /strict release manifest/u,
    ],
  ];
  for (const [mutate, message] of mutations) {
    const bad = structuredClone(published);
    mutate(bad);
    assert.throws(() => verify(bad), message);
  }
  const incomplete = structuredClone(published);
  incomplete.profile.requiredResults.pop();
  incomplete.results.pop();
  assert.throws(() => verify(incomplete), /required result contract/u);
});

test('runtime projection retains the complete authenticated artifact cohort', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-receipt-'));
  try {
    const fixture = await createReceiptFixture(root);
    const { assertAcceptanceReceipt } = fixture.receiptApi;
    const receipt = JSON.parse(fixture.receiptSource);
    /** @type {((receipt:Receipt)=>void)[]} */
    const mutations = [
      receipt => {
        receipt.binding.artifacts.moduleFederation =
          receipt.binding.artifacts.moduleFederation.filter(
            item => item.packageName !== '@module-federation/dts-plugin',
          );
      },
      receipt => {
        const plugin = receipt.binding.artifacts.moduleFederation.find(
          item => item.packageName === '@module-federation/modern-js-v3',
        );
        assert.ok(plugin);
        plugin.version = '2.9.0';
      },
      receipt => {
        const create = receipt.binding.artifacts.packages.find(
          item => item.targetName === receipt.binding.create.targetName,
        );
        assert.ok(create);
        create.integrity = 'sha512-foreign';
        receipt.binding.create.integrity = 'sha512-foreign';
      },
    ];
    for (const mutate of mutations) {
      const forged = structuredClone(receipt);
      mutate(forged);
      assert.throws(
        () =>
          assertAcceptanceReceipt(forged, {
            release: fixture.release,
            runIdentity: fixture.runIdentity,
          }),
        /binding does not match the strict release manifest/u,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('producer receipt verification fails closed when operational evidence is missing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-receipt-'));
  try {
    const fixture = await createReceiptFixture(root);

    fs.rmSync(fixture.operationalEvidencePath);
    const missing = verifyReceipt(fixture);
    assert.notEqual(missing.status, 0);
    assert.match(
      missing.stderr,
      /Operational-independence evidence is missing or is not a regular file/u,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('producer receipt rejects failed served behavior even in a passing evidence file', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createReceiptFixture(root);
  const evidence = JSON.parse(fixture.operationalEvidenceSource);
  evidence.targets.node.servedBehavior.result = 'fail';
  fs.writeFileSync(fixture.operationalEvidencePath, JSON.stringify(evidence));
  const tampered = verifyReceipt(fixture);
  assert.notEqual(tampered.status, 0);
  assert.match(
    tampered.stderr,
    /node served behavior is missing, degraded, skipped, or non-passing/u,
  );
});

test('receipt rejects missing, forged, or hardcoded operational proof across targets', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = await createReceiptFixture(root);
  const receipt = JSON.parse(fixture.receiptSource);
  const readEvidence = () => JSON.parse(fixture.operationalEvidenceSource);
  /** @param {unknown} evidence */
  const verify = evidence => {
    fs.writeFileSync(fixture.operationalEvidencePath, JSON.stringify(evidence));
    fixture.receiptApi.verifyAcceptanceReceiptOperationalEvidence(
      receipt,
      fixture.receiptPath,
    );
  };
  for (const revision of ['baseline', 'changed']) {
    const stale = readEvidence();
    stale.commits[revision] = '4'.repeat(40);
    assert.throws(
      () => verify(stale),
      /Operational-independence commits are stale, mixed, or outside inventory ownership/u,
      revision,
    );
  }
  for (const field of ['sourceRevision', 'unitId', 'releaseVersion']) {
    const foreign = readEvidence();
    const changed = foreign.targets.cloudflare.comparison.changed.afterIdentity;
    changed[field] = `foreign-${field}`;
    foreign.crossTarget.cloudflareIdentity[field] = changed[field];
    const servedField = field === 'releaseVersion' ? 'version' : field;
    foreign.targets.cloudflare.servedBehavior.identity[servedField] =
      changed[field];
    assert.throws(
      () => verify(foreign),
      /comparison is incomplete|changed identities differ/u,
      field,
    );
  }
  /** @type {((ui:ChangedUi)=>void)[]} */
  const mutations = [
    ui => {
      ui.rendererProfile.compiler.version = '99.0.0';
    },
    ui => {
      ui.rendererProfile.router.coreVersion = '99.0.0';
    },
    ui => {
      ui.routerBindings.main.owner = '@foreign/router';
    },
  ];
  for (const mutate of mutations) {
    const foreign = readEvidence();
    mutate(foreign.targets.cloudflare.comparison.changed.afterUi);
    assert.throws(() => verify(foreign), /changed identities differ/u);
  }
  const wrongOwnRenderer = readEvidence();
  wrongOwnRenderer.targets.cloudflare.comparison.changed.afterUi.rendererIdentity.buildId =
    wrongOwnRenderer.targets.node.comparison.changed.afterIdentity.buildMarker;
  assert.throws(
    () => verify(wrongOwnRenderer),
    /cloudflare renderer identity does not match its own changed C1 identity/u,
  );
  const wrongOwnSsr = readEvidence();
  wrongOwnSsr.targets.cloudflare.servedBehavior.responses.ssr.buildMarker =
    wrongOwnSsr.targets.node.comparison.changed.afterIdentity.buildMarker;
  assert.throws(
    () => verify(wrongOwnSsr),
    /cloudflare served behavior response probes are invalid/u,
  );
  const wrongOwnApi = readEvidence();
  wrongOwnApi.targets.cloudflare.servedBehavior.identity.build =
    wrongOwnApi.targets.node.comparison.changed.afterIdentity.buildMarker;
  assert.throws(
    () => verify(wrongOwnApi),
    /cloudflare served behavior identity does not match/u,
  );

  const missing = readEvidence();
  delete missing.targets.node.servedBehavior;
  assert.throws(
    () => verify(missing),
    /node served behavior is missing, degraded, skipped, or non-passing/u,
  );

  const forged = readEvidence();
  forged.targets.cloudflare.servedBehavior.identity.buildMarker = 'forged';
  assert.throws(
    () => verify(forged),
    /cloudflare served behavior identity does not match the changed C1 identity/u,
  );

  const hardcoded = readEvidence();
  hardcoded.targets.node.servedBehavior.responses.ui.value =
    'hardcoded UI value';
  assert.throws(
    () => verify(hardcoded),
    /node served behavior did not observe the exact C1 API and UI mutations/u,
  );
});

test('producer receipt verification does not treat the evidence digest as correctness', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-receipt-'));
  try {
    const fixture = await createReceiptFixture(root);
    const evidence = JSON.parse(fixture.operationalEvidenceSource);
    evidence.evidenceDigest = 'administrative-digest-is-not-proof';
    fs.writeFileSync(fixture.operationalEvidencePath, JSON.stringify(evidence));

    const result = verifyReceipt(fixture);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('producer receipt is bound to its accepted run and cannot be reused by a retry', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultramodern-receipt-'));
  try {
    const fixture = await createReceiptFixture(root);
    const retry = verifyReceipt({
      ...fixture,
      runIdentity: fixture.runIdentity.replace(/attempt:1$/u, 'attempt:2'),
    });
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /run identity/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
