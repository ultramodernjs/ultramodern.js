const assert = require('node:assert/strict');
const test = require('node:test');

const repository = 'ultramodernjs/ultramodern.js';
const repositoryId = 1151231350;
const runId = '39078116263';
const producerAttempt = '1';
const publicationAttempt = '2';
const sourceCommit = '10a6ecde904554e3e0db1eaf56d0d4a5f350a04a';
const publicationJobs = [
  'Publish the qualified stable sidecars',
  'Publish accepted @bleedingdev tarballs',
];

/** @type {typeof import('../accept-published-release.mjs')} */
let publishedRelease;
test.before(async () => {
  publishedRelease = await import('../accept-published-release.mjs');
});

function fixture() {
  // The automatic acceptance authorizes while the original run is still
  // finishing start-release-acceptance.
  const run = {
    id: Number(runId),
    run_attempt: 2,
    repository: { full_name: repository, id: repositoryId },
    head_repository: { id: repositoryId },
    path: '.github/workflows/publish-bleedingdev.yml',
    head_branch: 'main-ultramodern',
    head_sha: sourceCommit,
    event: 'workflow_dispatch',
    status: 'in_progress',
    conclusion: null,
    actor: { login: 'BleedingDev' },
    triggering_actor: { login: 'BleedingDev' },
  };
  /**
   * @param {string} name
   * @param {string | null} conclusion
   */
  const job = (name, conclusion) => ({
    name,
    conclusion,
    status: 'completed',
    run_id: Number(runId),
    run_attempt: 2,
    head_sha: sourceCommit,
  });
  const jobs = [
    ...publicationJobs.map(name => job(name, 'success')),
    {
      ...job('Start the published release acceptance', null),
      status: 'in_progress',
    },
  ];
  const expected = { runId, producerAttempt, publicationAttempt };
  const artifacts = [
    {
      name: `bleedingdev-release-identity-run-${runId}-attempt-1-publication-attempt-2`,
      expired: false,
      digest: `sha256:${'a'.repeat(64)}`,
      workflow_run: {
        id: Number(runId),
        head_sha: sourceCommit,
        repository_id: repositoryId,
        head_repository_id: repositoryId,
      },
    },
  ];
  const release = {
    source: { repository, commit: sourceCommit },
    release: { version: '3.9.3-ultramodern.8', tag: 'latest' },
    manifestSha256: 'b'.repeat(64),
    cohortDigest: 'c'.repeat(64),
  };
  const identity = {
    schema: 'bleedingdev.ultramodern.published-release-identity',
    schemaVersion: 2,
    dryRun: false,
    releaseRunId: runId,
    publicationRunAttempt: publicationAttempt,
    producerRunAttempt: producerAttempt,
    producerArtifactIdentity: `run-${runId}-attempt-${producerAttempt}`,
    producerRunIdentity: `github:${repository}:run:${runId}:attempt:${producerAttempt}`,
    source: release.source,
    release: release.release,
    manifestSha256: release.manifestSha256,
    cohortDigest: release.cohortDigest,
    acceptanceReceiptSha256: 'd'.repeat(64),
  };
  return {
    api: publishedRelease,
    run,
    jobs,
    artifacts,
    release,
    identity,
    expected: { ...expected, receiptSha256: identity.acceptanceReceiptSha256 },
  };
}

