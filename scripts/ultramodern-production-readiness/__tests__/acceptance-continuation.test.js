const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  createAcceptanceContinuationFixture,
} = require('./support/acceptance-continuation-fixture');

const continuationModule =
  '../published-create-proof/acceptance-continuation.mjs';
const sdkModuleFederationDependencies = {
  '@module-federation/runtime': 'npm:@bleedingdev/mf-runtime@2.9.1',
  '@module-federation/dts-plugin': 'npm:@bleedingdev/mf-dts-plugin@2.9.1',
  '@module-federation/modern-js-v3': 'npm:@bleedingdev/mf-modern-js-v3@2.9.1',
};

/**
 * @typedef {Awaited<ReturnType<typeof createAcceptanceContinuationFixture>>['record']} FixtureRecord
 * @typedef {{moduleFederation:{packageName:string,version:string}[]}} Surface
 * @typedef {{results:{appId:string,status:string,assertions:{type:string,actual:string}[]}[],evidence:{backend:{assertions:unknown[]},'release-identity':{apps:{appId:string,surfaces:{frontend:Surface}}[]}}}} Report
 * @typedef {{inputCandidate:{sourceRevision:string},descriptors:{priorNodeReport:{sha256:string}},command:{actions:string[],nativeConfigurationArgv:string[]},stageOwner:{modules:{path:string}[]},cleanup:{environmentRestored:boolean}}} Finalization
 */

/** @param {FixtureRecord} record @param {'node'|'workerd'} platform @param {(report:Report)=>void} change */
function changeRuntimeReport(record, platform, change) {
  const descriptor = record.runtimeReports[platform];
  const report = JSON.parse(descriptor.text);
  change(report);
  descriptor.text = `${JSON.stringify(report, null, 2)}\n`;
  descriptor.byteLength = Buffer.byteLength(descriptor.text);
  descriptor.sha256 = crypto
    .createHash('sha256')
    .update(descriptor.text)
    .digest('hex');
}

/** @param {FixtureRecord} record @param {(result:Finalization)=>void} change */
function changeShellFinalization(record, change) {
  const descriptor = record.reusedEvidence.cloudflare?.shellFinalization;
  assert.ok(descriptor);
  const result = JSON.parse(descriptor.text);
  change(result);
  descriptor.text = `${JSON.stringify(result, null, 2)}\n`;
  descriptor.byteLength = Buffer.byteLength(descriptor.text);
  descriptor.sha256 = crypto
    .createHash('sha256')
    .update(descriptor.text)
    .digest('hex');
}

for (const [
  scenario,
  options,
] of /** @satisfies {[string,Parameters<typeof createAcceptanceContinuationFixture>[0]][]} */ ([
  ['a retained Node report', { nodeReportProvenance: 'external-report' }],
  ['a fresh Node report', { nodeReportProvenance: 'executed-here' }],
  [
    'a failed Cloudflare build with separate shell finalization',
    { cursor: 'source-workerd' },
  ],
  [
    'a completed Cloudflare build without separate finalization',
    {
      cursor: 'source-workerd',
      cloudflareBuildCompleted: true,
    },
  ],
  [
    'a subset of authored dependencies from a larger release',
    {
      releasePackageCount: 49,
      observedPackageCount: 18,
    },
  ],
  [
    'target-specific shell and vertical build markers',
    {
      workerdBuildMarkers: {
        'shell-super-app': 'd'.repeat(64),
        inventory: 'e'.repeat(64),
      },
    },
  ],
  [
    'runtime-only evidence for a release with SDK tooling',
    {
      moduleFederationDependencies: sdkModuleFederationDependencies,
    },
  ],
])) {
  test(`continuation accepts ${scenario}`, async () => {
    const { assertAcceptanceContinuation } = await import(continuationModule);
    const fixture = await createAcceptanceContinuationFixture(options);
    assert.equal(
      assertAcceptanceContinuation(fixture.record, fixture),
      fixture.record,
    );
  });
}

