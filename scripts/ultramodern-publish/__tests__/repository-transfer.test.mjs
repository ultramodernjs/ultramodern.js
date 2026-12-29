import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isTrustedPublishRepositoryContext,
  packageMetadataRepository,
} from '../lib/prepare-bleedingdev-packages/constants.mjs';
import { parseArgs } from '../lib/prepare-bleedingdev-packages/options.mjs';
import {
  createRegistryProvenanceExpectation,
  historicalRegistryProvenanceExpectations,
  verifySigstoreBundle,
} from '../lib/prepare-bleedingdev-packages/provenance.mjs';

/** @type {[string, string]} */
const repositories = [
  'ultramodernjs/ultramodern.js',
  'BleedingDev/ultramodern.js',
];
const repositoryId = '1151231350';
const commit = 'a'.repeat(40);
const ref = 'refs/heads/main-ultramodern';
/** @param {string} repository */
const expectationFor = repository =>
  createRegistryProvenanceExpectation(
    { source: { repository, commit } },
    {
      GITHUB_REPOSITORY: repository,
      GITHUB_REPOSITORY_ID: repositoryId,
      GITHUB_REF: ref,
    },
  );

test('organization transfer permits only the original immutable repository at the two pinned paths', () => {
  for (const repository of repositories) {
    const env = {
      GITHUB_REPOSITORY: repository,
      GITHUB_REPOSITORY_ID: repositoryId,
    };
    assert.equal(isTrustedPublishRepositoryContext(env), true);
    assert.equal(
      isTrustedPublishRepositoryContext({ ...env, GITHUB_REPOSITORY_ID: '1' }),
      false,
    );
    assert.equal(
      isTrustedPublishRepositoryContext({ GITHUB_REPOSITORY: repository }),
      false,
    );
    const expectation = expectationFor(repository);
    assert.equal(expectation.source.repository, repository);
    assert.equal(expectation.workflow.repository, repository);
    assert.equal(
      expectation.certificateIdentity,
      `https://github.com/${repository}/.github/workflows/publish-bleedingdev.yml@${ref}`,
    );
    assert.throws(
      () =>
        createRegistryProvenanceExpectation(
          { source: { repository, commit } },
          { ...env, GITHUB_REPOSITORY_ID: '1' },
        ),
      /repository ID/,
    );
  }
  assert.equal(
    isTrustedPublishRepositoryContext({
      GITHUB_REPOSITORY: 'attacker/ultramodern.js',
      GITHUB_REPOSITORY_ID: repositoryId,
    }),
    false,
  );
  assert.throws(
    () => expectationFor('attacker/ultramodern.js'),
    /trusted publish repository/,
  );
});

test('live provenance cannot interchange old and new paths even when the repository ID matches', () => {
  assert.throws(
    () =>
      createRegistryProvenanceExpectation(
        { source: { repository: repositories[1], commit } },
        {
          GITHUB_REPOSITORY: repositories[0],
          GITHUB_REPOSITORY_ID: repositoryId,
        },
      ),
    /Trusted publish repository/,
  );
});

test('historical identities preserve exact SAN and ref without binding old releases to a current run', () => {
  const live = createRegistryProvenanceExpectation(
    { source: { repository: repositories[0], commit } },
    { GITHUB_RUN_ID: '2', GITHUB_RUN_ATTEMPT: '1' },
  );
  const historical = historicalRegistryProvenanceExpectations(live);
  assert.deepEqual(
    historical.map(candidate => candidate.source.repository),
    repositories,
  );
  for (const candidate of historical) {
    assert.equal(candidate.source.commit, undefined);
    assert.equal(candidate.invocation, undefined);
    assert.equal(candidate.workflow.ref, ref);
    assert.equal(
      candidate.certificateIdentity,
      `https://github.com/${candidate.source.repository}/.github/workflows/publish-bleedingdev.yml@${ref}`,
    );
  }
});

test('Sigstore verifies the signed immutable repository ID as DER UTF8String for both paths', async () => {
  for (const repository of repositories) {
    const expectation = expectationFor(repository);
    /** @type {Record<string, unknown> | undefined} */
    let policy;
    await verifySigstoreBundle({}, expectation, () => ({
      verify: async (_bundle, options) => {
        policy = options;
        return {
          identity: {
            subjectAlternativeName: expectation.certificateIdentity,
            extensions: { issuer: expectation.issuer },
          },
        };
      },
    }));
    assert.ok(policy);
    const oids = policy['certificateOIDs'];
    assert.ok(oids && typeof oids === 'object');
    assert.ok('1.3.6.1.4.1.57264.1.15' in oids);
    assert.ok('1.3.6.1.4.1.57264.1.5' in oids);
    assert.deepEqual(
      oids['1.3.6.1.4.1.57264.1.15'],
      Buffer.from('\x0c\x0a1151231350'),
    );
    assert.equal(oids['1.3.6.1.4.1.57264.1.5'], repository);
    assert.equal(policy['ctLogThreshold'], 1);
    assert.equal(policy['tlogThreshold'], 1);
  }
});

test('a rejected repository ID on the old path fails verification', async () => {
  const mismatch = new Error(
    'invalid certificate extension 1.3.6.1.4.1.57264.1.15',
  );
  await assert.rejects(
    verifySigstoreBundle({}, expectationFor(repositories[1]), () => ({
      verify: async () => {
        throw mismatch;
      },
    })),
    { cause: mismatch, message: /Sigstore\/Fulcio\/Rekor verification failed/ },
  );
});

test('live verification rejects a signer from the other trusted path', async () => {
  const current = expectationFor(repositories[0]);
  const previous = expectationFor(repositories[1]);
  await assert.rejects(
    verifySigstoreBundle({}, current, () => ({
      verify: async () => ({
        identity: {
          subjectAlternativeName: previous.certificateIdentity,
          extensions: { issuer: current.issuer },
        },
      }),
    })),
    /required Fulcio issuer and certificate identity/,
  );
});

test('package source URLs match the active repository before and after transfer', () => {
  const keys = ['GITHUB_REPOSITORY', 'GITHUB_REPOSITORY_ID'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const repository of repositories) {
      process.env['GITHUB_REPOSITORY'] = repository;
      process.env['GITHUB_REPOSITORY_ID'] = repositoryId;
      const options = parseArgs(['--version', '3.9.0-ultramodern.29']);
      assert.equal(
        options.repositoryUrl,
        `git+https://github.com/${repository}.git`,
      );
      assert.equal(options.homepage, `https://github.com/${repository}#readme`);
      assert.equal(options.bugsUrl, `https://github.com/${repository}/issues`);
    }
    delete process.env['GITHUB_REPOSITORY'];
    delete process.env['GITHUB_REPOSITORY_ID'];
    assert.equal(packageMetadataRepository(), repositories[0]);
    assert.throws(
      () =>
        packageMetadataRepository({
          GITHUB_REPOSITORY: repositories[1],
          GITHUB_REPOSITORY_ID: '1',
        }),
      /trusted GitHub repository identity/,
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