test('an owner-dispatched main publish binds the bundle to both attempts', () => {
  const { api, run, jobs, artifacts, expected } = fixture();
  const [firstJob] = jobs;
  const [firstArtifact] = artifacts;
  assert(firstJob);
  assert(firstArtifact);
  assert.deepEqual(api.assertPublishedRun(run, jobs, artifacts, expected), {
    identity: firstArtifact.name,
    bundle: `bleedingdev-accepted-publication-run-${runId}-attempt-1-publication-attempt-2`,
  });
  assert.throws(() =>
    api.assertPublishedRun(
      run,
      jobs,
      [
        {
          ...firstArtifact,
          name: firstArtifact.name.replace('attempt-1', 'attempt-0'),
        },
      ],
      { ...expected, producerAttempt: '0' },
    ),
  );
  // Finished, red only in its handoff, or re-run later: npm still holds it.
  for (const patch of [
    { status: 'completed', conclusion: 'success' },
    { status: 'completed', conclusion: 'failure' },
    { run_attempt: 3 },
  ])
    api.assertPublishedRun({ ...run, ...patch }, jobs, artifacts, expected);
  for (const patch of [
    { event: 'pull_request' },
    { head_branch: 'feature' },
    { run_attempt: 1 },
    { path: '.github/workflows/other.yml' },
    { repository: { full_name: repository, id: 99 } },
    { head_repository: { id: 99 } },
    { actor: { login: 'someone-else' } },
    { triggering_actor: { login: 'someone-else' } },
    { actor: { login: 'github-actions[bot]' } },
  ])
    assert.throws(
      () =>
        api.assertPublishedRun({ ...run, ...patch }, jobs, artifacts, expected),
      assert.AssertionError,
      JSON.stringify(patch),
    );
  // `gh run rerun --failed` re-runs a failed publish but carries over the
  // publish-sidecars that already passed in attempt 1.
  const carried = jobs.map(job =>
    job.name === publicationJobs[0] ? { ...job, run_attempt: 1 } : job,
  );
  api.assertPublishedRun(run, carried, artifacts, expected);
  // A newer failure supersedes a carried success, even in reverse API order.
  assert.throws(() =>
    api.assertPublishedRun(
      run,
      [{ ...firstJob, conclusion: 'failure' }, ...carried],
      artifacts,
      expected,
    ),
  );
  for (const name of publicationJobs)
    for (const patch of [
      { conclusion: 'failure' },
      { status: 'in_progress' },
      { run_id: 99 },
      ...(name === publicationJobs[1]
        ? [{ run_attempt: 1 }, { conclusion: 'skipped' }]
        : []),
      { run_attempt: 3 },
      { head_sha: 'e'.repeat(40) },
    ]) {
      const changed = jobs.map(job =>
        job.name === name ? { ...job, ...patch } : job,
      );
      assert.throws(
        () => api.assertPublishedRun(run, changed, artifacts, expected),
        assert.AssertionError,
        `${name} ${JSON.stringify(patch)}`,
      );
    }
  assert.throws(
    () => api.assertPublishedRun(run, [...jobs, firstJob], artifacts, expected),
    /duplicate/,
  );
  assert.throws(
    () => api.assertPublishedRun(run, jobs.slice(1), artifacts, expected),
    /Missing/,
  );
  // The bundle can never come from a later attempt than its publication.
  assert.throws(
    () =>
      api.assertPublishedRun(run, jobs, artifacts, {
        ...expected,
        producerAttempt: '3',
        publicationAttempt: '2',
      }),
    /producer attempt cannot follow/,
  );
});