test('completed Cloudflare continuation rejects incomplete or mixed command provenance', async t => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const fixture = await createAcceptanceContinuationFixture({
    cursor: 'source-workerd',
    cloudflareBuildCompleted: true,
  });
  /** @type {[string,(record:FixtureRecord)=>void][]} */
  const mutations = [
    [
      'missing completed command',
      record => {
        assert.ok(record.reusedEvidence.cloudflare);
        record.reusedEvidence.cloudflare.priorRunLog.attribution.commands.pop();
      },
    ],
    [
      'fabricated separate finalization',
      record => {
        assert.ok(record.reusedEvidence.cloudflare);
        Object.assign(record.reusedEvidence.cloudflare, {
          shellFinalization: {},
        });
      },
    ],
    [
      'false aggregate result',
      record => {
        const selected = record.results.find(
          result => result.id === 'cloudflare-output',
        );
        assert.ok(selected);
        selected.details.originalAggregateBuildSucceeded = false;
      },
    ],
    [
      'missing genuine proof with fresh byte binding',
      record => {
        assert.ok(record.reusedEvidence.cloudflare);
        const descriptor = record.reusedEvidence.cloudflare.priorRunLog;
        descriptor.text = descriptor.text.replace(
          /^Workerd SSR composition proof passed.*\n/gmu,
          '',
        );
        descriptor.byteLength = Buffer.byteLength(descriptor.text);
        descriptor.sha256 = crypto
          .createHash('sha256')
          .update(descriptor.text)
          .digest('hex');
      },
    ],
  ];
  for (const [name, mutate] of mutations) {
    await t.test(name, () => {
      const record = structuredClone(fixture.record);
      mutate(record);
      assert.throws(() => assertAcceptanceContinuation(record, fixture));
    });
  }
});

test('failed Cloudflare shell still requires its separate public finalization', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({ cursor: 'source-workerd' });
  assert.ok(record.reusedEvidence.cloudflare);
  delete record.reusedEvidence.cloudflare.shellFinalization;

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Shell finalization report reference is invalid/u,
  );
});

test('continuation rejects incomplete or foreign observed cohort evidence', async t => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const fixture = await createAcceptanceContinuationFixture({
    releasePackageCount: 49,
    observedPackageCount: 18,
  });
  /** @type {[string,(cohort:FixtureRecord['reusedEvidence']['installedCohort'])=>void][]} */
  const mutations = [
    [
      'changed full release size',
      cohort => {
        cohort.expectedPackageCount = 48;
      },
    ],
    [
      'unobserved declared dependency',
      cohort => {
        cohort.observedPackageCount += 1;
      },
    ],
    [
      'duplicate observed dependency',
      cohort => {
        assert.ok(cohort.observedSourceNames[0]);
        cohort.observedSourceNames[1] = cohort.observedSourceNames[0];
      },
    ],
    [
      'foreign observed dependency',
      cohort => {
        cohort.observedSourceNames[0] = '@modern-js/foreign-package';
      },
    ],
    [
      'empty observed dependency set',
      cohort => {
        cohort.observedPackageCount = 0;
        cohort.observedSourceNames = [];
      },
    ],
  ];
  for (const [name, mutate] of mutations) {
    await t.test(name, () => {
      const record = structuredClone(fixture.record);
      mutate(record.reusedEvidence.installedCohort);
      assert.throws(
        () => assertAcceptanceContinuation(record, fixture),
        /prior evidence attribution is incomplete/u,
      );
    });
  }
});

