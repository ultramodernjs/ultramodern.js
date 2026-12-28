// Consumer: publish-bleedingdev.yml npm provenance verification.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import validationKit from '../../../lib/validation-kit.js';
import {
  npmRegistryOrigin,
  repoRoot,
  trustedPublishOidcIssuer,
  trustedPublishRef,
  trustedPublishRepositories,
  trustedPublishRepository,
  trustedPublishRepositoryId,
  trustedPublishWorkflowPath,
} from './constants.mjs';
import { registryOriginRequestInit } from './registry-read.mjs';
import { normalizeRepositoryIdentity } from './release-artifacts.mjs';

/**
 * @typedef {Record<string, unknown>} JsonObject
 * @typedef {{repository: string, runId: string, runAttempt: string, exactAttempt?: boolean}} Invocation
 * @typedef {{certificateIdentity: string, issuer: string, source: {repository: string, commit?: string}, workflow: {repository: string, path: string, ref: string}, invocation?: Invocation}} Expectation
 * @typedef {Expectation & {source: {commit: string}}} BoundExpectation
 * @typedef {{targetName: string, version: string}} PackageIdentity
 * @typedef {{version?: string, verify: (bundle: JsonObject, options: JsonObject) => Promise<{identity?: {subjectAlternativeName?: string, extensions?: {issuer?: string}}}>}} Verifier
 */
const { escapeRegExp, isPlainObject } = validationKit;
/** @type {(value: unknown, label: string) => asserts value is JsonObject} */
const assertPlainObject = validationKit.assertPlainObject;
/** @type {(value: unknown, label: string) => asserts value is string} */
const assertNonEmptyString = validationKit.assertNonEmptyString;

// Only an absent attestation endpoint is a registry propagation state.
class RegistryProvenancePendingError extends Error {}

const dsseInTotoPayloadType = 'application/vnd.in-toto+json';
const githubActionsBuildType =
  'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1';
const inTotoStatementV1 = 'https://in-toto.io/Statement/v1';
const slsaProvenanceV1 = 'https://slsa.dev/provenance/v1';
const fulcioSourceCommitOid = '1.3.6.1.4.1.57264.1.3';
const fulcioSourceRepositoryOid = '1.3.6.1.4.1.57264.1.5';
const fulcioSourceRefOid = '1.3.6.1.4.1.57264.1.6';
const fulcioSourceRepositoryIdOid = '1.3.6.1.4.1.57264.1.15';
// Fulcio's generic OIDs contain DER UTF8String bytes, unlike the legacy raw
// GitHub-specific OIDs. Sigstore compares certificateOIDs as exact bytes.
const fulcioSourceRepositoryIdValue = Buffer.concat([
  Buffer.from([0x0c, trustedPublishRepositoryId.length]),
  Buffer.from(trustedPublishRepositoryId, 'utf8'),
]);

/** @type {Verifier | undefined} */
let cachedNpmSigstoreVerifier;

/**
 * @param {unknown} value
 * @param {string} label
 */
function decodeCanonicalBase64(value, label) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
      value,
    )
  ) {
    throw new Error(`${label} must be canonical base64`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) {
    throw new Error(`${label} must be canonical base64`);
  }
  return bytes;
}

/**
 * @param {unknown} integrity
 * @param {string} label
 */
function sha512HexFromIntegrity(integrity, label) {
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
    throw new Error(`${label} must be a SHA-512 SRI value`);
  }
  const digest = decodeCanonicalBase64(
    integrity.slice('sha512-'.length),
    label,
  );
  if (digest.length !== 64) {
    throw new Error(`${label} must contain exactly one SHA-512 digest`);
  }
  return digest.toString('hex');
}

/**
 * @param {string} value
 */