// publish-bleedingdev.yml skips the sidecar publisher when reconcile-sidecars
// decided `reuse` (every exact sidecar version already on npm), and publish
// runs after that skip only on that decision.
test('a skipped sidecar publisher is accepted only beside a passed reconciliation', () => {
  const { api, run, jobs, artifacts, expected } = fixture();
  const [firstJob] = jobs;
  assert(firstJob);
  const reconcile = {
    ...firstJob,
    name: 'Reconcile the staged sidecars with the registry',
    conclusion: 'success',
    run_attempt: 1,
  };
  const skipped = { ...firstJob, conclusion: 'skipped', run_attempt: 1 };
  /** @param {typeof jobs} extra */
  const withSidecars = (...extra) => [skipped, ...extra, ...jobs.slice(1)];
  api.assertPublishedRun(run, withSidecars(reconcile), artifacts, expected);
  // A failed-job rerun carries both over and may relabel them.
  api.assertPublishedRun(
    run,
    [
      { ...skipped, run_attempt: 2 },
      { ...reconcile, run_attempt: 2 },
      ...jobs.slice(1),
    ],
    artifacts,
    expected,
  );
  /** @type {[string, typeof jobs][]} */
  const invalidJobs = [
    ['no reconciliation', withSidecars()],
    [
      'failed reconciliation',
      withSidecars({ ...reconcile, conclusion: 'failure' }),
    ],
    [
      'skipped reconciliation',
      withSidecars({ ...reconcile, conclusion: 'skipped' }),
    ],
    [
      'running reconciliation',
      withSidecars({ ...reconcile, status: 'in_progress', conclusion: null }),
    ],
    [
      'reconciliation only after publication',
      withSidecars({ ...reconcile, run_attempt: 3 }),
    ],
    [
      'reconciliation on another commit',
      withSidecars({ ...reconcile, head_sha: 'e'.repeat(40) }),
    ],
    [
      'reconciliation of another run',
      withSidecars({ ...reconcile, run_id: 99 }),
    ],
    [
      'reconciliation that failed when it was last run',
      withSidecars(reconcile, {
        ...reconcile,
        run_attempt: 2,
        conclusion: 'failure',
      }),
    ],
    ['duplicate reconciliation', withSidecars(reconcile, reconcile)],
    [
      'skip on another commit',
      [{ ...skipped, head_sha: 'e'.repeat(40) }, reconcile, ...jobs.slice(1)],
    ],
    [
      'skip of another run',
      [{ ...skipped, run_id: 99 }, reconcile, ...jobs.slice(1)],
    ],
  ];
  for (const [label, sidecarJobs] of invalidJobs)
    assert.throws(
      () => api.assertPublishedRun(run, sidecarJobs, artifacts, expected),
      assert.AssertionError,
      label,
    );
  // A sidecar publisher that ran must still have passed.
  for (const conclusion of ['failure', 'cancelled'])
    assert.throws(
      () =>
        api.assertPublishedRun(
          run,
          [{ ...skipped, conclusion }, reconcile, ...jobs.slice(1)],
          artifacts,
          expected,
        ),
      /Original job did not pass: Publish the qualified stable sidecars/u,
    );
  assert.throws(
    () =>
      api.assertPublishedRun(
        run,
        [
          { ...skipped, status: 'in_progress', conclusion: null },
          reconcile,
          ...jobs.slice(1),
        ],
        artifacts,
        expected,
      ),
    /Original job: Publish the qualified stable sidecars/u,
  );
});

test('expired, duplicate, wrong-source and foreign-run identity artifacts fail closed', () => {
  const { api, run, jobs, artifacts, expected } = fixture();
  const [firstArtifact] = artifacts;
  assert(firstArtifact);
  for (const patch of [
    { expired: true },
    { digest: undefined },
    { name: firstArtifact.name.replace('attempt-2', 'attempt-1') },
    { workflow_run: { ...firstArtifact.workflow_run, id: 99 } },
    {
      workflow_run: { ...firstArtifact.workflow_run, head_sha: 'f'.repeat(40) },
    },
    { workflow_run: { ...firstArtifact.workflow_run, head_repository_id: 99 } },
  ])
    assert.throws(() =>
      api.assertPublishedRun(
        run,
        jobs,
        [{ ...firstArtifact, ...patch }],
        expected,
      ),
    );
  assert.throws(
    () =>
      api.assertPublishedRun(
        run,
        jobs,
        [...artifacts, firstArtifact],
        expected,
      ),
    /duplicate/,
  );
});