test('continuation accepts only C0 siblings with private Worker metadata and target-specific v6 envelopes', async t => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const fixture = await createAcceptanceContinuationFixture({
    cursor: 'source-workerd',
    cloudflareBuildCompleted: true,
  });
  /** @type {[string, (record: FixtureRecord) => void, RegExp][]} */
  const cases = [
    [
      'Node compiler tree',
      record => {
        const output = record.reusedEvidence.nodeOutputs[0];
        assert.ok(output);
        output.directory = 'dist';
      },
      /retained Node output conflicts/u,
    ],
    [
      'Cloudflare sibling substituted for Node',
      record => {
        const output = record.reusedEvidence.nodeOutputs[0];
        assert.ok(output);
        output.directory = '.output/cloudflare';
      },
      /retained Node output conflicts/u,
    ],
    [
      'shared Cloudflare root',
      record => {
        const output = record.runtimeOutputs.workerd[0];
        assert.ok(output);
        output.directory = '.output';
      },
      /retained Cloudflare output conflicts/u,
    ],
    [
      'public Worker metadata',
      record => {
        const output = record.runtimeOutputs.workerd[0];
        assert.ok(output);
        output.rendererManifestPath = 'public/renderer-build.json';
      },
      /retained Cloudflare output conflicts/u,
    ],
    [
      'stale release schema',
      record => {
        const output = record.reusedEvidence.nodeOutputs[1];
        assert.ok(output);
        output.releaseEnvelope.schemaVersion = 5;
      },
      /retained Node output conflicts/u,
    ],
    [
      'producer role for a consumer shell',
      record => {
        const output = record.runtimeOutputs.workerd[0];
        assert.ok(output);
        output.releaseEnvelope.kind =
          'ultramodern-target-microvertical-release-envelope';
      },
      /retained Cloudflare output conflicts/u,
    ],
    [
      'different workspace app directory',
      record => {
        const output = record.runtimeOutputs.workerd[1];
        assert.ok(output);
        output.path = 'verticals/other';
      },
      /release\/renderer coherence differs/u,
    ],
    [
      'unrelated operational baseline',
      record => {
        const result = record.results.find(
          result => result.id === 'operational-independence',
        );
        assert.ok(result);
        result.details.baselineRevision = '9'.repeat(40);
      },
      /operational C0 revision differs/u,
    ],
  ];
  for (const [label, mutate, reason] of cases) {
    await t.test(label, () => {
      const record = structuredClone(fixture.record);
      mutate(record);
      assert.throws(
        () => assertAcceptanceContinuation(record, fixture),
        reason,
      );
    });
  }
});

test('source-workerd continuation rejects a Cloudflare manifest bound to the Node producer path', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({ cursor: 'source-workerd' });
  const selected = record.runtimeOutputs.workerd.find(
    output => output.appId === 'inventory',
  );
  assert.ok(selected);
  selected.rendererManifestPath = 'renderer-build.json';

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /retained Cloudflare output conflicts/u,
  );
});

test('source-workerd continuation rejects a Node manifest bound to the Cloudflare server path', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({ cursor: 'source-workerd' });
  const selected = record.reusedEvidence.nodeOutputs.find(
    output => output.appId === 'inventory',
  );
  assert.ok(selected);
  selected.rendererManifestPath = 'server/renderer-build.json';

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /retained Node output conflicts/u,
  );
});

test('source-workerd continuation rejects shell finalization for another candidate', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({ cursor: 'source-workerd' });
  changeShellFinalization(record, result => {
    result.inputCandidate.sourceRevision = 'd'.repeat(40);
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Shell finalization differs from the candidate\/native output/u,
  );
});

test('source-workerd continuation rejects shell finalization bound to another Node report', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({ cursor: 'source-workerd' });
  changeShellFinalization(record, result => {
    result.descriptors.priorNodeReport.sha256 = 'd'.repeat(64);
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Shell finalization input\/output descriptors differ/u,
  );
});

test('source-workerd continuation rejects an omitted public shell stage action', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({ cursor: 'source-workerd' });
  changeShellFinalization(record, result => {
    result.command.actions = result.command.actions.filter(
      action => action !== 'onBeforeExit',
    );
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /actual public stage contract/u,
  );
});

test('separate shell finalization proves the Cloudflare deploy target and its staging owner', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const fixture = await createAcceptanceContinuationFixture({
    cursor: 'source-workerd',
  });
  const wrongTarget = structuredClone(fixture.record);
  changeShellFinalization(wrongTarget, result => {
    result.command.nativeConfigurationArgv.splice(-1, 1, 'node');
  });
  assert.throws(
    () => assertAcceptanceContinuation(wrongTarget, fixture),
    /actual public stage contract/u,
  );
  const wrongOwner = structuredClone(fixture.record);
  changeShellFinalization(wrongOwner, result => {
    const target = result.stageOwner.modules.find(pin =>
      pin.path.endsWith(path.join('deploy-output', 'target.js')),
    );
    assert.ok(target);
    target.path = path.join(path.dirname(target.path), 'other.js');
  });
  assert.throws(
    () => assertAcceptanceContinuation(wrongOwner, fixture),
    /owning modules/u,
  );
});

