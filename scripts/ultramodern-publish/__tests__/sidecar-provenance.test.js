const assert = require('node:assert/strict');
const test = require('node:test');
const slsaProvenanceV1 = 'https://slsa.dev/provenance/v1';
const source = {
  repository: 'BleedingDev/ultramodern.js',
  commit: 'a'.repeat(40),
};
const env = {
  GITHUB_REPOSITORY: source.repository,
  GITHUB_REF: 'refs/heads/main-ultramodern',
  GITHUB_RUN_ID: '12345',
  GITHUB_RUN_ATTEMPT: '2',
};
const item = {
  targetName: '@bleedingdev/braces',
  version: '3.0.4',
  integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
};

/**
 * @param {string} attempt
 * @param {{exact?: boolean | string, commit?: string, workflow?: string, sha512?: string, run?: string, fetchStatus?: number, sourceCount?: number}} [options]
 */
async function verify(
  attempt,
  {
    exact = true,
    commit = source.commit,
    workflow = '.github/workflows/publish-bleedingdev.yml',
    sha512 = Buffer.alloc(64, 1).toString('hex'),
    run = env.GITHUB_RUN_ID,
    fetchStatus = 200,
    sourceCount = 1,
  } = {},
) {
  const { createRegistryProvenanceExpectation, verifyRegistryProvenance } =
    await import('../lib/prepare-bleedingdev-packages/provenance.mjs');
  const expectation = createRegistryProvenanceExpectation({ source }, env);
  assert.ok(expectation.invocation);
  Object.assign(expectation.invocation, { exactAttempt: exact });
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    predicateType: slsaProvenanceV1,
    subject: [
      {
        name: 'pkg:npm/%40bleedingdev/braces@3.0.4',
        digest: { sha512 },
      },
    ],
    predicate: {
      buildDefinition: {
        buildType:
          'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1',
        externalParameters: {
          workflow: {
            repository: `https://github.com/${source.repository}`,
            path: workflow,
            ref: env.GITHUB_REF,
          },
        },
        resolvedDependencies: [
          { uri: `git+https://github.com/other/repo@${env.GITHUB_REF}` },
          ...Array.from({ length: sourceCount }, () => ({
            uri: `git+https://github.com/${source.repository}@${env.GITHUB_REF}`,
            digest: { gitCommit: commit },
          })),
        ],
      },
      runDetails: {
        metadata: {
          invocationId: `https://github.com/${source.repository}/actions/runs/${run}/attempts/${attempt}`,
        },
      },
    },
  };
  const document = {
    attestations: [
      {
        predicateType: slsaProvenanceV1,
        bundle: {
          dsseEnvelope: {
            payloadType: 'application/vnd.in-toto+json',
            payload: Buffer.from(JSON.stringify(statement)).toString('base64'),
          },
        },
      },
    ],
  };
  return verifyRegistryProvenance(
    item,
    { attestations: { provenance: { predicateType: slsaProvenanceV1 } } },
    expectation,
    async () => ({
      ok: fetchStatus === 200,
      status: fetchStatus,
      json: async () => document,
    }),
    async (_bundle, authenticated) => {
      assert.equal(authenticated.source.commit, source.commit);
      assert.equal(
        authenticated.issuer,
        'https://token.actions.githubusercontent.com',
      );
      assert.equal(
        authenticated.certificateIdentity,
        'https://github.com/BleedingDev/ultramodern.js/.github/workflows/publish-bleedingdev.yml@refs/heads/main-ultramodern',
      );
      return {
        certificateIdentity: authenticated.certificateIdentity,
        issuer: authenticated.issuer,
        verifierVersion: 'unit-fixture',
      };
    },
  );
}

test('fresh sidecars require the producing attempt; reuse admits earlier attempts only', async () => {
  await verify('2');
  await verify('1', { exact: false });
  await assert.rejects(verify('1'), /fresh producer attempt 2/);
  await assert.rejects(
    verify('3', { exact: false }),
    /newer than current run attempt/,
  );
  await assert.rejects(verify('2', { exact: 'yes' }), /must be Boolean/);
});

test('a matching attempt cannot substitute another commit, workflow, run or tarball', async () => {
  await assert.rejects(
    verify('2', { commit: 'b'.repeat(40) }),
    /source commit/,
  );
  await assert.rejects(
    verify('2', { workflow: '.github/workflows/untrusted.yml' }),
    /workflow path/,
  );
  await assert.rejects(
    verify('2', { sha512: 'b'.repeat(128) }),
    /subject SHA-512/,
  );
  await assert.rejects(verify('2', { run: '98765' }), /expected 12345/);
});

test('source selection rejects missing and duplicate matches before checking the digest', async () => {
  for (const sourceCount of [0, 2]) {
    await assert.rejects(
      verify('2', { sourceCount, commit: 'invalid' }),
      new RegExp(`exactly once; found ${sourceCount}`),
    );
  }
});

test('only an absent attestation endpoint is classified as provenance propagation', async () => {
  const { RegistryProvenancePendingError } = await import(
    '../lib/prepare-bleedingdev-packages/provenance.mjs'
  );
  await assert.rejects(
    verify('2', { fetchStatus: 404 }),
    error =>
      error instanceof RegistryProvenancePendingError &&
      /HTTP 404/u.test(error.message),
  );
  await assert.rejects(
    verify('2', { fetchStatus: 503 }),
    error =>
      error instanceof Error &&
      !(error instanceof RegistryProvenancePendingError) &&
      /HTTP 503/u.test(error.message),
  );
});