test('the acceptance run is dispatched by the owner or by start-release-acceptance only', () => {
  const { api } = fixture();
  const environment = { GITHUB_SHA: '3'.repeat(40), GITHUB_RUN_ATTEMPT: '1' };
  const executor = {
    repository: { id: repositoryId },
    head_repository: { id: repositoryId },
    path: '.github/workflows/accept-bleedingdev-release.yml',
    event: 'workflow_dispatch',
    head_branch: 'main-ultramodern',
    head_sha: environment.GITHUB_SHA,
    actor: { login: 'github-actions[bot]' },
    triggering_actor: { login: 'github-actions[bot]' },
    run_attempt: 1,
  };
  api.assertAcceptanceExecutor(executor, environment);
  // The owner re-runs the automatic run, or dispatches it again.
  api.assertAcceptanceExecutor(
    { ...executor, triggering_actor: { login: 'BleedingDev' } },
    environment,
  );
  api.assertAcceptanceExecutor(
    {
      ...executor,
      actor: { login: 'BleedingDev' },
      triggering_actor: { login: 'BleedingDev' },
    },
    environment,
  );
  for (const patch of [
    { actor: { login: 'someone-else' } },
    { triggering_actor: { login: 'someone-else' } },
    { path: '.github/workflows/recover-bleedingdev-acceptance.yml' },
    { event: 'workflow_run' },
    { head_branch: 'feature' },
    { head_sha: '4'.repeat(40) },
    { head_repository: { id: 99 } },
    { run_attempt: 2 },
  ])
    assert.throws(
      () =>
        api.assertAcceptanceExecutor({ ...executor, ...patch }, environment),
      assert.AssertionError,
      JSON.stringify(patch),
    );
});

test('the original published identity cannot be relabeled as the acceptance invocation', () => {
  const { api, release, identity, expected } = fixture();
  api.assertOriginalPublishedIdentity(identity, release, expected);
  for (const patch of [
    { releaseRunId: '999' },
    { publicationRunAttempt: '1' },
    { producerRunAttempt: '2' },
    { producerArtifactIdentity: 'run-999-attempt-1' },
    { producerRunIdentity: `github:${repository}:run:999:attempt:1` },
    { release: { ...release.release, tag: 'next' } },
    { source: { ...release.source, commit: 'e'.repeat(40) } },
    { manifestSha256: 'e'.repeat(64) },
    { cohortDigest: 'e'.repeat(64) },
    { acceptanceReceiptSha256: 'e'.repeat(64) },
    { dryRun: true },
  ])
    assert.throws(() =>
      api.assertOriginalPublishedIdentity(
        { ...identity, ...patch },
        release,
        expected,
      ),
    );
});

const verifierEnvironment = {
  GITHUB_REPOSITORY: repository,
  GITHUB_REPOSITORY_ID: String(repositoryId),
  GITHUB_REF: 'refs/heads/main-ultramodern',
};

test('registry verification rejects a foreign repository or branch', () => {
  const { api, release } = fixture();
  for (const patch of [
    { GITHUB_REF: 'refs/heads/other' },
    { GITHUB_REPOSITORY_ID: '1' },
    { GITHUB_REPOSITORY: 'fork/ultramodern.js' },
  ])
    assert.throws(
      () =>
        api.publishedRegistryExpectation(release, {
          ...verifierEnvironment,
          ...patch,
        }),
      /Trusted publish/u,
      JSON.stringify(patch),
    );
});

/**
 * @typedef {{subject: [{digest: {sha512: string}, name: string}], predicate: {buildDefinition: {buildType: string, externalParameters: {workflow: {path: string, ref: string, repository: string}}, resolvedDependencies: [{uri: string, digest: {gitCommit: string}}]}, runDetails: {metadata: {invocationId: string}}}, _type: string, predicateType: string, rejectSignature?: boolean}} Statement
 * @typedef {(statement: Statement) => Statement} Change
 * @param {Change} [change]
 */