test('source-workerd continuation rejects incomplete native shell cleanup', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({ cursor: 'source-workerd' });
  changeShellFinalization(record, result => {
    result.cleanup.environmentRestored = false;
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /successful cleanup/u,
  );
});

test('continuation rejects a workerd browser marker from another native build', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  changeRuntimeReport(record, 'workerd', report => {
    const result = report.results.find(result => result.appId === 'inventory');
    assert.ok(result);
    const marker = result.assertions.find(
      assertion => assertion.type === 'browser-ui-marker',
    );
    assert.ok(marker);
    marker.actual = 'e'.repeat(64);
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Workerd HTTP\/browser evidence differs/u,
  );
});

test('continuation rejects a Cloudflare native output from another application commit', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const output = record.runtimeOutputs.workerd.find(
    output => output.appId === 'inventory',
  );
  assert.ok(output);
  output.identity.sourceRevision = 'd'.repeat(40);
  output.rendererManifest.sourceRevision = output.identity.sourceRevision;
  output.releaseEnvelope.identity.sourceRevision =
    output.identity.sourceRevision;

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /retained Cloudflare output conflicts/u,
  );
});

test('continuation rejects different native delivery units between targets', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const output = record.runtimeOutputs.workerd.find(
    output => output.appId === 'inventory',
  );
  assert.ok(output);
  output.identity.unitId = 'acceptance/foreign-inventory';
  output.releaseEnvelope.identity.unitId = output.identity.unitId;

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Node and Cloudflare release\/renderer coherence differs/u,
  );
});

test('continuation rejects different native application release versions between targets', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const output = record.runtimeOutputs.workerd.find(
    output => output.appId === 'inventory',
  );
  assert.ok(output);
  output.identity.releaseVersion = '0.2.0';
  output.releaseEnvelope.identity.releaseVersion =
    output.identity.releaseVersion;

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Node and Cloudflare release\/renderer coherence differs/u,
  );
});

test('continuation rejects workerd runtime evidence outside the native release cohort', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  changeRuntimeReport(record, 'workerd', report => {
    const app = report.evidence['release-identity'].apps.find(
      app => app.appId === 'inventory',
    );
    assert.ok(app);
    for (const surface of Object.values(app.surfaces)) {
      surface.moduleFederation = [
        { packageName: '@module-federation/runtime', version: '2.8.1' },
      ];
    }
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Module Federation cohort differs from the exact release cohort/u,
  );
});

test('continuation rejects different native renderer identity tuples between targets', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const output = record.runtimeOutputs.workerd.find(
    output => output.appId === 'inventory',
  );
  assert.ok(output);
  output.rendererManifest.entries.main.protocolVersion = 2;
  output.releaseEnvelope.ui.rendererIdentity.protocolVersion = 2;
  output.rendererManifest.profile.protocolVersion = 2;
  output.releaseEnvelope.ui.rendererProfile.protocolVersion = 2;

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Node and Cloudflare release\/renderer coherence differs/u,
  );
});

test('continuation rejects different native compiler profiles between targets', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const output = record.runtimeOutputs.workerd.find(
    output => output.appId === 'inventory',
  );
  assert.ok(output);
  output.rendererManifest.profile.compiler.version = '2.2.0';
  output.releaseEnvelope.ui.rendererProfile.compiler.version = '2.2.0';

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Node and Cloudflare release\/renderer coherence differs/u,
  );
});

