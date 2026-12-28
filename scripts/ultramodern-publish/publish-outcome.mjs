#!/usr/bin/env node
// Consumers: publish-bleedingdev.yml `record-publish-outcome` (dry runs) and
// accept-published-release.mjs `outcome` (live cohorts, recorded by the
// accept-bleedingdev-release.yml run that accepted the published cohort).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import validationKit from '../lib/validation-kit.js';
import {
  assertOperationalIndependenceEvidenceMatchesReceipt,
  operationalIndependenceEvidencePath,
} from '../ultramodern-production-readiness/published-create-proof/acceptance-contract.mjs';
import { assertAcceptanceReceipt } from '../ultramodern-production-readiness/published-create-proof/acceptance-receipt.mjs';
import {
  assertTractorAcceptanceReport,
  promotableTractorAcceptanceMode,
} from '../ultramodern-production-readiness/tractor-downstream/contract.mjs';
import { isDirectRun } from './lib/direct-run.mjs';
import { readReleaseManifest } from './lib/source-create-proof/release-manifest.mjs';

const { assertNonEmptyString: assertBaseNonEmptyString, assertPlainObject } =
  validationKit;

const publishOutcomeSchema = 'bleedingdev.ultramodern.publish-outcome';
// Version 7: a live outcome is recorded by the separate run that accepted the
// published cohort and names that execution beside the original publication.
const publishOutcomeSchemaVersion = 7;
const publishOutcomeArtifactPrefix = 'bleedingdev-publish-outcome';
const digestPattern = /^[a-f0-9]{64}$/u;
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

/**
 * @typedef {{runId: string | number, runAttempt: string | number}} Run
 * @typedef {{cohortDigestPath: string, manifestDigestPath: string, manifestPath: string, operationalEvidencePath: string, publishedReceiptPath?: string | undefined, receiptPath: string, repository: string, sourceCommit: string, tag: string, tractorBaselineRevision?: string | undefined, tractorReportPath?: string | undefined, tractorReportSha256?: string | undefined, version: string}} EvidenceInputs
 * @typedef {Run & EvidenceInputs & {acceptanceExecution?: Run & {sourceCommit: string, tractorRunAttempt: string | number}, dryRun: boolean, outPath: string, publicationRunAttempt?: string | number, producerArtifactIdentity: string, producerRunAttempt: string | number, producerRunIdentity: string}} OutcomeInputs
 */

/** @param {string} value @param {string} label */
function assertNonEmptyString(value, label) {
  assertBaseNonEmptyString(value, label);
  if (/\r|\n/u.test(value)) {
    throw new Error(`${label} must not contain line breaks`);
  }
}

/** @param {unknown} value @param {string} label */
function positiveInteger(value, label) {
  const normalized =
    typeof value === 'string' && /^[1-9]\d*$/u.test(value)
      ? Number(value)
      : value;
  if (
    typeof normalized !== 'number' ||
    !Number.isSafeInteger(normalized) ||
    normalized < 1
  ) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return normalized;
}

/** @param {unknown} value */
function runIdString(value, label = 'workflow run id') {
  const normalized = String(value);
  if (!/^[1-9]\d*$/u.test(normalized)) {
    throw new Error(`${label} must be a positive decimal integer`);
  }
  return normalized;
}