async function verifyPublishedMember(change = statement => statement) {
  const { api, release } = fixture();
  const { slsaProvenanceV1, githubActionsBuildType } = await import(
    '../lib/prepare-bleedingdev-packages/provenance.mjs'
  );
  const { verifyRegistryPackageDist, verifyRegistryProvenance } = await import(
    '../lib/prepare-bleedingdev-packages/registry.mjs'
  );
  const { createRegistryPropagationDeadline } = await import(
    '../lib/prepare-bleedingdev-packages/registry-propagation.mjs'
  );
  const item = {
    targetName: '@bleedingdev/a',
    version: release.release.version,
    integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
  };
  const statement = change({
    _type: 'https://in-toto.io/Statement/v1',
    predicateType: slsaProvenanceV1,
    subject: [
      {
        name: `pkg:npm/%40bleedingdev/a@${item.version}`,
        digest: { sha512: Buffer.alloc(64, 1).toString('hex') },
      },
    ],
    predicate: {
      buildDefinition: {
        buildType: githubActionsBuildType,
        externalParameters: {
          workflow: {
            repository: `https://github.com/${repository}`,
            path: '.github/workflows/publish-bleedingdev.yml',
            ref: 'refs/heads/main-ultramodern',
          },
        },
        resolvedDependencies: [
          {
            uri: `git+https://github.com/${repository}@refs/heads/main-ultramodern`,
            digest: { gitCommit: sourceCommit },
          },
        ],
      },
      runDetails: {
        metadata: {
          invocationId: `https://github.com/${repository}/actions/runs/${runId}/attempts/${publicationAttempt}`,
        },
      },
    },
  });
  /** @type {typeof fetch} */
  const fetchImpl = async url => {
    assert(
      decodeURIComponent(String(url)).endsWith(
        `${item.targetName}@${item.version}`,
      ),
      'The real verifier must request the pinned npm attestation endpoint',
    );
    return Response.json({
      attestations: [
        {
          predicateType: slsaProvenanceV1,
          bundle: {
            dsseEnvelope: {
              payloadType: 'application/vnd.in-toto+json',
              payload: Buffer.from(JSON.stringify(statement)).toString(
                'base64',
              ),
            },
          },
        },
      ],
    });
  };
  // Unit seams substitute only the byte download and the cryptographic
  // signature check. The expectation the publish job derives, the subject,
  // the signed workflow and source go through the production code.
  return verifyRegistryPackageDist(
    item,
    { attestations: { provenance: { predicateType: slsaProvenanceV1 } } },
    api.publishedRegistryExpectation(release, {
      ...verifierEnvironment,
      GITHUB_RUN_ID: '999',
      GITHUB_RUN_ATTEMPT: '1',
    }),
    {
      deadline: createRegistryPropagationDeadline({
        budgetMs: 1,
        now: () => 0,
      }),
      assertRegistryDistMatches: () => {},
      verifyRegistryTarball: async () => {},
      verifyRegistryProvenance: (member, dist, expected) =>
        verifyRegistryProvenance(
          member,
          dist,
          expected,
          fetchImpl,
          async (_bundle, authenticated) => {
            if (statement.rejectSignature === true) {
              throw new Error('Invalid attestation signature');
            }
            return {
              certificateIdentity: authenticated.certificateIdentity,
              issuer: authenticated.issuer,
              verifierVersion: 'unit-fixture',
            };
          },
        ),
    },
  );
}

/** @type {(attempt: string, run?: string) => Change} */
const signedBy =
  (attempt, run = runId) =>
  statement => {
    statement.predicate.runDetails.metadata.invocationId = `https://github.com/${repository}/actions/runs/${run}/attempts/${attempt}`;
    return statement;
  };

test('members a failed-job rerun or a recovery run reused from npm are accepted', async () => {
  await verifyPublishedMember();
  // `gh run rerun --failed`: attempt 2 reused what attempt 1 uploaded.
  await verifyPublishedMember(signedBy('1'));
  // A recovery dispatch reused what the original producer run uploaded, and
  // signed its own later HEAD for the rest.
  await verifyPublishedMember(signedBy('1', '39078000000'));
  await verifyPublishedMember(statement => {
    statement.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit =
      '5'.repeat(40);
    return statement;
  });
});