test('continuation rejects different native router providers between targets', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const output = record.runtimeOutputs.workerd.find(
    output => output.appId === 'inventory',
  );
  assert.ok(output);
  for (const bindings of [
    output.rendererManifest.routerBindings,
    output.releaseEnvelope.ui.routerBindings,
  ]) {
    bindings.main.defaultProvider.version = '1.170.40';
    assert.ok(bindings.main.providers[0]);
    bindings.main.providers[0].version = '1.170.40';
  }

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Node and Cloudflare release\/renderer coherence differs/u,
  );
});

test('continuation requires the authenticated runtime sidecar version rather than the SDK version', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({
      moduleFederationDependencies: { '@module-federation/runtime': '2.9.2' },
      runtimeSidecarVersion: '2.9.3',
    });
  assertAcceptanceContinuation(record, { release, runIdentity });
  changeRuntimeReport(record, 'workerd', report => {
    const dependency =
      report.evidence['release-identity'].apps[0]?.surfaces.frontend
        .moduleFederation[0];
    assert.ok(dependency);
    dependency.version = '2.9.2';
  });
  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Module Federation cohort differs/u,
  );
});

test('continuation rejects an observed runtime outside the authenticated SDK cohort', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({
      moduleFederationDependencies: sdkModuleFederationDependencies,
    });
  changeRuntimeReport(record, 'node', report => {
    const app = report.evidence['release-identity'].apps.find(
      app => app.appId === 'inventory',
    );
    assert.ok(app);
    for (const surface of Object.values(app.surfaces)) {
      surface.moduleFederation = [
        { packageName: '@module-federation/runtime', version: '2.9.2' },
      ];
    }
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Module Federation cohort differs from the exact release cohort/u,
  );
});

test('continuation rejects a full SDK cohort with no authenticated runtime package', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { createReleaseArtifactBinding } = await import(
    '../published-create-proof/acceptance-contract.mjs'
  );
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({
      moduleFederationDependencies: sdkModuleFederationDependencies,
    });
  assert.ok(release.packages[0]?.packageJson.dependencies);
  delete release.packages[0].packageJson.dependencies[
    '@module-federation/runtime'
  ];
  record.binding.artifacts = createReleaseArtifactBinding(release);

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /runtime/u,
  );
});

test('continuation still rejects changed SDK tooling in the full artifact binding', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture({
      moduleFederationDependencies: sdkModuleFederationDependencies,
    });
  const changedRelease = structuredClone(release);
  assert.ok(changedRelease.packages[0]?.packageJson.dependencies);
  changedRelease.packages[0].packageJson.dependencies[
    '@module-federation/dts-plugin'
  ] = 'npm:@bleedingdev/mf-dts-plugin@2.9.2';

  assert.throws(
    () =>
      assertAcceptanceContinuation(record, {
        release: changedRelease,
        runIdentity,
      }),
    /artifacts differs from the current release/u,
  );
});

test('continuation rejects a different current release source commit', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const changedRelease = structuredClone(release);
  changedRelease.source.commit = 'd'.repeat(40);

  assert.throws(
    () =>
      assertAcceptanceContinuation(record, {
        release: changedRelease,
        runIdentity,
      }),
    /source differs from the current release/u,
  );
});

test('continuation rejects changed candidate tarball bytes', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const changedRelease = structuredClone(release);
  assert.ok(changedRelease.packages[0]);
  changedRelease.packages[0].integrity = `sha512-${crypto
    .createHash('sha512')
    .update('different candidate tarball')
    .digest('base64')}`;

  assert.throws(
    () =>
      assertAcceptanceContinuation(record, {
        release: changedRelease,
        runIdentity,
      }),
    /artifacts differs from the current release/u,
  );
});

test('continuation cannot turn the reused build into another passing stage', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  record.results.unshift({
    id: 'build',
    status: 'pass',
    details: { durationMs: 1 },
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /only its twenty remaining stages/u,
  );
});