/** @param {unknown} value @param {string} label */
function assertDigest(value, label) {
  if (typeof value !== 'string' || !digestPattern.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256 digest`);
  }
}

/** @param {string} filePath @param {string} label */
function readJson(filePath, label) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(
      `${label} must contain valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return parsed;
}

/** @param {string} filePath */
function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

/** @param {{baselineRevision?: string | undefined, manifest: ReturnType<typeof readReleaseManifest>, reportPath?: string | undefined, reportSha256?: string | undefined}} options */
function readTractorAcceptanceEvidence({
  baselineRevision,
  manifest,
  reportPath,
  reportSha256,
}) {
  if (
    reportPath === undefined &&
    baselineRevision === undefined &&
    reportSha256 === undefined
  ) {
    return null;
  }
  if (
    reportPath === undefined ||
    baselineRevision === undefined ||
    reportSha256 === undefined
  ) {
    throw new Error(
      'Tractor acceptance report, baseline revision, and SHA-256 must be provided together',
    );
  }
  assertSourceCommit(baselineRevision, 'Tractor baseline revision');
  assertDigest(reportSha256, 'Tractor report SHA-256');
  const actualSha256 = sha256File(reportPath);
  if (actualSha256 !== reportSha256) {
    throw new Error(
      'Tractor acceptance report SHA-256 does not match the workflow output',
    );
  }
  // Second promotion barrier, independent of the evidence binder: publish
  // outcome identity accepts only the published-mode report. A pre-publication
  // rehearsal report carries mode 'source' and can never satisfy this.
  assertTractorAcceptanceReport(
    readJson(reportPath, 'Tractor acceptance report'),
    { baselineRevision, manifest, mode: promotableTractorAcceptanceMode },
  );
  return {
    baselineRevision,
    reportSha256: actualSha256,
  };
}

/** @param {Run} options */
function publishOutcomeArtifactName({ runId, runAttempt }) {
  return `${publishOutcomeArtifactPrefix}-run-${runIdString(
    runId,
  )}-attempt-${positiveInteger(runAttempt, 'workflow run attempt')}`;
}

/** @param {string} value @param {string} label */
function assertRepository(value, label) {
  assertNonEmptyString(value, label);
  if (!/^[^/\s]+\/[^/\s]+$/u.test(value)) {
    throw new Error(`${label} must be an owner/repository identity`);
  }
}

/** @param {unknown} value @param {string} label */
function assertSourceCommit(value, label) {
  if (typeof value !== 'string' || !commitPattern.test(value)) {
    throw new Error(`${label} must be a full lowercase Git object id`);
  }
}

/** @param {unknown} value @param {string} label */
function assertVersion(value, label) {
  if (typeof value !== 'string' || !semverPattern.test(value)) {
    throw new Error(`${label} must be an exact semantic version`);
  }
}

/** @param {EvidenceInputs & {runIdentity: string}} options */
function readReleaseEvidence({
  cohortDigestPath,
  manifestDigestPath,
  manifestPath,
  operationalEvidencePath,
  publishedReceiptPath,
  receiptPath,
  repository,
  runIdentity,
  sourceCommit,
  tag,
  tractorBaselineRevision,
  tractorReportPath,
  tractorReportSha256,
  version,
}) {
  const manifest = readReleaseManifest({ manifestPath });
  if (
    manifest.source.repository !== repository ||
    manifest.source.commit !== sourceCommit ||
    manifest.release.version !== version ||
    manifest.release.tag !== tag
  ) {
    throw new Error(
      'Release manifest does not match the expected source and version',
    );
  }

  const manifestSha256 = manifest.manifestSha256;
  const detachedManifest = fs.readFileSync(manifestDigestPath, 'utf8');
  const detachedCohort = fs.readFileSync(cohortDigestPath, 'utf8');
  if (detachedManifest !== `${manifestSha256}  manifest.json\n`) {
    throw new Error('Detached release manifest digest is invalid');
  }
  if (detachedCohort !== `${manifest.cohortDigest}\n`) {
    throw new Error('Detached release cohort digest is invalid');
  }
  /** @param {string} receiptFile @param {string} operationalFile @param {'source' | 'published'} expectedMode */
  const acceptanceEvidence = (receiptFile, operationalFile, expectedMode) => {
    const receipt = readJson(receiptFile, `${expectedMode} acceptance receipt`);
    assertPlainObject(receipt, `${expectedMode} acceptance receipt`);
    assertAcceptanceReceipt(receipt, {
      expectedMode,
      profileId: 'erp-10',
      release: manifest,
      runIdentity,
    });
    const operationalEvidence = readJson(
      operationalFile,
      `${expectedMode} operational evidence`,
    );
    assertPlainObject(
      operationalEvidence,
      `${expectedMode} operational evidence`,
    );
    /** @type {unknown[]} */
    const results = receipt.results;
    const operationalResult = results.find(
      result =>
        result !== null &&
        typeof result === 'object' &&
        'id' in result &&
        result.id === 'operational-independence',
    );
    if (
      operationalResult === null ||
      typeof operationalResult !== 'object' ||
      !('details' in operationalResult)
    )
      throw new Error('Missing operational evidence');
    const { details } = operationalResult;
    assertOperationalIndependenceEvidenceMatchesReceipt({
      details,
      evidence: operationalEvidence,
    });
    if (
      details === null ||
      typeof details !== 'object' ||
      !('artifactMode' in details) ||
      details.artifactMode !== expectedMode ||
      !('evidencePath' in details) ||
      typeof details.evidencePath !== 'string' ||
      path.basename(details.evidencePath) !== path.basename(operationalFile)
    ) {
      throw new Error(
        `${expectedMode} acceptance receipt is not bound to the exact operational evidence`,
      );
    }
    return {
      closureSha256: receipt.binding.supplyChain.closureSha256,
      evidencePath: path.basename(operationalFile),
      receiptPath: path.basename(receiptFile),
    };
  };

  const prepublishAcceptance = acceptanceEvidence(
    receiptPath,
    operationalEvidencePath,
    'source',
  );
  const publishedAcceptance =
    publishedReceiptPath === undefined
      ? null
      : acceptanceEvidence(
          publishedReceiptPath,
          operationalIndependenceEvidencePath(publishedReceiptPath),
          'published',
        );
  const tractorAcceptance = readTractorAcceptanceEvidence({
    baselineRevision: tractorBaselineRevision,
    manifest,
    reportPath: tractorReportPath,
    reportSha256: tractorReportSha256,
  });

  return {
    cohortDigest: manifest.cohortDigest,
    manifestSha256,
    prepublishAcceptance,
    publishedAcceptance,
    tractorAcceptance,
  };
}

/** @param {Run & {repository: string}} options */
function expectedProducerIdentity({ repository, runAttempt, runId }) {
  return `github:${repository}:run:${runIdString(runId)}:attempt:${positiveInteger(
    runAttempt,
    'producer run attempt',
  )}`;
}

/** @param {Run & {artifactIdentity: string, publicationRunAttempt: number, repository: string, runIdentity: string}} options */
function validateProducer({
  artifactIdentity,
  publicationRunAttempt,
  repository,
  runAttempt,
  runId,
  runIdentity,
}) {
  const normalizedAttempt = positiveInteger(runAttempt, 'Producer run attempt');
  const normalizedPublicationAttempt = positiveInteger(
    publicationRunAttempt,
    'Publication run attempt',
  );
  const normalizedRunId = runIdString(runId);
  if (normalizedAttempt > normalizedPublicationAttempt) {
    throw new Error(
      'Producer run attempt must not follow publication run attempt',
    );
  }
  if (
    artifactIdentity !== `run-${normalizedRunId}-attempt-${normalizedAttempt}`
  ) {
    throw new Error(
      'Producer artifact identity does not match the producer run',
    );
  }
  if (
    runIdentity !==
    expectedProducerIdentity({
      repository,
      runAttempt: normalizedAttempt,
      runId: normalizedRunId,
    })
  ) {
    throw new Error(
      'Producer run identity does not match the authenticated source run',
    );
  }
  return normalizedAttempt;
}

/** @param {OutcomeInputs} options */
function createPublishOutcome({
  acceptanceExecution,
  cohortDigestPath,
  dryRun,
  manifestDigestPath,
  manifestPath,
  operationalEvidencePath,
  outPath,
  publicationRunAttempt,
  producerArtifactIdentity,
  producerRunAttempt,
  producerRunIdentity,
  publishedReceiptPath,
  receiptPath,
  repository,
  runAttempt,
  runId,
  sourceCommit,
  tag,
  tractorBaselineRevision,
  tractorReportPath,
  tractorReportSha256,
  version,
}) {
  assertRepository(repository, 'Expected repository');
  assertSourceCommit(sourceCommit, 'Expected source commit');
  assertVersion(version, 'Expected release version');
  assertNonEmptyString(tag, 'Expected release tag');
  if (typeof dryRun !== 'boolean') {
    throw new Error('dryRun must be a boolean');
  }
  const normalizedRunId = runIdString(runId);
  const normalizedRunAttempt = positiveInteger(
    runAttempt,
    'Workflow run attempt',
  );
  const normalizedPublicationAttempt = dryRun
    ? null
    : positiveInteger(publicationRunAttempt, 'Publication run attempt');
  if (
    normalizedPublicationAttempt !== null &&
    normalizedPublicationAttempt > normalizedRunAttempt
  ) {
    throw new Error(
      'Publication run attempt must not follow workflow outcome attempt',
    );
  }
  // A dry run records its own run. A live cohort is accepted, and its outcome
  // recorded, by a separate execution after npm accepted every tarball; that
  // execution is named beside the original publication, never instead of it.
  let acceptance = null;
  if (dryRun) {
    if (acceptanceExecution !== undefined) {
      throw new Error('A dry run has no published acceptance execution');
    }
  } else {
    if (acceptanceExecution === undefined)
      throw new Error('Published acceptance execution must be a JSON object');
    assertPlainObject(acceptanceExecution, 'Published acceptance execution');
    assertSourceCommit(
      acceptanceExecution.sourceCommit,
      'Published acceptance tooling commit',
    );
    const acceptanceRunId = runIdString(
      acceptanceExecution.runId,
      'Published acceptance run id',
    );
    const acceptanceAttempt = positiveInteger(
      acceptanceExecution.runAttempt,
      'Published acceptance run attempt',
    );
    const tractorRunAttempt = positiveInteger(
      acceptanceExecution.tractorRunAttempt,
      'Published Tractor run attempt',
    );
    if (tractorRunAttempt > acceptanceAttempt) {
      throw new Error('Published Tractor attempt cannot follow its outcome');
    }
    if (acceptanceRunId === normalizedRunId) {
      throw new Error(
        'Published acceptance must name a run separate from the publication',
      );
    }
    acceptance = {
      sourceCommit: acceptanceExecution.sourceCommit,
      tractorRunAttempt,
      workflowRun: { id: acceptanceRunId, attempt: acceptanceAttempt },
    };
  }
  const recordingRun = acceptance?.workflowRun ?? {
    id: normalizedRunId,
    attempt: normalizedRunAttempt,
  };
  const expectedArtifactName = publishOutcomeArtifactName({
    runId: recordingRun.id,
    runAttempt: recordingRun.attempt,
  });
  const normalizedProducerAttempt = validateProducer({
    artifactIdentity: producerArtifactIdentity,
    publicationRunAttempt: normalizedPublicationAttempt ?? normalizedRunAttempt,
    repository,
    runAttempt: producerRunAttempt,
    runId: normalizedRunId,
    runIdentity: producerRunIdentity,
  });
  const evidence = readReleaseEvidence({
    cohortDigestPath,
    manifestDigestPath,
    manifestPath,
    operationalEvidencePath,
    publishedReceiptPath,
    receiptPath,
    repository,
    runIdentity: producerRunIdentity,
    sourceCommit,
    tag,
    tractorBaselineRevision,
    tractorReportPath,
    tractorReportSha256,
    version,
  });
  if (
    (dryRun &&
      (evidence.publishedAcceptance !== null ||
        evidence.tractorAcceptance !== null)) ||
    (!dryRun &&
      (evidence.publishedAcceptance === null ||
        evidence.tractorAcceptance === null))
  ) {
    throw new Error(
      dryRun
        ? 'Dry-run publish outcome must not contain published or Tractor acceptance evidence'
        : 'Non-dry publish outcome requires published and Tractor acceptance evidence',
    );
  }
  const outcome = {
    schema: publishOutcomeSchema,
    schemaVersion: publishOutcomeSchemaVersion,
    artifactName: expectedArtifactName,
    dryRun,
    source: { commit: sourceCommit, repository },
    release: { tag, version },
    workflowRun: { attempt: normalizedRunAttempt, id: normalizedRunId },
    publication:
      normalizedPublicationAttempt === null
        ? null
        : { runAttempt: normalizedPublicationAttempt },
    producer: {
      artifactIdentity: producerArtifactIdentity,
      runAttempt: normalizedProducerAttempt,
      runIdentity: producerRunIdentity,
    },
    evidence,
    acceptance,
  };
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(outcome, null, 2)}\n`);
  return outcome;
}

/** @param {string[]} argv @param {Set<string>} allowed */
function parseOptions(argv, allowed) {
  /** @type {Map<string, string>} */
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (
      name === undefined ||
      !allowed.has(name) ||
      value === undefined ||
      value.startsWith('--')
    ) {
      throw new Error(`Unknown or incomplete argument: ${name ?? '<missing>'}`);
    }
    if (values.has(name)) {
      throw new Error(`Duplicate argument: ${name}`);
    }
    values.set(name, value);
  }
  return values;
}

/** @param {ReadonlyMap<string,string>} values @param {string} name */
function required(values, name) {
  const value = values.get(name);
  if (value === undefined) {
    throw new Error(`${name} is required`);
  }
  return value;
}

/** @param {string} value @param {string} label */
function booleanValue(value, label) {
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  throw new Error(`${label} must be true or false`);
}

/** @param {string | undefined} filePath @param {Record<string, string>} outputs */
function appendGithubOutputs(filePath, outputs) {
  if (filePath === undefined || filePath === '') {
    return;
  }
  const lines = Object.entries(outputs).map(([name, value]) => {
    const normalized = String(value);
    assertNonEmptyString(normalized, `GitHub output ${name}`);
    return `${name}=${normalized}`;
  });
  fs.appendFileSync(filePath, `${lines.join('\n')}\n`);
}

// The CLI records only a dry run's outcome. A live cohort's outcome is
// recorded by accept-published-release.mjs, which names the run that
// accepted the published cohort.
async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (command !== 'create') {
    throw new Error('Command must be create');
  }
  const values = parseOptions(
    args,
    new Set([
      '--cohort-digest',
      '--dry-run',
      '--github-output',
      '--manifest',
      '--manifest-digest',
      '--operational-evidence',
      '--out',
      '--producer-artifact-identity',
      '--producer-run-attempt',
      '--producer-run-identity',
      '--receipt',
      '--repository',
      '--run-attempt',
      '--run-id',
      '--source-commit',
      '--tag',
      '--version',
    ]),
  );
  if (!booleanValue(required(values, '--dry-run'), '--dry-run')) {
    throw new Error(
      'A live outcome is recorded by accept-published-release.mjs outcome',
    );
  }
  const outcome = createPublishOutcome({
    cohortDigestPath: path.resolve(required(values, '--cohort-digest')),
    dryRun: true,
    manifestDigestPath: path.resolve(required(values, '--manifest-digest')),
    manifestPath: path.resolve(required(values, '--manifest')),
    operationalEvidencePath: path.resolve(
      required(values, '--operational-evidence'),
    ),
    outPath: path.resolve(required(values, '--out')),
    producerArtifactIdentity: required(values, '--producer-artifact-identity'),
    producerRunAttempt: required(values, '--producer-run-attempt'),
    producerRunIdentity: required(values, '--producer-run-identity'),
    receiptPath: path.resolve(required(values, '--receipt')),
    repository: required(values, '--repository'),
    runAttempt: required(values, '--run-attempt'),
    runId: required(values, '--run-id'),
    sourceCommit: required(values, '--source-commit'),
    tag: required(values, '--tag'),
    version: required(values, '--version'),
  });
  appendGithubOutputs(values.get('--github-output'), {
    artifact_name: outcome.artifactName,
  });
  return 0;
}

if (isDirectRun(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}

export {
  createPublishOutcome,
  main,
  publishOutcomeArtifactName,
  publishOutcomeArtifactPrefix,
  publishOutcomeSchema,
  publishOutcomeSchemaVersion,
  readReleaseEvidence,
};