test('members not signed by the trusted publish workflow over the exact bytes fail', async () => {
  /** @type {[Change, RegExp][]} */
  const invalidStatements = [
    [
      statement => {
        statement.predicate.buildDefinition.externalParameters.workflow.path =
          '.github/workflows/accept-bleedingdev-release.yml';
        return statement;
      },
      /workflow path.*does not match trusted path/,
    ],
    [
      statement => {
        statement.predicate.buildDefinition.externalParameters.workflow.ref =
          'refs/heads/feature';
        return statement;
      },
      /workflow ref/,
    ],
    [
      statement => {
        statement.subject[0].digest.sha512 = Buffer.alloc(64, 2).toString(
          'hex',
        );
        return statement;
      },
      /does not match the accepted tarball integrity/,
    ],
    [
      statement => Object.assign(statement, { rejectSignature: true }),
      /Invalid attestation signature/,
    ],
  ];
  for (const [change, error] of invalidStatements)
    await assert.rejects(verifyPublishedMember(change), error);
});

test('acceptance requires every member at both the origin and the installer cache', async () => {
  const { api, release } = fixture();
  const {
    awaitRegistryInstallView,
    validateRegistryCohort,
    verifyRegistryPackage,
  } = await import('../lib/prepare-bleedingdev-packages/registry.mjs');
  const packages = ['@bleedingdev/a', '@bleedingdev/b'].map(targetName => ({
    targetName,
    version: release.release.version,
  }));
  const cohort = { ...release, packages };
  const expectation = api.publishedRegistryExpectation(
    release,
    verifierEnvironment,
  );
  /** @param {{missingOrigin?: string, staleCache?: string}} [options] */
  const verify = ({ missingOrigin, staleCache } = {}) => {
    const pending = new Set(packages.map(item => item.targetName));
    let originLag = true;
    let cacheLag = true;
    return api.verifyPublishedCohort(cohort, expectation, {
      validate: (manifest, options) =>
        validateRegistryCohort(manifest, options, {
          verifyRegistryDistTag: async (name, tag, version) => {
            assert.equal(tag, 'latest');
            assert.equal(version, release.release.version);
            pending.delete(name);
          },
          verifyRegistryPackage: (item, polled, { deadline }) =>
            verifyRegistryPackage(item, polled, {
              deadline,
              lookupRegistryPackageDist: async name => {
                if (name === missingOrigin) return null;
                if (name === '@bleedingdev/b' && originLag) {
                  return null;
                }
                return { name };
              },
              verifyRegistryPackageDist: async (_item, _dist, trusted) => {
                assert.deepEqual(trusted, expectation);
              },
              wait: async () => {
                originLag = false;
              },
            }),
        }),
      awaitInstallView: (manifest, options) =>
        awaitRegistryInstallView(manifest, options, {
          readInstallView: async (name, tag, version) => {
            assert.equal(pending.size, 0, 'origin must already be coherent');
            assert.equal(tag, 'latest');
            assert.equal(version, release.release.version);
            if (
              name === staleCache ||
              (name === '@bleedingdev/a' && cacheLag)
            ) {
              return { settled: false, detail: `${name} stale` };
            }
            return { settled: true, value: version };
          },
          wait: async () => {
            cacheLag = false;
          },
        }),
    });
  };
  assert.deepEqual(
    await verify(),
    new Map(
      packages.map(({ targetName }) => [targetName, { name: targetName }]),
    ),
  );
  await assert.rejects(
    verify({ missingOrigin: '@bleedingdev/b' }),
    /@bleedingdev\/b@3\.9\.3-ultramodern\.8 is not present in the registry/u,
  );
  for (const { targetName } of packages) {
    await assert.rejects(
      verify({ staleCache: targetName }),
      error =>
        error instanceof Error &&
        error.message.includes(
          `never served ${release.release.version} at latest for 1 member(s)`,
        ) &&
        error.message.includes(`${targetName} stale`),
    );
  }
});