function encodePurlComponent(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/gu,
    character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * @param {string} packageName
 * @param {string} version
 */
function npmPackagePurl(packageName, version) {
  assertNonEmptyString(packageName, 'npm provenance package name');
  assertNonEmptyString(version, 'npm provenance package version');

  let encodedName;
  if (packageName.startsWith('@')) {
    const segments = packageName.slice(1).split('/');
    if (
      segments[0] === undefined ||
      segments[1] === undefined ||
      segments.length !== 2 ||
      segments.some(segment => segment === '')
    ) {
      throw new Error(`Invalid scoped npm package name ${packageName}`);
    }
    encodedName = `%40${encodePurlComponent(segments[0])}/${encodePurlComponent(
      segments[1],
    )}`;
  } else {
    if (packageName.includes('/')) {
      throw new Error(`Invalid npm package name ${packageName}`);
    }
    encodedName = encodePurlComponent(packageName);
  }

  return `pkg:npm/${encodedName}@${encodePurlComponent(version)}`;
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function normalizedRepository(value, label) {
  assertNonEmptyString(value, label);
  try {
    return normalizeRepositoryIdentity(value);
  } catch (error) {
    throw new Error(
      `${label} is not a GitHub repository identity: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

/**
 * @param {string} left
 * @param {string} right
 */
function repositoriesMatch(left, right) {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function parseRepositoryReference(value, label) {
  assertNonEmptyString(value, label);
  const githubIndex = value.toLowerCase().indexOf('github.com');
  if (githubIndex === -1) {
    throw new Error(`${label} is not a GitHub source reference`);
  }
  const refSeparator = value.lastIndexOf('@');
  if (refSeparator <= githubIndex) {
    throw new Error(`${label} must include an immutable workflow ref`);
  }
  const ref = value.slice(refSeparator + 1);
  assertNonEmptyString(ref, `${label} ref`);
  return {
    ref,
    repository: normalizedRepository(
      value.slice(0, refSeparator),
      `${label} repository`,
    ),
  };
}

/**
 * @param {string} repository
 * @param {string} workflowPath
 * @param {string} ref
 */
function trustedCertificateIdentity(repository, workflowPath, ref) {
  return `https://github.com/${repository}/${workflowPath}@${ref}`;
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function assertCanonicalPositiveDecimal(value, label) {
  assertNonEmptyString(value, label);
  if (!/^[1-9][0-9]*$/u.test(value)) {
    throw new Error(`${label} must be a canonical positive decimal integer`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function parseGithubInvocationId(value, label) {
  assertNonEmptyString(value, label);
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    throw new Error(`${label} must be a GitHub Actions invocation URL`, {
      cause: error,
    });
  }
  const segments = url.pathname.split('/');
  if (
    url.origin !== 'https://github.com' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    segments.length !== 8 ||
    segments[0] !== '' ||
    segments[3] !== 'actions' ||
    segments[4] !== 'runs' ||
    segments[6] !== 'attempts'
  ) {
    throw new Error(
      `${label} must be a canonical GitHub Actions invocation URL`,
    );
  }
  if (segments.slice(1).some(segment => segment.includes('%'))) {
    throw new Error(`${label} must not contain encoded path segments`);
  }
  const repository = normalizedRepository(
    `https://github.com/${segments[1]}/${segments[2]}`,
    `${label} repository`,
  );
  return {
    attempt: assertCanonicalPositiveDecimal(segments[7], `${label} attempt`),
    repository,
    runId: assertCanonicalPositiveDecimal(segments[5], `${label} run ID`),
  };
}

/**
 * @param {Expectation} expectation
 */
function assertProvenanceExpectation(
  expectation,
  { allowMissingSourceCommit = false } = {},
) {
  assertPlainObject(expectation, 'Registry provenance expectation');
  assertPlainObject(
    expectation.source,
    'Registry provenance source expectation',
  );
  assertPlainObject(
    expectation.workflow,
    'Registry provenance workflow expectation',
  );
  const sourceRepository = normalizedRepository(
    expectation.source.repository,
    'Registry provenance expected source repository',
  );
  const workflowRepository = normalizedRepository(
    expectation.workflow.repository,
    'Registry provenance expected workflow repository',
  );
  if (!repositoriesMatch(sourceRepository, workflowRepository)) {
    throw new Error(
      'Registry provenance source and workflow repositories must match',
    );
  }
  if (!hasSourceCommit(expectation) && allowMissingSourceCommit) {
    // The source commit is discovered from the signed statement and then
    // rebound into Fulcio OID verification before evidence is accepted.
  } else if (
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(String(expectation.source.commit))
  ) {
    throw new Error(
      'Registry provenance expected source commit must be a full Git object ID',
    );
  }
  assertNonEmptyString(
    expectation.workflow.path,
    'Registry provenance expected workflow path',
  );
  assertNonEmptyString(
    expectation.workflow.ref,
    'Registry provenance expected workflow ref',
  );
  assertNonEmptyString(
    expectation.issuer,
    'Registry provenance expected certificate issuer',
  );
  assertNonEmptyString(
    expectation.certificateIdentity,
    'Registry provenance expected certificate identity',
  );
  const expectedIdentity = trustedCertificateIdentity(
    workflowRepository,
    expectation.workflow.path,
    expectation.workflow.ref,
  );
  if (expectation.certificateIdentity !== expectedIdentity) {
    throw new Error(
      `Registry provenance certificate identity must be ${expectedIdentity}`,
    );
  }
  if (expectation.invocation !== undefined) {
    assertPlainObject(
      expectation.invocation,
      'Registry provenance invocation expectation',
    );
    const invocationRepository = normalizedRepository(
      expectation.invocation.repository,
      'Registry provenance expected invocation repository',
    );
    if (!repositoriesMatch(invocationRepository, workflowRepository)) {
      throw new Error(
        'Registry provenance invocation and workflow repositories must match',
      );
    }
    assertCanonicalPositiveDecimal(
      expectation.invocation.runId,
      'Registry provenance expected invocation run ID',
    );
    if (
      Object.hasOwn(expectation.invocation, 'exactAttempt') &&
      typeof expectation.invocation.exactAttempt !== 'boolean'
    ) {
      throw new Error(
        'Registry provenance exact invocation attempt policy must be Boolean',
      );
    }
    assertCanonicalPositiveDecimal(
      expectation.invocation.runAttempt,
      'Registry provenance expected invocation run attempt',
    );
  }
  return { sourceRepository, workflowRepository };
}

/**
 * @param {JsonObject} statement
 * @param {Expectation} expectation
 * @param {string} packageLabel
 */
function sourceBindingCandidate(statement, expectation, packageLabel) {
  const { sourceRepository } = assertProvenanceExpectation(expectation, {
    allowMissingSourceCommit: true,
  });
  assertPlainObject(statement['predicate'], `${packageLabel} SLSA predicate`);
  const predicate = statement['predicate'];
  const buildDefinition = predicate['buildDefinition'];
  assertPlainObject(
    buildDefinition,
    `${packageLabel} SLSA predicate.buildDefinition`,
  );
  const dependencies = buildDefinition['resolvedDependencies'];
  if (!Array.isArray(dependencies) || dependencies.length === 0) {
    throw new Error(
      `${packageLabel} SLSA resolvedDependencies must be a non-empty array`,
    );
  }
  const candidates = [];
  for (const [index, dependency] of dependencies.entries()) {
    if (!isPlainObject(dependency) || typeof dependency.uri !== 'string') {
      continue;
    }
    let reference;
    try {
      reference = parseRepositoryReference(
        dependency.uri,
        `${packageLabel} SLSA resolvedDependencies[${index}].uri`,
      );
    } catch {
      continue;
    }
    if (repositoriesMatch(reference.repository, sourceRepository)) {
      candidates.push({ dependency, index, reference });
    }
  }
  const candidate = candidates[0];
  if (candidate === undefined || candidates.length !== 1) {
    throw new Error(
      `${packageLabel} SLSA provenance must identify the accepted source repository exactly once; found ${candidates.length}`,
    );
  }

  const { dependency, index, reference } = candidate;
  assertPlainObject(
    dependency.digest,
    `${packageLabel} SLSA resolvedDependencies[${index}].digest`,
  );
  const actualCommit = dependency.digest.gitCommit;
  if (
    typeof actualCommit !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(actualCommit)
  ) {
    throw new Error(
      `${packageLabel} SLSA source gitCommit must be a full Git object ID`,
    );
  }
  return {
    predicate,
    actualCommit,
    buildDefinition,
    reference,
    sourceCommit: actualCommit.toLowerCase(),
  };
}

/**
 * @param {JsonObject} predicate
 * @param {Expectation} expectation
 * @param {string} packageLabel
 */
function assertInvocationBinding(predicate, expectation, packageLabel) {
  if (expectation.invocation === undefined) {
    return;
  }
  const runDetails = predicate['runDetails'];
  assertPlainObject(runDetails, `${packageLabel} SLSA predicate.runDetails`);
  assertPlainObject(
    runDetails['metadata'],
    `${packageLabel} SLSA runDetails.metadata`,
  );
  const invocation = parseGithubInvocationId(
    runDetails['metadata']['invocationId'],
    `${packageLabel} SLSA runDetails.metadata.invocationId`,
  );
  if (
    !repositoriesMatch(invocation.repository, expectation.invocation.repository)
  ) {
    throw new Error(
      `${packageLabel} SLSA invocation repository ${invocation.repository} does not match trusted repository ${expectation.invocation.repository}`,
    );
  }
  if (invocation.runId !== expectation.invocation.runId) {
    throw new Error(
      `${packageLabel} SLSA invocation belongs to workflow run ${invocation.runId}, expected ${expectation.invocation.runId}`,
    );
  }
  if (
    expectation.invocation.exactAttempt === true &&
    invocation.attempt !== expectation.invocation.runAttempt
  ) {
    throw new Error(
      `${packageLabel} SLSA invocation attempt ${invocation.attempt} does not match fresh producer attempt ${expectation.invocation.runAttempt}`,
    );
  }
  if (BigInt(invocation.attempt) > BigInt(expectation.invocation.runAttempt)) {
    throw new Error(
      `${packageLabel} SLSA invocation attempt ${invocation.attempt} is newer than current run attempt ${expectation.invocation.runAttempt}`,
    );
  }
}

/**
 * @param {JsonObject} statement
 * @param {Expectation} expectation
 * @param {string} packageLabel
 */
function assertSourceBinding(statement, expectation, packageLabel) {
  const { workflowRepository } = assertProvenanceExpectation(expectation);
  const { predicate, actualCommit, buildDefinition, reference, sourceCommit } =
    sourceBindingCandidate(statement, expectation, packageLabel);
  if (buildDefinition['buildType'] !== githubActionsBuildType) {
    throw new Error(
      `${packageLabel} SLSA buildType must be ${githubActionsBuildType}`,
    );
  }
  if (sourceCommit !== expectation.source.commit) {
    throw new Error(
      `${packageLabel} SLSA source commit ${actualCommit} does not match accepted commit ${expectation.source.commit}`,
    );
  }
  if (reference.ref !== expectation.workflow.ref) {
    throw new Error(
      `${packageLabel} SLSA source ref ${reference.ref} does not match trusted ref ${expectation.workflow.ref}`,
    );
  }

  const externalParameters = buildDefinition['externalParameters'];
  assertPlainObject(
    externalParameters,
    `${packageLabel} SLSA buildDefinition.externalParameters`,
  );
  const workflow = externalParameters['workflow'];
  assertPlainObject(workflow, `${packageLabel} SLSA workflow`);
  assertNonEmptyString(
    workflow['repository'],
    `${packageLabel} SLSA workflow.repository`,
  );
  const actualWorkflowRepository = normalizedRepository(
    workflow['repository'],
    `${packageLabel} SLSA workflow.repository`,
  );
  if (!repositoriesMatch(actualWorkflowRepository, workflowRepository)) {
    throw new Error(
      `${packageLabel} SLSA workflow repository ${actualWorkflowRepository} does not match trusted repository ${workflowRepository}`,
    );
  }
  assertNonEmptyString(workflow['path'], `${packageLabel} SLSA workflow.path`);
  if (workflow['path'] !== expectation.workflow.path) {
    throw new Error(
      `${packageLabel} SLSA workflow path ${workflow['path']} does not match trusted path ${expectation.workflow.path}`,
    );
  }
  assertNonEmptyString(workflow['ref'], `${packageLabel} SLSA workflow.ref`);
  if (workflow['ref'] !== expectation.workflow.ref) {
    throw new Error(
      `${packageLabel} SLSA workflow ref ${workflow['ref']} does not match trusted ref ${expectation.workflow.ref}`,
    );
  }
  assertInvocationBinding(predicate, expectation, packageLabel);
  return sourceCommit;
}

/**
 * @param {{source: {repository: unknown, commit: string}}} manifest
 * @param {Record<string,string|undefined>} [env]
 */
function createRegistryProvenanceExpectation(manifest, env = process.env) {
  assertPlainObject(manifest?.source, 'Release manifest source');
  const sourceRepository = normalizedRepository(
    manifest.source.repository,
    'Release manifest source.repository',
  );
  if (
    !trustedPublishRepositories.some(repository =>
      repositoriesMatch(sourceRepository, repository),
    )
  ) {
    throw new Error(
      `Release source repository ${sourceRepository} does not match trusted publish repository ${trustedPublishRepository}`,
    );
  }
  if (
    env['GITHUB_REPOSITORY'] !== undefined &&
    !repositoriesMatch(
      normalizedRepository(
        env['GITHUB_REPOSITORY'],
        'Trusted publish repository',
      ),
      sourceRepository,
    )
  ) {
    throw new Error(
      `Trusted publish repository ${env['GITHUB_REPOSITORY']} does not match ${trustedPublishRepository}`,
    );
  }
  if (
    env['GITHUB_REPOSITORY_ID'] !== undefined &&
    env['GITHUB_REPOSITORY_ID'] !== trustedPublishRepositoryId
  ) {
    throw new Error(
      `Trusted publish repository ID must be ${trustedPublishRepositoryId}`,
    );
  }
  if (
    env['GITHUB_REF'] !== undefined &&
    env['GITHUB_REF'] !== trustedPublishRef
  ) {
    throw new Error(
      `Trusted publish ref ${env['GITHUB_REF']} does not match ${trustedPublishRef}`,
    );
  }
  const hasRunId = env['GITHUB_RUN_ID'] !== undefined;
  const hasRunAttempt = env['GITHUB_RUN_ATTEMPT'] !== undefined;
  if (hasRunId !== hasRunAttempt) {
    throw new Error(
      'GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must be supplied together for registry provenance',
    );
  }

  /** @type {BoundExpectation} */
  const expectation = {
    certificateIdentity: trustedCertificateIdentity(
      sourceRepository,
      trustedPublishWorkflowPath,
      trustedPublishRef,
    ),
    issuer: trustedPublishOidcIssuer,
    source: {
      commit: manifest.source.commit,
      repository: sourceRepository,
    },
    workflow: {
      path: trustedPublishWorkflowPath,
      ref: trustedPublishRef,
      repository: sourceRepository,
    },
  };
  if (hasRunId) {
    expectation.invocation = {
      repository: sourceRepository,
      runAttempt: assertCanonicalPositiveDecimal(
        env['GITHUB_RUN_ATTEMPT'],
        'GITHUB_RUN_ATTEMPT',
      ),
      runId: assertCanonicalPositiveDecimal(
        env['GITHUB_RUN_ID'],
        'GITHUB_RUN_ID',
      ),
    };
  }
  assertProvenanceExpectation(expectation);
  return expectation;
}

// Each historical candidate still requires its exact SAN, signed source/ref,
// package digest, and the same immutable repository ID. An old GitHub path
// reclaimed by another repository cannot authenticate earlier publications.
/**
 * @param {Expectation} expectation
 * @returns {Expectation[]}
 */
function historicalRegistryProvenanceExpectations(expectation) {
  assertProvenanceExpectation(expectation, { allowMissingSourceCommit: true });
  const repository = normalizedRepository(
    expectation.source.repository,
    'Historical source repository',
  );
  if (
    !trustedPublishRepositories.some(candidate =>
      repositoriesMatch(repository, candidate),
    )
  ) {
    throw new Error(
      'Historical source repository is outside the pinned transfer identities',
    );
  }
  return [
    repository,
    ...trustedPublishRepositories.filter(
      candidate => !repositoriesMatch(repository, candidate),
    ),
  ].map(candidate => ({
    certificateIdentity: trustedCertificateIdentity(
      candidate,
      expectation.workflow.path,
      expectation.workflow.ref,
    ),
    issuer: expectation.issuer,
    source: { repository: candidate },
    workflow: { ...expectation.workflow, repository: candidate },
  }));
}

function loadNpmSigstoreVerifier(runner = execFileSync) {
  if (runner === execFileSync && cachedNpmSigstoreVerifier !== undefined) {
    return cachedNpmSigstoreVerifier;
  }
  let globalRoot;
  try {
    globalRoot = String(
      runner('npm', ['root', '--global'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    ).trim();
  } catch (error) {
    throw new Error('Cannot resolve the active npm installation for Sigstore', {
      cause: error,
    });
  }
  assertNonEmptyString(globalRoot, 'Active npm global module root');
  const npmPackageJson = path.join(globalRoot, 'npm', 'package.json');
  try {
    const requireFromNpm = createRequire(npmPackageJson);
    const sigstore = requireFromNpm('sigstore');
    const packageJson = requireFromNpm('sigstore/package.json');
    if (typeof sigstore?.verify !== 'function') {
      throw new Error('sigstore.verify is unavailable');
    }
    assertNonEmptyString(packageJson?.version, 'npm-bundled Sigstore version');
    const verifier = Object.freeze({
      verify: sigstore.verify,
      version: packageJson.version,
    });
    if (runner === execFileSync) {
      cachedNpmSigstoreVerifier = verifier;
    }
    return verifier;
  } catch (error) {
    throw new Error(
      `The active npm installation at ${npmPackageJson} does not provide a usable Sigstore verifier`,
      { cause: error },
    );
  }
}

/**
 * @param {JsonObject} bundle
 * @param {BoundExpectation} expectation
 * @param {()=>Verifier} [loadVerifier]
 */
async function verifySigstoreBundle(
  bundle,
  expectation,
  loadVerifier = loadNpmSigstoreVerifier,
) {
  assertPlainObject(bundle, 'npm SLSA Sigstore bundle');
  assertProvenanceExpectation(expectation);
  const verifier = loadVerifier();
  if (typeof verifier?.verify !== 'function') {
    throw new Error('npm-bundled Sigstore verifier is unavailable');
  }
  const options = {
    certificateIdentityURI: `^${escapeRegExp(expectation.certificateIdentity)}$`,
    certificateIssuer: expectation.issuer,
    certificateOIDs: {
      [fulcioSourceCommitOid]: expectation.source.commit,
      [fulcioSourceRefOid]: expectation.workflow.ref,
      [fulcioSourceRepositoryOid]: expectation.source.repository,
      [fulcioSourceRepositoryIdOid]: fulcioSourceRepositoryIdValue,
    },
    ctLogThreshold: 1,
    tlogThreshold: 1,
  };
  let signer;
  try {
    signer = await verifier.verify(bundle, options);
  } catch (error) {
    throw new Error(
      `npm SLSA Sigstore/Fulcio/Rekor verification failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  if (
    signer?.identity?.subjectAlternativeName !==
      expectation.certificateIdentity ||
    signer?.identity?.extensions?.issuer !== expectation.issuer
  ) {
    throw new Error(
      'npm SLSA Sigstore verifier did not return the required Fulcio issuer and certificate identity',
    );
  }
  return {
    certificateIdentity: expectation.certificateIdentity,
    issuer: expectation.issuer,
    verifierVersion: verifier.version,
  };
}

/**
 * @param {Expectation} expectation
 * @returns {expectation is BoundExpectation}
 */
function hasSourceCommit(expectation) {
  return expectation.source.commit !== undefined;
}

/**
 * @param {PackageIdentity} item
 */
function pinnedNpmAttestationsUrl(item) {
  npmPackagePurl(item.targetName, item.version);
  const encodedName = encodeURIComponent(item.targetName)
    .replace(/^%40/u, '@')
    .replace(/%2F/giu, '%2f');
  return `${npmRegistryOrigin}/-/npm/v1/attestations/${encodedName}@${encodeURIComponent(
    item.version,
  )}`;
}

/**
 * @param {PackageIdentity & {integrity?: unknown}} item
 * @param {{attestations?:unknown}|undefined} dist
 * @param {Expectation} expectation
 * @param {(url:string,init:RequestInit)=>Promise<{ok:boolean,status?:number,json:()=>Promise<unknown>}>} [fetchImpl]
 * @param {(bundle:JsonObject,expectation:BoundExpectation)=>ReturnType<typeof verifySigstoreBundle>} [bundleVerifier]
 */
async function verifyRegistryProvenance(
  item,
  dist,
  expectation,
  fetchImpl = globalThis.fetch,
  bundleVerifier = verifySigstoreBundle,
) {
  const packageLabel = `${item.targetName}@${item.version}`;
  assertProvenanceExpectation(expectation, {
    allowMissingSourceCommit: true,
  });
  const attestations = dist?.attestations;
  assertPlainObject(attestations, `${packageLabel} registry dist.attestations`);
  assertPlainObject(
    attestations['provenance'],
    `${packageLabel} registry dist.attestations.provenance`,
  );
  if (attestations['provenance']['predicateType'] !== slsaProvenanceV1) {
    throw new Error(
      `${packageLabel} registry metadata does not declare SLSA v1 provenance`,
    );
  }
  const attestationsUrl = pinnedNpmAttestationsUrl(item);
  if (typeof fetchImpl !== 'function') {
    throw new Error(`${packageLabel} registry provenance fetch is unavailable`);
  }

  let response;
  try {
    response = await fetchImpl(attestationsUrl, registryOriginRequestInit);
  } catch (error) {
    throw new Error(
      `${packageLabel} registry provenance request failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  if (response?.ok !== true) {
    const ErrorType =
      response?.status === 404 ? RegistryProvenancePendingError : Error;
    throw new ErrorType(
      `${packageLabel} registry provenance returned HTTP ${String(
        response?.status ?? '<unknown>',
      )}`,
    );
  }
  if (typeof response.json !== 'function') {
    throw new Error(
      `${packageLabel} registry provenance response is malformed`,
    );
  }

  let document;
  try {
    document = await response.json();
  } catch (error) {
    throw new Error(`${packageLabel} registry provenance is not valid JSON`, {
      cause: error,
    });
  }
  assertPlainObject(document, `${packageLabel} registry provenance response`);
  if (!Array.isArray(document['attestations'])) {
    throw new Error(
      `${packageLabel} registry provenance response must contain attestations`,
    );
  }
  const slsaAttestations = document['attestations'].filter(
    attestation =>
      isPlainObject(attestation) &&
      attestation.predicateType === slsaProvenanceV1,
  );
  const uniqueSlsaAttestations = [
    ...new Map(
      slsaAttestations.map(attestation => [
        JSON.stringify(attestation.bundle),
        attestation,
      ]),
    ).values(),
  ];
  if (uniqueSlsaAttestations.length !== 1) {
    throw new Error(
      `${packageLabel} registry provenance must contain exactly one SLSA v1 attestation bundle identity; found ${uniqueSlsaAttestations.length} unique bundles across ${slsaAttestations.length} records`,
    );
  }

  const [attestation] = uniqueSlsaAttestations;
  assertPlainObject(attestation.bundle, `${packageLabel} SLSA bundle`);
  const envelope = attestation.bundle.dsseEnvelope;
  assertPlainObject(envelope, `${packageLabel} SLSA DSSE envelope`);
  if (envelope['payloadType'] !== dsseInTotoPayloadType) {
    throw new Error(
      `${packageLabel} SLSA DSSE payloadType must be ${dsseInTotoPayloadType}`,
    );
  }
  const payloadBytes = decodeCanonicalBase64(
    envelope['payload'],
    `${packageLabel} SLSA DSSE payload`,
  );
  let statement;
  try {
    statement = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes),
    );
  } catch (error) {
    throw new Error(
      `${packageLabel} SLSA DSSE payload is not valid UTF-8 JSON`,
      { cause: error },
    );
  }
  assertPlainObject(statement, `${packageLabel} in-toto statement`);
  if (statement['_type'] !== inTotoStatementV1) {
    throw new Error(
      `${packageLabel} provenance is not an in-toto Statement v1`,
    );
  }
  if (statement['predicateType'] !== slsaProvenanceV1) {
    throw new Error(`${packageLabel} provenance is not SLSA v1`);
  }
  const candidate = sourceBindingCandidate(
    statement,
    expectation,
    packageLabel,
  );
  const authenticatedExpectation = !hasSourceCommit(expectation)
    ? {
        ...expectation,
        source: {
          ...expectation.source,
          commit: candidate.sourceCommit,
        },
      }
    : expectation;
  const verification = await bundleVerifier(
    attestation.bundle,
    authenticatedExpectation,
  );
  if (
    !Array.isArray(statement['subject']) ||
    statement['subject'].length !== 1
  ) {
    throw new Error(
      `${packageLabel} SLSA statement must contain exactly one package subject`,
    );
  }

  const [subject] = statement['subject'];
  assertPlainObject(subject, `${packageLabel} SLSA subject`);
  const expectedSubject = npmPackagePurl(item.targetName, item.version);
  if (subject['name'] !== expectedSubject) {
    throw new Error(
      `${packageLabel} SLSA subject ${String(
        subject['name'],
      )} does not match ${expectedSubject}`,
    );
  }
  assertPlainObject(subject['digest'], `${packageLabel} SLSA subject.digest`);
  const actualSha512 = subject['digest']['sha512'];
  if (
    typeof actualSha512 !== 'string' ||
    !/^[a-f0-9]{128}$/iu.test(actualSha512)
  ) {
    throw new Error(
      `${packageLabel} SLSA subject.digest.sha512 must be a SHA-512 hex digest`,
    );
  }
  const expectedSha512 = sha512HexFromIntegrity(
    item.integrity,
    `${packageLabel} accepted integrity`,
  );
  if (actualSha512.toLowerCase() !== expectedSha512) {
    throw new Error(
      `${packageLabel} SLSA subject SHA-512 does not match the accepted tarball integrity`,
    );
  }

  const sourceCommit = assertSourceBinding(
    statement,
    authenticatedExpectation,
    packageLabel,
  );
  return {
    attestationsUrl,
    certificateIdentity: verification.certificateIdentity,
    issuer: verification.issuer,
    predicateType: slsaProvenanceV1,
    sourceCommit,
    subject: expectedSubject,
    subjectSha512: expectedSha512,
    verifierVersion: verification.verifierVersion,
  };
}

export {
  createRegistryProvenanceExpectation,
  githubActionsBuildType,
  historicalRegistryProvenanceExpectations,
  inTotoStatementV1,
  loadNpmSigstoreVerifier,
  RegistryProvenancePendingError,
  slsaProvenanceV1,
  verifyRegistryProvenance,
  verifySigstoreBundle,
};