for (const status of ['missing', 'not-run', 'failed', 'pending']) {
  test(`continuation rejects a ${status} remaining stage`, async () => {
    const { assertAcceptanceContinuation } = await import(continuationModule);
    const { record, release, runIdentity } =
      await createAcceptanceContinuationFixture();
    const backend = record.results.find(result => result.id === 'backend');
    assert.ok(backend);
    if (status === 'missing') {
      record.results = record.results.filter(result => result !== backend);
    } else {
      backend.status = status;
    }
    assert.throws(
      () => assertAcceptanceContinuation(record, { release, runIdentity }),
      status === 'missing'
        ? /only its twenty remaining stages/u
        : /incomplete or failed stages/u,
    );
  });
}

test('source-node continuation cannot substitute a local compile for Cloudflare deployment', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const fixture = await createAcceptanceContinuationFixture();
  const stage = fixture.record.results.find(
    result => result.id === 'cloudflare-build',
  );
  assert.ok(stage);
  stage.details.command = 'pnpm build';
  assert.throws(
    () => assertAcceptanceContinuation(fixture.record, fixture),
    /must prove pnpm cloudflare:build/u,
  );
});

test('continuation rejects a non-finite stage duration', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const selected = record.results.find(
    result => result.id === 'cloudflare-build',
  );
  assert.ok(selected);
  selected.details.durationMs = Number.NaN;

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /incomplete or failed stages/u,
  );
});

test('continuation rejects a negative stage duration', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const selected = record.results.find(result => result.id === 'node-ssr');
  assert.ok(selected);
  selected.details.durationMs = -1;

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /incomplete or failed stages/u,
  );
});

test('continuation rejects a partial Node report even with fresh byte references', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  changeRuntimeReport(record, 'node', report => {
    const inventory = report.results.find(
      result => result.appId === 'inventory',
    );
    assert.ok(inventory);
    inventory.status = 'fail';
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /runtime report must prove all retained targets/u,
  );
});

test('continuation rejects changed report bytes before consuming the report', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  record.runtimeReports.node.text = record.runtimeReports.node.text.replace(
    '"inventory"',
    '"inventorz"',
  );
  assert.equal(
    Buffer.byteLength(record.runtimeReports.node.text),
    record.runtimeReports.node.byteLength,
  );

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /runtime report reference is invalid/u,
  );
});

test('continuation rejects a retained envelope for a different target', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  assert.ok(record.reusedEvidence.nodeOutputs[1]);
  record.reusedEvidence.nodeOutputs[1].releaseEnvelope.target = 'cloudflare';

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /retained Node output conflicts with finalized native identity/u,
  );
});

test('continuation rejects a renderer marker that differs from the retained envelope', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  assert.ok(record.reusedEvidence.nodeOutputs[1]);
  record.reusedEvidence.nodeOutputs[1].rendererManifest.buildId = 'e'.repeat(
    64,
  );

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /retained Node output conflicts with finalized native identity/u,
  );
});

test('continuation rejects a retained native output from another application commit', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  assert.ok(record.reusedEvidence.nodeOutputs[1]);
  record.reusedEvidence.nodeOutputs[1].rendererManifest.sourceRevision =
    'd'.repeat(40);

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /retained Node output conflicts with finalized native identity/u,
  );
});

test('continuation rejects a recorded assertion count that differs from its raw report', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  const selected = record.results.find(
    result => result.id === 'workerd-backend',
  );
  assert.ok(selected);
  selected.details.assertionCount += 1;

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /workerd-backend differs from its actual runtime report/u,
  );
});

test('continuation rejects changed raw dimension counts with fresh byte references', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  changeRuntimeReport(record, 'node', report => {
    report.evidence.backend.assertions.pop();
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /node-backend differs from its actual runtime report/u,
  );
});

test('continuation rejects a Node browser marker from another native build', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  changeRuntimeReport(record, 'node', report => {
    const result = report.results.find(result => result.appId === 'inventory');
    assert.ok(result);
    const marker = result.assertions.find(
      assertion => assertion.type === 'browser-ui-marker',
    );
    assert.ok(marker);
    marker.actual = 'e'.repeat(64);
  });

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /Node HTTP\/browser evidence differs from its retained native output/u,
  );
});

test('continuation rejects a prior build attributed to another project', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  record.reusedEvidence.priorRunLog.attribution.projectDirectory = path.resolve(
    'different-retained-project',
  );

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /prior evidence attribution is incomplete/u,
  );
});