test('the install view is read like pnpm reads it, and every member must show the version at latest', async () => {
  const { readRegistryInstallView } = await import(
    '../lib/prepare-bleedingdev-packages/registry-read.mjs'
  );
  const version = '3.9.3-ultramodern.8';
  /** @type {Request[]} */
  const requests = [];
  /** @type {(body: unknown) => typeof fetch} */
  const answer = body => async (url, init) => {
    requests.push(new Request(url, init));
    return Response.json(body);
  };
  assert.deepEqual(
    await readRegistryInstallView(
      '@bleedingdev/a',
      'latest',
      version,
      answer({ 'dist-tags': { latest: version }, versions: { [version]: {} } }),
    ),
    { settled: true, value: version },
  );
  assert(requests[0]);
  // The plain packument URL with pnpm's accept header: the CDN copy.
  assert.equal(
    requests[0].url,
    'https://registry.npmjs.org/%40bleedingdev%2Fa',
  );
  assert.match(
    requests[0].headers.get('accept') ?? '',
    /^application\/vnd\.npm\.install-v1\+json/u,
  );
  assert.equal(requests[0].headers.get('cache-control'), null);
  for (const fetchImpl of [
    answer({ 'dist-tags': { latest: '0.0.1' }, versions: { [version]: {} } }),
    answer({ 'dist-tags': { latest: version }, versions: {} }),
    async () => new Response(null, { status: 404 }),
    async () => {
      throw new Error('socket hang up');
    },
  ])
    assert.equal(
      (
        await readRegistryInstallView(
          '@bleedingdev/a',
          'latest',
          version,
          fetchImpl,
        )
      ).settled,
      false,
    );
});

test('an advanced Tractor pin is reported, never refused', () => {
  const { api } = fixture();
  const rehearsed = '1'.repeat(40);
  assert.match(
    api.describeTractorBaseline(rehearsed, rehearsed),
    /rehearsed baseline 1{40}/u,
  );
  assert.match(
    api.describeTractorBaseline(rehearsed, '2'.repeat(40)),
    /^::notice title=Tractor baseline advanced::.*1{40}.*2{40}/u,
  );
  assert.throws(() => api.describeTractorBaseline(rehearsed, 'main'));
});

test('record-only retries retain the actual successful Tractor attempt of this acceptance run', () => {
  const { api } = fixture();
  const baseline = '1'.repeat(40);
  const artifactName = `ultramodern-tractor-downstream-acceptance-${baseline}-attempt-1`;
  const options = {
    baseline,
    artifactName,
    runId: '999',
    runAttempt: '2',
    sourceCommit: '2'.repeat(40),
    jobs: [
      {
        name: 'Accept the exact published cohort in Tractor / Exact cohort passes Tractor Node and workerd acceptance',
        status: 'completed',
        conclusion: 'success',
        run_id: 999,
        run_attempt: 1,
        head_sha: '2'.repeat(40),
      },
    ],
    artifacts: [
      {
        name: artifactName,
        expired: false,
        digest: `sha256:${'a'.repeat(64)}`,
        workflow_run: {
          id: 999,
          head_sha: '2'.repeat(40),
          repository_id: repositoryId,
          head_repository_id: repositoryId,
        },
      },
    ],
  };
  const [job] = options.jobs;
  const [artifact] = options.artifacts;
  assert(job);
  assert(artifact);
  assert.equal(api.assertAcceptedTractorExecution(options), 1);
  for (const patch of [
    { conclusion: 'failure' },
    { run_attempt: 2 },
    { run_id: 123 },
    { head_sha: sourceCommit },
  ]) {
    assert.throws(() =>
      api.assertAcceptedTractorExecution({
        ...options,
        jobs: [{ ...job, ...patch }],
      }),
    );
  }
  assert.throws(() =>
    api.assertAcceptedTractorExecution({ ...options, artifacts: [] }),
  );
  const future = artifactName.replace('-attempt-1', '-attempt-2');
  assert.throws(() =>
    api.assertAcceptedTractorExecution({
      ...options,
      runAttempt: '1',
      artifactName: future,
      jobs: [{ ...job, run_attempt: 2 }],
      artifacts: [{ ...artifact, name: future }],
    }),
  );
});