test('continuation rejects a prior build attributed to another application commit', async () => {
  const { assertAcceptanceContinuation } = await import(continuationModule);
  const { record, release, runIdentity } =
    await createAcceptanceContinuationFixture();
  record.reusedEvidence.priorRunLog.attribution.applicationSourceRevision =
    'd'.repeat(40);

  assert.throws(
    () => assertAcceptanceContinuation(record, { release, runIdentity }),
    /prior evidence attribution is incomplete/u,
  );
});

test('continuation strips inherited age and trust overrides and rejects workspace globs', async t => {
  const { readInstalledPolicyEnvironment } = await import(continuationModule);
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-continuation-policy-')),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(
    root,
    'node_modules/.pnpm-workspace-state-v1.json',
  );
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const settings = {
    minimumReleaseAge: 0,
    trustPolicy: 'no-downgrade',
    enableGlobalVirtualStore: false,
  };
  const stateText = JSON.stringify({ settings });
  fs.writeFileSync(statePath, stateText);

  const workspacePath = path.join(root, 'pnpm-workspace.yaml');
  const { enableGlobalVirtualStore: _store, ...nativeSettings } = settings;
  const policy = { ...nativeSettings, trustPolicyIgnoreAfter: 1440 };
  /** @param {Record<string,unknown>} value */
  const nativeYaml = value =>
    Object.entries(value)
      .map(([key, item]) => `${key}: ${JSON.stringify(item)}`)
      .join('\n') + '\n';
  const workspaceText = nativeYaml(policy);
  fs.writeFileSync(workspacePath, workspaceText);
  const inherited = {
    PATH: '/accepted/node/bin',
    PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE: '["*"]',
    npm_config_minimumReleaseAge: '0',
    npm_config_trust_policy_exclude: '["foreign@1.0.0"]',
    pnpm_config_minimum_release_age_exclude: '["foreign@1.0.0"]',
    pnpm_config_verify_deps_before_run: 'error',
  };
  const env = readInstalledPolicyEnvironment(root, inherited);
  const { createProcessEnv } = require('../../lib/process-kit');
  const childEnv = createProcessEnv(env);
  for (const key of Object.keys(inherited).filter(key =>
    /release|trust/iu.test(key),
  )) {
    assert.equal(env[key], undefined);
    assert.equal(childEnv[key], undefined);
  }
  assert.equal(env.PATH, inherited.PATH);
  assert.equal(env.CI, 'true');
  assert.equal(env.pnpm_config_pm_on_fail, 'ignore');
  assert.equal(env.pnpm_config_enable_global_virtual_store, 'false');
  assert.equal(env.pnpm_config_verify_deps_before_run, 'error');
  assert.equal(fs.readFileSync(workspacePath, 'utf8'), workspaceText);
  fs.writeFileSync(
    workspacePath,
    nativeYaml({ ...policy, trustPolicyExclude: ['*'] }),
  );
  assert.throws(
    () => readInstalledPolicyEnvironment(root),
    /must not contain a glob/u,
  );
  assert.equal(fs.readFileSync(statePath, 'utf8'), stateText);
});

test('source continuation preserves only authenticated saved candidate trust with native pnpm verification', async t => {
  const { readInstalledPolicyEnvironment } = await import(continuationModule);
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'acceptance-source-trust-')),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const version = '3.9.3-ultramodern.1';
  const release = {
    release: { version },
    packages: Array.from({ length: 49 }, (_, index) => ({
      targetName: `@bleedingdev/modern-js-package-${String(index).padStart(2, '0')}`,
      version,
    })),
  };
  const selectors = release.packages
    .map(item => `${item.targetName}@${item.version}`)
    .sort();
  const settings = {
    minimumReleaseAge: 0,
    trustPolicy: 'no-downgrade',
    trustPolicyIgnoreAfter: 1440,
    trustPolicyExclude: selectors,
  };
  const statePath = path.join(
    root,
    'node_modules/.pnpm-workspace-state-v1.json',
  );
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const stateText = JSON.stringify({ settings });
  fs.writeFileSync(statePath, stateText);
  const workspacePath = path.join(root, 'pnpm-workspace.yaml');
  const { trustPolicyExclude: _exclude, ...policy } = settings;
  /** @param {Record<string,unknown>} value */
  const nativeYaml = value =>
    Object.entries(value)
      .map(([key, item]) => `${key}: ${JSON.stringify(item)}`)
      .join('\n') + '\n';
  const workspaceText = nativeYaml(policy);
  fs.writeFileSync(workspacePath, workspaceText);
  const environment = {
    pnpm_config_verify_deps_before_run: 'error',
    pnpm_config_minimum_release_age: '0',
    PNPM_CONFIG_TRUST_POLICY_EXCLUDE: '["*"]',
  };
  const env = readInstalledPolicyEnvironment(root, environment, {
    mode: 'source',
    release,
  });
  assert.deepEqual(JSON.parse(env.pnpm_config_trust_policy_exclude), selectors);
  assert.equal(env.pnpm_config_minimum_release_age, undefined);
  assert.equal(env.PNPM_CONFIG_TRUST_POLICY_EXCLUDE, undefined);
  assert.equal(env.pnpm_config_enable_global_virtual_store, undefined);
  assert.equal(env.pnpm_config_verify_deps_before_run, 'error');
  assert.equal(fs.readFileSync(statePath, 'utf8'), stateText);
  assert.equal(fs.readFileSync(workspacePath, 'utf8'), workspaceText);
  for (const context of [
    {},
    { mode: 'published', release },
    { mode: 'source' },
  ]) {
    assert.throws(
      () => readInstalledPolicyEnvironment(root, environment, context),
      /Use run-release-acceptance.mjs --continue-from/u,
    );
  }
  for (const invalid of [
    null,
    'foreign@1.0.0',
    ['*'],
    ['foreign@1.0.0'],
    selectors.slice(1),
    [...selectors, '@bleedingdev/sidecar@1.0.0'].sort(),
  ]) {
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        settings: { ...settings, trustPolicyExclude: invalid },
      }),
    );
    assert.throws(
      () =>
        readInstalledPolicyEnvironment(root, environment, {
          mode: 'source',
          release,
        }),
      /must be an array|must not contain a glob|must equal the exact authenticated release cohort/u,
    );
  }
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      settings: { ...settings, trustPolicyExclude: selectors },
    }),
  );
  fs.writeFileSync(
    workspacePath,
    nativeYaml({ ...policy, trustPolicyExclude: selectors }),
  );
  assert.throws(
    () =>
      readInstalledPolicyEnvironment(root, environment, {
        mode: 'published',
        release,
      }),
    /native consumer trust policy without exclusions/u,
  );
  fs.writeFileSync(workspacePath, workspaceText);
  fs.writeFileSync(
    statePath,
    JSON.stringify({ settings: { ...settings, trustPolicyExclude: [] } }),
  );
  const ordinary = readInstalledPolicyEnvironment(root, environment, {
    mode: 'published',
    release,
  });
  assert.equal(ordinary.pnpm_config_trust_policy_exclude, undefined);
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      settings: {
        ...settings,
        trustPolicyExclude: [],
        enableGlobalVirtualStore: null,
      },
    }),
  );
  assert.throws(
    () => readInstalledPolicyEnvironment(root, environment),
    /original strict pnpm install settings/u,
  );
});

test('continuation rejects incomplete strict installed policy', async t => {
  const { readInstalledPolicyEnvironment } = await import(continuationModule);
  const root = fs.realpathSync(
    fs.mkdtempSync(
      path.join(os.tmpdir(), 'acceptance-continuation-invalid-policy-'),
    ),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(
    root,
    'node_modules/.pnpm-workspace-state-v1.json',
  );
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(
    statePath,
    JSON.stringify({ settings: { minimumReleaseAgeExclude: [] } }),
  );

  assert.throws(
    () => readInstalledPolicyEnvironment(root),
    /Continuation requires the original strict pnpm install settings/u,
  );
});
